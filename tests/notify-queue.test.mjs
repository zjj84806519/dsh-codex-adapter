// The durable queue is what makes a receipt survive a cancel, a timeout, a
// dead receiver and a hub restart. Each of those is a way a deployment can lose
// a notification, so each is a test here.
//
// The queue writes under $DSH_ADAPTER_NOTIFY_DIR, so every test gets its own
// temp directory and nothing touches a real profile.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NOTIFY_RETENTION_MS } from '../src/notify/protocol.mjs';

const ORIGINAL = process.env.DSH_ADAPTER_NOTIFY_DIR;

/** Point the queue at a throwaway directory for the duration of `fn`. */
async function withQueueRoot(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-notify-queue-'));
  process.env.DSH_ADAPTER_NOTIFY_DIR = dir;
  // Fresh module instance per test: the module reads the env var through a
  // function, but a shared import cache would still be fine — being explicit
  // keeps these tests independent of each other's writes.
  const mod = await import(`../src/notify/queue.mjs?dir=${encodeURIComponent(dir)}`);
  try {
    return await fn(mod, dir);
  } finally {
    process.env.DSH_ADAPTER_NOTIFY_DIR = ORIGINAL;
    if (ORIGINAL === undefined) delete process.env.DSH_ADAPTER_NOTIFY_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
}

const route = (over = {}) => ({
  dispatchId: 'dispatch-1', receiverId: 'recv-a', codexThreadId: '11111111-1111-1111-1111-111111111111', ...over,
});

const terminalView = (over = {}) => ({
  id: 'hub-1-aa-bb', status: 'done', result: 'the tests pass', error: null,
  cwd: '/repo', tier: 'flash', model: 'm-1', startedAt: '2026-01-01T00:00:00.000Z',
  endedAt: '2026-01-01T00:05:00.000Z', disposing: false, ...over,
});

test('a terminal job is queued exactly once, keyed by job id', async () => {
  await withQueueRoot(async (q) => {
    const r = q.writeRoute(route());
    const first = q.enqueueTerminal(terminalView(), r);
    assert.equal(first.created, true);
    assert.equal(first.record.state, 'pending');
    assert.equal(first.record.receiverId, 'recv-a');
    assert.equal(first.record.status, 'done');
    // The publish loop runs on every state change; a second call must not
    // overwrite the stored receipt with a later, emptier view.
    const second = q.enqueueTerminal(terminalView({ result: '' }), r);
    assert.equal(second.created, false);
    assert.equal(second.record.summary, 'the tests pass');
    assert.equal(q.listRecords().length, 1);
    assert.equal(q.readRoute('dispatch-1').settled, true);
  });
});

test('every terminal cause is covered: done, failed, cancelled, timeout, startup failure', async () => {
  await withQueueRoot(async (q) => {
    const cases = [
      ['hub-done', { status: 'done', result: 'ok' }, undefined, 'done'],
      ['hub-failed', { status: 'failed', error: 'boom' }, undefined, 'failed'],
      ['hub-cancel', { status: 'cancelled', error: 'cancelled by request' }, undefined, 'cancelled'],
      ['hub-timeout', { status: 'failed', error: 'timed out after 60s' }, 'timeout', 'timeout'],
      ['hub-startfail', { status: 'failed', error: 'never started' }, 'startup_failed', 'startup_failed'],
    ];
    for (const [id, view, cause, expected] of cases) {
      const r = q.writeRoute(route({ dispatchId: `d-${id}` }));
      q.enqueueTerminal(terminalView({ id, ...view }), r, { cause });
      assert.equal(q.readRecord(id).status, expected, id);
    }
    assert.equal(q.listRecords().length, 5);
  });
});

test('a cancel before activation still produces a receipt', async () => {
  await withQueueRoot(async (q) => {
    const r = q.writeRoute(route({ dispatchId: 'd-cancel' }));
    // The hub cancels a queued entry: no runtime ever existed.
    q.enqueueTerminal(terminalView({ id: 'hub-queued', status: 'cancelled', error: 'cancelled by request before it started' }), r);
    const record = q.readRecord('hub-queued');
    assert.equal(record.state, 'pending');
    assert.equal(record.status, 'cancelled');
  });
});

test('a restart confirms unfinished routes as lost and never re-runs them', async () => {
  await withQueueRoot(async (q) => {
    // Two dispatches: one finished before the crash, one was mid-run.
    const finished = q.writeRoute(route({ dispatchId: 'd-finished' }));
    q.enqueueTerminal(terminalView({ id: 'hub-finished' }), finished);
    q.writeRoute(route({ dispatchId: 'd-running', jobId: 'hub-running' }));
    q.writeRoute(route({ dispatchId: 'd-unbound' }));

    const lost = q.confirmLostRoutes({ liveJobIds: new Set() });
    assert.deepEqual(lost.sort(), ['dispatch-d-unbound', 'hub-running'].sort());
    const record = q.readRecord('hub-running');
    assert.equal(record.status, 'lost');
    assert.match(record.error, /NOT re-run/);
    // Confirming twice must not queue a second receipt.
    assert.deepEqual(q.confirmLostRoutes({ liveJobIds: new Set() }), []);
    assert.equal(q.listRecords().length, 3);
  });
});

test('a route whose job is still live in this process is not called lost', async () => {
  await withQueueRoot(async (q) => {
    q.writeRoute(route({ dispatchId: 'd-live', jobId: 'hub-live' }));
    assert.deepEqual(q.confirmLostRoutes({ liveJobIds: new Set(['hub-live']) }), []);
    assert.equal(q.readRecord('hub-live'), undefined);
  });
});

test('two receivers never see each other\'s receipts, and a token cannot cross over', async () => {
  await withQueueRoot(async (q) => {
    const a = q.registerReceiver({ id: 'recv-a', label: 'Windows Desktop' });
    const b = q.registerReceiver({ id: 'recv-b', label: 'S1' });
    assert.notEqual(a.token, b.token);
    assert.equal(q.verifyReceiverToken('recv-a', a.token), true);
    assert.equal(q.verifyReceiverToken('recv-b', a.token), false, 'a token must not authorize another receiver');
    assert.equal(q.verifyReceiverToken('recv-a', 'x'.repeat(64)), false);
    // The stored file keeps only a hash.
    const raw = q.readReceiver('recv-a');
    assert.match(raw.tokenSha256, /^[0-9a-f]{64}$/);
    assert.equal(JSON.stringify(raw).includes(a.token), false);
    assert.equal(JSON.stringify(q.listReceivers()).includes(a.token), false);

    q.enqueueTerminal(terminalView({ id: 'hub-for-a' }), q.writeRoute(route({ dispatchId: 'd-a', receiverId: 'recv-a' })));
    q.enqueueTerminal(terminalView({ id: 'hub-for-b' }), q.writeRoute(route({ dispatchId: 'd-b', receiverId: 'recv-b' })));
    const claimedA = q.claimNotifications('recv-a', { owner: 'a' });
    const claimedB = q.claimNotifications('recv-b', { owner: 'b' });
    assert.deepEqual(claimedA.map((r) => r.jobId), ['hub-for-a']);
    assert.deepEqual(claimedB.map((r) => r.jobId), ['hub-for-b']);
    // Acknowledging another receiver's record is refused — and refused in a way
    // that reveals nothing. Answering "belongs to another receiver" (or with a
    // different status code) would let one receiver enumerate which job ids
    // exist on this hub, so the answer is byte-identical to the not-found case.
    assert.throws(() => q.ackNotification('recv-a', 'hub-for-b', { owner: 'a' }), /no such notification/);
    assert.throws(() => q.ackNotification('recv-a', 'hub-does-not-exist', { owner: 'a' }), /no such notification/);
    assert.equal(q.readRecord('hub-for-b').state, 'pending', 'the foreign record must be untouched');
  });
});

test('an unrouted dispatch stays visible after a restart (started but never bound)', async () => {
  await withQueueRoot(async (q) => {
    // The route is written before the task id exists; the process died before
    // spawn returned, so no jobId was ever recorded.
    q.writeRoute(route({ dispatchId: 'd-half-born' }));
    const lost = q.confirmLostRoutes({ liveJobIds: new Set() });
    assert.equal(lost.length, 1);
    assert.equal(lost[0], 'dispatch-d-half-born');
    const record = q.readRecord(lost[0]);
    assert.equal(record.status, 'lost');
    assert.equal(record.receiverId, 'recv-a');
    assert.equal(record.codexThreadId, '11111111-1111-1111-1111-111111111111');
  });
});

test('a claim leases the record, a renewal extends it and a lapse re-claims it', async () => {
  await withQueueRoot(async (q) => {
    q.enqueueTerminal(terminalView({ id: 'hub-lease' }), q.writeRoute(route({ dispatchId: 'd-lease' })));
    const t0 = Date.now();
    const lease = 60_000;
    const claimed = q.claimNotifications('recv-a', { owner: 'daemon-1', leaseMs: lease, now: t0 });
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0].attempts, 1);
    // A live lease keeps a second claim (even by the same owner) away.
    assert.deepEqual(q.claimNotifications('recv-a', { owner: 'daemon-1', leaseMs: lease, now: t0 + 500 }), []);
    // Renewal works while the lease lives...
    assert.deepEqual(
      q.renewNotifications('recv-a', ['hub-lease'], { owner: 'daemon-1', leaseMs: lease, now: t0 + 30_000 }),
      ['hub-lease'],
    );
    // A receiver that cannot renew another owner's lease must not extend it.
    assert.deepEqual(
      q.renewNotifications('recv-a', ['hub-lease'], { owner: 'daemon-2', leaseMs: lease, now: t0 + 30_000 }),
      [],
    );
    // ...and a lapsed lease lets the next attempt take over (restart/retry).
    const reclaimed = q.claimNotifications('recv-a', { owner: 'daemon-2', leaseMs: lease, now: t0 + 200_000 });
    assert.equal(reclaimed.length, 1);
    assert.equal(reclaimed[0].attempts, 2, 'attempts counts delivery attempts, not claims by one owner');
    assert.equal(reclaimed[0].lease.owner, 'daemon-2');
  });
});

