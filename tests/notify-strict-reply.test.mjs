// Regressions for the strict hub-response validation. Written against the
// PREVIOUS release, where these all passed the lease gate:
//
//   * `Number(reply.server_now_ms)` coerced null / true / "" / "123" into a
//     usable number, so a malformed reply still authorised a turn;
//   * `Math.max(0, monoNow() - rttStart)` clamped a negative RTT to zero instead
//     of rejecting an impossible clock reading;
//   * nothing checked that the reported remaining lease was plausible (positive
//     and no more than the 180 s that was requested).
//
// The decisive property is unchanged: any failure means ZERO turn/start, the
// already-written pending marker stays, and no hub mutation is performed with a
// dead lease.

import test from 'node:test';
import assert from 'node:assert/strict';
import { runReceiver } from '../src/notify/receiver.mjs';

const THREAD = '11111111-1111-1111-1111-111111111111';
const JOB = 'hub-strict-1';
const ITEM = 'functionCallOutput';
const TOOL = 'dsh_worker_notify';
const LEASE_MS = 180_000;

const receiptItem = (jobId) => ({ id: 'i-1', type: ITEM, name: TOOL, output: `r [[dsh-notify:${jobId}]]` });

function manualHeartbeatFactory() {
  const created = [];
  const factory = ({ renew, owner, jobIds, log, onLost }) => {
    const state = { lostLease: false, stopped: false };
    let inFlight = null;
    const runOnce = () => {
      if (state.stopped) return Promise.resolve({ ok: false, reason: 'stopped' });
      if (inFlight) return inFlight;
      inFlight = (async () => {
        try {
          const reply = await renew({ owner, jobIds });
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
      state,
      start() { state.started = true; },
      renewNow: runOnce,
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
 * Hub stub whose `/unverified` reply is built from the ATTEMPT's owner so the
 * job/receiver/marker/lease-owner checks all pass, leaving the server_now_ms and
 * lease-window validation as the only thing under test.
 */
function stubHub({ buildReply }) {
  const calls = { ack: [], fail: [], renew: [], unverified: [], clearUnverified: [], claim: 0 };
  let served = false;
  let acked = false;
  return {
    calls,
    async claim({ limit }) {
      calls.claim += 1;
      if (served && acked) return { notifications: [] };
      if (served) {
        return { notifications: [{ record: { jobId: JOB, codexThreadId: THREAD, status: 'done' }, text: `r [[dsh-notify:${JOB}]]`, unverified: { at: 'x' } }].slice(0, limit ?? 1) };
      }
      served = true;
      return {
        notifications: [{ record: { jobId: JOB, codexThreadId: THREAD, status: 'done' }, text: `r [[dsh-notify:${JOB}]]`, unverified: null }].slice(0, limit ?? 1),
      };
    },
    async renew({ jobIds }) { calls.renew.push(jobIds); return { renewed: jobIds, lost: [] }; },
    async ack(args) { calls.ack.push(args); acked = true; return { ok: true }; },
    async fail(args) { calls.fail.push(args); return { ok: true }; },
    async unverified(args) { calls.unverified.push(args); return buildReply(args); },
    async clearUnverified(args) { calls.clearUnverified.push(args); return { ok: true }; },
  };
}

function stubSession() {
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

/** Run the receiver for a bounded number of attempts (never hangs the suite). */
async function runBounded({ hub, session, extra = {}, maxAttempts = 2 }) {
  const controller = new AbortController();
  let attempts = 0;
  const hardStop = setTimeout(() => controller.abort(), 6_000);
  try {
    await runReceiver({
      binding, hubToken: 'h', receiverToken: 't', codexCommand: 'codex',
      pollMs: 5, renewEveryMs: 30_000, busyWaitMs: 500, busyPollMs: 5,
      log: () => {}, connect: async () => session, signal: controller.signal,
      hubClient: hub, heartbeatFactory: manualHeartbeatFactory(),
      ...extra,
      onAttemptDone: async () => { attempts += 1; if (attempts >= maxAttempts) controller.abort(); },
    });
  } finally {
    clearTimeout(hardStop);
  }
  return attempts;
}

/** A reply that is valid in every respect EXCEPT the parts a test overrides. */
function goodReply(args, overrides = {}) {
  const serverNow = Date.now();
  const base = {
    ok: true,
    record: {
      jobId: JOB,
      receiverId: 'recv-a',
      // The hub returns the persisted record; a PENDING one is the only state
      // that proves a fresh marker write (see verifyMarkerWrite).
      state: 'pending',
      submittedUnverified: { owner: args.owner },
      lease: { owner: args.owner, until: new Date(serverNow + LEASE_MS).toISOString() },
    },
    server_now_ms: serverNow,
  };
  return { ...base, ...overrides, record: { ...base.record, ...(overrides.record ?? {}) } };
}

// ---------------------------------------------------------------------------
// server_now_ms must be a real JSON number before any conversion
// ---------------------------------------------------------------------------

test('a valid reply delivers exactly once (control case)', async () => {
  const session = stubSession();
  const hub = stubHub({ buildReply: (args) => goodReply(args) });
  await runBounded({ hub, session, maxAttempts: 1 });
  assert.equal(session.turnStarts().length, 1);
  assert.equal(hub.calls.ack.length, 1);
});

test('null / boolean / empty / numeric-string server_now_ms are all refused', async () => {
  const bad = [null, undefined, true, false, '', '   ', '1234567890', {}, [], 0, NaN, Infinity, -5, 1.5];
  for (const value of bad) {
    const session = stubSession();
    const hub = stubHub({ buildReply: (args) => goodReply(args, { server_now_ms: value }) });
    await runBounded({ hub, session, maxAttempts: 1 });
    assert.equal(
      session.turnStarts().length, 0,
      `server_now_ms=${JSON.stringify(value)} must not authorise a turn`,
    );
    assert.equal(hub.calls.ack.length, 0, `ack must not happen for ${JSON.stringify(value)}`);
    // A FAIL report is allowed (the attempt legitimately failed), but the marker
    // must never be CLEARED: clearing it is what would invite a resubmit.
    assert.equal(hub.calls.clearUnverified.length, 0, 'a refused reply must not clear the marker');
  }
});

test('a server_now_ms outside the JS Date range is refused', async () => {
  const session = stubSession();
  const hub = stubHub({ buildReply: (args) => goodReply(args, { server_now_ms: 9e15 }) });
  await runBounded({ hub, session, maxAttempts: 1 });
  assert.equal(session.turnStarts().length, 0);
});

// ---------------------------------------------------------------------------
// lease.until must be a canonical UTC ISO string from the hub
// ---------------------------------------------------------------------------

test('a non-canonical or non-UTC lease.until is refused', async () => {
  const badUntil = [
    'not-a-date',
    '',                       // empty
    '2026-01-01',             // date only
    '2026-01-01T00:00:00Z ',  // trailing space
    '2026-01-01T00:00:00.000+00:00', // offset form, not toISOString output
    '2026-01-01T00:00:00.000',       // no Z
    12345,
    null,
    {},
  ];
  for (const until of badUntil) {
    const session = stubSession();
    const hub = stubHub({
      buildReply: (args) => {
        const r = goodReply(args);
        r.record.lease = { owner: args.owner, until };
        return r;
      },
    });
    await runBounded({ hub, session, maxAttempts: 1 });
    assert.equal(session.turnStarts().length, 0, `until=${JSON.stringify(until)} must not authorise a turn`);
  }
});

// ---------------------------------------------------------------------------
// the reported remaining lease must be plausible
// ---------------------------------------------------------------------------

test('a remaining lease longer than the requested window is refused', async () => {
  // The hub claims 10 minutes remain although the attempt asked for 180 s.
  const session = stubSession();
  const hub = stubHub({
    buildReply: (args) => {
      const now = Date.now();
      return goodReply(args, {
        server_now_ms: now,
        record: { lease: { owner: args.owner, until: new Date(now + 600_000).toISOString() } },
      });
    },
  });
  await runBounded({ hub, session, maxAttempts: 1 });
  assert.equal(session.turnStarts().length, 0, 'an implausibly long lease must be refused');
});

test('a remaining lease that is exactly the window is accepted', async () => {
  const session = stubSession();
  const hub = stubHub({ buildReply: (args) => goodReply(args) });
  await runBounded({ hub, session, maxAttempts: 1 });
  assert.equal(session.turnStarts().length, 1);
});

test('an already expired lease is refused', async () => {
  const session = stubSession();
  const hub = stubHub({
    buildReply: (args) => {
      const now = Date.now();
      return goodReply(args, {
        server_now_ms: now,
        record: { lease: { owner: args.owner, until: new Date(now - 1_000).toISOString() } },
      });
    },
  });
  await runBounded({ hub, session, maxAttempts: 1 });
  assert.equal(session.turnStarts().length, 0);
});

test('a lease consumed by the round trip is refused', async () => {
  // 30 s of lease remained at sample time, but the response arrives 40 s later
  // on the monotonic clock.
  let mono = 1_000_000;
  const session = stubSession();
  const hub = stubHub({
    buildReply: (args) => {
      const now = Date.now();
      return goodReply(args, {
        server_now_ms: now,
        record: { lease: { owner: args.owner, until: new Date(now + 30_000).toISOString() } },
      });
    },
  });
  // Advance the injected monotonic clock while the reply is in flight.
  const origUnverified = hub.unverified;
  hub.unverified = async (args) => {
    const r = await origUnverified(args);
    mono += 40_000; // the round trip
    return r;
  };
  await runBounded({ hub, session, maxAttempts: 1, extra: { monotonicClock: () => mono, leaseWindowMs: LEASE_MS } });
  assert.equal(session.turnStarts().length, 0, 'a lease exhausted in flight must not authorise a turn');
});

test('a negative or non-finite rtt is refused instead of clamped to zero', async () => {
  // The clock goes BACKWARDS across the request: an impossible reading must be
  // rejected, not silently clamped.
  for (const delta of [-5_000, NaN, Infinity]) {
    let mono = 1_000_000;
    const session = stubSession();
    const hub = stubHub({ buildReply: (args) => goodReply(args) });
    const origUnverified = hub.unverified;
    hub.unverified = async (args) => {
      const r = await origUnverified(args);
      mono = delta; // jump the monotonic clock to a non-advancing value
      return r;
    };
    await runBounded({ hub, session, maxAttempts: 1, extra: { monotonicClock: () => mono } });
    assert.equal(session.turnStarts().length, 0, `rtt delta ${delta} must be refused`);
  }
});

// ---------------------------------------------------------------------------
// a skewed wall clock stays irrelevant
// ---------------------------------------------------------------------------

test('a large local wall-clock skew does not block a healthy lease', async () => {
  const realNow = Date.now;
  const session = stubSession();
  const hub = stubHub({ buildReply: (args) => goodReply(args) });
  try {
    // The receiver believes it is 26 years in the past.
    Date.now = () => Date.UTC(2000, 0, 1);
    await runBounded({ hub, session, maxAttempts: 1 });
  } finally {
    Date.now = realNow;
  }
  assert.equal(session.turnStarts().length, 1, 'hub-clock arithmetic must be independent of the local wall clock');
});

test('the pending marker survives every refused reply', async () => {
  const session = stubSession();
  const hub = stubHub({ buildReply: (args) => goodReply(args, { server_now_ms: null }) });
  await runBounded({ hub, session, maxAttempts: 1 });
  assert.ok(hub.calls.unverified.length >= 1, 'the marker write itself succeeded');
  assert.equal(hub.calls.clearUnverified.length, 0, 'and must not be cleared by the refused attempt');
  assert.equal(hub.calls.ack.length, 0);
});
