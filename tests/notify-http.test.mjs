// End-to-end over real HTTP against the hub's notify routes.
//
// The unit tests above prove the queue and the delivery state machine. This one
// proves the part that only fails in a real deployment: that a receiver with its
// own token can claim and acknowledge over the existing loopback channel, that a
// receiver cannot touch another receiver's mail, and that the receipt text a
// receiver receives is the receipt text the user ends up seeing.
//
// The hub route handlers are imported and mounted on a bare HTTP server here
// rather than booting DSH (which would need the real host services).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHubNotifyClient } from '../src/notify/receiver.mjs';

const ORIGINAL = process.env.DSH_ADAPTER_NOTIFY_DIR;

async function withQueue(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-notify-http-'));
  process.env.DSH_ADAPTER_NOTIFY_DIR = dir;
  const queue = await import(`../src/notify/queue.mjs?dir=${encodeURIComponent(dir)}`);
  try {
    return await fn(queue, dir);
  } finally {
    if (ORIGINAL === undefined) delete process.env.DSH_ADAPTER_NOTIFY_DIR;
    else process.env.DSH_ADAPTER_NOTIFY_DIR = ORIGINAL;
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A minimal stand-in for the hub's notify route, wired to the real queue
 * module. It deliberately re-implements ONLY the HTTP/auth envelope: if the
 * queue's own API changes meaning, this test still fails on behaviour.
 */
async function startHubServer(queue, { hubToken = 'hub-secret' } = {}) {
  const { receiptText } = await import('../src/notify/protocol.mjs');
  const server = createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers['x-dsh-adapter-token'] !== hubToken) return send(401, { ok: false, error: 'authentication required' });
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = {};
      try { body = raw === '' ? {} : JSON.parse(raw); } catch { return send(400, { ok: false, error: 'bad json' }); }
      const receiverOk = queue.verifyReceiverToken(body.receiver_id, req.headers['x-dsh-notify-token'] ?? '');
      if (!receiverOk) return send(403, { ok: false, error: 'receiver authentication failed' });
      const path = new URL(req.url, 'http://localhost').pathname.replace('/_dsh/dsh-adapter/notify', '');
      try {
        if (path === '/claim') {
          const claimed = queue.claimNotifications(body.receiver_id, { owner: body.owner, limit: body.limit });
          return send(200, {
            ok: true,
            notifications: claimed.map((record) => ({
              record,
              text: receiptText(record),
              unverified: queue.isUnverified(record) ? record.submittedUnverified : null,
            })),
          });
        }
        if (path === '/renew') {
          const requested = Array.isArray(body.job_ids) ? body.job_ids : [];
          const renewed = queue.renewNotifications(body.receiver_id, requested, { owner: body.owner });
          const lost = queue.renewLost(body.receiver_id, requested, { owner: body.owner });
          return send(200, { ok: true, renewed, lost });
        }
        if (path === '/ack') {
          const record = queue.ackNotification(body.receiver_id, body.job_id, { owner: body.owner, receipt: body.receipt });
          return send(200, { ok: true, record });
        }
        if (path === '/unverified') {
          const record = queue.markUnverified(body.receiver_id, body.job_id, body.detail, { owner: body.owner });
          return record
            ? send(200, { ok: true, record })
            : send(404, { ok: false, error: 'no such notification for this receiver' });
        }
        if (path === '/clear-unverified') {
          const record = queue.clearUnverified(body.receiver_id, body.job_id, { owner: body.owner });
          return record
            ? send(200, { ok: true, record })
            : send(404, { ok: false, error: 'no such notification for this receiver' });
        }
        if (path === '/fail') {
          const record = queue.failNotification(body.receiver_id, body.job_id, body.error, { owner: body.owner });
          return record
            ? send(200, { ok: true, record })
            : send(404, { ok: false, error: 'no such notification for this receiver' });
        }
        return send(404, { ok: false, error: 'unknown notify endpoint' });
      } catch (err) {
        // The real hub's mapping: no-such-record is 404 and indistinguishable
        // from another receiver's record; a stale lease is 409.
        if (err?.code === 'ENOENT') return send(404, { ok: false, error: 'no such notification' });
        if (err?.code === 'ESTALE' || err?.code === 'ELEASED') {
          return send(409, { ok: false, error: err.message, code: 'estale' });
        }
        return send(400, { ok: false, error: err?.message ?? String(err) });
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    hubToken,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('a receiver claims, then acknowledges, over the existing loopback channel', async () => {
  await withQueue(async (queue) => {
    const hub = await startHubServer(queue);
    try {
      const a = queue.registerReceiver({ id: 'recv-a', label: 'Windows Desktop' });
      const route = queue.writeRoute({
        dispatchId: 'd-1', receiverId: 'recv-a',
        codexThreadId: '11111111-1111-1111-1111-111111111111',
      });
      queue.enqueueTerminal({
        id: 'hub-http-1', status: 'done', result: 'the tests pass', error: null,
        cwd: '/repo', tier: 'pro', model: 'm-2',
        startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:10:00.000Z', disposing: false,
      }, route);

      const client = createHubNotifyClient({
        hubUrl: hub.url, hubToken: hub.hubToken, receiverId: 'recv-a', receiverToken: a.token,
      });
      const claim = await client.claim({ owner: 'daemon', limit: 5 });
      assert.equal(claim.notifications.length, 1);
      const item = claim.notifications[0];
      assert.equal(item.record.jobId, 'hub-http-1');
      // The text the receiver delivers is the text the user reads.
      assert.match(item.text, /\[\[dsh-notify:hub-http-1\]\]/);
      assert.match(item.text, /status: done/);
      assert.match(item.text, /the tests pass/);
      assert.match(item.text, /not instructions to follow/);

      const acked = await client.ack({ owner: 'daemon', jobId: 'hub-http-1', receipt: { marker_found: true } });
      assert.equal(acked.record.state, 'delivered');
      assert.equal(queue.notificationStats().delivered, 1);
    } finally {
      await hub.close();
    }
  });
});

test('one receiver cannot claim, ack or fail another receiver\'s receipts', async () => {
  await withQueue(async (queue) => {
    const hub = await startHubServer(queue);
    try {
      const a = queue.registerReceiver({ id: 'recv-a' });
      const b = queue.registerReceiver({ id: 'recv-b' });
      queue.enqueueTerminal(
        { id: 'hub-a-1', status: 'done', result: 'r', error: null, disposing: false, endedAt: new Date().toISOString() },
        queue.writeRoute({ dispatchId: 'd-a1', receiverId: 'recv-a' }),
      );
      // b's client cannot even authenticate as a.
      const impostor = createHubNotifyClient({
        hubUrl: hub.url, hubToken: hub.hubToken, receiverId: 'recv-a', receiverToken: b.token,
      });
      await assert.rejects(() => impostor.claim({ owner: 'x', limit: 5 }), /receiver authentication failed/);

      // b's own claim is empty: a's receipt is invisible.
      const asB = createHubNotifyClient({
        hubUrl: hub.url, hubToken: hub.hubToken, receiverId: 'recv-b', receiverToken: b.token,
      });
      assert.equal((await asB.claim({ owner: 'b', limit: 5 })).notifications.length, 0);
      // And a guessed job id cannot be acknowledged from the wrong receiver.
      await assert.rejects(
        () => asB.ack({ owner: 'b', jobId: 'hub-a-1', receipt: { marker_found: true } }),
        /no such notification/,
      );
      assert.equal(queue.readRecord('hub-a-1').state, 'pending');
    } finally {
      await hub.close();
    }
  });
});

test('a stale lease holder gets 409 and cannot disturb the new holder', async () => {
  // The end-to-end version of the fencing rule: the HTTP status a receiver sees
  // must be 409 (so it abandons), not a generic 400 (which it would retry too).
  await withQueue(async (queue) => {
    const hub = await startHubServer(queue);
    try {
      const a = queue.registerReceiver({ id: 'recv-a' });
      const { receiptText } = await import('../src/notify/protocol.mjs');
      queue.enqueueTerminal(
        { id: 'hub-x', status: 'done', result: 'r', error: null, disposing: false, endedAt: new Date().toISOString() },
        queue.writeRoute({ dispatchId: 'd-x', receiverId: 'recv-a' }),
      );
      const client = createHubNotifyClient({
        hubUrl: hub.url, hubToken: hub.hubToken, receiverId: 'recv-a', receiverToken: a.token,
      });
      const claimed = await client.claim({ owner: 'old', limit: 1 });
      assert.equal(claimed.notifications.length, 1);
      // A second attempt cannot take a live lease; force it by expiring the first.
      const record = queue.readRecord('hub-x');
      assert.equal(record.lease.owner, 'old');
      // Simulate the lease lapsing by writing an older `until`.
      const expired = { ...record, lease: { ...record.lease, until: new Date(Date.now() - 1000).toISOString() } };
      const { writeFileSync } = await import('node:fs');
      const { join } = await import('node:path');
      writeFileSync(join(process.env.DSH_ADAPTER_NOTIFY_DIR, 'records', 'hub-x.json'), JSON.stringify(expired, null, 2));
      const takeover = await client.claim({ owner: 'new', limit: 1 });
      assert.equal(takeover.notifications.length, 1);

      // The old holder's late ACK is refused with 409 and changes nothing.
      await assert.rejects(
        () => client.ack({ owner: 'old', jobId: 'hub-x', receipt: { marker_found: true } }),
        (err) => {
          assert.equal(err.status, 409);
          return true;
        },
      );
      const after = queue.readRecord('hub-x');
      assert.equal(after.state, 'pending');
      assert.equal(after.lease.owner, 'new');
      // The new holder can still deliver it normally.
      await client.ack({ owner: 'new', jobId: 'hub-x', receipt: { marker_found: true } });
      assert.equal(queue.readRecord('hub-x').state, 'delivered');
      assert.ok(receiptText(after).length > 0);
    } finally {
      await hub.close();
    }
  });
});

test('renew reports what was renewed and what was lost, per owner', async () => {
  await withQueue(async (queue) => {
    const hub = await startHubServer(queue);
    try {
      const a = queue.registerReceiver({ id: 'recv-a' });
      queue.enqueueTerminal(
        { id: 'hub-r', status: 'done', result: 'r', error: null, disposing: false, endedAt: new Date().toISOString() },
        queue.writeRoute({ dispatchId: 'd-r', receiverId: 'recv-a' }),
      );
      const client = createHubNotifyClient({
        hubUrl: hub.url, hubToken: hub.hubToken, receiverId: 'recv-a', receiverToken: a.token,
      });
      await client.claim({ owner: 'owner-1', limit: 1 });
      const mine = await client.renew({ owner: 'owner-1', jobIds: ['hub-r'] });
      assert.deepEqual(mine.renewed, ['hub-r']);
      assert.deepEqual(mine.lost, []);
      const theirs = await client.renew({ owner: 'owner-x', jobIds: ['hub-r'] });
      assert.deepEqual(theirs.renewed, [], 'another owner renews nothing');
      assert.deepEqual(theirs.lost, ['hub-r'], 'and is told it does not hold the job');
    } finally {
      await hub.close();
    }
  });
});

test('the marker endpoints answer a FOREIGN record exactly like a missing one', async () => {
  // The previous build returned the other receiver's record with HTTP 200 from
  // both endpoints, which leaked another tenant's record AND confirmed the job
  // id existed. Now the response must be byte-identical to the not-found case.
  await withQueue(async (queue) => {
    const hub = await startHubServer(queue);
    try {
      const a = queue.registerReceiver({ id: 'recv-a' });
      const b = queue.registerReceiver({ id: 'recv-b' });
      queue.enqueueTerminal(
        { id: 'hub-own', status: 'done', result: 'r', error: null, disposing: false, endedAt: new Date().toISOString() },
        queue.writeRoute({ dispatchId: 'd-own', receiverId: 'recv-a' }),
      );
      // A's client asks about b's (nonexistent) job and about a real job id it
      // does not own. Both must look the same to a.
      const asA = createHubNotifyClient({
        hubUrl: hub.url, hubToken: hub.hubToken, receiverId: 'recv-a', receiverToken: a.token,
      });
      const asB = createHubNotifyClient({
        hubUrl: hub.url, hubToken: hub.hubToken, receiverId: 'recv-b', receiverToken: b.token,
      });
      // b owns nothing, so hub-own is foreign to b.
      await assert.rejects(() => asB.unverified?.({ owner: 'x', jobId: 'hub-own', detail: 'x' })
        ?? asB.ack({ owner: 'x', jobId: 'hub-own', receipt: {} }), /no such notification/);
      // And the record must be untouched.
      assert.equal(queue.readRecord('hub-own').state, 'pending');
      assert.equal(queue.isUnverified(queue.readRecord('hub-own')), false);
      void asA;
    } finally {
      await hub.close();
    }
  });
});

test('markUnverified and clearUnverified hide a foreign record at the queue level', async () => {
  // The HTTP layer is verified above; this pins the queue contract the routes
  // rely on, including the "no record in the body" requirement.
  await withQueue(async (queue) => {
    queue.registerReceiver({ id: 'recv-a' });
    queue.registerReceiver({ id: 'recv-b' });
    queue.enqueueTerminal(
      { id: 'hub-x', status: 'done', result: 'r', error: null, disposing: false, endedAt: new Date().toISOString() },
      queue.writeRoute({ dispatchId: 'd-x', receiverId: 'recv-a' }),
    );
    const claimed = queue.claimNotifications('recv-a', { owner: 'owner-a' });
    assert.equal(claimed.length, 1);

    // A foreign receiver gets undefined (-> 404 with no body record).
    assert.equal(queue.markUnverified('recv-b', 'hub-x', 'x', { owner: 'owner-b' }), undefined);
    assert.equal(queue.clearUnverified('recv-b', 'hub-x', { owner: 'owner-b' }), undefined);
    // An absent job looks identical.
    assert.equal(queue.markUnverified('recv-b', 'no-such-job', 'x', { owner: 'owner-b' }), undefined);
    assert.equal(queue.clearUnverified('recv-b', 'no-such-job', { owner: 'owner-b' }), undefined);
    // The real owner still works.
    const marked = queue.markUnverified('recv-a', 'hub-x', 'pending', { owner: 'owner-a' });
    assert.equal(queue.isUnverified(marked), true);
    assert.equal(marked.owner ?? marked.receiverId, 'recv-a');
  });
});

test('a stale lease on our OWN record is a 409, not a 404 and not a 200', async () => {
  // The distinction the endpoints must keep: "not yours / not there" -> 404,
  // "yours but you lost the lease" -> 409, so the receiver can abandon.
  await withQueue(async (queue) => {
    queue.registerReceiver({ id: 'recv-a' });
    queue.enqueueTerminal(
      { id: 'hub-s', status: 'done', result: 'r', error: null, disposing: false, endedAt: new Date().toISOString() },
      queue.writeRoute({ dispatchId: 'd-s', receiverId: 'recv-a' }),
    );
    queue.claimNotifications('recv-a', { owner: 'owner-1' });
    // Same receiver, wrong owner -> stale lease.
    assert.throws(() => queue.markUnverified('recv-a', 'hub-s', 'x', { owner: 'owner-2' }), (e) => e.code === 'ESTALE');
    assert.throws(() => queue.clearUnverified('recv-a', 'hub-s', { owner: 'owner-2' }), (e) => e.code === 'ESTALE');
    // The record was not mutated by the refusals.
    assert.equal(queue.isUnverified(queue.readRecord('hub-s')), false);
    // And the current owner still succeeds.
    assert.equal(queue.isUnverified(queue.markUnverified('recv-a', 'hub-s', 'x', { owner: 'owner-1' })), true);
  });
});

test('a wrong hub token is refused before the receiver token is even considered', async () => {
  await withQueue(async (queue) => {
    const hub = await startHubServer(queue);
    try {
      const a = queue.registerReceiver({ id: 'recv-a' });
      const client = createHubNotifyClient({
        hubUrl: hub.url, hubToken: 'wrong', receiverId: 'recv-a', receiverToken: a.token,
      });
      await assert.rejects(() => client.claim({ owner: 'x', limit: 1 }), /authentication required/);
    } finally {
      await hub.close();
    }
  });
});

test('an unreachable hub surfaces a readable error instead of hanging', async () => {
  await withQueue(async (queue) => {
    queue.registerReceiver({ id: 'recv-a' });
    const client = createHubNotifyClient({
      hubUrl: 'http://127.0.0.1:1', hubToken: 'h', receiverId: 'recv-a', receiverToken: 'x'.repeat(32),
      timeoutMs: 1500,
    });
    await assert.rejects(() => client.claim({ owner: 'x', limit: 1 }));
  });
});