test('a duplicate ACK after a lost response is a success, not a failure', async () => {
  await withQueueRoot(async (q) => {
    q.enqueueTerminal(terminalView({ id: 'hub-dup' }), q.writeRoute(route({ dispatchId: 'd-dup' })));
    q.claimNotifications('recv-a', { owner: 'daemon' });
    const first = q.ackNotification('recv-a', 'hub-dup', { owner: 'daemon', receipt: { marker_found: true } });
    assert.equal(first.state, 'delivered');
    // The receiver never saw the first response and retries: same answer.
    const second = q.ackNotification('recv-a', 'hub-dup', { owner: 'daemon', receipt: { marker_found: true } });
    assert.equal(second.state, 'delivered');
    assert.equal(second.deliveredAt, first.deliveredAt);
    assert.equal(q.claimNotifications('recv-a', { owner: 'daemon' }).length, 0);
  });
});

test('a failed delivery keeps the receipt pending with a readable reason', async () => {
  await withQueueRoot(async (q) => {
    q.enqueueTerminal(terminalView({ id: 'hub-busy' }), q.writeRoute(route({ dispatchId: 'd-busy' })));
    const t0 = Date.now();
    q.claimNotifications('recv-a', { owner: 'owner-1', now: t0 });
    const failed = q.failNotification('recv-a', 'hub-busy', 'thread_busy: the chat was mid-turn', {
      owner: 'owner-1', now: t0,
    });
    assert.equal(failed.state, 'pending');
    assert.equal(failed.failures, 1);
    assert.equal(failed.lease, null, 'a reported failure releases the lease for the next attempt');
    assert.match(failed.lastError, /thread_busy/);
    assert.equal(failed.failureLog.length, 1);
    assert.equal(failed.retryAfter, new Date(t0 + 30_000).toISOString(), 'a retry is delayed, not immediate');
    // Inside the retry window another receipt can still be claimed: one busy
    // chat must not block the queue.
    q.enqueueTerminal(terminalView({ id: 'hub-other' }), q.writeRoute(route({ dispatchId: 'd-other' })));
    const during = q.claimNotifications('recv-a', { owner: 'owner-2', now: t0 + 1_000 });
    assert.deepEqual(during.map((r) => r.jobId), ['hub-other'], 'the delayed record is skipped, not waited for');
    // After the delay the failed record is claimable again.
    const after = q.claimNotifications('recv-a', { owner: 'owner-3', now: t0 + 31_000 });
    assert.deepEqual(after.map((r) => r.jobId), ['hub-busy']);
  });
});

