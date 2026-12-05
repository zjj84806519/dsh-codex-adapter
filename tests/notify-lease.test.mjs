// Lease fencing at the queue level, with a controllable clock.
//
// A lease is the only thing that authorises a receiver to act on a record, so
// every operation that mutates one is tested against three states: the current
// holder, a holder whose lease EXPIRED, and a different receiver entirely. The
// failures here are the ones that produce duplicate receipts in a real chat.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ORIGINAL = process.env.DSH_ADAPTER_NOTIFY_DIR;
const T0 = Date.parse('2026-06-01T00:00:00.000Z');
const HOUR = 60 * 60 * 1000;

async function withQueueRoot(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-notify-lease-'));
  process.env.DSH_ADAPTER_NOTIFY_DIR = dir;
  const mod = await import(`../src/notify/queue.mjs?dir=${encodeURIComponent(dir)}`);
  try {
    return await fn(mod, dir);
  } finally {
    if (ORIGINAL === undefined) delete process.env.DSH_ADAPTER_NOTIFY_DIR;
    else process.env.DSH_ADAPTER_NOTIFY_DIR = ORIGINAL;
    rmSync(dir, { recursive: true, force: true });
  }
}

const route = (over = {}) => ({ dispatchId: 'd-1', receiverId: 'recv-a', codexThreadId: 't-1', ...over });
const view = (over = {}) => ({
  id: 'hub-1', status: 'done', result: 'ok', error: null, cwd: '/repo',
  startedAt: '2026-06-01T00:00:00.000Z', endedAt: '2026-06-01T00:01:00.000Z', disposing: false, ...over,
});

/** Queue one pending record for recv-a and return its id. */
function seed(q, id = 'hub-1') {
  q.enqueueTerminal(view({ id }), q.writeRoute(route({ dispatchId: `d-${id}` })), { now: T0 });
  return id;
}

// ---------- claim requires an owner ---------------------------------------

test('a claim without an owner token is refused', async () => {
  await withQueueRoot(async (q) => {
    seed(q);
    assert.throws(() => q.claimNotifications('recv-a', { now: T0 }), /owner token/);
    assert.throws(() => q.claimNotifications('recv-a', { owner: '   ', now: T0 }), /owner token/);
  });
});

test('a claim is fenced to its owner and its lease', async () => {
  await withQueueRoot(async (q) => {
    seed(q);
    const [claimed] = q.claimNotifications('recv-a', { owner: 'o1', leaseMs: 180_000, now: T0 });
    assert.equal(claimed.lease.owner, 'o1');
    assert.equal(claimed.lease.until, new Date(T0 + 180_000).toISOString());
    // A live lease cannot be stolen by another attempt.
    assert.deepEqual(q.claimNotifications('recv-a', { owner: 'o2', now: T0 + 1_000 }), []);
    // Once it expires, the record is claimable again by a NEW owner.
    const [next] = q.claimNotifications('recv-a', { owner: 'o2', leaseMs: 180_000, now: T0 + 180_001 });
    assert.equal(next.lease.owner, 'o2');
  });
});

// ---------- renew cannot revive an expired lease -------------------------

test('an expired lease cannot be renewed back to life', async () => {
  await withQueueRoot(async (q) => {
    seed(q);
    q.claimNotifications('recv-a', { owner: 'o1', leaseMs: 180_000, now: T0 });
    // The same owner, one millisecond after expiry.
    assert.deepEqual(
      q.renewNotifications('recv-a', ['hub-1'], { owner: 'o1', now: T0 + 180_001 }),
      [],
      'expiry is a one-way door',
    );
    assert.deepEqual(q.renewLost('recv-a', ['hub-1'], { owner: 'o1', now: T0 + 180_001 }), ['hub-1']);
  });
});

test('renewing inside the window extends it, and reports what was lost', async () => {
  await withQueueRoot(async (q) => {
    seed(q);
    q.claimNotifications('recv-a', { owner: 'o1', leaseMs: 180_000, now: T0 });
    assert.deepEqual(q.renewNotifications('recv-a', ['hub-1'], { owner: 'o1', leaseMs: 180_000, now: T0 + 60_000 }), ['hub-1']);
    assert.equal(q.readRecord('hub-1').lease.until, new Date(T0 + 60_000 + 180_000).toISOString());
    assert.deepEqual(q.renewLost('recv-a', ['hub-1'], { owner: 'o1', now: T0 + 60_000 }), []);
    // A different owner renews nothing and is told it lost the job.
    assert.deepEqual(q.renewNotifications('recv-a', ['hub-1'], { owner: 'o2', now: T0 + 60_000 }), []);
    assert.deepEqual(q.renewLost('recv-a', ['hub-1'], { owner: 'o2', now: T0 + 60_000 }), ['hub-1']);
  });
});

