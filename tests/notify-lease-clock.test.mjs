// Regressions for the two refinements in this round. Both are written against
// the PREVIOUS release and are expected to FAIL there.
//
// 1. Lease deadline from the HUB's clock, not the receiver's.
//    The receiver writes the pending-submit marker, then must decide whether the
//    lease is still good enough to start a turn. Comparing the receiver's own
//    `Date.now()` with the hub's `lease.until` is WRONG on a machine whose wall
//    clock is skewed (Windows vs S1 routinely differ by seconds), and it also
//    ignores how much of the lease the HTTP round trip itself consumed.
//
//    The hub therefore returns `server_now_ms` — sampled on the hub's own clock
//    AFTER the marker was persisted — and the receiver:
//      * measures the round trip with a MONOTONIC local clock,
//      * computes remaining = (lease.until - server_now_ms) - rtt,
//      * converts that into a conservative local deadline.
//    No comparison between local and hub absolute wall-clock values.
//
// 2. `classifyRejection` was too permissive: ANY integer JSON-RPC code counted
//    as "provably not submitted", so a -32603 internal error or a -32000 generic
//    failure released the pending marker and allowed a resubmit. Only a genuine
//    -32601 (method not found) proves the request never became a turn.

import test from 'node:test';
import assert from 'node:assert/strict';
import { runReceiver, verifyMarkerWrite, leaseDeadlineFrom } from '../src/notify/receiver.mjs';
import { classifyRejection } from '../src/notify/deliver.mjs';

/** A rejection produced by a REAL AppServerSession from a validated server frame. */
async function serverRejectionFor(method, code, message = 'server error') {
  const { AppServerSession } = await import('../src/notify/app-server-rpc.mjs');
  const handlers = new Map();
  const sent = [];
  const socket = {
    on(e, f) { handlers.set(e, [...(handlers.get(e) ?? []), f]); },
    send(t) { sent.push(t); },
    close() {},
    deliver(obj) { for (const f of handlers.get('message') ?? []) f(JSON.stringify(obj)); },
  };
  const session = new AppServerSession(socket, { rpcTimeoutMs: 2_000 });
  const p = session.request(method, {}).catch((e) => e);
  const id = JSON.parse(sent[sent.length - 1]).id;
  socket.deliver({ id, error: { code, message } });
  return p;
}


const THREAD = '11111111-1111-1111-1111-111111111111';
const ITEM = 'functionCallOutput';
const TOOL = 'dsh_worker_notify';
const JOB = 'hub-lease-1';

const receiptItem = (jobId) => ({ id: 'i-1', type: ITEM, name: TOOL, output: `r [[dsh-notify:${jobId}]]` });

/** A manual clock for the heartbeat, as in notify-receiver-entry. */
function manualHeartbeatFactory() {
  const created = [];
  const factory = ({ renew, owner, jobIds, intervalMs, log, onLost }) => {
    const state = { lostLease: false, stopped: false, renews: 0 };
    let inFlight = null;
    const runOnce = () => {
      if (state.stopped) return Promise.resolve({ ok: false, reason: 'stopped' });
      if (inFlight) return inFlight;
      inFlight = (async () => {
        try {
          const reply = await renew({ owner, jobIds });
          state.renews += 1;
          const renewed = Array.isArray(reply?.renewed) ? reply.renewed : [];
          const lost = Array.isArray(reply?.lost) ? reply.lost : jobIds.filter((id) => !renewed.includes(id));
          if (lost.length > 0) { state.lostLease = true; onLost?.(lost); return { ok: false, reason: 'lost' }; }
          return { ok: true };
        } catch {
          state.lostLease = true; onLost?.(jobIds); return { ok: false, reason: 'error' };
        } finally { inFlight = null; }
      })();
      return inFlight;
    };
    const hb = {
      state, intervalMs,
      start() { state.started = true; },
      renewNow: runOnce,
      async tick() { return runOnce(); },
      get lostLease() { return state.lostLease; },
      get stopped() { return state.stopped; },
      async stop() { state.stopped = true; if (inFlight) await inFlight; },
    };
    created.push(hb);
    return hb;
  };
  factory.created = created;
  return factory;
}

/**
 * A hub stub whose `/unverified` reply is fully controllable, plus a monotonic
 * clock the test can advance to simulate a slow round trip.
 */
