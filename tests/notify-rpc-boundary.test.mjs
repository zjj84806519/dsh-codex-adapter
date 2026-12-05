// Regression for the RPC-boundary rejection proof, driven through the REAL
// `AppServerSession` and a test transport — never by hand-crafting an Error.
//
// Why this matters: the previous release classified a rejection from `err.code`
// alone, so ANY locally-thrown `Error` with `code = -32601` (a bug, a proxy, a
// wrapper) was treated as "the server does not implement this method, so nothing
// was submitted" and released the pending marker. Only an actual JSON-RPC error
// FRAME from the server, matching the id of the request we sent, proves that.
//
// The transport also has to satisfy the real Codex app-server, which may omit
// the `jsonrpc` member.

import test from 'node:test';
import assert from 'node:assert/strict';
import { AppServerSession } from '../src/notify/app-server-rpc.mjs';
import {
  classifyRejection, isServerRejection, serverRejectionOf, deliverReceipt, DELIVERY_OUTCOME,
} from '../src/notify/deliver.mjs';

const THREAD = '11111111-1111-1111-1111-111111111111';
const JOB = 'hub-rpc-1';
const ITEM = 'functionCallOutput';
const TOOL = 'dsh_worker_notify';

/** A minimal in-memory transport that records what was written and can reply. */
function makeTransport() {
  const sent = [];
  const handlers = new Map();
  const socket = {
    sent,
    on(event, fn) { handlers.set(event, [...(handlers.get(event) ?? []), fn]); },
    send(text) { sent.push(text); },
    close() {},
    /** Push a raw frame to the session, as the app-server would. */
    emitMessage(obj) {
      for (const fn of handlers.get('message') ?? []) fn(typeof obj === 'string' ? obj : JSON.stringify(obj));
    },
    emitClose(info) { for (const fn of handlers.get('close') ?? []) fn(info); },
    /** The id of the last request written to the wire. */
    lastRequest() { return JSON.parse(sent[sent.length - 1]); },
  };
  return socket;
}

function makeSession({ rpcTimeoutMs = 2_000 } = {}) {
  const socket = makeTransport();
  const session = new AppServerSession(socket, { rpcTimeoutMs });
  return { session, socket };
}

// ---------------------------------------------------------------------------
// The boundary marker itself
// ---------------------------------------------------------------------------

test('a well-formed server error frame for OUR request is a proven rejection', async () => {
  const { session, socket } = makeSession();
  const p = session.request('turn/start', {}).catch((e) => e);
  const id = socket.lastRequest().id;
  // Note: no `jsonrpc` member — real Codex may omit it.
  socket.emitMessage({ id, error: { code: -32601, message: 'method not found' } });
  const err = await p;
  assert.equal(classifyRejection(err), 'not_implemented');
  assert.equal(isServerRejection(err), true);
  assert.equal(serverRejectionOf(err)?.method, 'turn/start');
});

test('an error frame for a DIFFERENT id cannot be claimed as ours', async () => {
  const { session, socket } = makeSession();
  const p = session.request('turn/start', {}).catch((e) => e);
  const id = socket.lastRequest().id;
  // A frame addressed to some other request id.
  socket.emitMessage({ id: id + 999, error: { code: -32601, message: 'method not found' } });
  // Our request must still be pending; time it out.
  const err = await new Promise((resolve) => setTimeout(() => resolve('pending'), 30));
  assert.equal(err, 'pending', 'the unmatched frame must not settle our request');
  socket.emitMessage({ id, error: { code: -32601, message: 'method not found' } });
  assert.equal(classifyRejection(await p), 'not_implemented');
});

test('a server REQUEST frame (method + id) is not a rejection', async () => {
  const { session, socket } = makeSession();
  const p = session.request('turn/start', {}).catch((e) => e);
  const id = socket.lastRequest().id;
  // A server->client REQUEST must be answered, never mistaken for our reply.
  socket.emitMessage({ id, method: 'approval/request', params: {} });
  const still = await new Promise((resolve) => setTimeout(() => resolve('pending'), 30));
  assert.equal(still, 'pending', 'a request frame must not settle our pending call');
  socket.emitMessage({ id, error: { code: -32601, message: 'method not found' } });
  await p;
});

