// Regressions for the two blockers an independent probe reproduced on the
// PREVIOUS build. Each test is written to FAIL against that build, so it pins
// the fix rather than describing it.
//
// Blocker 1 — the submit was not ordered correctly:
//   `deliverReceipt` awaited `beforeSubmit()` and then called `turn/start`
//   directly. Nothing re-checked the stop / lost-lease / expired-lease state
//   after that await, and there was no synchronous gate at all between the last
//   check and the real submit. So a stop, a lost lease or an expired lease that
//   landed while the marker was being written was followed by a real turn.
//
// Blocker 2 — `settleUnconfirmedSubmit()` treated "idle (or notLoaded) and no
//   marker" as proof that the previous submit never happened, and then
//   resubmitted. A receipt that was simply slow to persist, or a chat that had
//   gone idle for an unrelated reason, could produce a DUPLICATE receipt.

import test from 'node:test';
import assert from 'node:assert/strict';
import { deliverReceipt, DELIVERY_OUTCOME, classifyRejection } from '../src/notify/deliver.mjs';

/**
 * Build an error that genuinely came from the RPC boundary: it is produced by a
 * real AppServerSession from a validated server error FRAME whose id matched the
 * request. This is the ONLY kind of error that may release a pending marker.
 */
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

import { NOTIFY_TOOL_NAME } from '../src/notify/protocol.mjs';

const THREAD = '11111111-1111-1111-1111-111111111111';
const ITEM = 'functionCallOutput';

const receiptItem = (jobId) => ({
  id: 'i-1', type: ITEM, name: NOTIFY_TOOL_NAME, output: `receipt [[dsh-notify:${jobId}]]`,
});

/**
 * A session stub that records the exact call order, so a test can assert that
 * `turn/start` never appears after a gate refused it.
 */
function stubSession({ turns = [], live = [THREAD], archived = [], onTurnStart } = {}) {
  const state = { id: THREAD, status: { type: 'idle' }, turns: JSON.parse(JSON.stringify(turns)) };
  return {
    calls: [],
    closed: false,
    async request(method, params) {
      this.calls.push({ method, params });
      if (method === 'thread/read') return { thread: JSON.parse(JSON.stringify(state)) };
      if (method === 'thread/list') {
        const ids = params?.archived === true ? archived : live;
        return { data: ids.map((id) => ({ id })), nextCursor: null };
      }
      if (method === 'thread/resume') return { thread: state };
      if (method === 'turn/start') {
        if (onTurnStart) return onTurnStart(params);
        state.turns.push({ items: [receiptItem('job-1')] });
        return { turn: { id: 't-1' } };
      }
      return {};
    },
    turnStarts() { return this.calls.filter((c) => c.method === 'turn/start'); },
    notify() {}, close() {}, onNotification: () => () => {},
  };
}

const record = (over = {}) => ({ jobId: 'job-1', codexThreadId: THREAD, text: 'receipt [[dsh-notify:job-1]]', ...over });

/** Common knobs so each test only states what it is about. */
const base = {
  busyWaitMs: 0, verifyTimeoutMs: 50, verifyPollMs: 10,
};

// =========================================================================
// Blocker 1: the gate between the marker and the real submit
// =========================================================================

test('a stop during the marker write produces zero turn/start', async () => {
  const session = stubSession();
  let stopping = false;
  const result = await deliverReceipt({
    session, record: record(), ...base,
    beforeSubmit: async () => {
      // The controller is asked to stop while the marker is being persisted.
      stopping = true;
      return { ok: true }; // the write itself SUCCEEDED
    },
    shouldAbort: () => stopping,
  });
  assert.equal(session.turnStarts().length, 0, 'a stop during the marker write must not be followed by a turn');
  assert.equal(result.submitted, false);
  assert.notEqual(result.outcome, DELIVERY_OUTCOME.DELIVERED);
});

