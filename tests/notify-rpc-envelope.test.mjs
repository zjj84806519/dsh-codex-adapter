// Regression for the RPC envelope. Written against the PREVIOUS release.
//
// The previous `AppServerSession` validated an error frame but never validated
// the SUCCESS envelope the same way, and it substituted an empty `error.message`
// with a fallback string (`errorBody.message || 'app-server error'`) instead of
// requiring a real string. Consequences:
//
//   * a success frame with a bad `jsonrpc` version, or an `error.message` that
//     was absent / not a string, was still accepted;
//   * `error.message: ''` was silently rewritten, so the provenance recorded a
//     message the server never sent.
//
// One envelope validator now serves both branches:
//   - body is a non-array object, has no `method`;
//   - `jsonrpc` may be OMITTED (real Codex omits it) but if present must be "2.0";
//   - `id` matches an in-flight request by type AND value (strict);
//   - exactly one of `result` / `error`;
//   - an `error` body is a non-array object with an integer `code` and a STRING
//     `message` (no empty-string substitution).
//
// A malformed frame must not settle the request, must not register provenance,
// and must not disturb normal server-request / notification handling.

import test from 'node:test';
import assert from 'node:assert/strict';
import { AppServerSession, validateResponseEnvelope, validateErrorResponse } from '../src/notify/app-server-rpc.mjs';
import { classifyRejection, isServerRejection, DELIVERY_OUTCOME, deliverReceipt } from '../src/notify/deliver.mjs';

const ITEM = 'functionCallOutput';
const TOOL = 'dsh_worker_notify';
const THREAD = '11111111-1111-1111-1111-111111111111';
const JOB = 'hub-rpc-2';

/** A transport whose inbound frames the test pushes by hand. */
function makeSession() {
  const handlers = new Map();
  const sent = [];
  const socket = {
    sent,
    on(e, f) { handlers.set(e, [...(handlers.get(e) ?? []), f]); },
    send(t) { sent.push(t); },
    close() {},
    push(obj) { for (const f of handlers.get('message') ?? []) f(typeof obj === 'string' ? obj : JSON.stringify(obj)); },
    lastId() { return JSON.parse(sent[sent.length - 1]).id; },
  };
  return { session: new AppServerSession(socket, { rpcTimeoutMs: 3_000 }), socket };
}

const pendingThen = async (session, socket, method = 'turn/start') => {
  const p = session.request(method, {}).catch((e) => e);
  return { p, id: socket.lastId() };
};
const settledEarly = async (p) => {
  const r = await Promise.race([p, new Promise((res) => setTimeout(() => res('PENDING'), 25))]);
  return r !== 'PENDING';
};

// ---------------------------------------------------------------------------
// version handling
// ---------------------------------------------------------------------------

test('an omitted jsonrpc is accepted on both success and error frames', async () => {
  {
    const { session, socket } = makeSession();
    const { p, id } = await pendingThen(session, socket);
    socket.push({ id, result: { turn: { id: 't' } } });      // no jsonrpc
    assert.deepEqual(await p, { turn: { id: 't' } });
  }
  {
    const { session, socket } = makeSession();
    const { p, id } = await pendingThen(session, socket);
    socket.push({ id, error: { code: -32601, message: 'method not found' } });
    const err = await p;
    assert.equal(classifyRejection(err, { method: 'turn/start' }), 'not_implemented');
  }
});

test('jsonrpc "2.0" is accepted on both frames', async () => {
  {
    const { session, socket } = makeSession();
    const { p, id } = await pendingThen(session, socket);
    socket.push({ jsonrpc: '2.0', id, result: { ok: true } });
    assert.deepEqual(await p, { ok: true });
  }
  {
    const { session, socket } = makeSession();
    const { p, id } = await pendingThen(session, socket);
    socket.push({ jsonrpc: '2.0', id, error: { code: -32601, message: 'nope' } });
    assert.equal(isServerRejection(await p), true);
  }
});

test('an explicit wrong jsonrpc version is refused on both frames', async () => {
  for (const bad of ['1.0', '2', 2, null, true]) {
    {
      const { session, socket } = makeSession();
      const { p, id } = await pendingThen(session, socket);
      socket.push({ jsonrpc: bad, id, result: { ok: true } });
      assert.equal(await settledEarly(p), false, `result frame with jsonrpc=${JSON.stringify(bad)} must not settle`);
      socket.push({ id, result: { ok: true } });           // the legal frame still works
      assert.deepEqual(await p, { ok: true });
    }
    {
      const { session, socket } = makeSession();
      const { p, id } = await pendingThen(session, socket);
      socket.push({ jsonrpc: bad, id, error: { code: -32601, message: 'x' } });
      assert.equal(await settledEarly(p), false, `error frame with jsonrpc=${JSON.stringify(bad)} must not settle`);
      socket.push({ id, error: { code: -32601, message: 'x' } });
      assert.equal(isServerRejection(await p), true);
    }
  }
});

