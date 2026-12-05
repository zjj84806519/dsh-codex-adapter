// Hub-side notify behaviour that does not need a DSH host: spec validation, the
// dispatch route lifecycle, and the terminal-receipt hookup that every settle
// path goes through.
//
// The real agent runtime is not simulated here. These tests cover the parts
// where a regression is silent: a route that is never bound, a receipt that is
// queued twice, and a spec that lets a caller choose an arbitrary receiver.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// ---- profile isolation guard ---------------------------------------------
// This file mounts the Hub or imports its storage modules, which resolve their
// directories from `os.homedir()` at import time. Require the test-only preload
// so nothing can touch the operator's real config dir (hub token, history,
// shared sessions, status shards, locks, notify queue).
{
  const isolatedRoot = process.env.DSH_TEST_ISOLATION_ROOT;
  if (!isolatedRoot) {
    throw new Error(
      'run with: node --import ./test-isolation-preload.mjs --test <this file>  '
      + '(DSH_TEST_ISOLATION_ROOT missing: refusing to touch the real profile)',
    );
  }
  const osMod = await import('node:os');
  if (!osMod.homedir().startsWith(isolatedRoot)) {
    throw new Error(`refusing to run: os.homedir() is not isolated (${osMod.homedir()})`);
  }
}


const ORIGINAL = process.env.DSH_ADAPTER_NOTIFY_DIR;

async function withQueueRoot(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-notify-hub-'));
  process.env.DSH_ADAPTER_NOTIFY_DIR = dir;
  const hubMod = await import(`../src/hub/index.mjs?dir=${encodeURIComponent(dir)}`);
  const queue = await import(`../src/notify/queue.mjs?dir=${encodeURIComponent(dir)}`);
  try {
    return await fn(hubMod, queue, dir);
  } finally {
    if (ORIGINAL === undefined) delete process.env.DSH_ADAPTER_NOTIFY_DIR;
    else process.env.DSH_ADAPTER_NOTIFY_DIR = ORIGINAL;
    rmSync(dir, { recursive: true, force: true });
  }
}


test('a notify spec must name a well-formed dispatch, receiver and TARGET', async () => {
  const CHAT = '01a230e3-0ab8-7c61-b384-3fac2043947f';
  await withQueueRoot(async (hub) => {
    assert.equal(hub.normalizeNotifySpec(undefined), undefined);
    assert.equal(hub.normalizeNotifySpec(null), undefined);
    // The resolved spec now carries the validated delivery target.
    assert.deepEqual(
      hub.normalizeNotifySpec({ dispatch_id: 'd-1', receiver_id: 'recv-a', codex_thread_id: CHAT }),
      { dispatchId: 'd-1', receiverId: 'recv-a', codexThreadId: CHAT },
    );
    // A legacy adapter that omits the explicit target may rely on the top-level id.
    assert.deepEqual(
      hub.normalizeNotifySpec({ dispatch_id: 'd-1', receiver_id: 'recv-a' }, { topLevelChatId: CHAT }),
      { dispatchId: 'd-1', receiverId: 'recv-a', codexThreadId: CHAT },
    );
    assert.throws(() => hub.normalizeNotifySpec('nope'), /must be an object/);
    assert.throws(() => hub.normalizeNotifySpec({ receiver_id: 'recv-a', codex_thread_id: CHAT }), /dispatch_id/);
    assert.throws(() => hub.normalizeNotifySpec({ dispatch_id: 'd-1', codex_thread_id: CHAT }), /receiver_id/);
    assert.throws(() => hub.normalizeNotifySpec({ dispatch_id: '../x', receiver_id: 'recv-a', codex_thread_id: CHAT }), /dispatch_id/);
    // And the target is mandatory: without one the receipt has no destination.
    assert.throws(() => hub.normalizeNotifySpec({ dispatch_id: 'd-1', receiver_id: 'recv-a' }), /delivery target/);
  });
});

test('the registry binds a route before the job id exists and moves it onto the job', async () => {
  await withQueueRoot(async (hub, queue) => {
    const reg = new hub.WorkerRegistry({}, { publish() {} });
    const route = reg.attachNotifyRoute({
      dispatchId: 'd-9', receiverId: 'recv-a',
      codexThreadId: '11111111-1111-1111-1111-111111111111', cwd: '/repo', source: 'codex',
    });
    assert.equal(route.dispatchId, 'd-9');
    // Persisted immediately: a crash right here is still recoverable.
    assert.equal(queue.readRoute('d-9').receiverId, 'recv-a');
    assert.equal(reg.notifyRouteFor('hub-none'), undefined);
    reg.attachNotifyRoute({
      dispatchId: 'd-9', receiverId: 'recv-a',
      codexThreadId: '11111111-1111-1111-1111-111111111111', jobId: 'hub-77',
    });
    assert.equal(reg.notifyRouteFor('hub-77').receiverId, 'recv-a');
    assert.equal(queue.readRoute('d-9').jobId, 'hub-77');
  });
});