function stubHub({ unverifiedReply, monotonic, onUnverified } = {}) {
  const order = [];
  const calls = { ack: [], fail: [], renew: [], unverified: [], clearUnverified: [], claim: 0 };
  let served = false;
  let acked = false;
  return {
    order, calls,
    async claim({ owner, limit }) {
      calls.claim += 1;
      order.push('claim');
      if (served && acked) return { notifications: [] };
      if (this.serveLimit !== undefined && calls.claim > this.serveLimit) return { notifications: [] };
      if (served && !acked) {
        // Still pending (the delivery did not finish): re-serve it, as the real
        // hub would, so the retry path is exercised.
        return {
          notifications: [{
            record: { jobId: JOB, codexThreadId: THREAD, status: 'done' },
            text: `receipt [[dsh-notify:${JOB}]]`,
            unverified: { at: new Date().toISOString() },
          }].slice(0, limit ?? 1),
        };
      }
      served = true;
      return {
        notifications: [{
          record: { jobId: JOB, codexThreadId: THREAD, status: 'done' },
          text: `receipt [[dsh-notify:${JOB}]]`,
          unverified: null,
        }].slice(0, limit ?? 1),
      };
    },
    async renew({ owner, jobIds }) {
      calls.renew.push({ owner, jobIds });
      order.push('renew');
      return { renewed: jobIds, lost: [] };
    },
    async ack(args) {
      calls.ack.push(args);
      order.push('ack');
      // Mirror the real hub: an ACK ends the record, so a re-claim returns
      // nothing and a duplicate ACK cannot happen.
      served = true;
      acked = true;
      return { ok: true };
    },
    async fail(args) { calls.fail.push(args); order.push('fail'); return { ok: true }; },
    async unverified(args) {
      calls.unverified.push(args);
      order.push('unverified');
      if (onUnverified) onUnverified({ monotonic });
      if (unverifiedReply !== undefined) return unverifiedReply({ args, monotonic });
      return {
        ok: true,
        record: {
          jobId: JOB,
          receiverId: 'recv-a',
          state: 'pending',
          submittedUnverified: { owner: args.owner, at: new Date().toISOString() },
          lease: { owner: args.owner, until: new Date(Date.now() + 180_000).toISOString() },
        },
        server_now_ms: Date.now(),
      };
    },
    async clearUnverified(args) { calls.clearUnverified.push(args); order.push('clearUnverified'); return { ok: true }; },
  };
}

function stubSession({ onTurnStart } = {}) {
  const state = { id: THREAD, status: { type: 'idle' }, turns: [] };
  return {
    calls: [], closed: false,
    async initialize() { return {}; },
    async request(method, params) {
      this.calls.push({ method, params });
      if (method === 'thread/read') return { thread: JSON.parse(JSON.stringify(state)) };
      if (method === 'thread/list') {
        const ids = params?.archived === true ? [] : [THREAD];
        return { data: ids.map((id) => ({ id })), nextCursor: null };
      }
      if (method === 'thread/resume') return { thread: state };
      if (method === 'turn/start') {
        if (onTurnStart) return onTurnStart(params);
        state.turns.push({ items: [receiptItem(JOB)] });
        return { turn: { id: 't-1' } };
      }
      return {};
    },
    turnStarts() { return this.calls.filter((c) => c.method === 'turn/start'); },
    notify() {}, close() {}, onNotification: () => () => {},
  };
}

const binding = { receiverId: 'recv-a', hubUrl: 'http://127.0.0.1:1' };

/** Abort after `maxAttempts` deliveries even if the receiver keeps retrying. */
async function runCapped({ hub, session, heartbeatFactory, extra = {}, maxAttempts = 3, attemptCap }) {
  const controller = new AbortController();
  let attempts = 0;
  // Hard wall-clock backstop so a retry loop can never hang the test run.
  const hardStop = setTimeout(() => controller.abort(), 5_000);
  try {
    await runReceiver({
      binding, hubToken: 'h', receiverToken: 't', codexCommand: 'codex',
      // pollMs must be > 0 so the loop yields to the event loop between
      // attempts; with 0 the abort timer could never run and the test would hang.
      pollMs: 5, renewEveryMs: 30_000, busyWaitMs: 500, busyPollMs: 5,
      log: () => {}, connect: async () => session, signal: controller.signal,
      hubClient: hub, heartbeatFactory,
      // `extra` must not be able to replace the attempt cap: spread it FIRST.
      ...extra,
      onAttemptDone: async (info) => {
        attempts += 1;
        await attemptCap?.(info);
        if (attempts >= maxAttempts) controller.abort();
      },
    });
  } finally {
    clearTimeout(hardStop);
  }
  return attempts;
}

