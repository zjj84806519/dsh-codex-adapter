// Regression for the Hub write-proof. Written against the PREVIOUS release,
// where the check passed on all of these:
//
//   * `verifyMarkerWrite` never looked at `ok` or `record.state`, so a reply
//     with no `ok` at all, or `ok: "false"` (a STRING), was accepted;
//   * a record that had already settled (`state !== 'pending'`) was accepted;
//   * and, worst of all, when the marker write request itself failed AFTER being
//     sent (timeout, dropped connection, corrupt JSON), the failure came back as
//     `submitted: false` and was swallowed by the clear-marker path — clearing a
//     marker that the hub may well have persisted.
//
// The rule under test: a `turn/start` may only happen when the HTTP call
// succeeded, the body is a non-array object, `ok === true` (boolean), and the
// returned record is still `state === 'pending'` and matches this job, receiver,
// marker owner and lease owner. Anything else: zero turn, zero clear.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { runReceiver, verifyMarkerWrite } from '../src/notify/receiver.mjs';
import { createHubNotifyClient } from '../src/notify/receiver.mjs';

const THREAD = '11111111-1111-1111-1111-111111111111';
const JOB = 'hub-proof-1';
const RECV = 'recv-a';
const ITEM = 'functionCallOutput';
const TOOL = 'dsh_worker_notify';
const HUB_TOKEN = 'hub-token';

const receiptItem = (jobId) => ({ id: 'i-1', type: ITEM, name: TOOL, output: `r [[dsh-notify:${jobId}]]` });