test('a lost lease during the marker write produces zero turn/start', async () => {
  const session = stubSession();
  let lost = false;
  const result = await deliverReceipt({
    session, record: record(), ...base,
    beforeSubmit: async () => { lost = true; return { ok: true }; },
    shouldAbort: () => lost,
  });
  assert.equal(session.turnStarts().length, 0, 'a lost lease must not be followed by a turn');
  assert.equal(result.leaseLost, true, 'the caller must know the lease is gone so it reports nothing');
});

test('an expired lease discovered during the marker write produces zero turn/start', async () => {
  // The lease can lapse between the pre-submit gate and the submit. The gate
  // must be able to refuse for that reason too, not only for stop/loss.
  const session = stubSession();
  let expired = false;
  const result = await deliverReceipt({
    session, record: record(), ...base,
    beforeSubmit: async () => { expired = true; return { ok: true }; },
    shouldAbort: () => expired,
  });
  assert.equal(session.turnStarts().length, 0);
  assert.equal(result.submitted, false);
});

test('a marker write that fails, times out or answers ambiguously sends nothing', async () => {
  // Three shapes of "I do not know whether the marker is durable". All three
  // must keep the receipt unsubmitted.
  const cases = [
    ['throws', async () => { throw new Error('hub unreachable'); }, /could not record/],
    ['times out', async () => { const e = new Error('hub did not answer'); e.code = 'ETIMEDOUT'; throw e; }, /could not record/],
    ['ambiguous reply', async () => ({ ok: false, reason: 'response could not be verified' }), /refusing to submit/],
  ];
  for (const [label, beforeSubmit, pattern] of cases) {
    const session = stubSession();
    const result = await deliverReceipt({ session, record: record(), ...base, beforeSubmit });
    assert.equal(session.turnStarts().length, 0, `${label}: nothing may be sent`);
    assert.equal(result.submitted, false, `${label}: must report not-submitted`);
    assert.match(result.detail, pattern, label);
  }
});

test('the normal path still sends exactly one turn after the marker is written', async () => {
  const session = stubSession();
  const order = [];
  const result = await deliverReceipt({
    session, record: record(), ...base,
    beforeSubmit: async () => { order.push('marker'); return { ok: true }; },
  });
  const starts = session.turnStarts();
  assert.equal(starts.length, 1);
  assert.deepEqual(order, ['marker'], 'the marker is written before the submit');
  // And the marker call precedes the turn in the session's own ordering.
  const turnIndex = session.calls.findIndex((c) => c.method === 'turn/start');
  assert.ok(turnIndex > 0);
  assert.equal(result.outcome, DELIVERY_OUTCOME.DELIVERED);
});

test('the last check and the submit are not separated by an await', async () => {
  // Detects any async boundary between the gate and the request: the gate
  // queues a microtask that bumps `epoch`. If the implementation awaits
  // ANYTHING between checking and sending, that microtask runs first and the
  // turnStarter observes epoch === 1. With the correct ordering the submit is
  // reached in the same synchronous turn, so epoch is still 0.
  const session = stubSession();
  let epoch = 0;
  let gateCalls = 0;
  let epochAtSubmit = -1;
  const result = await deliverReceipt({
    session, record: record(), ...base,
    beforeSubmit: async () => ({ ok: true }),
    shouldAbort: () => {
      gateCalls += 1;
      // Only the final gate (after the marker) schedules the probe.
      if (gateCalls === 1) queueMicrotask(() => { epoch += 1; });
      return false;
    },
    // Sampled SYNCHRONOUSLY as the request is issued, then handed to the real
    // stub so the turn actually commits (the post-submit verification needs it).
    turnStarter: async (payload) => {
      epochAtSubmit = epoch;
      return session.request('turn/start', payload);
    },
  });
  assert.ok(gateCalls >= 1, 'the final gate must actually be consulted');
  assert.equal(epochAtSubmit, 0, 'an await was introduced between the last check and the submit');
  assert.equal(result.outcome, DELIVERY_OUTCOME.DELIVERED);
});

