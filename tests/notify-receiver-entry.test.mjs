// Regression tests that drive the REAL runReceiver entry point.
//
// The main session reproduced a concrete failure sequence on the shipped code:
//
//     stop -> idle -> renew -> turn/start -> ack
//
// i.e. a receiver that was told to stop still renewed its lease, still submitted
// the turn, and still acknowledged it. Testing the heartbeat helper in isolation
// could not catch that, because the bug was in how runReceiver WIRED it (no
// `renew` passed, `start()` never called, and a separate un-serialized renew
// just before the submit). So these tests go through runReceiver itself and
// assert on what the hub and the chat actually saw.
//
// The clock is controllable: the heartbeat is replaced by a factory whose timer
// the test fires by hand, so a "chat busy across many renewal periods" scenario
// runs in milliseconds and is deterministic.

import test from 'node:test';
import assert from 'node:assert/strict';
import { runReceiver } from '../src/notify/receiver.mjs';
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
const RECEIPT_ITEM = 'functionCallOutput';
const TOOL_NAME = 'dsh_worker_notify';

const item = (jobId, { unverified = null } = {}) => ({
  record: { jobId, codexThreadId: THREAD, status: 'done' },
  text: `receipt [[dsh-notify:${jobId}]]`,
  unverified,
});

/** A manual clock for the heartbeat: the test decides when a tick happens. */
function manualHeartbeatFactory() {
  const created = [];
  const factory = ({ renew, owner, jobIds, intervalMs, log, onLost }) => {
    const state = { lostLease: false, stopped: false, renews: 0, ticks: 0 };
    let inFlight = null;
    const runOnce = () => {
      if (state.stopped) return Promise.resolve({ ok: false, reason: 'stopped' });
      if (inFlight) return inFlight; // the serialization under test
      inFlight = (async () => {
        try {
          const reply = await renew({ owner, jobIds });
          state.renews += 1;
          const renewed = Array.isArray(reply?.renewed) ? reply.renewed : [];
          const lost = Array.isArray(reply?.lost) ? reply.lost : jobIds.filter((id) => !renewed.includes(id));
          if (lost.length > 0) { state.lostLease = true; onLost?.(lost); return { ok: false, reason: 'lost' }; }
          return { ok: true };
        } catch (err) {
          state.lostLease = true;
          onLost?.(jobIds);
          return { ok: false, reason: 'error', error: err };
        } finally {
          inFlight = null;
        }
      })();
      return inFlight;
    };
    const hb = {
      state, intervalMs,
      start() { state.started = true; },
      renewNow: runOnce,
      /** Test-only: fire one scheduled tick. */
      async tick() { state.ticks += 1; return runOnce(); },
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
 * A hub stub that records the exact call order, so a test can assert on
 * sequences like "no turn/start after ack" or "renew ran before turn/start".
 */
function stubHub(items, options = {}) {
  const order = [];
  const calls = { claim: 0, ack: [], fail: [], renew: [], unverified: [], owners: [], clearUnverified: [] };
  let served = 0;
  return {
    order, calls,
    async claim({ owner, limit }) {
      calls.claim += 1;
      calls.owners.push(owner);
      order.push('claim');
      const batch = options.repeat ? items : (served < 1 ? items : []);
      served += 1;
      return { notifications: batch.slice(0, limit ?? 1) };
    },
    async renew({ owner, jobIds }) {
      calls.renew.push({ owner, jobIds });
      order.push('renew');
      if (options.onRenew) return options.onRenew({ owner, jobIds });
      return { renewed: jobIds, lost: [] };
    },
    async ack(args) {
      calls.ack.push(args);
      order.push('ack');
      if (options.onAck) return options.onAck(args);
      return { ok: true };
    },
    async fail(args) {
      calls.fail.push(args);
      order.push('fail');
      if (options.onFail) return options.onFail(args);
      return { ok: true };
    },
    async unverified(args) {
      calls.unverified.push(args);
      order.push('unverified');
      if (options.onUnverified) return options.onUnverified(args);
      // Model the REAL hub contract: a 200 must prove the marker landed for
      // this job, this receiver and this owner, or the receiver refuses to send.
      // The real hub returns the persisted record (with its lease) AND the hub
      // clock sampled after the write; the receiver derives its deadline from
      // those two, so a reply without them is correctly refused.
      const until = new Date(Date.now() + 180_000).toISOString();
      return {
        ok: true,
        record: {
          jobId: args.jobId,
          receiverId: binding.receiverId,
          state: 'pending',
          submittedUnverified: { owner: args.owner, at: new Date().toISOString(), detail: 'test' },
          lease: { owner: args.owner, until },
        },
        server_now_ms: Date.now(),
      };
    },
    async clearUnverified(args) {
      calls.clearUnverified.push(args);
      order.push('clearUnverified');
      return { ok: true };
    },
  };
}

/**
 * A session stub. `busyReads` makes the first N reads report an active turn,
 * which is how the "chat busy across several renewal periods" case is built.
 */
function stubSession({ busyReads = 0, onTurnStart, receiptAlreadyPresent = false } = {}) {
  const state = {
    id: THREAD,
    status: { type: 'idle' },
    turns: receiptAlreadyPresent
      ? [{ items: [{ id: 'seed', type: RECEIPT_ITEM, name: TOOL_NAME, output: '[[dsh-notify:hub-1]]' }] }]
      : [],
  };
  let reads = 0;
  const session = {
    calls: [],
    closed: false,
    async initialize() { return {}; },
    async request(method, params) {
      this.calls.push({ method });
      if (method === 'thread/read') {
        reads += 1;
        const busy = reads <= busyReads;
        return {
          thread: {
            id: THREAD,
            status: busy ? { type: 'active', activeFlags: ['turn'] } : { type: 'idle' },
            turns: JSON.parse(JSON.stringify(state.turns)),
          },
        };
      }
      if (method === 'thread/list') {
        const ids = params?.archived === true ? [] : [THREAD];
        return { data: ids.map((id) => ({ id })), nextCursor: null };
      }
      if (method === 'thread/resume') return { thread: state };
      if (method === 'turn/start') {
        if (onTurnStart) return onTurnStart(params);
        state.turns.push({
          items: [{ id: 'i-1', type: RECEIPT_ITEM, name: TOOL_NAME, output: params.toolOutput.output }],
        });
        return { turn: { id: 't-1' } };
      }
      return {};
    },
    notify() {},
    close() { this.closed = true; },
    onNotification: () => () => {},
  };
  return session;
}

const binding = { receiverId: 'recv-a', hubUrl: 'http://127.0.0.1:17446' };

/** Run the real receiver until `stopAfter` attempts are done, then abort. */
async function runTicks({
  hub, session, heartbeatFactory, stopAfter = 1,
  onAttemptDone, busyWaitMs = 5_000, renewEveryMs = 30_000, extra = {},
}) {
  const controller = new AbortController();
  let done = 0;
  await runReceiver({
    binding,
    hubToken: 'h',
    receiverToken: 't',
    codexCommand: 'codex',
    pollMs: 1,
    renewEveryMs,
    busyWaitMs,
    busyPollMs: 1,
    log: () => {},
    connect: async () => session,
    signal: controller.signal,
    hubClient: hub,
    heartbeatFactory,
    onAttemptDone: async (info) => {
      done += 1;
      await onAttemptDone?.(info);
      if (done >= stopAfter) controller.abort();
    },
    ...extra,
  });
  return { done, controller };
}

// ---------- 1. the wiring itself -----------------------------------------

test('runReceiver actually passes renew and starts the heartbeat', async () => {
  // The shipped bug: no `renew` was passed and `start()` was never called, so a
  // long wait renewed only once, just before the submit.
  const hub = stubHub([item('hub-1')]);
  const hbFactory = manualHeartbeatFactory();
  const session = stubSession();
  await runTicks({ hub, session, heartbeatFactory: hbFactory });

  assert.equal(hbFactory.created.length, 1, 'one heartbeat per attempt');
  const hb = hbFactory.created[0];
  assert.equal(hb.state.started, true, 'the heartbeat must be STARTED, not merely constructed');
  assert.equal(hb.intervalMs, 30_000, 'renew cadence is 30 s');
  assert.ok(hub.calls.renew.length >= 1, 'the heartbeat must renew through the hub');
  assert.equal(hub.calls.ack.length, 1);
});

test('a busy chat waits across several renewal periods and is only submitted once', async () => {
  // The chat is busy for many reads; the test fires a heartbeat tick between
  // them. The attempt must keep the lease alive throughout and submit exactly
  // once at the end.
  const hub = stubHub([item('hub-1')]);
  const hbFactory = manualHeartbeatFactory();
  const session = stubSession({ busyReads: 6 });
  let ticks = 0;
  const origRequest = session.request.bind(session);
  session.request = async (method, params) => {
    if (method === 'thread/read' && ticks < 5) {
      // Simulate the wall clock advancing while the delivery waits.
      ticks += 1;
      await hbFactory.created[0]?.tick();
    }
    return origRequest(method, params);
  };
  await runTicks({ hub, session, heartbeatFactory: hbFactory, busyWaitMs: 60_000 });

  assert.ok(hub.calls.renew.length >= 3, `expected several renewals while busy, got ${hub.calls.renew.length}`);
  const starts = session.calls.filter((c) => c.method === 'turn/start');
  assert.equal(starts.length, 1, 'exactly one turn after the chat settles');
  assert.equal(hub.calls.ack.length, 1);
  assert.equal(hub.calls.fail.length, 0);
});

test('the timer and the pre-turn check never renew concurrently', async () => {
  // A slow renew must be JOINED, not duplicated: two in-flight renewals can
  // answer out of order and a stale "lost" reply would kill a live attempt.
  let active = 0;
  let maxActive = 0;
  const order = [];
  const hub = stubHub([item('hub-1')], {
    onRenew: async ({ jobIds }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push('renew-start');
      await new Promise((r) => setTimeout(r, 25));
      active -= 1;
      order.push('renew-end');
      return { renewed: jobIds, lost: [] };
    },
  });
  const hbFactory = manualHeartbeatFactory();
  const session = stubSession();
  const origRequest = session.request.bind(session);
  session.request = async (method, params) => {
    // Fire a timer tick that overlaps the imminent pre-turn renewal.
    if (method === 'thread/read') await hbFactory.created[0]?.tick();
    return origRequest(method, params);
  };
  await runTicks({ hub, session, heartbeatFactory: hbFactory });
  assert.equal(maxActive, 1, 'renewals must be serialized, never overlapping');
  assert.equal(hub.calls.ack.length, 1, 'the attempt still completed normally');
});

// ---------- 2. stopping ------------------------------------------------

test('a stop during the wait produces ZERO turn/start and no hub mutation', async () => {
  // The reproduced sequence was stop -> idle -> renew -> turn/start -> ack.
  // A stopped receiver must not reach the submit at all.
  const hub = stubHub([item('hub-1')]);
  const hbFactory = manualHeartbeatFactory();
  const session = stubSession({ busyReads: 4 });
  const controller = new AbortController();
  let aborted = false;
  const origRequest = session.request.bind(session);
  session.request = async (method, params) => {
    // Abort while the delivery is parked waiting for the chat to go idle.
    if (method === 'thread/read' && !aborted) {
      aborted = true;
      controller.abort();
    }
    return origRequest(method, params);
  };
  await runReceiver({
    binding, hubToken: 'h', receiverToken: 't', codexCommand: 'codex',
    pollMs: 1, renewEveryMs: 30_000, busyWaitMs: 60_000, busyPollMs: 1,
    log: () => {}, connect: async () => session, signal: controller.signal,
    hubClient: hub, heartbeatFactory: hbFactory,
  });
  assert.equal(session.calls.filter((c) => c.method === 'turn/start').length, 0,
    'a stopped receiver must never start a turn');
  assert.equal(hub.calls.ack.length, 0, 'and must never acknowledge');
  assert.equal(hub.calls.fail.length, 0, 'and must never report a failure');
});

test('a stop during the final lease check still blocks the turn', async () => {
  // The window is between "the lease was confirmed" and "the turn goes out".
  // Aborting during the confirmation must leave zero turn/start.
  const hub = stubHub([item('hub-1')]);
  const hbFactory = manualHeartbeatFactory();
  const session = stubSession();
  const controller = new AbortController();
  const factory = (args) => {
    const hb = hbFactory(args);
    // Make the pre-turn renewal abort the receiver while it is in flight.
    const realRenewNow = hb.renewNow;
    hb.renewNow = async () => {
      controller.abort();
      return realRenewNow();
    };
    return hb;
  };
  factory.created = hbFactory.created;
  await runReceiver({
    binding, hubToken: 'h', receiverToken: 't', codexCommand: 'codex',
    pollMs: 1, renewEveryMs: 30_000, busyWaitMs: 5_000, busyPollMs: 1,
    log: () => {}, connect: async () => session, signal: controller.signal,
    hubClient: hub, heartbeatFactory: factory,
  });
  assert.equal(session.calls.filter((c) => c.method === 'turn/start').length, 0,
    'a stop during the final check must not let the turn through');
});

// ---------- 3. the pending-submit marker ------------------------------

test('a turn/start is preceded by a durable unverified marker', async () => {
  // The marker must exist BEFORE the request, otherwise a hard kill between the
  // request and the outcome leaves an undetectable possibly-sent receipt.
  const hub = stubHub([item('hub-1')]);
  const hbFactory = manualHeartbeatFactory();
  const session = stubSession();
  await runTicks({ hub, session, heartbeatFactory: hbFactory });

  const unverifiedAt = hub.order.indexOf('unverified');
  assert.ok(unverifiedAt !== -1, 'the pending submit must be recorded');
  assert.ok(unverifiedAt < hub.order.indexOf('ack'), 'and it must be recorded before the ACK');
  assert.equal(hub.calls.ack.length, 1);
});

test('no turn/start happens when the pending marker cannot be written', async () => {
  const hub = stubHub([item('hub-1')], {
    onUnverified: () => { throw new Error('hub refused the marker'); },
  });
  const hbFactory = manualHeartbeatFactory();
  const session = stubSession();
  await runTicks({ hub, session, heartbeatFactory: hbFactory });
  assert.equal(session.calls.filter((c) => c.method === 'turn/start').length, 0,
    'an unrecorded submit must never be sent');
  assert.equal(hub.calls.ack.length, 0);
});

test('a rejected request clears the marker and retries later', async () => {
  // An explicit rejection proves nothing was accepted, so the doubt is released
  // and the normal retry delay applies.
  const hub = stubHub([item('hub-1')], {
    onRenew: ({ jobIds }) => ({ renewed: jobIds, lost: [] }),
  });
  const hbFactory = manualHeartbeatFactory();
  // A REAL server -32601 frame, produced through AppServerSession, is the only
  // thing that may release the marker (see classifyRejection).
  const realRejection = await serverRejectionFor('turn/start', -32601);
  const session = stubSession({ onTurnStart: async () => { throw realRejection; } });
  await runTicks({ hub, session, heartbeatFactory: hbFactory });
  assert.equal(hub.calls.ack.length, 0);
  assert.ok(hub.calls.clearUnverified.length >= 1, 'a provable non-submit releases the marker');
  assert.equal(hub.calls.fail.length, 1);
});

// ---------- 4. restart after an ambiguous submit ----------------------

test('a restart after an accepted-but-unreported submit only ACKs the existing receipt', async () => {
  // The turn landed, the process died before the ACK. On restart the record is
  // flagged unverified and the receipt is already in the chat, so the receiver
  // must confirm it and acknowledge — never submit a second time.
  const hub = stubHub([item('hub-1', { unverified: { at: '2026-01-01T00:00:00Z' } })]);
  const hbFactory = manualHeartbeatFactory();
  const session = stubSession({ receiptAlreadyPresent: true });
  const starts = [];
  const origRequest = session.request.bind(session);
  session.request = async (method, params) => {
    if (method === 'turn/start') starts.push(params);
    return origRequest(method, params);
  };
  await runTicks({ hub, session, heartbeatFactory: hbFactory });
  assert.equal(starts.length, 0, 'the existing receipt must be confirmed, not resubmitted');
  assert.equal(hub.calls.ack.length, 1);
  assert.equal(hub.calls.ack[0].receipt.marker_found, true);
});

test('an ambiguous outcome with no evidence is never blindly resubmitted', async () => {
  // The chat stays active, so "did the earlier submit land?" cannot be answered.
  // The marker must be carried, and no new turn may be started.
  const hub = stubHub([item('hub-1', { unverified: { at: '2026-01-01T00:00:00Z' } })]);
  const hbFactory = manualHeartbeatFactory();
  const session = stubSession();
  // Permanently busy: the settle wait can never resolve the doubt.
  session.request = async (method, params) => {
    if (method === 'thread/list') {
      return { data: (params?.archived === true ? [] : [THREAD]).map((id) => ({ id })), nextCursor: null };
    }
    return { thread: { id: THREAD, status: { type: 'active', activeFlags: ['turn'] }, turns: [] } };
  };
  const starts = [];
  const orig = session.request;
  session.request = async (m, p) => { if (m === 'turn/start') starts.push(p); return orig(m, p); };
  await runTicks({ hub, session, heartbeatFactory: hbFactory, extra: { verifyFirstWaitMs: 30 } });
  assert.equal(starts.length, 0, 'no resubmit without evidence');
  assert.equal(hub.calls.ack.length, 0);
  assert.ok(hub.calls.unverified.length >= 1, 'the doubt is re-recorded, not dropped');
});

test('a single idle read without the marker is NOT proof the submit failed', async () => {
  // The previous submit may still be in flight. Only a settled chat with no
  // receipt (checked by the settle helper) may release the doubt, and here the
  // chat is still active on the first read.
  const hub = stubHub([item('hub-1', { unverified: { at: '2026-01-01T00:00:00Z' } })]);
  const hbFactory = manualHeartbeatFactory();
  const session = stubSession();
  let reads = 0;
  session.request = async (method, params) => {
    if (method === 'thread/list') {
      return { data: (params?.archived === true ? [] : [THREAD]).map((id) => ({ id })), nextCursor: null };
    }
    reads += 1;
    // First read: idle but empty (NOT proof). Then permanently active.
    if (reads === 1) return { thread: { id: THREAD, status: { type: 'idle' }, turns: [] } };
    return { thread: { id: THREAD, status: { type: 'active', activeFlags: ['turn'] }, turns: [] } };
  };
  const starts = [];
  const orig = session.request;
  session.request = async (m, p) => { if (m === 'turn/start') starts.push(p); return orig(m, p); };
  await runTicks({ hub, session, heartbeatFactory: hbFactory, extra: { verifyFirstWaitMs: 30 } });
  assert.equal(starts.length, 0, 'one idle empty read must not authorise a resubmit');
});

test('a lost lease during the wait abandons without hub mutation', async () => {
  const hub = stubHub([item('hub-1')], {
    onRenew: ({ jobIds }) => ({ renewed: [], lost: jobIds }),
  });
  const hbFactory = manualHeartbeatFactory();
  const session = stubSession({ busyReads: 4 });
  const origRequest = session.request.bind(session);
  session.request = async (method, params) => {
    if (method === 'thread/read') await hbFactory.created[0]?.tick();
    return origRequest(method, params);
  };
  await runTicks({ hub, session, heartbeatFactory: hbFactory, busyWaitMs: 60_000 });
  assert.equal(session.calls.filter((c) => c.method === 'turn/start').length, 0);
  assert.equal(hub.calls.ack.length, 0);
  assert.equal(hub.calls.fail.length, 0, 'a stale holder must not report anything');
});
