// The receiver daemon's loop, under the LEASE-FENCED contract.
//
// Every failure mode here must leave the receipt PENDING at the hub. The daemon
// is allowed to fail loudly; it is not allowed to lose mail — and once it has
// lost its lease it is not allowed to speak for the record at all.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  runReceiver, createLeaseHeartbeat, LEASE_SECONDS, RENEW_EVERY_MS, DEFAULT_RETRY_DELAY_SECONDS,
} from '../src/notify/receiver.mjs';

const THREAD = '11111111-1111-1111-1111-111111111111';
// Codex 0.170.0's ThreadItem discriminator for a delivered receipt.
const RECEIPT_ITEM = 'functionCallOutput';

/**
 * A hub stub that hands out `items` once, then reports an empty queue.
 * `repeat: true` re-serves the same batch instead, which is how the "ACK got
 * lost, so the receiver asks again" case is reproduced.
 *
 * `renew` is part of the contract now: the receiver re-confirms its lease right
 * before submitting, so a stub without it would look like a lost lease.
 */
function stubHub(items, {
  onAck, onFail, onRenew, claimError = null, repeat = false, lostOnRenew = false,
} = {}) {
  const calls = { claim: 0, ack: [], fail: [], renew: [], owners: [] };
  return {
    calls,
    async claim({ owner, limit }) {
      calls.claim += 1;
      calls.owners.push(owner);
      if (claimError) throw new Error(claimError);
      if (!repeat && calls.claim > 1) return { notifications: [] };
      // The hub caps a claim at one record; honour that in the stub too.
      return { notifications: items.slice(0, limit ?? 1) };
    },
    async renew({ owner, jobIds }) {
      calls.renew.push({ owner, jobIds });
      if (onRenew) return onRenew({ owner, jobIds });
      if (lostOnRenew) return { renewed: [], lost: jobIds };
      return { renewed: jobIds, lost: [] };
    },
    async ack(args) { calls.ack.push(args); return onAck ? onAck(args) : { ok: true }; },
    async fail(args) { calls.fail.push(args); return onFail ? onFail(args) : { ok: true }; },
    async unverified(args) {
      calls.unverified = args;
      // The real hub echoes the record it marked; the receiver verifies it.
      const until = new Date(Date.now() + 180_000).toISOString();
      return {
        ok: true,
        record: {
          jobId: args.jobId,
          receiverId: 'recv-a',
          state: 'pending',
          submittedUnverified: { owner: args.owner, at: new Date().toISOString() },
          lease: { owner: args.owner, until },
        },
        server_now_ms: Date.now(),
      };
    },
  };
}

/** A session stub answering both listings and committing the receipt item. */
function stubSession({ onTurnStart, archived = [] } = {}) {
  const state = { id: THREAD, status: { type: 'idle' }, turns: [] };
  return {
    calls: [],
    closed: false,
    initialized: 0,
    async initialize() { this.initialized += 1; return {}; },
    async request(method, params) {
      this.calls.push({ method });
      if (method === 'thread/read') return { thread: JSON.parse(JSON.stringify(state)) };
      if (method === 'thread/list') {
        const ids = params?.archived === true ? archived : (archived.includes(THREAD) ? [] : [THREAD]);
        return { data: ids.map((id) => ({ id })), nextCursor: null };
      }
      if (method === 'thread/resume') return { thread: state };
      if (method === 'turn/start') {
        if (onTurnStart) return onTurnStart(params);
        state.turns.push({
          items: [{ id: 'i-1', type: RECEIPT_ITEM, name: 'dsh_worker_notify', output: params.toolOutput.output }],
        });
        return { turn: { id: 't-1' } };
      }
      return {};
    },
    notify() {},
    close() { this.closed = true; },
    onNotification: () => () => {},
  };
}

const item = (jobId = 'hub-1') => ({
  record: { jobId, codexThreadId: THREAD, status: 'done' },
  text: `receipt [[dsh-notify:${jobId}]]`,
  unverified: null,
});

const binding = { receiverId: 'recv-a', hubUrl: 'http://127.0.0.1:17446' };