test('a renew asks for an owner and a settled record is not renewable', async () => {
  await withQueueRoot(async (q) => {
    seed(q);
    q.claimNotifications('recv-a', { owner: 'o1', now: T0 });
    q.ackNotification('recv-a', 'hub-1', { owner: 'o1', receipt: { marker_found: true }, now: T0 });
    assert.deepEqual(q.renewNotifications('recv-a', ['hub-1'], { owner: 'o1', now: T0 + 1 }), []);
  });
});

// ---------- ack: idempotent when delivered, 409 when stale --------------

test('the current lease holder may acknowledge, and a duplicate ACK stays a success', async () => {
  await withQueueRoot(async (q) => {
    seed(q);
    q.claimNotifications('recv-a', { owner: 'o1', now: T0 });
    const first = q.ackNotification('recv-a', 'hub-1', { owner: 'o1', receipt: { marker_found: true }, now: T0 });
    assert.equal(first.state, 'delivered');
    // The response was lost; the receiver retries with the SAME (now gone) lease.
    // This must be a 200-equivalent success, not a 409.
    const second = q.ackNotification('recv-a', 'hub-1', { owner: 'o1', receipt: { marker_found: true }, now: T0 + 1 });
    assert.equal(second.state, 'delivered');
    assert.equal(second.deliveredAt, first.deliveredAt);
    // And a DIFFERENT owner re-ACKing an already delivered record is also a
    // success: the receipt is where it belongs, so there is nothing to fence.
    const third = q.ackNotification('recv-a', 'hub-1', { owner: 'o-other', now: T0 + 2 });
    assert.equal(third.state, 'delivered');
  });
});

test('a stale ACK is refused as a stale lease', async () => {
  await withQueueRoot(async (q) => {
    seed(q);
    q.claimNotifications('recv-a', { owner: 'o1', leaseMs: 180_000, now: T0 });
    // o1 comes back after its lease expired and o2 took over.
    q.claimNotifications('recv-a', { owner: 'o2', leaseMs: 180_000, now: T0 + 180_001 });
    assert.throws(
      () => q.ackNotification('recv-a', 'hub-1', { owner: 'o1', receipt: { marker_found: true }, now: T0 + 180_002 }),
      (err) => err.code === 'ESTALE',
    );
    assert.equal(q.readRecord('hub-1').state, 'pending', 'the new holder still owns the record');
    assert.equal(q.readRecord('hub-1').lease.owner, 'o2');
  });
});

// ---------- fail: a late failure must not clear a NEW lease -------------

test('a late failure from a previous holder cannot release the new lease', async () => {
  // This is the concrete production bug: the record was re-claimed while the old
  // attempt was still winding down, and its "it failed" report cleared the new
  // holder's lease — putting the same receipt in two receivers' hands.
  await withQueueRoot(async (q) => {
    seed(q);
    q.claimNotifications('recv-a', { owner: 'old', leaseMs: 180_000, now: T0 });
    const [fresh] = q.claimNotifications('recv-a', { owner: 'new', leaseMs: 180_000, now: T0 + 180_001 });
    assert.equal(fresh.lease.owner, 'new');

    assert.throws(
      () => q.failNotification('recv-a', 'hub-1', 'thread_busy: stale attempt', { owner: 'old', now: T0 + 180_002 }),
      (err) => err.code === 'ESTALE',
    );
    const after = q.readRecord('hub-1');
    assert.equal(after.lease.owner, 'new', 'the new lease survived the late failure');
    assert.equal(after.failures, 0, 'the stale report was not recorded against the record');
  });
});

