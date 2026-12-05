// Delivery into the ORIGINAL chat. The rules that matter here are all
// "do not do something destructive when it would be more convenient":
//
//   * a busy chat waits, it is never written into mid-turn;
//   * an archived or unreadable chat is left alone and the receipt stays queued;
//   * a submit whose connection dropped is checked in the history before any
//     retry, so a receipt can never appear twice;
//   * nothing creates a new chat or switches the target.
//
// The transport is a stub: this is a state-machine test, not proof about a real
// app-server (that check belongs to deployment acceptance).

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DELIVERY_OUTCOME, ELIGIBILITY, deliverReceipt, probeThreadEligibility,
  receiptToolOutput, threadArchived, threadDeliverable, threadIdle,
} from '../src/notify/deliver.mjs';
import { NOTIFY_ITEM_TYPE, NOTIFY_TOOL_NAME } from '../src/notify/protocol.mjs';

const THREAD = '11111111-1111-1111-1111-111111111111';

/**
 * A stub app-server session. `thread()` decides what thread/read returns; every
 * call is recorded so a test can assert on what was NOT sent (no thread/start,
 * no turn/start into a busy thread, ...).
 */
function stubSession({
  thread, onTurnStart, archived = [], live, listError, listPages, listHook,
} = {}) {
  const calls = [];
  let state = thread ?? { id: THREAD, status: { type: 'idle' }, turns: [] };
  // `live` defaults to "the thread is in the non-archived listing", which is
  // what makes it writable. `archived` puts it in the archived listing instead.
  const liveIds = live ?? (archived.length > 0 ? [] : [THREAD]);
  const session = {
    calls,
    request: async (method, params) => {
      calls.push({ method, params });
      if (method === 'thread/read') {
        // Deep clone so a caller cannot mutate the stub's state through the reply.
        return { thread: JSON.parse(JSON.stringify(state)) };
      }
      // `thread/list` is the ONLY documented way to ask "is this archived".
      // A real 0.170.0 server pages with `{ data, nextCursor }`.
      if (method === 'thread/list') {
        if (listHook) {
          const hooked = await listHook({ params, page: 0, state });
          if (hooked !== undefined) return hooked;
        }
        if (listError) throw new Error(listError);
        if (listPages) return listPages({ params, archivedIds: archived, liveIds });
        const ids = params?.archived === true ? archived : liveIds;
        return { data: ids.map((id) => ({ id })), nextCursor: null };
      }
      if (method === 'thread/resume') {
        state = { ...state, status: { type: 'idle' } };
        return { thread: state };
      }
      if (method === 'turn/start') {
        if (onTurnStart) return onTurnStart({ params, get state() { return state; }, setState: (next) => { state = next; } });
        // Default: the turn commits OUR receipt item into the thread's history,
        // in the shape Codex 0.170.0 actually produces.
        state = {
          ...state,
          status: { type: 'idle' },
          turns: [...(state.turns ?? []), {
            id: 'turn-1',
            items: [{
              id: 'item-1', type: NOTIFY_ITEM_TYPE, name: NOTIFY_TOOL_NAME, output: params.toolOutput.output,
            }],
          }],
        };
        return { turn: { id: 'turn-1' } };
      }
      throw new Error(`unexpected method ${method}`);
    },
    notify: () => {},
    close: () => {},
    closed: false,
    onNotification: () => () => {},
  };
  return session;
}

/** A committed receipt item in the Codex 0.170.0 shape. */
const receiptItem = (jobId) => ({
  id: 'item-1', type: NOTIFY_ITEM_TYPE, name: NOTIFY_TOOL_NAME, output: `receipt [[dsh-notify:${jobId}]]`,
});

const record = (over = {}) => ({ jobId: 'hub-42', codexThreadId: THREAD, text: 'receipt [[dsh-notify:hub-42]] body', ...over });