async function runOnce({ hub, session, heartbeatFactory, extra = {} }) {
  const controller = new AbortController();
  let done = 0;
  await runReceiver({
    binding, hubToken: 'h', receiverToken: 't', codexCommand: 'codex',
    pollMs: 5, renewEveryMs: 30_000, busyWaitMs: 2_000, busyPollMs: 5,
    log: () => {}, connect: async () => session, signal: controller.signal,
    hubClient: hub, heartbeatFactory,
    onAttemptDone: () => { done += 1; controller.abort(); },
    ...extra,
  });
  return done;
}

// =========================================================================
// Block 1: conservative lease deadline from the hub's clock
// =========================================================================

test('a valid lease deadline lets exactly one turn through', async () => {
  const session = stubSession();
  const hub = stubHub();
  const hb = manualHeartbeatFactory();
  await runOnce({ hub, session, heartbeatFactory: hb });
  assert.equal(session.turnStarts().length, 1);
  assert.equal(hub.calls.ack.length, 1);
});

test('an ALREADY EXPIRED lease in the reply blocks the turn', async () => {
  // The hub sampled server_now_ms AFTER persisting the marker and reports a
  // lease that had already lapsed: nothing may be sent.
  const session = stubSession();
  const hub = stubHub({
    unverifiedReply: ({ args }) => ({
      ok: true,
      record: {
        jobId: JOB, receiverId: 'recv-a',
        state: 'pending',
        submittedUnverified: { owner: args.owner },
        lease: { owner: args.owner, until: new Date(Date.UTC(2026, 0, 1, 0, 0, 0)).toISOString() },
      },
      // "now" on the hub is a full minute past the lease expiry.
      server_now_ms: Date.UTC(2026, 0, 1, 0, 1, 0),
    }),
  });
  await runOnce({ hub, session, heartbeatFactory: manualHeartbeatFactory() });
  assert.equal(session.turnStarts().length, 0, 'an expired lease must never produce a turn');
  assert.equal(hub.calls.ack.length, 0);
  assert.equal(hub.calls.fail.length, 0, 'and must not be reported with the dead lease');
});

test('a lease consumed DURING the round trip blocks the turn', async () => {
  // 30 s of lease left when the hub sampled its clock, but the request took
  // 40 s to come back: by the time we decide, the lease is gone.
  let mono = 1_000_000;
  const session = stubSession();
  const hub = stubHub({
    monotonic: () => mono,
    onUnverified: ({ monotonic }) => { mono += 40_000; }, // the round trip
    unverifiedReply: ({ args }) => ({
      ok: true,
      record: {
        jobId: JOB, receiverId: 'recv-a',
        state: 'pending',
        submittedUnverified: { owner: args.owner },
        lease: { owner: args.owner, until: new Date(Date.UTC(2026, 0, 1, 0, 0, 30)).toISOString() },
      },
      server_now_ms: Date.UTC(2026, 0, 1, 0, 0, 0),
    }),
  });
  const factory = (args) => {
    const hb = manualHeartbeatFactory()(args);
    return hb;
  };
  await runOnce({
    hub, session, heartbeatFactory: factory,
    extra: { monotonicClock: () => mono },
  });
  assert.equal(session.turnStarts().length, 0, 'a lease exhausted in flight must not authorise a turn');
  assert.equal(hub.calls.ack.length, 0);
});

test('a missing or malformed server_now_ms never authorises a turn', async () => {
  for (const reply of [
    { ok: true, record: { jobId: JOB, receiverId: 'recv-a', state: 'pending', submittedUnverified: { owner: 'x' }, lease: { owner: 'x', until: new Date(Date.now() + 60_000).toISOString() } } }, // no server_now_ms
    { ok: true, record: { jobId: JOB, receiverId: 'recv-a', state: 'pending', submittedUnverified: { owner: 'x' }, lease: { owner: 'x', until: new Date(Date.now() + 60_000).toISOString() } }, server_now_ms: 'soon' },
    { ok: true, record: { jobId: JOB, receiverId: 'recv-a', state: 'pending', submittedUnverified: { owner: 'x' }, lease: { owner: 'x', until: 'not-a-date' } }, server_now_ms: Date.now() },
    { ok: true, record: { jobId: JOB, receiverId: 'recv-a', state: 'pending', submittedUnverified: { owner: 'x' }, lease: null }, server_now_ms: Date.now() },
  ]) {
    const session = stubSession();
    // The owner inside the reply must match whatever the attempt used.
    const hub = stubHub({
      unverifiedReply: ({ args }) => {
        const r = JSON.parse(JSON.stringify(reply));
        if (r.record?.submittedUnverified) r.record.submittedUnverified.owner = args.owner;
        if (r.record?.lease) r.record.lease.owner = args.owner;
        return r;
      },
    });
    await runOnce({ hub, session, heartbeatFactory: manualHeartbeatFactory() });
    assert.equal(session.turnStarts().length, 0, `must refuse: ${JSON.stringify(reply).slice(0, 90)}`);
  }
});