// ---------------------------------------------------------------------------
// error.message must be a real string
// ---------------------------------------------------------------------------

test('a missing or non-string error.message is a malformed frame', async () => {
  for (const message of [undefined, null, 42, {}, [], true]) {
    const { session, socket } = makeSession();
    const { p, id } = await pendingThen(session, socket);
    const frame = { id, error: { code: -32601 } };
    if (message !== undefined) frame.error.message = message;
    socket.push(frame);
    assert.equal(await settledEarly(p), false, `message=${JSON.stringify(message)} must not settle the request`);
    // and it must not have registered provenance for anything
    socket.push({ id, error: { code: -32601, message: 'proper message' } });
    const err = await p;
    assert.equal(isServerRejection(err), true);
    assert.equal(err.message, 'proper message', 'the empty-string fallback must be gone');
  }
});

test('an empty error.message is kept as an empty string, not substituted', async () => {
  const { session, socket } = makeSession();
  const { p, id } = await pendingThen(session, socket);
  socket.push({ id, error: { code: -32603, message: '' } });
  const err = await p;
  assert.equal(err.message, '', 'the server sent an empty message; we must not invent one');
  assert.equal(isServerRejection(err), true);
  assert.equal(classifyRejection(err, { method: 'turn/start' }), undefined, 'an empty message is not a rejection proof');
});

// ---------------------------------------------------------------------------
// envelope shapes
// ---------------------------------------------------------------------------

test('a response that is not a non-array object never settles', async () => {
  for (const frame of [[], 'text', 42, null, true]) {
    const { session, socket } = makeSession();
    const { p, id } = await pendingThen(session, socket);
    socket.push(typeof frame === 'string' ? frame : JSON.stringify(frame));
    assert.equal(await settledEarly(p), false, `frame ${JSON.stringify(frame)} must not settle`);
    socket.push({ id, result: { ok: true } });
    assert.deepEqual(await p, { ok: true });
  }
});

test('exactly one of result/error is required', async () => {
  for (const frame of [
    {},                                        // neither
    { result: { ok: true }, error: { code: -32601, message: 'x' } }, // both
  ]) {
    const { session, socket } = makeSession();
    const { p, id } = await pendingThen(session, socket);
    socket.push({ id, ...frame });
    assert.equal(await settledEarly(p), false, `${JSON.stringify(frame)} must not settle`);
    socket.push({ id, result: { ok: true } });
    assert.deepEqual(await p, { ok: true });
  }
});

test('a mismatched or wrong-typed id never settles our request', async () => {
  {
    // A different id.
    const { session, socket } = makeSession();
    const { p, id } = await pendingThen(session, socket);
    socket.push({ id: id + 500, result: { ok: true } });
    assert.equal(await settledEarly(p), false);
    socket.push({ id, result: { ok: true } });
    assert.deepEqual(await p, { ok: true });
  }
  {
    // Same value, wrong TYPE: '1' must not match the number 1.
    const { session, socket } = makeSession();
    const { p, id } = await pendingThen(session, socket);
    socket.push({ id: String(id), result: { ok: true } });
    assert.equal(await settledEarly(p), false, 'a string id must not match a numeric id');
    socket.push({ id, result: { ok: true } });
    assert.deepEqual(await p, { ok: true });
  }
});

test('a duplicate response for an already-settled id is ignored', async () => {
  const { session, socket } = makeSession();
  const { p, id } = await pendingThen(session, socket);
  socket.push({ id, result: { ok: true } });
  assert.deepEqual(await p, { ok: true });
  // A second frame for the same id must be a no-op, not a crash.
  assert.doesNotThrow(() => socket.push({ id, error: { code: -32601, message: 'late' } }));
  assert.equal(session.pending.size, 0);
});

test('a server request frame is answered and does not settle our call', async () => {
  const { session, socket } = makeSession();
  const { p, id } = await pendingThen(session, socket);
  socket.push({ id: 999, method: 'approval/request', params: {} });
  assert.equal(await settledEarly(p), false, 'a server request must not answer our pending call');
  assert.ok(socket.sent.length >= 2, 'it must have been answered');
  socket.push({ id, result: { ok: true } });
  assert.deepEqual(await p, { ok: true });
});