test('the receipt is delivered as a structured tool output, not a user message', async () => {
  const session = stubSession();
  const result = await deliverReceipt({ session, record: record(), busyWaitMs: 0 });
  assert.equal(result.outcome, DELIVERY_OUTCOME.DELIVERED);
  const turn = session.calls.find((c) => c.method === 'turn/start');
  assert.deepEqual(turn.params.input, [], 'a receipt must not look like a new user instruction');
  assert.equal(turn.params.threadId, THREAD);
  assert.equal(turn.params.toolOutput.name, NOTIFY_TOOL_NAME);
  assert.match(turn.params.toolOutput.output, /\[\[dsh-notify:hub-42\]\]/);
  // Never create or switch a chat.
  assert.equal(session.calls.some((c) => c.method === 'thread/start'), false);
  assert.equal(session.calls.some((c) => c.method === 'thread/fork'), false);
});

test('a receipt already in the history is reported delivered without a second submit', async () => {
  const session = stubSession({
    thread: { id: THREAD, status: { type: 'idle' }, turns: [{ items: [receiptItem('hub-42')] }] },
  });
  const result = await deliverReceipt({ session, record: record(), busyWaitMs: 0 });
  assert.equal(result.outcome, DELIVERY_OUTCOME.DELIVERED);
  assert.equal(result.alreadyPresent, true);
  assert.equal(session.calls.some((c) => c.method === 'turn/start'), false);
});

test('a busy chat is waited for, never written into mid-turn', async () => {
  let reads = 0;
  const session = stubSession();
  const base = session.request;
  session.request = async (method, params) => {
    if (method === 'thread/read') {
      reads += 1;
      if (reads <= 2) {
        session.calls.push({ method, params });
        return { thread: { id: THREAD, status: { type: 'active', activeFlags: ['turn'] }, turns: [] } };
      }
    }
    return base(method, params);
  };
  const result = await deliverReceipt({ session, record: record(), busyWaitMs: 10_000, busyPollMs: 10 });
  assert.equal(result.outcome, DELIVERY_OUTCOME.DELIVERED);
  assert.ok(reads >= 3, 'the receiver must poll the thread until it is idle');
});

test('a chat that stays busy is reported, and the receipt stays queued', async () => {
  const session = stubSession({ thread: { id: THREAD, status: { type: 'active', activeFlags: ['turn'] }, turns: [] } });
  const result = await deliverReceipt({ session, record: record(), busyWaitMs: 30, busyPollMs: 10 });
  assert.equal(result.outcome, DELIVERY_OUTCOME.THREAD_BUSY);
  assert.match(result.detail, /stayed busy/);
  assert.equal(session.calls.some((c) => c.method === 'turn/start'), false);
});

test('a chat in the archived listing is left alone: no reopen, no new chat', async () => {
  const session = stubSession({ archived: [THREAD] });
  const result = await deliverReceipt({ session, record: record(), busyWaitMs: 0 });
  assert.equal(result.outcome, DELIVERY_OUTCOME.ARCHIVED);
  assert.match(result.detail, /archived listing/);
  assert.equal(session.calls.some((c) => c.method === 'turn/start'), false);
  assert.equal(session.calls.some((c) => c.method === 'thread/start'), false);
  assert.equal(session.calls.some((c) => c.method === 'thread/unarchive'), false);
});

test('an inconclusive listing keeps the receipt queued and writes nothing', async () => {
  // This REPLACES the earlier "proceed anyway" rule. If `thread/list` cannot be
  // read, the receiver cannot tell an archived chat from a live one — and those
  // two have opposite correct actions. Guessing "probably fine" is how a
  // receipt lands in an archived chat, so the only safe answer is to stay
  // queued and report why.
  const session = stubSession({ listError: 'method not found' });
  const result = await deliverReceipt({ session, record: record(), busyWaitMs: 0 });
  assert.equal(result.outcome, DELIVERY_OUTCOME.TARGET_UNVERIFIABLE);
  assert.match(result.detail, /method not found/);
  assert.equal(session.calls.some((c) => c.method === 'turn/start'), false, 'no turn may be started');
  assert.equal(session.calls.some((c) => c.method === 'thread/resume'), false, 'no chat may be resumed');
});

test('a systemError chat is not written to and stays queued', async () => {
  const session = stubSession({ thread: { id: THREAD, status: { type: 'systemError' }, turns: [] } });
  const result = await deliverReceipt({ session, record: record(), busyWaitMs: 0 });
  assert.equal(result.outcome, DELIVERY_OUTCOME.TARGET_UNVERIFIABLE);
  assert.match(result.detail, /systemError/);
  assert.equal(session.calls.some((c) => c.method === 'turn/start'), false);
});