test('mixed result+error, or a malformed error, is not a valid rejection', async () => {
  const cases = [
    { id: null, error: { code: -32601, message: 'x' }, result: { ok: true } }, // both
    { error: { code: -32601, message: 'x' } },                                  // no id
    { id: null, error: 'not an object' },
    { id: null, error: { code: 'not-a-number', message: 'x' } },
    { id: null, error: {} },
    { id: null, result: { ok: true } },                                         // success, not an error
  ];
  for (const frame of cases) {
    const { session, socket } = makeSession();
    const p = session.request('turn/start', {}).catch((e) => e);
    const id = socket.lastRequest().id;
    socket.emitMessage({ ...frame, id: frame.id === null ? id : frame.id });
    const settled = await new Promise((resolve) => setTimeout(() => resolve('pending'), 30));
    if (settled !== 'pending') {
      // If it did settle, it must NOT be classifiable as a proven rejection.
      const err = await p;
      assert.notEqual(classifyRejection(err), 'not_implemented', JSON.stringify(frame));
    }
    socket.emitMessage({ id, error: { code: -32601, message: 'method not found' } });
    await p.catch(() => {});
  }
});

test('a local Error with code -32601 is NEVER a proven rejection', () => {
  // This is the bug: a locally-thrown error carrying the magic code used to be
  // enough. It is not, because we never received a server frame for it.
  const local = new Error('a local bug');
  local.code = -32601;
  assert.equal(classifyRejection(local), undefined);
  assert.equal(isServerRejection(local), false);
  assert.equal(serverRejectionOf(local), undefined);
});

test('a transport failure after the request was WRITTEN is not a rejection', async () => {
  const { session, socket } = makeSession({ rpcTimeoutMs: 60 });
  const p = session.request('turn/start', {}).catch((e) => e);
  assert.equal(socket.sent.length, 1, 'the request reached the wire');
  socket.emitClose({ reason: 'socket hang up' });
  const err = await p;
  assert.equal(classifyRejection(err), undefined, 'a dropped connection proves nothing about the turn');
  assert.equal(isServerRejection(err), false);
});

test('only -32601 counts, and only from the server frame', async () => {
  for (const code of [-32603, -32000, -32602, -32700]) {
    const { session, socket } = makeSession();
    const p = session.request('turn/start', {}).catch((e) => e);
    const id = socket.lastRequest().id;
    socket.emitMessage({ id, error: { code, message: 'server error' } });
    const err = await p;
    assert.equal(isServerRejection(err), true, `${code} is a real server error`);
    assert.equal(classifyRejection(err), undefined, `${code} does not prove the request was never applied`);
  }
});

// ---------------------------------------------------------------------------
// The delivery layer must only honour the proven case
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
        return { turn: { id: 't-1' } };
      }
      return {};
    },
    turnStarts() { return this.calls.filter((c) => c.method === 'turn/start'); },
    notify() {}, close() {}, onNotification: () => () => {},
  };
}

const record = { jobId: JOB, codexThreadId: THREAD, text: `receipt [[dsh-notify:${JOB}]]` };
const base = { busyWaitMs: 0, verifyTimeoutMs: 40, verifyPollMs: 10 };

test('a server -32601 frame lets the delivery clear its marker', async () => {
  // Build the error through the REAL session so the marker is genuine.
  const { session: rpc, socket } = makeSession();
  const pending = rpc.request('turn/start', {}).catch((e) => e);
  const id = socket.lastRequest().id;
  socket.emitMessage({ id, error: { code: -32601, message: 'method not found' } });
  const realError = await pending;

  const session = stubSession({ onTurnStart: async () => { throw realError; } });
  const result = await deliverReceipt({
    session, record, ...base, beforeSubmit: async () => ({ ok: true }),
  });
  assert.equal(result.outcome, DELIVERY_OUTCOME.NOT_SUBMITTED);
  assert.equal(result.rejected, true);
});

test('a LOCAL -32601 error does not let the delivery clear its marker', async () => {
  const local = new Error('local failure');
  local.code = -32601;
  const session = stubSession({ onTurnStart: async () => { throw local; } });
  const result = await deliverReceipt({
    session, record, ...base, beforeSubmit: async () => ({ ok: true }),
  });
  assert.notEqual(result.outcome, DELIVERY_OUTCOME.NOT_SUBMITTED);
  assert.notEqual(result.rejected, true, 'a local error must never release the pending marker');
});