test('a notification is forwarded to listeners and settles nothing', async () => {
  const { session, socket } = makeSession();
  const seen = [];
  session.onNotification((m) => seen.push(m));
  const { p, id } = await pendingThen(session, socket);
  socket.push({ method: 'turn/started', params: { turnId: 'x' } });  // no id
  assert.equal(await settledEarly(p), false);
  assert.equal(seen.length, 1, 'the notification must reach listeners');
  socket.push({ id, result: { ok: true } });
  await p;
});

// ---------------------------------------------------------------------------
// the delivery layer consumes only proven provenance
// ---------------------------------------------------------------------------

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
        state.turns.push({ items: [{ id: 'i', type: ITEM, name: TOOL, output: `r [[dsh-notify:${JOB}]]` }] });
        return { turn: { id: 't' } };
      }
      return {};
    },
    turnStarts() { return this.calls.filter((c) => c.method === 'turn/start'); },
    notify() {}, close() {}, onNotification: () => () => {},
  };
}

const record = { jobId: JOB, codexThreadId: THREAD, text: `receipt [[dsh-notify:${JOB}]]` };
const base = { busyWaitMs: 0, verifyTimeoutMs: 40, verifyPollMs: 10 };

/** Produce a genuine server-produced error through the real session. */
async function genuineError(code, message, { frame } = {}) {
  const { session, socket } = makeSession();
  const { p, id } = await pendingThen(session, socket);
  socket.push(frame ?? { id, error: { code, message } });
  return p;
}

test('only a fully validated server -32601 releases the marker', async () => {
  const err = await genuineError(-32601, 'method not found');
  const session = stubSession({ onTurnStart: async () => { throw err; } });
  const result = await deliverReceipt({ session, record, ...base, beforeSubmit: async () => ({ ok: true }) });
  assert.equal(result.outcome, DELIVERY_OUTCOME.NOT_SUBMITTED);
  assert.equal(result.rejected, true);
});

test('a malformed -32601 frame and a local same-code error both keep the marker', async () => {
  // 1) The frame was refused by the envelope validator, so the request timed out:
  //    the resulting error carries no provenance.
  const timedOut = await genuineError(-32601, 'unused', { frame: { id: 'wrong-id', error: { code: -32601, message: 'x' } } }).catch(() => undefined);
  if (timedOut !== undefined) {
    assert.equal(isServerRejection(timedOut), false);
  }
  // 2) A locally-built error with the same code.
  const local = new Error('local failure');
  local.code = -32601;
  for (const err of [local, timedOut].filter(Boolean)) {
    const session = stubSession({ onTurnStart: async () => { throw err; } });
    const result = await deliverReceipt({ session, record, ...base, beforeSubmit: async () => ({ ok: true }) });
    assert.notEqual(result.outcome, DELIVERY_OUTCOME.NOT_SUBMITTED);
    assert.notEqual(result.rejected, true, 'the marker must be kept');
  }
});

test('a proven -32603 keeps the marker and the late receipt is ACKed once', async () => {
  const err = await genuineError(-32603, 'internal error');
  assert.equal(isServerRejection(err), true, 'it is a genuine server error...');
  assert.equal(classifyRejection(err, { method: 'turn/start' }), undefined, '...but not a proof of non-submission');
  let submitAttempted = false;
  let readsAfter = 0;
  const session = stubSession({
    onTurnStart: async () => { submitAttempted = true; throw err; },
  });
  const inner = session.request.bind(session);
  session.request = async (method, params) => {
    if (method === 'thread/read') {
      if (submitAttempted) readsAfter += 1;
      const turns = submitAttempted && readsAfter >= 2
        ? [{ items: [{ id: 'i', type: ITEM, name: TOOL, output: `r [[dsh-notify:${JOB}]]` }] }]
        : [];
      session.calls.push({ method, params });
      return { thread: { id: THREAD, status: { type: 'idle' }, turns } };
    }
    return inner(method, params);
  };
  const first = await deliverReceipt({ session, record, ...base, beforeSubmit: async () => ({ ok: true }) });
  assert.notEqual(first.rejected, true, 'a -32603 must not release the marker');
  // Simulate the next claim: the receipt is now visible -> ACK, no resubmit.
  const second = await deliverReceipt({ session, record, ...base, verifyFirst: true, verifyFirstWaitMs: 40 });
  assert.equal(second.outcome, DELIVERY_OUTCOME.DELIVERED);
  assert.equal(second.alreadyPresent, true);
  assert.equal(session.turnStarts().length, 1, 'exactly one submit across both attempts');
});