test('an unrecognised thread status is conservatively not written to', async () => {
  const session = stubSession({ thread: { id: THREAD, status: { type: 'someFutureState' }, turns: [] } });
  const result = await deliverReceipt({ session, record: record(), busyWaitMs: 0 });
  assert.equal(result.outcome, DELIVERY_OUTCOME.TARGET_UNVERIFIABLE);
  assert.equal(session.calls.some((c) => c.method === 'turn/start'), false);
});

test('a temporarily unreadable chat is reported, not replaced', async () => {
  const session = {
    calls: [],
    request: async (method) => { session.calls.push({ method }); throw new Error('thread not loaded: ' + THREAD); },
    notify: () => {}, close: () => {}, closed: false, onNotification: () => () => {},
  };
  const result = await deliverReceipt({ session, record: record(), busyWaitMs: 0 });
  assert.equal(result.outcome, DELIVERY_OUTCOME.THREAD_UNREADABLE);
  assert.match(result.detail, /thread\/read failed/);
  assert.equal(session.calls.some((c) => c.method === 'thread/start'), false);
});

test('a notLoaded thread is resumed, not recreated', async () => {
  let resumed = false;
  const session = stubSession();
  const base = session.request;
  session.request = async (method, params) => {
    if (method === 'thread/read' && !resumed) {
      session.calls.push({ method, params });
      return { thread: { id: THREAD, status: { type: 'notLoaded' }, turns: [] } };
    }
    if (method === 'thread/resume') { resumed = true; }
    return base(method, params);
  };
  const result = await deliverReceipt({ session, record: record(), busyWaitMs: 0 });
  assert.equal(result.outcome, DELIVERY_OUTCOME.DELIVERED);
  assert.equal(session.calls.some((c) => c.method === 'thread/resume'), true);
  assert.equal(session.calls.some((c) => c.method === 'thread/start'), false);
});

test('a submit that lost its connection is checked in the history before any retry', async () => {
  // First read: no marker. The turn "commits" and THEN the connection drops, so
  // the error must not turn into a duplicate delivery.
  let phase = 'before';
  const session = stubSession({
    onTurnStart: async () => {
      phase = 'committed';
      throw new Error('connection closed');
    },
  });
  const base = session.request;
  session.request = async (method, params) => {
    if (method === 'thread/read' && phase === 'committed') {
      session.calls.push({ method, params });
      return { thread: { id: THREAD, status: { type: 'idle' }, turns: [{ items: [receiptItem('hub-42')] }] } };
    }
    return base(method, params);
  };
  const result = await deliverReceipt({ session, record: record(), busyWaitMs: 0 });
  assert.equal(result.outcome, DELIVERY_OUTCOME.DELIVERED);
  assert.equal(result.alreadyPresent, true);
  assert.equal(session.calls.filter((c) => c.method === 'turn/start').length, 1, 'exactly one submit attempt');
});

test('a submit whose receipt never reached the thread stays queued for a retry', async () => {
  const session = stubSession({ onTurnStart: async () => { throw new Error('socket hang up'); } });
  const result = await deliverReceipt({ session, record: record(), busyWaitMs: 0 });
  assert.equal(result.outcome, DELIVERY_OUTCOME.INTERRUPTED);
  assert.match(result.detail, /not in the thread/);
});

test('a turn accepted but never persisted is not acknowledged', async () => {
  const session = stubSession();
  session.request = async (method, params) => {
    session.calls.push({ method, params });
    if (method === 'thread/read') return { thread: { id: THREAD, status: { type: 'idle' }, turns: [] } };
    // A live, non-archived listing: the chat is writable, so the turn is allowed
    // to start — the point of this test is what happens AFTER it is accepted.
    if (method === 'thread/list') return params.archived === true ? listReply([]) : listReply([THREAD]);
    if (method === 'turn/start') return { turn: { id: 'turn-1' } };
    return {};
  };
  const result = await deliverReceipt({
    session, record: record(), busyWaitMs: 0, verifyTimeoutMs: 60, verifyPollMs: 10,
  });
  // The turn was ACCEPTED, so the receipt may still land later. Reporting a
  // plain failure would invite a resubmit and a duplicate receipt, so the
  // outcome is "unconfirmed" and the receiver records that doubt durably.
  assert.equal(result.outcome, DELIVERY_OUTCOME.UNVERIFIED);
  assert.match(result.detail, /marker was not found/);
});

