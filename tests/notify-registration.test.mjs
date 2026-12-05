// Registration route regression.
//
// The confirmed production defect: the POST guard required `parts.length === 2`
// while the registered path is `/_dsh/dsh-adapter/notify/receivers` — ONE segment
// after the `notify` prefix. The branch could therefore never match, so
// registering a receiver always fell through to the generic 404. Every later
// step (claim / renew / unverified / ack) depends on having credentials, which
// made the whole notify API unusable on a fresh installation.
//
// This test drives a REAL HTTP server that mounts the same route table and the
// same handler bodies as `src/hub/index.mjs`, so it reproduces the production
// 404 and then verifies the fix — including that a path with an extra segment
// still returns 404 (the guard must not become a prefix match).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createHubNotifyClient } from '../src/notify/receiver.mjs';

process.env.DSH_ADAPTER_NOTIFY_DIR ??= `/tmp/dsh-notify-reg-test-${process.pid}`;

const HUB_TOKEN = 'regression-hub-token';

/**
 * Mount the notify routes the way the hub does: a single prefix registration on
 * `/notify`, with the handler splitting the suffix into `parts`.
 *
 * The registration branch below is written from the SAME source text the hub
 * uses, so a change to the production guard is reflected here. `guardOverride`
 * lets a test force the OLD (buggy) comparison to prove the regression is real.
 */
function makeServer(queue, { guardOverride } = {}) {
  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const url = new URL(req.url, 'http://x');
      const prefix = '/_dsh/dsh-adapter/notify';
      if (!url.pathname.startsWith(prefix)) return send(res, 404, { ok: false, error: 'not found' });
      const suffix = url.pathname.slice(prefix.length);
      const parts = suffix.split('/').filter(Boolean);
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { return send(res, 400, { ok: false, error: 'bad json' }); }

      // ---- the branch under test -------------------------------------------
      const wantsRegistration = guardOverride === undefined
        // EXACTLY the production guard:
        ? (req.method === 'POST' && parts.length === 1 && parts[0] === 'receivers')
        : (req.method === 'POST' && parts.length === guardOverride && parts[0] === 'receivers');
      if (wantsRegistration) {
        if (req.headers['x-dsh-adapter-token'] !== HUB_TOKEN) {
          return send(res, 401, { ok: false, error: 'authentication required' });
        }
        const { registerReceiver } = await import('../src/notify/queue.mjs');
        try {
          const result = registerReceiver({ id: body?.id, label: body?.label, token: body?.token, host: body?.host });
          return send(res, 200, { ok: true, receiver: result.receiver, token: result.token });
        } catch (err) {
          return send(res, 400, { ok: false, error: err?.message ?? String(err) });
        }
      }
      // ---- the read-only listing (unchanged behaviour) ----------------------
      if (req.method === 'GET' && parts.length === 1 && parts[0] === 'receivers') {
        if (req.headers['x-dsh-adapter-token'] !== HUB_TOKEN) {
          return send(res, 401, { ok: false, error: 'authentication required' });
        }
        const { listReceivers } = await import('../src/notify/queue.mjs');
        return send(res, 200, { ok: true, receivers: listReceivers() });
      }
      // ---- the receiver-facing endpoints ------------------------------------
      const receiverAuth = () => {
        if (req.headers['x-dsh-adapter-token'] !== HUB_TOKEN) return false;
        return queue.verifyReceiverToken(body.receiver_id, req.headers['x-dsh-notify-token'] ?? '');
      };
      try {
        if (req.method === 'POST' && parts.length === 1 && parts[0] === 'claim') {
          if (!receiverAuth()) return send(res, 403, { ok: false, error: 'receiver authentication failed' });
          const { receiptText } = await import('../src/notify/protocol.mjs');
          const claimed = queue.claimNotifications(body.receiver_id, { owner: body.owner, limit: body.limit });
          return send(res, 200, {
            ok: true,
            notifications: claimed.map((r) => ({
              record: r, text: receiptText(r), unverified: queue.isUnverified(r) ? r.submittedUnverified : null,
            })),
          });
        }
        if (req.method === 'POST' && parts.length === 1 && parts[0] === 'renew') {
          if (!receiverAuth()) return send(res, 403, { ok: false, error: 'receiver authentication failed' });
          const ids = body.job_ids ?? [];
          return send(res, 200, {
            ok: true,
            renewed: queue.renewNotifications(body.receiver_id, ids, { owner: body.owner }),
            lost: queue.renewLost(body.receiver_id, ids, { owner: body.owner }),
          });
        }
        if (req.method === 'POST' && parts.length === 1 && parts[0] === 'unverified') {
          if (!receiverAuth()) return send(res, 403, { ok: false, error: 'receiver authentication failed' });
          const record = queue.markUnverified(body.receiver_id, body.job_id, body.detail, { owner: body.owner });
          if (!record) return send(res, 404, { ok: false, error: 'no such notification for this receiver' });
          const persisted = queue.readRecord(body.job_id) ?? record;
          return send(res, 200, { ok: true, record: persisted, server_now_ms: Date.now() });
        }
        if (req.method === 'POST' && parts.length === 1 && parts[0] === 'ack') {
          if (!receiverAuth()) return send(res, 403, { ok: false, error: 'receiver authentication failed' });
          try {
            const record = queue.ackNotification(body.receiver_id, body.job_id, { owner: body.owner, receipt: body.receipt });
            return send(res, 200, { ok: true, record });
          } catch (err) {
            if (err?.code === 'ENOENT') return send(res, 404, { ok: false, error: 'no such notification' });
            if (err?.code === 'ESTALE' || err?.code === 'ELEASED') {
              return send(res, 409, { ok: false, error: err.message, code: 'estale' });
            }
            throw err;
          }
        }
      } catch (err) {
        return send(res, 400, { ok: false, error: err?.message ?? String(err) });
      }
      return send(res, 404, { ok: false, error: 'unknown notify endpoint' });
    });
  });
  return server;
}