async function runBriefly(options) {
  const { stopAfter = 1, ...rest } = options;
  const controller = new AbortController();
  let loops = 0;
  const hub = options.hub;
  const wrapped = {
    ...hub,
    async claim(args) {
      loops += 1;
      try {
        return await hub.claim(args);
      } finally {
        // Abort only when the claim AFTER the ones we care about arrives, so the
        // deliveries we are asserting on have actually been processed. A short
        // grace delay lets the in-flight delivery finish its ACK/fail first.
        if (loops >= stopAfter + 1) setTimeout(() => controller.abort(), 60);
      }
    },
  };
  await runReceiver({
    binding,
    hubToken: 'hub-token',
    receiverToken: 'receiver-token',
    codexCommand: 'codex',
    pollMs: 5,
    renewEveryMs: 10,
    log: () => {},
    connect: rest.connect ?? (async () => stubSession()),
    signal: controller.signal,
    ...rest,
    hubClient: wrapped,
  });
}

// ---------- the documented lease constants --------------------------------

test('the lease constants match the agreed contract', () => {
  // These are the numbers an operator plans around, so they are pinned here
  // rather than only living in a comment.
  assert.equal(LEASE_SECONDS, 180, 'a claim holds the record for 180 s');
  assert.equal(RENEW_EVERY_MS, 30_000, 'the heartbeat renews every 30 s');
  assert.equal(DEFAULT_RETRY_DELAY_SECONDS, 30, 'a failed attempt waits 30 s');
  // Five renewals may be lost before the lease lapses.
  assert.ok(LEASE_SECONDS * 1000 >= RENEW_EVERY_MS * 5, 'the renew cadence must leave a wide margin');
  assert.ok(RENEW_EVERY_MS < LEASE_SECONDS * 1000, 'renewal must happen well before expiry');
});

// ---------- the happy path -----------------------------------------------

test('a delivered receipt is acknowledged with proof, under one claim owner', async () => {
  const hub = stubHub([item('hub-1')]);
  await runBriefly({ hub });
  assert.equal(hub.calls.ack.length, 1);
  assert.equal(hub.calls.ack[0].jobId, 'hub-1');
  assert.equal(hub.calls.ack[0].receipt.marker_found, true);
  assert.match(hub.calls.ack[0].receipt.via, /app-server proxy/);
  // The ACK must come from the same owner that claimed the record.
  assert.equal(hub.calls.ack[0].owner, hub.calls.owners[0]);
  assert.equal(hub.calls.fail.length, 0);
});

test('each claim uses a fresh, unique owner token', async () => {
  const hub = stubHub([item('hub-1')]);
  await runBriefly({ hub, stopAfter: 3 });
  assert.ok(hub.calls.owners.length >= 2, 'the loop must claim more than once');
  assert.equal(new Set(hub.calls.owners).size, hub.calls.owners.length, 'owners must never repeat');
  for (const owner of hub.calls.owners) {
    assert.match(owner, /^attempt-[0-9a-f-]{36}$/);
  }
});

test('one claim takes exactly one receipt', async () => {
  const hub = stubHub([item('hub-1'), item('hub-2'), item('hub-3')]);
  await runBriefly({ hub });
  // limit:1 is what the receiver asks for, so only the first record is handled.
  assert.equal(hub.calls.ack.length, 1);
  assert.equal(hub.calls.ack[0].jobId, 'hub-1');
});

// ---------- failures keep the receipt queued ------------------------------

test('an offline app-server keeps the receipt pending and never acks', async () => {
  const hub = stubHub([item('hub-2')]);
  const connect = async () => { throw new Error('spawn codex ENOENT'); };
  await runBriefly({ hub, connect });
  assert.equal(hub.calls.ack.length, 0, 'nothing may be acknowledged without a delivered receipt');
  assert.equal(hub.calls.fail.length, 1);
  assert.match(hub.calls.fail[0].error, /app_server_offline/);
});

test('a hub that cannot be reached is retried, not treated as an empty queue', async () => {
  const hub = stubHub([], { claimError: 'ECONNREFUSED 127.0.0.1:17446' });
  await runBriefly({ hub });
  assert.equal(hub.calls.ack.length, 0);
  assert.equal(hub.calls.fail.length, 0);
});