test('a receipt with no originating chat is a permanent, readable failure', async () => {
  const session = stubSession();
  const result = await deliverReceipt({ session, record: record({ codexThreadId: undefined }), busyWaitMs: 0 });
  assert.equal(result.outcome, DELIVERY_OUTCOME.THREAD_UNREADABLE);
  assert.match(result.detail, /no originating chat/);
  assert.equal(session.calls.length, 0);
});

test('a busy refusal is retryable and keeps the pending marker', async () => {
  // A -32000 with busy data is NOT a proven rejection (the server received the
  // request), so the marker must be kept; the outcome is still a retryable
  // failure, never a duplicate and never a release.
  const session = stubSession({
    onTurnStart: async () => {
      const err = new Error('turn refused');
      err.code = -32000;
      err.data = { reason: 'thread is busy' };
      throw err;
    },
  });
  const result = await deliverReceipt({ session, record: record(), busyWaitMs: 0 });
  assert.notEqual(result.outcome, DELIVERY_OUTCOME.DELIVERED);
  assert.notEqual(result.rejected, true, 'a busy generic error must not release the marker');
});

test('a message-only busy-sounding error is NOT treated as a structured rejection', async () => {
  // The wording is irrelevant without a protocol code: the request may have
  // been applied, so the doubt must be kept.
  const session = stubSession({ onTurnStart: async () => { throw new Error('thread already has an active turn'); } });
  const result = await deliverReceipt({ session, record: record(), busyWaitMs: 0 });
  assert.notEqual(result.outcome, DELIVERY_OUTCOME.THREAD_BUSY);
  assert.notEqual(result.rejected, true);
});

test('the delivered tool output and status helpers are stable', () => {
  const out = receiptToolOutput('hello');
  assert.equal(out.name, NOTIFY_TOOL_NAME);
  assert.equal(out.output, 'hello');
  assert.equal(threadIdle({ status: { type: 'idle' } }), true);
  assert.equal(threadIdle({ status: { type: 'notLoaded' } }), true);
  assert.equal(threadIdle({ status: { type: 'active', activeFlags: [] } }), false);
});

// ---- archive detection follows Codex 0.170.0, not a guess ----------------
//
// ThreadStatus is exactly notLoaded | idle | systemError | active. There is no
// `archived` status, `Thread.section` is an OBJECT ({id, name, appearance}) that
// means a user-visible section, and archival is only expressible as a
// `thread/list` FILTER. The old check compared `section === 'archived'`, which
// could never be true, so an archived chat was silently written to.

test('a section object is never mistaken for an archive flag', () => {
  // The real 0.170.0 shape: section is a user-visible grouping.
  assert.equal(threadArchived({ section: { id: 'sec-1', name: 'Work' } }), false);
  assert.equal(threadArchived({ section: { id: 'sec-1', name: 'archived' } }), false, 'a section NAMED archived is not an archive mark');
  // Only an explicit mark counts.
  assert.equal(threadArchived({ section: { id: 's', name: 'x', archived: true } }), true);
  assert.equal(threadArchived({ archived: true }), true);
  assert.equal(threadArchived({}), false);
  assert.equal(threadArchived(undefined), false);
});

test('the deliverability check only rejects states the protocol proves bad', () => {
  assert.deepEqual(threadDeliverable({ status: { type: 'idle' } }), { ok: true });
  assert.deepEqual(threadDeliverable({ status: { type: 'notLoaded' } }), { ok: true });
  assert.deepEqual(threadDeliverable({ status: { type: 'active', activeFlags: ['turn'] } }), { ok: true });
  assert.equal(threadDeliverable({ status: { type: 'systemError' } }).ok, false);
  assert.equal(threadDeliverable({ status: {} }).ok, false);
  assert.equal(threadDeliverable({}).ok, false);
});

// ---- eligibility gates the write, at every point it can change ----------