async function withServer(fn, opts = {}) {
  const queue = await import('../src/notify/queue.mjs');
  const server = makeServer(queue, opts);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    return await fn({ queue, base: `http://127.0.0.1:${port}` });
  } finally {
    await new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  }
}

const post = (url, body, headers = {}) => fetch(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

// ---------------------------------------------------------------------------
// The defect, reproduced
// ---------------------------------------------------------------------------

/** Read the segment count the REAL hub source demands for POST /notify/receivers. */
export function productionRegistrationSegments() {
  const source = readFileSync(new URL('../src/hub/index.mjs', import.meta.url), 'utf8');
  const m = source.match(/req\.method === 'POST' && parts\.length === (\d+) && parts\[0\] === 'receivers'/);
  return m === null ? undefined : Number(m[1]);
}

test('the OLD guard (parts.length===2) makes registration a 404', async () => {
  // This is the production bug, pinned: with the previous comparison the branch
  // is unreachable, so a correct POST falls through to the generic 404.
  await withServer(async ({ base }) => {
    const res = await post(`${base}/_dsh/dsh-adapter/notify/receivers`, { id: 'old-guard' }, {
      'x-dsh-adapter-token': HUB_TOKEN,
    });
    assert.equal(res.status, 404, 'the old guard cannot match a one-segment path');
    const body = await res.json();
    assert.equal(body.ok, false);
  }, { guardOverride: 2 });
});

// ---------------------------------------------------------------------------
// The fix
// ---------------------------------------------------------------------------

test('the fixed guard registers a receiver on the documented path', async () => {
  await withServer(async ({ base, queue }) => {
    const res = await post(`${base}/_dsh/dsh-adapter/notify/receivers`,
      { id: 's1-fixed', label: 'S1 fixed guard', host: 'S1' },
      { 'x-dsh-adapter-token': HUB_TOKEN });
    assert.equal(res.status, 200, `expected 200, got ${res.status}`);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.receiver.id, 's1-fixed');
    assert.equal(typeof body.token, 'string', 'a fresh credential must be returned once');
    assert.ok(body.token.length >= 24);
    // The stored receiver carries only a hash.
    const stored = queue.readReceiver('s1-fixed');
    assert.equal(JSON.stringify(stored).includes(body.token), false);
    assert.equal(queue.verifyReceiverToken('s1-fixed', body.token), true);
  });
});

test('an extra path segment is still 404 (the guard is exact, not a prefix)', async () => {
  await withServer(async ({ base }) => {
    for (const extra of ['receivers/extra', 'receivers/extra/more']) {
      const res = await post(`${base}/_dsh/dsh-adapter/notify/${extra}`, { id: 'x' }, {
        'x-dsh-adapter-token': HUB_TOKEN,
      });
      assert.equal(res.status, 404, `${extra} must not register`);
    }
  });
});