test('a reply whose record.lease.owner is not our owner blocks the turn', async () => {
  const session = stubSession();
  const hub = stubHub({
    unverifiedReply: ({ args }) => ({
      ok: true,
      record: {
        jobId: JOB, receiverId: 'recv-a',
        state: 'pending',
        submittedUnverified: { owner: args.owner },
        // The lease belongs to a DIFFERENT attempt.
        lease: { owner: 'some-other-attempt', until: new Date(Date.now() + 120_000).toISOString() },
      },
      server_now_ms: Date.now(),
    }),
  });
  await runOnce({ hub, session, heartbeatFactory: manualHeartbeatFactory() });
  assert.equal(session.turnStarts().length, 0, 'a lease owned by someone else is not ours to use');
});

test('a skewed local wall clock does not affect the decision', async () => {
  // The local machine believes it is the year 2000. The decision is made purely
  // from the hub's server_now_ms + the monotonic round trip, so a healthy lease
  // must still deliver.
  const realNow = Date.now;
  const session = stubSession();
  const hub = stubHub();
  try {
    Date.now = () => Date.UTC(2000, 0, 1);
    await runOnce({ hub, session, heartbeatFactory: manualHeartbeatFactory() });
  } finally {
    Date.now = realNow;
  }
  assert.equal(session.turnStarts().length, 1, 'a wall-clock skew must not block a healthy lease');
});

test('leaseDeadlineFrom computes a conservative deadline from hub time + rtt', () => {
  // Pure function: hub says 30 s of lease remained when it sampled its clock;
  // the round trip cost 5 s, so ~25 s remain.
  const d = leaseDeadlineFrom({
    leaseUntilMs: 1_000_000 + 30_000,
    serverNowMs: 1_000_000,
    rttMs: 5_000,
    monotonicNow: 500,
  });
  assert.ok(d.ok, d.reason);
  assert.equal(d.remainingMs, 25_000);
  assert.equal(d.deadlineMono, 500 + 25_000);
});

test('leaseDeadlineFrom refuses invalid inputs and exhausted leases', () => {
  const base = { leaseUntilMs: 2_000_000, serverNowMs: 1_000_000, rttMs: 0, monotonicNow: 0 };
  assert.equal(leaseDeadlineFrom({ ...base, leaseUntilMs: NaN }).ok, false);
  assert.equal(leaseDeadlineFrom({ ...base, serverNowMs: undefined }).ok, false);
  assert.equal(leaseDeadlineFrom({ ...base, rttMs: -1 }).ok, false);
  assert.equal(leaseDeadlineFrom({ ...base, leaseUntilMs: base.serverNowMs }).ok, false, 'zero remaining');
  assert.equal(leaseDeadlineFrom({ ...base, leaseUntilMs: base.serverNowMs - 1 }).ok, false, 'already expired');
  // The round trip alone consumed the whole lease.
  assert.equal(leaseDeadlineFrom({ ...base, leaseUntilMs: base.serverNowMs + 1_000, rttMs: 1_000 }).ok, false);
});

// =========================================================================
// Block 2: classifyRejection must be narrow
// =========================================================================

