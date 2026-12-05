// Regression for notify target propagation through a REAL Hub.
//
// Observed in production: three real S1 notify dispatches
// (hub-3-ibg-mx65awrl / hub-4-ibg-mx65b4dj / hub-5-ibg-mx65bwou) enqueued with a
// correct TOP-LEVEL `codex_thread_id`, yet their notification records came out
// with `codexThreadId` EMPTY, so the receiver had nowhere to deliver.
//
// Root cause: the adapter never put the chat id into `notify`, and the hub never
// resolved one for the notify route — `attachNotifyRoute` was called without a
// chat id, and the later jobId rebind reused the already-written (empty) route.
//
// These tests drive the real `WorkerRegistry` in-process (no terminal injection):
// jobs are created through the real `spawn` / `enqueueShared` paths and the tests
// then assert on the ROUTE and the QUEUED RECORD that those paths produce.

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


const CHAT = '01a230e3-0ab8-7c61-b384-3fac2043947f';
const OTHER = '01a2317c-be0f-76d0-9348-ee83da966eec';
const ORIGINAL = process.env.DSH_ADAPTER_NOTIFY_DIR;

/** Fresh queue dir + a loaded hub module per test. */
async function withHub(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-routing-'));
  process.env.DSH_ADAPTER_NOTIFY_DIR = dir;
  const queue = await import(`../src/notify/queue.mjs?dir=${encodeURIComponent(dir)}`);
  const hubMod = await import(`../src/hub/index.mjs?dir=${encodeURIComponent(dir)}`);
  try {
    return await fn({ queue, hubMod, dir });
  } finally {
    if (ORIGINAL === undefined) delete process.env.DSH_ADAPTER_NOTIFY_DIR;
    else process.env.DSH_ADAPTER_NOTIFY_DIR = ORIGINAL;
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A DSH runtime fixture: enough of the host services for `spawn` to create a job,
 * run one turn and settle. Deliberately minimal but REAL from the hub's point of
 * view — the registry calls these exactly as it calls the host.
 */
function makeCtx({ onAgent } = {}) {
  const calls = { create: 0, resume: 0, followup: 0 };
  const flushOk = { value: true };
  const ctx = {
    calls, flushOk,
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    get(name) {
      if (name === 'agentPresets') return undefined;
      if (name === 'approval') return undefined;
      if (name === 'workspaceRegistry') return undefined;
      if (name === 'llm') return undefined;
      if (name === 'loader') return { await: async () => {} };
      return undefined;
    },
    llm: undefined,
    sessions: {
      async flush() { return flushOk.value; },
    },
    agents: {
      get() { return undefined; },
      async create({ setup }) {
        calls.create += 1;
        const agent = makeAgent(setup, calls);
        if (onAgent) onAgent({ agent });
        return { agent, async dispose() { agent.disposed = true; } };
      },
      async resume({ setup }) {
        calls.resume += 1;
        const agent = makeAgent(setup, calls);
        if (onAgent) onAgent({ agent });
        return { agent, async dispose() { agent.disposed = true; } };
      },
    },
    tools: { register() { return () => {}; } },
    effect(fn) { return fn?.() ?? (() => {}); },
    inject() { return () => {}; },
  };
  return ctx;
}

function makeAgent(setup, calls) {
  const listeners = new Map();
  const agent = {
    disposed: false,
    session: { id: 'session-fixture' },
    model: { select() {} },
    async whenIdle() {},
    followup() { calls.followup += 1; },
    on(event, fn) { listeners.set(event, [...(listeners.get(event) ?? []), fn]); },
  };
  // The registry installs its setup callback; do it asynchronously like the host.
  queueMicrotask(() => { try { setup?.({ ...agent, on: agent.on, get: () => undefined }); } catch { /* fixture */ } });
  return agent;
}

const baseSpec = (over = {}) => ({
  task: 'routing fixture task',
  tier: 'flash',
  effort: 'max',
  cwd: '/tmp',
  source: 'codex',
  timeout_seconds: 60,
  ...over,
});

const notifySpec = (over = {}) => ({
  dispatch_id: 'd-routing-1',
  receiver_id: 'recv-a',
  ...over,
});

/** Wait for a job to reach a terminal state (or time out). */
async function settled(job, ms = 5_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (job && ['done', 'failed', 'cancelled'].includes(job.status) && job.runSettled !== false) return job;
    await new Promise((r) => setTimeout(r, 20));
  }
  return job;
}

// ===========================================================================
// The defect: a real dispatch must carry the chat id into the notify route
// ===========================================================================

test('a real hub spawn with notify binds the chat id onto the notification route', async () => {
  await withHub(async ({ queue, hubMod }) => {
    const ctx = makeCtx();
    const hub = new hubMod.WorkerRegistry(ctx, { publish() {} });
    const job = await hub.spawn(baseSpec({
      codex_thread_id: CHAT,
      notify: notifySpec(),
    }));
    assert.ok(job.id, 'the task must exist');

    // THE ASSERTION THAT FAILED IN PRODUCTION: the persisted route must know the
    // chat, not only the job's top-level field.
    const route = queue.readRoute('d-routing-1');
    assert.ok(route, 'the dispatch route must be persisted');
    assert.equal(route.codexThreadId, CHAT, 'the route must carry the originating chat id');
    assert.equal(route.jobId, job.id, 'and be bound to the task');
    await settled(job);
    await hub.dispose?.();
  });
});

test('the queue_shared path binds the chat id too (the production path)', async () => {
  // queue_shared is what the S1 adapter actually uses for a shared Codex chat:
  // the entry is enqueued, then activated later. The route must be correct from
  // the moment it is written AND after activation rebinds it to a job id.
  await withHub(async ({ queue, hubMod }) => {
    const ctx = makeCtx();
    const hub = new hubMod.WorkerRegistry(ctx, { publish() {} });
    const job = hub.enqueueShared(baseSpec({
      codex_thread_id: CHAT,
      queue_shared: true,
      hub_manages_cwd: true,
      notify: notifySpec({ dispatch_id: 'd-shared-1' }),
    }));
    const route = queue.readRoute('d-shared-1');
    assert.ok(route, 'a queued notify dispatch must have a route immediately');
    assert.equal(route.codexThreadId, CHAT, 'the queued route must carry the chat id');
    assert.equal(route.jobId, job.id);
    await settled(job);
    // After activation the route must STILL carry the same chat, never blank.
    const after = queue.readRoute('d-shared-1');
    assert.equal(after.codexThreadId, CHAT, 'activation must not blank the persisted target');
    await hub.dispose?.();
  });
});

// ===========================================================================
// Target resolution and validation
// ===========================================================================

test('an explicit notify.codex_thread_id is used when it agrees with the top-level id', async () => {
  // The two fields mean different things (delivery target vs. shared session) but
  // when BOTH are present they must name the same chat; identical values are the
  // normal adapter shape and must be accepted.
  await withHub(async ({ queue, hubMod }) => {
    const ctx = makeCtx();
    const hub = new hubMod.WorkerRegistry(ctx, { publish() {} });
    const job = await hub.spawn(baseSpec({
      codex_thread_id: CHAT,
      notify: notifySpec({ dispatch_id: 'd-explicit', codex_thread_id: CHAT }),
    }));
    assert.equal(queue.readRoute('d-explicit').codexThreadId, CHAT);
    assert.equal(job.codexThreadId, CHAT, 'the shared session still follows the top-level id');
    await settled(job);
    await hub.dispose?.();
  });
});

test('a legacy adapter that omits notify.codex_thread_id falls back to the top-level id', async () => {
  await withHub(async ({ queue, hubMod }) => {
    const ctx = makeCtx();
    const hub = new hubMod.WorkerRegistry(ctx, { publish() {} });
    const job = await hub.spawn(baseSpec({
      codex_thread_id: CHAT,
      notify: notifySpec({ dispatch_id: 'd-legacy' }),
    }));
    assert.equal(queue.readRoute('d-legacy').codexThreadId, CHAT, 'old adapters must keep working');
    await settled(job);
    await hub.dispose?.();
  });
});

test('notify with NO usable chat id is refused before a task is created', async () => {
  await withHub(async ({ queue, hubMod }) => {
    const ctx = makeCtx();
    const hub = new hubMod.WorkerRegistry(ctx, { publish() {} });
    await assert.rejects(
      () => hub.spawn(baseSpec({ notify: notifySpec({ dispatch_id: 'd-none' }) })),
      /notify.*chat|chat.*required|codex_thread_id/i,
    );
    assert.equal(queue.readRoute('d-none'), undefined, 'no route may be written');
    assert.equal(hub.jobs.size, 0, 'no task may be created');
  });
});

test('an INVALID notify.codex_thread_id is refused before a task exists', async () => {
  await withHub(async ({ queue, hubMod }) => {
    const ctx = makeCtx();
    const hub = new hubMod.WorkerRegistry(ctx, { publish() {} });
    await assert.rejects(
      () => hub.spawn(baseSpec({ codex_thread_id: CHAT, notify: notifySpec({ dispatch_id: 'd-bad', codex_thread_id: 'not-a-uuid' }) })),
      /codex_thread_id|UUID/i,
    );
    assert.equal(queue.readRoute('d-bad'), undefined);
    assert.equal(hub.jobs.size, 0);
  });
});

test('CONFLICTING top-level and notify chat ids are refused', async () => {
  await withHub(async ({ queue, hubMod }) => {
    const ctx = makeCtx();
    const hub = new hubMod.WorkerRegistry(ctx, { publish() {} });
    await assert.rejects(
      () => hub.spawn(baseSpec({
        codex_thread_id: OTHER,
        notify: notifySpec({ dispatch_id: 'd-conflict', codex_thread_id: CHAT }),
      })),
      /conflict|mismatch|differ/i,
    );
    assert.equal(queue.readRoute('d-conflict'), undefined, 'a conflicting dispatch must not persist a route');
    assert.equal(hub.jobs.size, 0, 'and must not create a task');
  });
});

// ===========================================================================
// independent_session keeps the worker independent but still reports back
// ===========================================================================

test('independent_session still delivers to the original chat', async () => {
  await withHub(async ({ queue, hubMod }) => {
    const ctx = makeCtx();
    const hub = new hubMod.WorkerRegistry(ctx, { publish() {} });
    // The adapter's own contract: independent_session drops the SHARED SESSION id
    // but passes the original chat as the notify target.
    const job = await hub.spawn(baseSpec({
      notify: notifySpec({ dispatch_id: 'd-indep', codex_thread_id: CHAT }),
    }));
    assert.equal(queue.readRoute('d-indep').codexThreadId, CHAT);
    assert.equal(job.codexThreadId, undefined, 'an independent worker must not join the shared chat session');
    await settled(job);
    await hub.dispose?.();
  });
});

// ===========================================================================
// Terminal outcomes all inherit the same target, exactly once
// ===========================================================================

test('a completed run queues exactly one receipt carrying the chat id', async () => {
  await withHub(async ({ queue, hubMod }) => {
    const ctx = makeCtx();
    const hub = new hubMod.WorkerRegistry(ctx, { publish() {} });
    const job = await hub.spawn(baseSpec({ codex_thread_id: CHAT, notify: notifySpec({ dispatch_id: 'd-done' }) }));
    await settled(job);
    hub.recordNotifyOutcome?.(job);
    const records = queue.listRecords();
    assert.equal(records.length, 1, 'exactly one receipt');
    assert.equal(records[0].receiverId, 'recv-a');
    assert.equal(records[0].codexThreadId, CHAT, 'the receipt must address the original chat');
    await hub.dispose?.();
  });
});

test('a cancel while running queues a receipt with the chat id', async () => {
  await withHub(async ({ queue, hubMod }) => {
    let hold;
    const ctx = makeCtx({ onAgent: ({ agent }) => { hold = agent; } });
    // Keep the agent busy so the job stays running long enough to cancel.
    const hub = new hubMod.WorkerRegistry(ctx, { publish() {} });
    const spawnP = hub.spawn(baseSpec({ codex_thread_id: CHAT, notify: notifySpec({ dispatch_id: 'd-cancel' }) }));
    const job = await spawnP;
    job.status = 'running';
    job.handle = { dispose: async () => {} };
    await hub.cancel(job.id);
    const records = queue.listRecords();
    assert.equal(records.length, 1);
    assert.equal(records[0].codexThreadId, CHAT);
    assert.equal(records[0].status, 'cancelled');
    void hold;
    await hub.dispose?.();
  });
});

test('a start failure still produces a receipt that names the chat', async () => {
  await withHub(async ({ queue, hubMod }) => {
    const ctx = makeCtx();
    ctx.agents.create = async () => { throw new Error('runtime unavailable'); };
    const hub = new hubMod.WorkerRegistry(ctx, { publish() {} });
    let failed = false;
    try {
      await hub.spawn(baseSpec({ codex_thread_id: CHAT, notify: notifySpec({ dispatch_id: 'd-startfail' }) }));
    } catch {
      failed = true;
    }
    // Either the spawn rejected (and the caller reports a start failure) or the
    // job settled failed; in both cases the route must be intact for the receipt.
    const route = queue.readRoute('d-startfail');
    assert.ok(route, 'the route must survive a failed start');
    assert.equal(route.codexThreadId, CHAT, 'the failure receipt needs the chat id');
    if (failed) {
      hub.reportNotifyStartFailure('d-startfail', new Error('runtime unavailable'), { cwd: '/tmp' });
      const records = queue.listRecords();
      assert.equal(records.length, 1);
      assert.equal(records[0].status, 'startup_failed');
      assert.equal(records[0].codexThreadId, CHAT);
    }
    await hub.dispose?.();
  });
});

// ===========================================================================
// Never overwrite a persisted target
// ===========================================================================

test('rebinding a route to a job id never blanks an existing chat id', async () => {
  await withHub(async ({ queue, hubMod }) => {
    const ctx = makeCtx();
    const hub = new hubMod.WorkerRegistry(ctx, { publish() {} });
    // Write the route first (as queue_shared does), then bind it to a job.
    hub.attachNotifyRoute({ dispatchId: 'd-rebind', receiverId: 'recv-a', codexThreadId: CHAT, cwd: '/tmp', source: 'codex' });
    hub.attachNotifyRoute({ dispatchId: 'd-rebind', receiverId: 'recv-a', jobId: 'hub-fake-1' });
    const route = queue.readRoute('d-rebind');
    assert.equal(route.codexThreadId, CHAT, 'a rebind must not drop the persisted target');
    assert.equal(route.jobId, 'hub-fake-1');
  });
});