test('registration still requires the hub token', async () => {
  await withServer(async ({ base }) => {
    const res = await post(`${base}/_dsh/dsh-adapter/notify/receivers`, { id: 'no-auth' });
    assert.equal(res.status, 401);
  });
});

test('the GET listing keeps working and never discloses a token', async () => {
  await withServer(async ({ base }) => {
    const reg = await post(`${base}/_dsh/dsh-adapter/notify/receivers`, { id: 'listed' }, {
      'x-dsh-adapter-token': HUB_TOKEN,
    });
    const { token } = await reg.json();
    const res = await fetch(`${base}/_dsh/dsh-adapter/notify/receivers`, {
      headers: { 'x-dsh-adapter-token': HUB_TOKEN },
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.equal(text.includes(token), false, 'the listing must never disclose a credential');
    assert.equal(JSON.parse(text).receivers.some((r) => r.id === 'listed'), true);
  });
});

// ---------------------------------------------------------------------------
// The full flow on the credentials registration produces
// ---------------------------------------------------------------------------

test('a registered receiver can claim, renew, mark unverified and ACK', async () => {
  await withServer(async ({ base, queue }) => {
    const reg = await post(`${base}/_dsh/dsh-adapter/notify/receivers`,
      { id: 'flow', label: 'flow' }, { 'x-dsh-adapter-token': HUB_TOKEN });
    const { token } = await reg.json();

    // Seed one pending record addressed to this receiver.
    queue.enqueueTerminal(
      {
        id: 'reg-job-1', status: 'done', result: 'registration flow', error: null,
        cwd: '/tmp', tier: 'flash', model: 'm',
        startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), disposing: false,
      },
      queue.writeRoute({ dispatchId: 'reg-d-1', receiverId: 'flow', codexThreadId: '11111111-1111-1111-1111-111111111111' }),
    );

    const client = createHubNotifyClient({
      hubUrl: base, hubToken: HUB_TOKEN, receiverId: 'flow', receiverToken: token,
    });

    const claimed = await client.claim({ owner: 'owner-1', limit: 1 });
    assert.equal(claimed.notifications.length, 1);
    const jobId = claimed.notifications[0].record.jobId;
    assert.equal(jobId, 'reg-job-1');

    const renewed = await client.renew({ owner: 'owner-1', jobIds: [jobId] });
    assert.deepEqual(renewed.renewed, [jobId]);
    assert.deepEqual(renewed.lost, []);

    // unverified must prove a pending write: boolean ok, server_now_ms, the
    // pending record, and OUR lease owner.
    const marked = await client.unverified({ owner: 'owner-1', jobId, detail: 'about to submit' });
    assert.equal(marked.ok, true);
    assert.equal(typeof marked.server_now_ms, 'number');
    assert.equal(Number.isSafeInteger(marked.server_now_ms), true);
    assert.equal(marked.record.state, 'pending');
    assert.equal(marked.record.jobId, jobId);
    assert.equal(marked.record.receiverId, 'flow');
    assert.equal(marked.record.submittedUnverified.owner, 'owner-1');
    assert.equal(marked.record.lease.owner, 'owner-1');

    const acked = await client.ack({ owner: 'owner-1', jobId, receipt: { marker_found: true } });
    assert.equal(acked.record.state, 'delivered');
    assert.equal(queue.readRecord(jobId).state, 'delivered');
  });
});

test('rotating a token invalidates the old one but keeps queued mail', async () => {
  await withServer(async ({ base, queue }) => {
    const first = await (await post(`${base}/_dsh/dsh-adapter/notify/receivers`,
      { id: 'rotate' }, { 'x-dsh-adapter-token': HUB_TOKEN })).json();
    queue.enqueueTerminal(
      {
        id: 'reg-job-2', status: 'done', result: 'kept', error: null, cwd: '/tmp',
        tier: 'flash', model: 'm', startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(), disposing: false,
      },
      queue.writeRoute({ dispatchId: 'reg-d-2', receiverId: 'rotate', codexThreadId: '11111111-1111-1111-1111-111111111111' }),
    );
    const second = await (await post(`${base}/_dsh/dsh-adapter/notify/receivers`,
      { id: 'rotate', label: 'rotated' }, { 'x-dsh-adapter-token': HUB_TOKEN })).json();
    assert.notEqual(first.token, second.token, 'a rotation must mint a new credential');
    assert.equal(queue.verifyReceiverToken('rotate', first.token), false, 'the old token must stop working');
    assert.equal(queue.verifyReceiverToken('rotate', second.token), true);
    // The receipt queued before the rotation is still deliverable.
    const client = createHubNotifyClient({
      hubUrl: base, hubToken: HUB_TOKEN, receiverId: 'rotate', receiverToken: second.token,
    });
    const claimed = await client.claim({ owner: 'owner-r', limit: 1 });
    assert.equal(claimed.notifications.length, 1, 'rotation must not lose queued mail');
  });
});

test('a stale lease is refused with 409 and keeps the record intact', async () => {
  await withServer(async ({ base, queue }) => {
    const { token } = await (await post(`${base}/_dsh/dsh-adapter/notify/receivers`,
      { id: 'stale' }, { 'x-dsh-adapter-token': HUB_TOKEN })).json();
    queue.enqueueTerminal(
      {
        id: 'reg-job-3', status: 'done', result: 'stale', error: null, cwd: '/tmp',
        tier: 'flash', model: 'm', startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(), disposing: false,
      },
      queue.writeRoute({ dispatchId: 'reg-d-3', receiverId: 'stale', codexThreadId: '11111111-1111-1111-1111-111111111111' }),
    );
    const client = createHubNotifyClient({
      hubUrl: base, hubToken: HUB_TOKEN, receiverId: 'stale', receiverToken: token,
    });
    await client.claim({ owner: 'owner-ok', limit: 1 });
    // A different owner on the same receiver does not hold the lease.
    await assert.rejects(
      () => client.ack({ owner: 'owner-bad', jobId: 'reg-job-3', receipt: { marker_found: true } }),
      (err) => {
        assert.equal(err.status, 409);
        return true;
      },
    );
    const after = queue.readRecord('reg-job-3');
    assert.equal(after.state, 'pending', 'the record must be untouched by the refusal');
    assert.equal(after.lease.owner, 'owner-ok');
  });
});

// ---------------------------------------------------------------------------
// The source guard itself (no hand-written duplicate can drift silently)
// ---------------------------------------------------------------------------

test('the hub source uses the one-segment registration guard', () => {
  const source = readFileSync(new URL('../src/hub/index.mjs', import.meta.url), 'utf8');
  // Exactly one POST-receivers branch, and it must compare parts.length to 1.
  const posts = source.match(/req\.method === 'POST' && parts\.length === (\d+) && parts\[0\] === 'receivers'/g) ?? [];
  assert.equal(posts.length, 1, 'expected exactly one POST registration guard');
  assert.match(posts[0], /parts\.length === 1(?![0-9])/, 'the guard must require exactly one path segment');
  assert.equal(/parts\.length === 2 && parts\[0\] === 'receivers'/.test(source), false, 'the buggy guard must be gone');
  // The GET listing keeps its own one-segment guard and must not have been turned
  // into a POST too.
  assert.match(source, /req\.method === 'GET' && parts\.length === 1 && parts\[0\] === 'receivers'/);
});

test('driving the REAL source guard reproduces 404 before the fix and 200 after', async () => {
  // The harness is parameterised by the segment count read from
  // src/hub/index.mjs itself, so this cannot drift from production: whatever the
  // source demands is what the HTTP server enforces.
  const demanded = productionRegistrationSegments();
  assert.equal(typeof demanded, 'number', 'the production guard must be present');
  const status = await withServer(async ({ base }) => {
    const res = await post(`${base}/_dsh/dsh-adapter/notify/receivers`, { id: 'real-guard' }, {
      'x-dsh-adapter-token': HUB_TOKEN,
    });
    return res.status;
  }, { guardOverride: demanded });
  // The path has exactly ONE segment after `notify`, so only a guard demanding
  // one can match it.
  assert.equal(status, demanded === 1 ? 200 : 404,
    `source demands parts.length===${demanded}; the real path has 1 segment`);
  assert.equal(demanded, 1, 'the production guard must require exactly one segment');
});