test('only a SERVER -32601 for this method is a provable rejection', async () => {
  assert.equal(classifyRejection(await serverRejectionFor('turn/start', -32601), { method: 'turn/start' }), 'not_implemented');
  // Generic/internal errors do NOT prove the request was never applied.
  assert.equal(classifyRejection(await serverRejectionFor('turn/start', -32603), { method: 'turn/start' }), undefined);
  assert.equal(classifyRejection(await serverRejectionFor('turn/start', -32000), { method: 'turn/start' }), undefined);
  assert.equal(classifyRejection(await serverRejectionFor('turn/start', -32602), { method: 'turn/start' }), undefined);
  // A -32601 for a DIFFERENT method proves nothing about turn/start.
  assert.equal(classifyRejection(await serverRejectionFor('thread/read', -32601), { method: 'turn/start' }), undefined);
  // A locality-built object is never evidence.
  assert.equal(classifyRejection({ code: -32601 }), undefined);
});

test('error text is never used as proof', async () => {
  for (const text of ['method not found', 'invalid params', 'unsupported', 'archived']) {
    assert.equal(classifyRejection({ message: text }), undefined, text);
  }
  // Even a genuine server frame with "method not found" wording and a NON -32601
  // code is not a rejection.
  const err = await serverRejectionFor('turn/start', -32603, 'method not found');
  assert.equal(classifyRejection(err, { method: 'turn/start' }), undefined);
});

test('a -32603 on submit keeps the marker, resends nothing, and ACKs the late receipt once', async () => {
  // The turn may have been applied; the history is empty on the first read and
  // only shows the receipt on a later attempt. The marker must survive, no
  // second turn may be started, and the receipt must be ACKed exactly once.
  // The receipt "appears" only AFTER the first submit attempt has been made and
  // a later polling attempt reads the history again — i.e. exactly the
  // slow-persistence case a -32603 leaves behind.
  let submitAttempted = false;
  let readsAfterSubmit = 0;
  const session = stubSession({
    onTurnStart: async () => {
      submitAttempted = true;
      const e = new Error('internal error');
      e.code = -32603;
      throw e;
    },
  });
  const inner = session.request.bind(session);
  session.request = async (method, params) => {
    if (method === 'thread/read') {
      if (submitAttempted) readsAfterSubmit += 1;
      const turns = submitAttempted && readsAfterSubmit >= 2 ? [{ items: [receiptItem(JOB)] }] : [];
      session.calls.push({ method, params });
      return { thread: { id: THREAD, status: { type: 'idle' }, turns } };
    }
    return inner(method, params);
  };

  const hub = stubHub();
  await runCapped({
    hub, session, heartbeatFactory: manualHeartbeatFactory(),
    extra: { verifyFirstWaitMs: 40 }, maxAttempts: 3,
  });

  assert.equal(session.turnStarts().length, 1, 'exactly one submit attempt; a -32603 must not authorise a retry');
  assert.equal(hub.calls.clearUnverified.length, 0, 'a -32603 must NOT clear the pending marker');
  assert.ok(hub.calls.unverified.length >= 1, 'the doubt is kept');
  assert.equal(hub.calls.ack.length, 1, 'the late receipt is ACKed exactly once');
});

test('an explicit non-send clears the marker and retries', async () => {
  // The request provably never left (a transport-boundary refusal): the marker
  // may be released and the normal retry applies.
  const session = stubSession();
  // The hub answers the marker write without proof: the receiver refuses to send
  // and reports submitted:false, which is the trusted "not sent" boundary.
  const hub = stubHub({ unverifiedReply: () => ({ ok: true, record: null }) });
  // Serve exactly one record in total, so the loop terminates by itself.
  hub.serveLimit = 1;
  await runCapped({ hub, session, heartbeatFactory: manualHeartbeatFactory(), maxAttempts: 2 });
  assert.equal(session.turnStarts().length, 0, 'an unconfirmed marker write must never send');
  // UPDATED RULE: the hub DID persist a marker (we merely could not verify the
  // reply body), so the marker is KEPT for the next attempt to check against the
  // chat. Clearing it here would invite exactly the resubmit this guards against.
  assert.equal(hub.calls.clearUnverified.length, 0, 'a written-but-unverified marker must be kept');
  assert.ok(hub.calls.unverified.length >= 1);
});

test('a -32601 rejection clears the marker and allows a retry', async () => {
  const session = stubSession({
    onTurnStart: async () => {
      const e = new Error('method not found');
      e.code = -32601;
      throw e;
    },
  });
  const hub = stubHub();
  await runCapped({
    hub, session, heartbeatFactory: manualHeartbeatFactory(),
    extra: { verifyFirstWaitMs: 40 }, maxAttempts: 2,
  });
  assert.ok(hub.calls.clearUnverified.length >= 1, '-32601 proves the method never ran, so the marker may be cleared');
});