test('a settled notify job queues exactly one receipt, with its cause', async () => {
  await withQueueRoot(async (hub, queue) => {
    const reg = new hub.WorkerRegistry({}, { publish() {} });
    reg.attachNotifyRoute({ dispatchId: 'd-1', receiverId: 'recv-a', jobId: 'hub-1' });
    const job = {
      id: 'hub-1', status: 'failed', stopReason: 'timeout', error: 'timed out after 60s',
      result: null, lastText: '', cwd: '/repo', tier: 'flash', model: 'm', source: 'codex',
      startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:01:00.000Z',
      disposing: true, waiters: [], events: [], eventSeq: 0, toolCalls: 0,
      tokens: { input: 0, output: 0, reasoning: 0 }, turn: 1, step: 1, currentTool: null,
    };
    reg.jobs.set('hub-1', job);
    reg.recordNotifyOutcome(job, 'timeout');
    const record = queue.readRecord('hub-1');
    assert.equal(record.status, 'timeout');
    assert.equal(record.cleaning, true, 'a record written while disposing must say so');
    assert.match(record.error, /timed out/);
    // A second call (the publish loop runs on every state change) is a no-op.
    reg.recordNotifyOutcome(job, 'timeout');
    assert.equal(queue.listRecords().length, 1);
    assert.equal(job.notifyRecorded, true);
  });
});

test('a job without a notify route never creates a receipt', async () => {
  await withQueueRoot(async (hub, queue) => {
    const reg = new hub.WorkerRegistry({}, { publish() {} });
    const job = { id: 'hub-plain', status: 'done', disposing: false, endedAt: new Date().toISOString() };
    reg.jobs.set('hub-plain', job);
    reg.recordNotifyOutcome(job);
    assert.equal(queue.listRecords().length, 0);
  });
});

test('a dispatch that fails before a task exists reports a startup failure', async () => {
  await withQueueRoot(async (hub, queue) => {
    const reg = new hub.WorkerRegistry({}, { publish() {} });
    // A failure receipt may only come from a reservation THIS operation made,
    // so the route is reserved as an external dispatch (external: true).
    reg.attachNotifyRoute({
      dispatchId: 'd-start', receiverId: 'recv-a',
      codexThreadId: '11111111-1111-1111-1111-111111111111', cwd: '/repo', external: true,
    });
    const record = reg.reportNotifyStartFailure('d-start', new Error('workspace /repo is already held by running job hub-3'), { cwd: '/repo' });
    assert.equal(record.status, 'startup_failed');
    assert.match(record.error, /never created/);
    assert.match(record.error, /already held/);
    assert.deepEqual(queue.listRecords().map((r) => r.jobId), ['dispatch-d-start']);
    // Reporting it twice is a no-op rather than a duplicate.
    reg.reportNotifyStartFailure('d-start', new Error('again'));
    assert.equal(queue.listRecords().length, 1);
  });
});

test('publish() queues the receipt for a terminal notify job exactly once', async () => {
  await withQueueRoot(async (hub, queue) => {
    const published = [];
    const reg = new hub.WorkerRegistry({}, { publish: (jobs) => published.push(jobs) });
    reg.attachNotifyRoute({ dispatchId: 'd-pub', receiverId: 'recv-a', jobId: 'hub-pub' });
    const job = {
      id: 'hub-pub', status: 'done', result: 'finished', error: null, cwd: '/repo',
      tier: 'flash', model: 'm', source: 'codex', startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(), disposing: false, waiters: [], events: [], eventSeq: 0,
      toolCalls: 3, tokens: { input: 1, output: 2, reasoning: 0 }, turn: 2, step: 4, currentTool: null,
    };
    reg.jobs.set('hub-pub', job);
    reg.publish();
    reg.publish();
    reg.publish();
    assert.equal(queue.listRecords().length, 1);
    assert.equal(queue.readRecord('hub-pub').status, 'done');
  });
});

test('a running notify job does not queue a receipt yet', async () => {
  await withQueueRoot(async (hub, queue) => {
    const reg = new hub.WorkerRegistry({}, { publish() {} });
    reg.attachNotifyRoute({ dispatchId: 'd-run', receiverId: 'recv-a', jobId: 'hub-run' });
    const job = {
      id: 'hub-run', status: 'running', cwd: '/repo', waiters: [], events: [], eventSeq: 0,
      tokens: { input: 0, output: 0, reasoning: 0 },
    };
    reg.jobs.set('hub-run', job);
    reg.publish();
    assert.equal(queue.listRecords().length, 0);
    assert.equal(reg.notifyRouteFor(job).receiverId, 'recv-a', 'the route is still owed');
  });
});