test('an undelivered receipt expires after the retention window and says so', async () => {
  await withQueueRoot(async (q) => {
    const t0 = Date.now();
    q.enqueueTerminal(terminalView({ id: 'hub-old' }), q.writeRoute(route({ dispatchId: 'd-old' })), { now: t0 });
    assert.equal(q.readRecord('hub-old').expiresAt, new Date(t0 + NOTIFY_RETENTION_MS).toISOString());
    assert.deepEqual(q.expireNotifications({ now: t0 + NOTIFY_RETENTION_MS - 1 }), []);
    assert.deepEqual(q.expireNotifications({ now: t0 + NOTIFY_RETENTION_MS + 1 }), ['hub-old']);
    const record = q.readRecord('hub-old');
    assert.equal(record.state, 'expired');
    assert.equal(q.claimNotifications('recv-a', { owner: 'daemon' }).length, 0);
    const stats = q.notificationStats();
    assert.equal(stats.expired, 1);
    assert.equal(stats.pending, 0);
  });
});

test('queue statistics distinguish pending, leased, failing and delivered', async () => {
  await withQueueRoot(async (q) => {
    q.enqueueTerminal(terminalView({ id: 'hub-a' }), q.writeRoute(route({ dispatchId: 'd-a' })));
    q.enqueueTerminal(terminalView({ id: 'hub-b' }), q.writeRoute(route({ dispatchId: 'd-b' })));
    q.claimNotifications('recv-a', { owner: 'daemon' });
    let stats = q.notificationStats();
    assert.equal(stats.pending, 2);
    assert.equal(stats.leased, 2);
    assert.equal(stats.failing, 0);
    q.failNotification('recv-a', 'hub-a', 'app_server_offline: proxy exited', { owner: 'daemon' });
    stats = q.notificationStats();
    assert.equal(stats.failing, 1);
    q.ackNotification('recv-a', 'hub-b', { owner: 'daemon' });
    stats = q.notificationStats();
    assert.equal(stats.delivered, 1);
    assert.equal(stats.pending, 1);
  });
});