test('the gate is consulted AFTER the marker write, never before it', async () => {
  // Ordering matters: checking before persisting would leave a window where the
  // marker is written for a turn that will not be sent (harmless), but checking
  // only before would let a stop arrive during the write (harmful). The
  // implementation must do both, and the post-write check is the one that
  // decides.
  const session = stubSession();
  const order = [];
  await deliverReceipt({
    session, record: record(), ...base,
    beforeSubmit: async () => { order.push('marker'); return { ok: true }; },
    shouldAbort: () => { order.push('gate'); return false; },
  });
  assert.deepEqual(order, ['marker', 'gate'], 'the gate must run after the marker is on disk');
  assert.equal(session.turnStarts().length, 1);
});

// =========================================================================
// Blocker 2: an idle-and-empty chat is NOT proof the submit never happened
// =========================================================================

test('an unverified record whose chat is idle and empty is NOT resubmitted', async () => {
  // This is the duplicate-receipt bug: "the chat is idle and I see no marker"
  // used to mean "my earlier submit never landed", so it was sent again. A
  // receipt can be slow to persist; absence now is not evidence.
  const session = stubSession({ turns: [] });
  const result = await deliverReceipt({
    session, record: record(), ...base,
    verifyFirst: true,
    verifyFirstWaitMs: 60,
  });
  assert.equal(session.turnStarts().length, 0, 'an idle empty chat must never authorise a resubmit');
  assert.equal(result.outcome, DELIVERY_OUTCOME.UNVERIFIED);
});

test('a notLoaded thread with no marker is NOT resubmitted either', async () => {
  const session = stubSession({ turns: [] });
  session.request = (() => {
    const inner = session.request.bind(session);
    return async (method, params) => {
      if (method === 'thread/read') return { thread: { id: THREAD, status: { type: 'notLoaded' }, turns: [] } };
      return inner(method, params);
    };
  })();
  const result = await deliverReceipt({
    session, record: record(), ...base, verifyFirst: true, verifyFirstWaitMs: 30,
  });
  assert.equal(session.turnStarts().length, 0);
  assert.equal(result.outcome, DELIVERY_OUTCOME.UNVERIFIED);
});

test('repeated empty checks across several polls still never send', async () => {
  const session = stubSession({ turns: [] });
  const result = await deliverReceipt({
    session, record: record(), ...base, verifyFirst: true, verifyFirstWaitMs: 80, verifyPollMs: 10,
  });
  assert.equal(session.turnStarts().length, 0, 'three or more empty reads must still not authorise a send');
  assert.equal(result.outcome, DELIVERY_OUTCOME.UNVERIFIED);
});

test('a receipt that appears LATER is acknowledged exactly once, never resubmitted', async () => {
  // The reviewer's scenario: the first checks are empty, then the receipt shows
  // up (slow persistence). It must be ACKed once and never submitted.
  const session = stubSession({ turns: [] });
  let reads = 0;
  const inner = session.request.bind(session);
  session.request = async (method, params) => {
    if (method === 'thread/read') {
      reads += 1;
      // Empty for the first two reads, present afterwards.
      const turns = reads >= 3 ? [{ items: [receiptItem('job-1')] }] : [];
      session.calls.push({ method, params });
      return { thread: { id: THREAD, status: { type: 'idle' }, turns } };
    }
    return inner(method, params);
  };
  const result = await deliverReceipt({
    session, record: record(), ...base, verifyFirst: true, verifyFirstWaitMs: 200, verifyPollMs: 10,
  });
  assert.equal(session.turnStarts().length, 0, 'a late receipt must never be duplicated');
  assert.equal(result.outcome, DELIVERY_OUTCOME.DELIVERED);
  assert.equal(result.alreadyPresent, true);
});

test('an offline read during verification is not a reason to send', async () => {
  const session = stubSession();
  session.request = async (method) => {
    if (method === 'thread/read') throw new Error('connection closed');
    return {};
  };
  const result = await deliverReceipt({
    session, record: record(), ...base, verifyFirst: true, verifyFirstWaitMs: 40,
  });
  // The requirement is "nothing is sent and the doubt is kept". Which terminal
  // outcome names the unreadability is an implementation detail: the attempt
  // may give up at the initial read (thread_unreadable) or after polling
  // (unverified). Both keep the record pending and the marker intact.
  assert.equal(session.turnStarts().length, 0, 'an offline chat must never authorise a send');
  assert.ok(
    [DELIVERY_OUTCOME.UNVERIFIED, DELIVERY_OUTCOME.THREAD_UNREADABLE].includes(result.outcome),
    `unexpected outcome ${result.outcome}`,
  );
  assert.notEqual(result.submitted, true);
});