test('a chat archived WHILE the receiver waits is not written to', async () => {
  // The chat starts busy (so the receiver parks), then the user archives it.
  // The wait loop must notice, because a busy chat that becomes archived has no
  // idle turn coming — and the receipt must not be pushed into it.
  let reads = 0;
  let archivedNow = false;
  const session = stubSession();
  session.request = async (method, params) => {
    session.calls.push({ method, params });
    if (method === 'thread/read') {
      reads += 1;
      if (reads <= 3) {
        return { thread: { id: THREAD, status: { type: 'active', activeFlags: ['turn'] }, turns: [] } };
      }
      // After the archive happens the chat also settles.
      return { thread: { id: THREAD, status: { type: 'idle' }, turns: [] } };
    }
    if (method === 'thread/list') {
      if (params.archived === true) return listReply(archivedNow ? [THREAD] : []);
      return listReply(archivedNow ? [] : [THREAD]);
    }
    if (method === 'turn/start') {
      session.calls.push({ method: 'UNEXPECTED_TURN_START' });
      return { turn: { id: 't' } };
    }
    return {};
  };
  // Archive it once the first eligibility check has passed.
  const originalRequest = session.request;
  session.request = async (method, params) => {
    if (method === 'thread/read' && reads >= 1) archivedNow = true;
    return originalRequest(method, params);
  };
  const result = await deliverReceipt({ session, record: record(), busyWaitMs: 10_000, busyPollMs: 5 });
  assert.equal(result.outcome, DELIVERY_OUTCOME.ARCHIVED);
  assert.equal(session.calls.some((c) => c.method === 'turn/start'), false);
  assert.equal(session.calls.some((c) => c.method === 'UNEXPECTED_TURN_START'), false);
});

test('a chat archived between the wait and the turn is caught by the pre-turn check', async () => {
  // `thread/read` says idle the whole time, so the only thing that changes is
  // the LISTING. The pre-turn re-check (not the status) must catch it.
  let archivedNow = false;
  let listCalls = 0;
  const session = stubSession();
  session.request = async (method, params) => {
    session.calls.push({ method, params });
    if (method === 'thread/read') {
      return { thread: { id: THREAD, status: { type: 'idle' }, turns: [] } };
    }
    if (method === 'thread/list') {
      listCalls += 1;
      // Call 1 is the initial probe (live). Call 2 is the pre-turn re-check;
      // by then the user has archived the chat, so it must be caught there.
      if (listCalls >= 2) archivedNow = true;
      if (params.archived === true) return listReply(archivedNow ? [THREAD] : []);
      return listReply(archivedNow ? [] : [THREAD]);
    }
    if (method === 'turn/start') return { turn: { id: 't' } };
    return {};
  };
  const result = await deliverReceipt({ session, record: record(), busyWaitMs: 0 });
  assert.equal(result.outcome, DELIVERY_OUTCOME.ARCHIVED);
  assert.equal(session.calls.some((c) => c.method === 'turn/start'), false);
});

test('a receipt that appeared before the turn is confirmed instead of re-sent', async () => {
  // The pre-turn re-check must look for OUR item, not just for a writable chat:
  // a concurrent attempt (or our own lost-ACK submit) may have landed already.
  let reads = 0;
  const session = stubSession();
  session.request = async (method, params) => {
    session.calls.push({ method, params });
    if (method === 'thread/read') {
      reads += 1;
      // First read: clean. Pre-turn read: the receipt is there.
      const turns = reads >= 2 ? [{ items: [receiptItem('hub-42')] }] : [];
      return { thread: { id: THREAD, status: { type: 'idle' }, turns } };
    }
    if (method === 'thread/list') return params.archived === true ? listReply([]) : listReply([THREAD]);
    if (method === 'turn/start') return { turn: { id: 't' } };
    return {};
  };
  const result = await deliverReceipt({ session, record: record(), busyWaitMs: 0 });
  assert.equal(result.outcome, DELIVERY_OUTCOME.DELIVERED);
  assert.equal(result.alreadyPresent, true);
  assert.equal(session.calls.some((c) => c.method === 'turn/start'), false, 'no second receipt may be written');
  assert.equal(session.calls.some((c) => c.method === 'thread/resume'), false);
});