function manualHeartbeatFactory() {
  const created = [];
  const factory = ({ renew, owner, jobIds, onLost }) => {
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
 * A REAL HTTP hub stub driven through the actual `createHubNotifyClient`, so the
 * status codes, body parsing and timeouts are the production ones. `onUnverified`
 * decides exactly what the marker endpoint does.
 */
async function startHub({ onUnverified, owner, jobId = JOB }) {
  const calls = { ack: [], fail: [], unverified: 0, clearUnverified: 0, claim: 0, renew: 0 };
  let served = false;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = (status, body, { raw: rawBody, hang, destroy } = {}) => {
        if (destroy) { req.destroy(); return; }
        if (hang) return; // never answer -> client timeout
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(rawBody !== undefined ? rawBody : JSON.stringify(body));
      };
      if (req.headers['x-dsh-adapter-token'] !== HUB_TOKEN) return send(401, { ok: false, error: 'authentication required' });
      const path = new URL(req.url, 'http://x').pathname.replace('/_dsh/dsh-adapter/notify', '');
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { return send(400, { ok: false, error: 'bad json' }); }
      const receiverOk = req.headers['x-dsh-notify-token'] === 'recv-token';
      if (!receiverOk) return send(403, { ok: false, error: 'receiver authentication failed' });
      const pendingRecord = () => ({
        jobId, receiverId: RECV, state: 'pending',
        submittedUnverified: { owner: body.owner, at: new Date().toISOString() },
        lease: { owner: body.owner, until: new Date(Date.now() + 180_000).toISOString() },
      });
      if (path === '/claim') {
        calls.claim += 1;
        if (served) return send(200, { ok: true, notifications: [] });
        served = true;
        return send(200, {
          ok: true,
          notifications: [{ record: { jobId, codexThreadId: THREAD, status: 'done' }, text: `r [[dsh-notify:${jobId}]]`, unverified: null }],
        });
      }
      if (path === '/renew') {
        calls.renew += 1;
        const ids = body.job_ids ?? [];
        return send(200, { ok: true, renewed: ids, lost: [] });
      }
      if (path === '/unverified') {
        calls.unverified += 1;
        return onUnverified({ send, body, record: pendingRecord() });
      }
      if (path === '/clear-unverified') { calls.clearUnverified += 1; return send(200, { ok: true, record: pendingRecord() }); }
      if (path === '/ack') { calls.ack.push(body); return send(200, { ok: true, record: { ...pendingRecord(), state: 'delivered' } }); }
      if (path === '/fail') { calls.fail.push(body); return send(200, { ok: true, record: pendingRecord() }); }
      return send(404, { ok: false, error: 'unknown' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const hubUrl = `http://127.0.0.1:${port}`;
  const hub = createHubNotifyClient({
    hubUrl, hubToken: HUB_TOKEN, receiverId: RECV, receiverToken: 'recv-token',
    timeoutMs: 400,
  });
  return {
    hub, calls, hubUrl,
    close: () => new Promise((r) => {
      server.closeAllConnections?.();
      server.close(r);
    }),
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

/** Run the real receiver for a bounded number of attempts. */
async function runBounded({ hubUrl, session, maxAttempts = 1, verifyFirstWaitMs = 40 }) {
  const controller = new AbortController();
  let attempts = 0;
  const hardStop = setTimeout(() => controller.abort(), 8_000);
  try {
    await runReceiver({
      binding: { receiverId: RECV, hubUrl },
      hubToken: HUB_TOKEN,
      receiverToken: 'recv-token',
      codexCommand: 'codex',
      pollMs: 5, renewEveryMs: 30_000, busyWaitMs: 500, busyPollMs: 5,
      verifyFirstWaitMs,
      log: () => {},
      connect: async () => session,
      signal: controller.signal,
      heartbeatFactory: manualHeartbeatFactory(),
      onAttemptDone: async () => { attempts += 1; if (attempts >= maxAttempts) controller.abort(); },
    });
  } finally {
    clearTimeout(hardStop);
  }
  return attempts;
}

// ---------------------------------------------------------------------------
// verifyMarkerWrite: the envelope must prove a PENDING write
// ---------------------------------------------------------------------------

test('verifyMarkerWrite rejects a missing, non-boolean or string ok', () => {
  const good = (over = {}) => ({
    ok: true,
    record: {
      jobId: JOB, receiverId: RECV, state: 'pending',
      submittedUnverified: { owner: 'o1' },
      lease: { owner: 'o1', until: new Date(Date.now() + 60_000).toISOString() },
    },
    ...over,
  });
  const expected = { jobId: JOB, receiverId: RECV, owner: 'o1' };
  assert.equal(verifyMarkerWrite(good(), expected), undefined, 'the control case must pass');
  // The previous release accepted all of these.
  assert.ok(verifyMarkerWrite(good({ ok: undefined }), expected), 'missing ok must fail');
  assert.ok(verifyMarkerWrite(good({ ok: 'false' }), expected), 'a string ok must fail');
  assert.ok(verifyMarkerWrite(good({ ok: 'true' }), expected), 'a string "true" must fail');
  assert.ok(verifyMarkerWrite(good({ ok: 1 }), expected), 'a numeric ok must fail');
  assert.ok(verifyMarkerWrite(good({ ok: false }), expected), 'ok=false must fail');
  // A settled record is not a pending write.
  const notPending = good();
  notPending.record.state = 'delivered';
  assert.ok(verifyMarkerWrite(notPending, expected), 'a non-pending record must fail');
  const noState = good();
  delete noState.record.state;
  assert.ok(verifyMarkerWrite(noState, expected), 'a record without state must fail');
});

test('verifyMarkerWrite rejects a non-object or array body', () => {
  const expected = { jobId: JOB, receiverId: RECV, owner: 'o1' };
  for (const body of [null, undefined, [], 'nope', 42, true]) {
    assert.ok(verifyMarkerWrite(body, expected), `body ${JSON.stringify(body)} must be refused`);
  }
});

// ---------------------------------------------------------------------------
// The write itself must authorise a turn only on a proven pending record
// ---------------------------------------------------------------------------

const refusalCases = [
  ['missing ok', ({ send, record }) => send(200, { record })],
  ['string ok "false"', ({ send, record }) => send(200, { ok: 'false', record })],
  ['string ok "true"', ({ send, record }) => send(200, { ok: 'true', record })],
  ['ok false', ({ send, record }) => send(200, { ok: false, record })],
  ['non-pending record', ({ send, record }) => send(200, { ok: true, record: { ...record, state: 'delivered' } })],
  ['record without state', ({ send, record }) => { const r = { ...record }; delete r.state; return send(200, { ok: true, record: r }); }],
  ['array body', ({ send }) => send(200, [])],
  ['corrupt JSON', ({ send }) => send(200, null, { raw: '{"ok":true,' })],
  ['empty body', ({ send }) => send(200, null, { raw: '' })],
  ['HTTP 500', ({ send, record }) => send(500, { ok: false, error: 'boom', record })],
  ['connection dropped', ({ send }) => send(200, null, { destroy: true })],
];

for (const [label, onUnverified] of refusalCases) {
  test(`the marker write cannot authorise a turn: ${label}`, async () => {
    const session = stubSession();
    const { hub, calls, hubUrl, close } = await startHub({ onUnverified });
    try {
      await runBounded({ hubUrl, session, maxAttempts: 1 });
    } finally {
      await close();
    }
    assert.ok(calls.unverified >= 1, 'the write was attempted');
    assert.equal(session.turnStarts().length, 0, `${label}: no turn may be started`);
    assert.equal(calls.ack.length, 0, `${label}: nothing may be acknowledged`);
    assert.equal(calls.clearUnverified, 0, `${label}: the marker must NOT be cleared`);
  });
}

test('a marker write that times out sends nothing and clears nothing', async () => {
  const session = stubSession();
  const { calls, hubUrl, close } = await startHub({
    // Answer never arrives within the client timeout.
    onUnverified: ({ send }) => send(200, null, { hang: true }),
  });
  try {
    await runBounded({ hubUrl, session, maxAttempts: 1 });
  } finally {
    await close();
  }
  assert.equal(session.turnStarts().length, 0, 'a timed-out write must not authorise a turn');
  assert.equal(calls.clearUnverified, 0, 'and must not clear a marker that may be on disk');
});

test('a proven pending write still delivers exactly once (control)', async () => {
  const session = stubSession();
  const { calls, hubUrl, close } = await startHub({
    onUnverified: ({ send, record }) => send(200, { ok: true, record, server_now_ms: Date.now() }),
  });
  try {
    await runBounded({ hubUrl, session, maxAttempts: 2 });
  } finally {
    await close();
  }
  assert.equal(session.turnStarts().length, 1);
  assert.equal(calls.ack.length, 1);
});

test('a 409 on the marker write abandons without clearing or sending', async () => {
  // A stale lease: the attempt must simply give up. It must NOT clear (that would
  // let a superseded attempt invite a resubmit) and must NOT send.
  const session = stubSession();
  const { calls, hubUrl, close } = await startHub({
    onUnverified: ({ send }) => send(409, { ok: false, error: 'stale lease', code: 'estale' }),
  });
  try {
    await runBounded({ hubUrl, session, maxAttempts: 1 });
  } finally {
    await close();
  }
  assert.equal(session.turnStarts().length, 0);
  assert.equal(calls.clearUnverified, 0);
  assert.equal(calls.ack.length, 0);
});

test('after a refused write, a later claim with a persisted marker only reads history', async () => {
  // The doubt is on disk; the next attempt must look for the receipt and ACK it,
  // never submit. Here the receipt IS present, so it is ACKed once.
  const session = stubSession();
  // Make the chat already contain our receipt (as if the write's turn had landed).
  const inner = session.request.bind(session);
  session.request = async (method, params) => {
    if (method === 'thread/read') return { thread: { id: THREAD, status: { type: 'idle' }, turns: [{ items: [receiptItem(JOB)] }] } };
    return inner(method, params);
  };
  const { calls, hubUrl, close } = await startHub({
    onUnverified: ({ send, record }) => send(200, { ok: true, record: { ...record, state: 'delivered' } }),
  });
  try {
    await runBounded({ hubUrl, session, maxAttempts: 2 });
  } finally {
    await close();
  }
  assert.equal(session.turnStarts().length, 0, 'the existing receipt must be confirmed, not resubmitted');
  assert.equal(calls.ack.length, 1);
});