test('the current holder may report a failure, and it schedules a delayed retry', async () => {
  await withQueueRoot(async (q) => {
    seed(q);
    q.claimNotifications('recv-a', { owner: 'o1', leaseMs: 180_000, now: T0 });
    const failed = q.failNotification('recv-a', 'hub-1', 'thread_busy', { owner: 'o1', retryDelayMs: 30_000, now: T0 });
    assert.equal(failed.lease, null);
    assert.equal(failed.retryAfter, new Date(T0 + 30_000).toISOString());
    // Inside the window: not claimable. After it: claimable again.
    assert.deepEqual(q.claimNotifications('recv-a', { owner: 'o2', now: T0 + 1_000 }), []);
    assert.equal(q.claimNotifications('recv-a', { owner: 'o3', now: T0 + 30_001 }).length, 1);
  });
});

test('a failure cannot downgrade an already delivered receipt', async () => {
  await withQueueRoot(async (q) => {
    seed(q);
    q.claimNotifications('recv-a', { owner: 'o1', now: T0 });
    q.ackNotification('recv-a', 'hub-1', { owner: 'o1', receipt: { marker_found: true }, now: T0 });
    const late = q.failNotification('recv-a', 'hub-1', 'too late', { owner: 'o1', now: T0 + 1 });
    assert.equal(late.state, 'delivered', 'a delivered receipt stays delivered');
    assert.equal(late.failures, 0);
  });
});

// ---------- the unconfirmed-submit flag ---------------------------------

test('an unconfirmed submit is recorded and survives a reload', async () => {
  await withQueueRoot(async (q) => {
    seed(q);
    q.claimNotifications('recv-a', { owner: 'o1', leaseMs: 180_000, now: T0 });
    const marked = q.markUnverified('recv-a', 'hub-1', 'connection closed after turn/start', { owner: 'o1', now: T0 });
    assert.equal(q.isUnverified(marked), true);
    assert.match(marked.submittedUnverified.detail, /connection closed/);
    // A fresh read (as a restarted process would do) still sees the doubt.
    assert.equal(q.isUnverified(q.readRecord('hub-1')), true);
    // Only an ACK clears it; a later claim carries it forward.
    const reclaimed = q.claimNotifications('recv-a', { owner: 'o2', leaseMs: 180_000, now: T0 + 180_001 });
    assert.equal(q.isUnverified(reclaimed[0]), true, 'the doubt must reach the next attempt');
  });
});

test('only the current lease holder may record an unconfirmed submit', async () => {
  await withQueueRoot(async (q) => {
    seed(q);
    q.claimNotifications('recv-a', { owner: 'o1', leaseMs: 180_000, now: T0 });
    assert.throws(
      () => q.markUnverified('recv-a', 'hub-1', 'x', { owner: 'impostor', now: T0 }),
      (err) => err.code === 'ESTALE',
    );
    assert.equal(q.isUnverified(q.readRecord('hub-1')), false);
  });
});

test('an explicit clear removes the flag without delivering', async () => {
  await withQueueRoot(async (q) => {
    seed(q);
    q.claimNotifications('recv-a', { owner: 'o1', leaseMs: 180_000, now: T0 });
    q.markUnverified('recv-a', 'hub-1', 'x', { owner: 'o1', now: T0 });
    const cleared = q.clearUnverified('recv-a', 'hub-1', { owner: 'o1', now: T0 + 1 });
    assert.equal(q.isUnverified(cleared), false);
    assert.equal(cleared.state, 'pending', 'clearing the doubt does not deliver anything');
  });
});

test('clearing the pending marker is lease-fenced', async () => {
  // Only the attempt that currently owns the record may decide the doubt is
  // resolved. Otherwise a stale holder could invite a resubmit.
  await withQueueRoot(async (q) => {
    seed(q);
    q.claimNotifications('recv-a', { owner: 'o1', leaseMs: 180_000, now: T0 });
    q.markUnverified('recv-a', 'hub-1', 'x', { owner: 'o1', now: T0 });
    // A different owner, and the same owner after expiry, are both refused.
    assert.throws(
      () => q.clearUnverified('recv-a', 'hub-1', { owner: 'impostor', now: T0 + 1 }),
      (err) => err.code === 'ESTALE',
    );
    assert.throws(
      () => q.clearUnverified('recv-a', 'hub-1', { owner: 'o1', now: T0 + 180_001 }),
      (err) => err.code === 'ESTALE',
      'an expired lease cannot clear the marker either',
    );
    assert.equal(q.isUnverified(q.readRecord('hub-1')), true, 'the doubt survives the refusals');
  });
});

// ---------- two receivers -------------------------------------------------