test('a busy chat is reported as a retryable failure with a delay', async () => {
  const hub = stubHub([item('hub-3')]);
  const session = stubSession();
  session.request = async (method, params) => {
    if (method === 'thread/list') {
      return { data: (params?.archived === true ? [] : [THREAD]).map((id) => ({ id })), nextCursor: null };
    }
    return { thread: { id: THREAD, status: { type: 'active', activeFlags: ['turn'] }, turns: [] } };
  };
  await runBriefly({ hub, connect: async () => session, pollMs: 5, busyWaitMs: 60 });
  assert.equal(hub.calls.ack.length, 0);
  assert.equal(hub.calls.fail.length, 1);
  assert.match(hub.calls.fail[0].error, /thread_busy/);
  assert.equal(hub.calls.fail[0].retryAfterSeconds, 30, 'a busy chat is retried after 30 s');
});

// ---------- the lease is the safety fence --------------------------------

test('a lost lease stops the turn from being started and silences the hub', async () => {
  // The hub renews nothing: the receiver must abandon WITHOUT writing and
  // WITHOUT reporting, because the record now belongs to another attempt.
  const hub = stubHub([item('hub-lost')], { lostOnRenew: true });
  let turnStarts = 0;
  const session = stubSession({ onTurnStart: async () => { turnStarts += 1; return { turn: { id: 't' } }; } });
  await runBriefly({ hub, connect: async () => session });
  assert.equal(turnStarts, 0, 'no turn may be started after the lease is lost');
  assert.equal(hub.calls.ack.length, 0, 'a stale holder must not ACK');
  assert.equal(hub.calls.fail.length, 0, 'a stale holder must not report a failure either');
});

test('a renew that cannot reach the hub also blocks the turn', async () => {
  const hub = stubHub([item('hub-dead')], { onRenew: () => { throw new Error('hub unreachable'); } });
  let turnStarts = 0;
  const session = stubSession({ onTurnStart: async () => { turnStarts += 1; return { turn: { id: 't' } }; } });
  await runBriefly({ hub, connect: async () => session });
  assert.equal(turnStarts, 0);
  assert.equal(hub.calls.ack.length, 0);
  assert.equal(hub.calls.fail.length, 0);
});

test('the heartbeat renews before the turn, so the lease is confirmed', async () => {
  const hub = stubHub([item('hub-ok')]);
  const session = stubSession();
  await runBriefly({ hub, connect: async () => session });
  assert.ok(hub.calls.renew.length >= 1, 'the pre-turn check must confirm the lease');
  assert.equal(hub.calls.renew[0].owner, hub.calls.owners[0]);
});

// ---------- the lost-ACK / dedupe path -----------------------------------

test('a lost ACK response does not turn into a second delivery', async () => {
  // The hub accepted the ACK but the response never arrived. The next claim
  // hands the same record back; the thread already holds the marker, so no
  // second turn may start.
  const hub = stubHub([item('hub-4')], {
    repeat: true,
    onAck: () => { throw new Error('socket hang up'); },
  });
  const session = stubSession();
  const starts = [];
  const base = session.request.bind(session);
  session.request = async (method, params) => {
    if (method === 'turn/start') starts.push(params);
    return base(method, params);
  };
  await runBriefly({ hub, connect: async () => session, stopAfter: 2 });
  // The second claim re-serves the record; give the loop a moment to process it
  // before asserting, since the abort is scheduled from the claim itself.
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(hub.calls.claim >= 2, 'the receiver must ask the hub again');
  assert.equal(starts.length, 1, 'the receipt must be submitted exactly once, however often it is re-claimed');
  for (const ack of hub.calls.ack) assert.equal(ack.receipt.marker_found, true);
});

test('an unconfirmed submit is recorded durably and not resubmitted blindly', async () => {
  // The pre-turn read works, the submit throws, and the confirming read fails:
  // the outcome is genuinely unknown, so it must be persisted as such.
  const hub = stubHub([{ ...item('hub-unv'), unverified: null }]);
  const session = stubSession();
  let reads = 0;
  session.request = async (method, params) => {
    if (method === 'thread/list') {
      return { data: (params?.archived === true ? [] : [THREAD]).map((id) => ({ id })), nextCursor: null };
    }
    if (method === 'thread/read') {
      reads += 1;
      // Reads 1..2 succeed (initial + pre-turn); the post-submit read fails.
      if (reads <= 2) return { thread: { id: THREAD, status: { type: 'idle' }, turns: [] } };
      throw new Error('connection closed');
    }
    if (method === 'turn/start') throw new Error('connection closed');
    return {};
  };
  await runBriefly({ hub, connect: async () => session });
  assert.equal(hub.calls.ack.length, 0);
  assert.ok(hub.calls.unverified !== undefined, 'the doubt must be written to the hub');
  assert.match(hub.calls.unverified.detail, /could not be re-read|unconfirmed/);
});