test('a corrupt record file never masquerades as an absent one', async () => {
  await withQueueRoot(async (q, dir) => {
    mkdirSync(join(dir, 'records'), { recursive: true });
    writeFileSync(join(dir, 'records', 'hub-broken.json'), '{not json');
    assert.throws(() => q.readRecord('hub-broken'), /unreadable notify file/);
    // The listing skips the broken file instead of failing wholesale.
    q.enqueueTerminal(terminalView({ id: 'hub-good' }), q.writeRoute(route({ dispatchId: 'd-good' })));
    assert.deepEqual(q.listRecords().map((r) => r.jobId), ['hub-good']);
  });
});

test('receiver registration rotates the token without losing queued mail', async () => {
  await withQueueRoot(async (q) => {
    const first = q.registerReceiver({ id: 'recv-a' });
    q.enqueueTerminal(terminalView({ id: 'hub-kept' }), q.writeRoute(route({ dispatchId: 'd-kept' })));
    const second = q.registerReceiver({ id: 'recv-a', label: 'Renamed' });
    assert.notEqual(first.token, second.token);
    assert.equal(q.verifyReceiverToken('recv-a', first.token), false, 'the old token must stop working');
    assert.equal(q.verifyReceiverToken('recv-a', second.token), true);
    assert.equal(q.readReceiver('recv-a').label, 'Renamed');
    assert.equal(q.claimNotifications('recv-a', { owner: 'daemon' }).length, 1);
  });
});

test('a receive-only id cannot be invented by a caller', async () => {
  await withQueueRoot(async (q) => {
    assert.equal(q.verifyReceiverToken('never-registered', 'x'.repeat(32)), false);
    assert.throws(() => q.registerReceiver({ id: 'bad id with spaces' }), /receiver id/);
    assert.throws(() => q.registerReceiver({ id: 'ok', token: 'short' }), /token/);
  });
});