test('an unverified record with the receipt already present is ACKed, not sent', async () => {
  const session = stubSession({ turns: [{ items: [receiptItem('job-1')] }] });
  const result = await deliverReceipt({
    session, record: record(), ...base, verifyFirst: true,
  });
  assert.equal(session.turnStarts().length, 0);
  assert.equal(result.outcome, DELIVERY_OUTCOME.DELIVERED);
  assert.equal(result.alreadyPresent, true);
});

// =========================================================================
// Rejection classification: structured protocol evidence only
// =========================================================================

test('a bare code is no longer evidence; only a server frame is', async () => {
  // The classification now requires PROVENANCE from the RPC boundary, so a
  // locally-built object with a code proves nothing at all.
  assert.equal(classifyRejection({ code: -32601, message: 'method not found' }), undefined);
  assert.equal(classifyRejection({ code: -32602 }), undefined);
  assert.equal(classifyRejection({ code: -32603 }), undefined);
  assert.equal(classifyRejection({ message: 'ECONNRESET' }), undefined);
  assert.equal(classifyRejection(undefined), undefined);
  // A real server -32601 for turn/start IS evidence.
  assert.equal(classifyRejection(await serverRejectionFor('turn/start', -32601), { method: 'turn/start' }), 'not_implemented');
  // A real server error with any other code is not.
  assert.equal(classifyRejection(await serverRejectionFor('turn/start', -32603), { method: 'turn/start' }), undefined);
});

test('error TEXT alone never classifies a rejection', () => {
  // These messages would match a keyword heuristic but carry no protocol code,
  // so they must stay ambiguous: the request may have been applied.
  for (const text of ['invalid request', 'thread not found', 'archived', 'forbidden', 'rejected']) {
    assert.equal(classifyRejection({ message: text }), undefined, text);
  }
});

test('a busy-sounding server error is not a proven rejection', async () => {
  // A -32000 still comes from a server that received the request, so the doubt
  // must be kept; the receiver simply retries later.
  assert.equal(classifyRejection(await serverRejectionFor('turn/start', -32000, 'thread is busy'), { method: 'turn/start' }), undefined);
});

test('only a structured rejection releases the pending marker', async () => {
  // An explicit rejection: the receiver may clear the marker so the receipt is
  // retried later. The clearing is driven by `result.rejected`.
  const realRejection = await serverRejectionFor('turn/start', -32601);
  const session = stubSession({ onTurnStart: async () => { throw realRejection; } });
  let markerWritten = false;
  const result = await deliverReceipt({
    session, record: record(), ...base,
    beforeSubmit: async () => { markerWritten = true; return { ok: true }; },
  });
  assert.equal(markerWritten, true);
  assert.equal(result.outcome, DELIVERY_OUTCOME.NOT_SUBMITTED);
  assert.equal(result.rejected, true);
  assert.equal(session.turnStarts().length, 1, 'exactly one attempt was made');
});

test('an ordinary transport error keeps the pending marker', async () => {
  const session = stubSession({
    onTurnStart: async () => { throw new Error('connection reset by peer'); },
  });
  const result = await deliverReceipt({
    session, record: record(), ...base,
    beforeSubmit: async () => ({ ok: true }),
  });
  assert.notEqual(result.outcome, DELIVERY_OUTCOME.DELIVERED);
  assert.notEqual(result.rejected, true, 'an ambiguous failure must NOT release the marker');
  assert.ok([DELIVERY_OUTCOME.UNVERIFIED, DELIVERY_OUTCOME.INTERRUPTED, DELIVERY_OUTCOME.SUBMIT_FAILED].includes(result.outcome));
});