test('a chat that becomes busy again before the turn is not written to', async () => {
  let reads = 0;
  const session = stubSession();
  session.request = async (method, params) => {
    session.calls.push({ method, params });
    if (method === 'thread/read') {
      reads += 1;
      const status = reads >= 2 ? { type: 'active', activeFlags: ['turn'] } : { type: 'idle' };
      return { thread: { id: THREAD, status, turns: [] } };
    }
    if (method === 'thread/list') return params.archived === true ? listReply([]) : listReply([THREAD]);
    if (method === 'turn/start') return { turn: { id: 't' } };
    return {};
  };
  const result = await deliverReceipt({ session, record: record(), busyWaitMs: 0 });
  assert.equal(result.outcome, DELIVERY_OUTCOME.THREAD_BUSY);
  assert.equal(session.calls.some((c) => c.method === 'turn/start'), false);
});

test('after an UNARCHIVE the same chat id is delivered to normally', async () => {
  // Archived first: nothing is written. Then the user unarchives it; the next
  // attempt must deliver to the SAME thread id — never a new chat.
  let archivedNow = true;
  const startCount = { n: 0 };
  const state = { id: THREAD, status: { type: 'idle' }, turns: [] };
  const session = {
    calls: [],
    async request(method, params) {
      this.calls.push({ method, params });
      if (method === 'thread/read') return { thread: JSON.parse(JSON.stringify(state)) };
      if (method === 'thread/list') {
        if (params.archived === true) return listReply(archivedNow ? [THREAD] : []);
        return listReply(archivedNow ? [] : [THREAD]);
      }
      if (method === 'thread/resume') return { thread: state };
      if (method === 'turn/start') {
        startCount.n += 1;
        state.turns.push({ items: [receiptItem('hub-42')] });
        return { turn: { id: 't-1' } };
      }
      return {};
    },
    notify() {}, close() {}, closed: false, onNotification: () => () => {},
  };

  const first = await deliverReceipt({ session, record: record(), busyWaitMs: 0 });
  assert.equal(first.outcome, DELIVERY_OUTCOME.ARCHIVED);
  assert.equal(startCount.n, 0, 'an archived chat must not be written to');

  archivedNow = false;
  const second = await deliverReceipt({ session, record: record(), busyWaitMs: 0 });
  assert.equal(second.outcome, DELIVERY_OUTCOME.DELIVERED);
  assert.equal(startCount.n, 1);
  // The delivery stayed on the recorded chat id throughout.
  for (const call of session.calls) {
    if (call.params?.threadId !== undefined) assert.equal(call.params.threadId, THREAD);
  }
  assert.equal(session.calls.some((c) => c.method === 'thread/start'), false);
});

// ---- eligibility is a three-state, paginated decision --------------------
//
// A single-page probe reported "not archived" for a chat it never looked at, and
// an RPC error was indistinguishable from absence. Both let a receipt be written
// into a chat that should have stayed untouched. These tests pin the walk.

const listReply = (ids, nextCursor = null) => ({ data: ids.map((id) => ({ id })), nextCursor });
const sessionOf = (fn) => ({ request: fn });

test('the live listing is asked first, with archived:false', async () => {
  const seen = [];
  const session = sessionOf(async (method, params) => {
    seen.push({ method, params });
    return listReply([THREAD]);
  });
  const verdict = await probeThreadEligibility(session, THREAD);
  assert.equal(verdict.state, ELIGIBILITY.RECEIVABLE);
  assert.equal(seen[0].method, 'thread/list');
  assert.equal(seen[0].params.archived, false);
});

test('the archived listing is only consulted when the live one misses', async () => {
  const seen = [];
  const session = sessionOf(async (method, params) => {
    seen.push(params.archived);
    return params.archived === true ? listReply([THREAD]) : listReply([]);
  });
  const verdict = await probeThreadEligibility(session, THREAD);
  assert.equal(verdict.state, ELIGIBILITY.ARCHIVED);
  assert.deepEqual(seen, [false, true], 'archived:true is a fallback, not a first choice');
});