test('two receivers on one hub never share a lease', async () => {
  await withQueueRoot(async (q) => {
    q.registerReceiver({ id: 'recv-a' });
    q.registerReceiver({ id: 'recv-b' });
    seed(q, 'hub-a');
    q.enqueueTerminal(view({ id: 'hub-b' }), q.writeRoute(route({ dispatchId: 'd-hub-b', receiverId: 'recv-b' })), { now: T0 });

    const a = q.claimNotifications('recv-a', { owner: 'a1', leaseMs: 180_000, now: T0 });
    const b = q.claimNotifications('recv-b', { owner: 'b1', leaseMs: 180_000, now: T0 });
    assert.deepEqual(a.map((r) => r.jobId), ['hub-a']);
    assert.deepEqual(b.map((r) => r.jobId), ['hub-b']);
    // b cannot renew or fail a's record, and is told nothing about why.
    assert.deepEqual(q.renewNotifications('recv-b', ['hub-a'], { owner: 'b1', now: T0 }), []);
    assert.equal(q.failNotification('recv-b', 'hub-a', 'x', { owner: 'b1', now: T0 }), undefined);
    assert.throws(() => q.ackNotification('recv-b', 'hub-a', { owner: 'b1', now: T0 }), /no such notification/);
    assert.equal(q.readRecord('hub-a').lease.owner, 'a1');
  });
});

// ---------- restart -------------------------------------------------------

test('an unexpired lease outlives a process restart, so nobody double-claims', async () => {
  await withQueueRoot(async (q, dir) => {
    seed(q);
    q.claimNotifications('recv-a', { owner: 'dead-process', leaseMs: 180_000, now: T0 });
    // A "restarted" receiver is just a fresh module instance reading the files.
    const again = await import(`../src/notify/queue.mjs?dir=${encodeURIComponent(dir)}&restart=1`);
    assert.deepEqual(again.claimNotifications('recv-a', { owner: 'new-process', now: T0 + 30_000 }), [],
      'the dead attempt still holds the record');
    // After the lease expires, the restarted receiver takes over.
    assert.equal(again.claimNotifications('recv-a', { owner: 'new-process', now: T0 + 180_001 }).length, 1);
  });
});

test('the retry delay also survives a restart', async () => {
  await withQueueRoot(async (q, dir) => {
    seed(q);
    q.claimNotifications('recv-a', { owner: 'o1', leaseMs: 180_000, now: T0 });
    q.failNotification('recv-a', 'hub-1', 'busy', { owner: 'o1', retryDelayMs: 30_000, now: T0 });
    const again = await import(`../src/notify/queue.mjs?dir=${encodeURIComponent(dir)}&restart=1`);
    assert.deepEqual(again.claimNotifications('recv-a', { owner: 'o2', now: T0 + 5_000 }), [],
      'a restart must not shortcut the backoff');
    assert.equal(again.claimNotifications('recv-a', { owner: 'o2', now: T0 + 30_001 }).length, 1);
  });
});

test('a receipt format written by the previous build is still readable', async () => {
  // Compatibility: an older record has no `retryAfter`, no `submittedUnverified`
  // and no `claimedAt`. It must be claimable, renewable and ackable.
  await withQueueRoot(async (q, dir) => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(join(dir, 'records'), { recursive: true });
    writeFileSync(join(dir, 'records', 'hub-old.json'), JSON.stringify({
      version: 1, jobId: 'hub-old', receiverId: 'recv-a', status: 'done', summary: 'legacy',
      cwd: '/repo', createdAt: '2026-05-01T00:00:00.000Z', queuedAt: '2026-05-01T00:00:00.000Z',
      expiresAt: new Date(Date.parse('2026-05-01T00:00:00.000Z') + HOUR).toISOString(),
      state: 'pending', attempts: 0, failures: 0, failureLog: [], lease: null, deliveredAt: null,
    }));
    const [claimed] = q.claimNotifications('recv-a', { owner: 'o1', now: T0 });
    assert.equal(claimed.jobId, 'hub-old');
    assert.deepEqual(q.renewNotifications('recv-a', ['hub-old'], { owner: 'o1', now: T0 }), ['hub-old']);
    assert.equal(q.isUnverified(claimed), false);
    const acked = q.ackNotification('recv-a', 'hub-old', { owner: 'o1', receipt: { marker_found: true }, now: T0 });
    assert.equal(acked.state, 'delivered');
  });
});