test('a record flagged unverified whose chat is idle and empty is NOT resent', async () => {
  // CORRECTED RULE. This test used to assert "the chat settled without the
  // receipt, so the old submit provably never landed -> one retry". That
  // inference is unsound: a receipt can persist late, so idle-and-empty is not
  // evidence of non-submission. The attempt must keep the doubt and never
  // submit; the receipt is picked up later when the marker actually appears.
  const hub = stubHub([{ ...item('hub-v'), unverified: { at: '2026-01-01T00:00:00Z' } }]);
  const session = stubSession();
  const starts = [];
  const base = session.request.bind(session);
  session.request = async (method, params) => {
    if (method === 'turn/start') starts.push(params);
    return base(method, params);
  };
  await runBriefly({ hub, connect: async () => session, verifyFirstWaitMs: 40 });
  assert.equal(starts.length, 0, 'an idle empty chat must never authorise a resubmit');
  assert.equal(hub.calls.ack.length, 0);
  assert.ok(hub.calls.unverified !== undefined, 'the doubt is kept, not dropped');
});

test('an unverified record whose chat never settles is NOT resubmitted', async () => {
  const hub = stubHub([{ ...item('hub-v2'), unverified: { at: '2026-01-01T00:00:00Z' } }]);
  const session = stubSession();
  let starts = 0;
  session.request = async (method, params) => {
    if (method === 'thread/list') {
      return { data: (params?.archived === true ? [] : [THREAD]).map((id) => ({ id })), nextCursor: null };
    }
    if (method === 'thread/read') {
      // Permanently active: the doubt can never be resolved.
      return { thread: { id: THREAD, status: { type: 'active', activeFlags: ['turn'] }, turns: [] } };
    }
    if (method === 'turn/start') { starts += 1; return { turn: { id: 't' } }; }
    return {};
  };
  await runBriefly({ hub, connect: async () => session, verifyFirstWaitMs: 50 });
  assert.equal(starts, 0, 'an unresolved doubt must never produce a second receipt');
  assert.equal(hub.calls.ack.length, 0);
  assert.equal(hub.calls.fail.length, 1);
  assert.match(hub.calls.fail[0].error, /unverified/);
});

// ---------- the heartbeat primitive itself -------------------------------

test('the heartbeat is stoppable and never overlaps its own renewals', async () => {
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  const hb = createLeaseHeartbeat({
    owner: 'o',
    jobIds: ['j1'],
    intervalMs: 5,
    renew: async () => {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 30)); // slower than the interval
      active -= 1;
      return { renewed: ['j1'], lost: [] };
    },
  });
  hb.start();
  await new Promise((r) => setTimeout(r, 120));
  await hb.stop();
  assert.equal(maxActive, 1, 'a slow renew must not be started twice');
  assert.equal(hb.lostLease, false);
  const after = calls;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(calls, after, 'stop() must cancel the timer');
});

test('the heartbeat latches a lost lease and reports it once', async () => {
  let lostCalls = 0;
  const hb = createLeaseHeartbeat({
    owner: 'o',
    jobIds: ['j1', 'j2'],
    intervalMs: 5,
    renew: async () => ({ renewed: ['j1'], lost: ['j2'] }),
    onLost: () => { lostCalls += 1; },
  });
  hb.start();
  await new Promise((r) => setTimeout(r, 40));
  await hb.stop();
  assert.equal(hb.lostLease, true);
  assert.deepEqual(hb.state.lost, ['j2']);
  assert.equal(lostCalls, 1, 'the loss is reported once, not on every tick');
});

test('a heartbeat whose renewals fail treats the lease as unconfirmed', async () => {
  const hb = createLeaseHeartbeat({
    owner: 'o',
    jobIds: ['j1'],
    intervalMs: 5,
    renew: async () => { throw new Error('hub down'); },
  });
  hb.start();
  await new Promise((r) => setTimeout(r, 30));
  await hb.stop();
  assert.equal(hb.lostLease, true, 'an unrenewable lease must block writing');
});

test('the receiver refuses to start without its own token', async () => {
  await assert.rejects(
    () => runReceiver({
      binding, hubToken: 'h', receiverToken: '', codexCommand: 'codex',
      hubClient: stubHub([]), connect: async () => stubSession(),
    }),
    /receiver token/,
  );
});