test('a target on the SECOND page is found by following nextCursor', async () => {
  const session = sessionOf(async (method, params) => {
    if (params.archived === true) return listReply([]);
    if (params.cursor === undefined) return listReply(['filler-1', 'filler-2'], 'cursor-page-2');
    assert.equal(params.cursor, 'cursor-page-2');
    return listReply([THREAD]);
  });
  const verdict = await probeThreadEligibility(session, THREAD);
  assert.equal(verdict.state, ELIGIBILITY.RECEIVABLE);
  assert.equal(verdict.page, 2);
});

test('a target only on the second page of the ARCHIVED listing is archived', async () => {
  const session = sessionOf(async (method, params) => {
    if (params.archived !== true) return listReply([]);
    if (params.cursor === undefined) return listReply(['x'], 'c2');
    return listReply([THREAD]);
  });
  assert.equal((await probeThreadEligibility(session, THREAD)).state, ELIGIBILITY.ARCHIVED);
});

test('an id that is a SUBSTRING of another id does not match', async () => {
  // Exact matching only: a prefix match would authorise a chat nobody checked.
  const session = sessionOf(async (method, params) => (
    params.archived === true ? listReply([]) : listReply([`${THREAD}-other`, 'x'])
  ));
  assert.equal((await probeThreadEligibility(session, THREAD)).state, ELIGIBILITY.UNKNOWN);
});

test('an RPC error in either listing is UNKNOWN, never archived and never live', async () => {
  const session = sessionOf(async () => { throw new Error('method not found'); });
  const verdict = await probeThreadEligibility(session, THREAD);
  assert.equal(verdict.state, ELIGIBILITY.UNKNOWN);
  assert.match(verdict.reason, /method not found/);
});

test('a malformed listing payload is UNKNOWN, not "absent"', async () => {
  for (const bad of [{}, { data: null }, { data: 'nope' }, null, undefined]) {
    const session = sessionOf(async (method, params) => (params.archived === true ? { data: [] } : bad));
    assert.equal(
      (await probeThreadEligibility(session, THREAD)).state, ELIGIBILITY.UNKNOWN,
      `payload ${JSON.stringify(bad)} must not count as an absence`,
    );
  }
});

test('a repeated cursor is UNKNOWN instead of an infinite walk', async () => {
  let calls = 0;
  const session = sessionOf(async (method, params) => {
    calls += 1;
    if (params.archived === true) return listReply([]);
    return listReply(['other'], 'same-cursor'); // always the same cursor
  });
  const verdict = await probeThreadEligibility(session, THREAD);
  assert.equal(verdict.state, ELIGIBILITY.UNKNOWN);
  assert.match(verdict.reason, /repeated a cursor/);
  assert.ok(calls < 10, 'the walk must stop instead of looping forever');
});

test('a walk that exceeds its page cap is UNKNOWN', async () => {
  let n = 0;
  const session = sessionOf(async (method, params) => {
    if (params.archived === true) return listReply([]);
    n += 1;
    return listReply(['x'], `c${n}`);
  });
  const verdict = await probeThreadEligibility(session, THREAD, { maxPages: 3 });
  assert.equal(verdict.state, ELIGIBILITY.UNKNOWN);
  assert.match(verdict.reason, /exceeded 3 page/);
});

test('a walk that runs out of time is UNKNOWN', async () => {
  const session = sessionOf(async (method, params) => {
    if (params.archived === true) return listReply([]);
    return listReply(['x'], 'c1');
  });
  // A zero budget expires before the first page can be trusted.
  const verdict = await probeThreadEligibility(session, THREAD, { timeoutMs: 0 });
  assert.equal(verdict.state, ELIGIBILITY.UNKNOWN);
  assert.match(verdict.reason, /time budget/);
});

test('a non-string cursor is UNKNOWN rather than "end of list"', async () => {
  const session = sessionOf(async (method, params) => (
    params.archived === true ? listReply([]) : { data: [], nextCursor: 42 }
  ));
  assert.equal((await probeThreadEligibility(session, THREAD)).state, ELIGIBILITY.UNKNOWN);
});

test('a chat in NEITHER listing is UNKNOWN, so nothing is written', async () => {
  const session = sessionOf(async () => listReply([]));
  const verdict = await probeThreadEligibility(session, THREAD);
  assert.equal(verdict.state, ELIGIBILITY.UNKNOWN);
  assert.match(verdict.reason, /neither the live nor the archived listing/);
});
