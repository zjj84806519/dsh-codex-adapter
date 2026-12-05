// Preset-lookup/resolve compatibility for notify vs quiet dispatches.
//
// Runs under the standard isolated entry (`npm test` loads
// ./test-isolation-preload.mjs). Drives the REAL `apply()` mount and the REAL
// HTTP `POST /jobs` with an isolated DSH runtime fixture; terminal records are
// never injected.
//
// Two behaviours are pinned here, and they differ ON PURPOSE:
//
//   NOTIFY dispatch  - the task already has an id and a bound notification
//                      route, so a preset failure must SETTLE that task: HTTP
//                      200 with the failed job, same id queryable, exactly one
//                      receipt carrying the original chat.
//
//   QUIET dispatch   - no notification route exists, so the HISTORICAL contract
//                      is restored: lookup/resolve failure is a plain HTTP 400
//                      with the original error text and NO task and NO receipt.
//
// On the previous build the `ctx.get('agentPresets')` lookup sat OUTSIDE the
// try/catch, so a SYNCHRONOUS throw from it escaped as a 400 while the route was
// already bound to a jobId — leaving a bound task with zero receipts.

import test from 'node:test';
import assert from 'node:assert/strict';

const CHAT = '01a230e3-0ab8-7c61-b384-3fac2043947f';
const RECV = 'recv-preset';
const HUB_TOKEN = 'preset-hub-token';

// ---- isolation guard ------------------------------------------------------
{
  const isolatedRoot = process.env.DSH_TEST_ISOLATION_ROOT;
  if (!isolatedRoot) {
    throw new Error('run with the isolation preload (npm test, or --import ./test-isolation-preload.mjs)');
  }
  const osMod = await import('node:os');
  if (!osMod.homedir().startsWith(isolatedRoot)) {
    throw new Error(`refusing to run: os.homedir() is not isolated (${osMod.homedir()})`);
  }
}

/**
 * `presetMode`:
 *   'ok'          -> resolve returns a preset
 *   'sync-throw'  -> ctx.get('agentPresets') ITSELF throws (the uncovered case)
 *   'async-throw' -> presets.resolve rejects
 *   'slow-ok'     -> resolve resolves after a delay
 *   'slow-throw'  -> resolve rejects after a delay
 */
async function mountHub({ presetMode = 'ok' } = {}) {
  const queue = await import('../src/notify/queue.mjs');
  const hubMod = await import('../src/hub/index.mjs');
  queue.registerReceiver({ id: RECV, label: 'preset harness' });
  const routes = [];
  const ctx = makeCtx({ routes, presetMode });
  const unmount = await hubMod.apply(ctx);
  return { queue, hubMod, routes, unmount };
}

function makeCtx({ routes, presetMode }) {
  return {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    settings: { get: () => undefined },
    get(name) {
      if (name === 'loader') return { await: async () => {} };
      if (name === 'agentPresets') {
        // A SYNCHRONOUS throw from the service lookup: the previous build let
        // this escape outside any preset error handling.
        if (presetMode === 'sync-throw') throw new Error('preset service unavailable');
        return {
          defaultId: 'minimal',
          async resolve() {
            if (presetMode === 'async-throw') throw new Error('preset store unavailable');
            if (presetMode === 'slow-throw') {
              await new Promise((r) => setTimeout(r, 120));
              throw new Error('preset store timed out');
            }
            if (presetMode === 'slow-ok') await new Promise((r) => setTimeout(r, 120));
            return { id: 'minimal' };
          },
          async mount() {},
        };
      }
      return undefined;
    },
    effect(fn) { return fn?.() ?? (() => {}); },
    inject(deps, fn) {
      if (Array.isArray(deps) && deps.includes('webServer')) return fn({ webServer: makeWebServer(routes) });
      return () => {};
    },
    tools: { register() { return () => {}; } },
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    sessions: { flush: async () => true },
    agents: {
      get: () => undefined,
      create: async ({ setup }) => ({ agent: makeAgent(setup), dispose: async () => {} }),
      resume: async ({ setup }) => ({ agent: makeAgent(setup), dispose: async () => {} }),
    },
  };
}

function makeWebServer(routes) {
  return {
    register(route) {
      routes.push(route);
      return () => { const i = routes.indexOf(route); if (i !== -1) routes.splice(i, 1); };
    },
    getOrigin: () => undefined,
    port: 0,
  };
}

function makeAgent(setup) {
  const agent = {
    disposed: false,
    session: { id: 'session-preset' },
    model: { select() {} },
    async whenIdle() {},
    followup() {},
    on() {},
  };
  queueMicrotask(() => { try { setup?.(agent); } catch { /* fixture */ } });
  return agent;
}

async function serve(routes) {
  const { createServer } = await import('node:http');
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    for (const route of routes) {
      const hit = route.kind === 'exact'
        ? url.pathname === route.path
        : url.pathname === route.path || url.pathname.startsWith(route.path + '/');
      if (hit) return route.handler(req, res);
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'no route' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

async function withHub(fn, opts = {}) {
  // Each case gets its OWN notify queue directory. Several cases reuse the same
  // dispatch ids, and a shared queue would make a later case collide (409) with
  // an earlier case's reservation — a test artefact, not a product behaviour.
  // `notifyRoot()` is read per call, so switching the env var per case is enough.
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previous = process.env.DSH_ADAPTER_NOTIFY_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'dsh-preset-queue-'));
  process.env.DSH_ADAPTER_NOTIFY_DIR = dir;
  let mounted;
  try {
    mounted = await mountHub(opts);
    const srv = await serve(mounted.routes);
    try {
      return await fn({ ...mounted, ...srv });
    } finally {
      await srv.close();
      try { await mounted.unmount?.(); } catch { /* best effort */ }
    }
  } finally {
    if (previous === undefined) delete process.env.DSH_ADAPTER_NOTIFY_DIR;
    else process.env.DSH_ADAPTER_NOTIFY_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

const post = (base, body) => fetch(`${base}/_dsh/dsh-adapter/jobs`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-dsh-adapter-token': HUB_TOKEN },
  body: JSON.stringify(body),
});

const getJob = async (base, id) => {
  const r = await fetch(`${base}/_dsh/dsh-adapter/jobs/${encodeURIComponent(id)}`, {
    headers: { 'x-dsh-adapter-token': HUB_TOKEN },
  });
  return { status: r.status, body: await r.json() };
};

const listJobs = async (base) => {
  const r = await fetch(`${base}/_dsh/dsh-adapter/jobs`, { headers: { 'x-dsh-adapter-token': HUB_TOKEN } });
  return (await r.json()).jobs ?? [];
};

const spec = (over = {}) => ({
  task: 'preset compat fixture',
  tier: 'flash',
  effort: 'max',
  cwd: '/tmp',
  source: 'codex',
  timeout_seconds: 20,
  ...over,
});

const notify = (over = {}) => ({ dispatch_id: 'p-notify-1', receiver_id: RECV, ...over });

const receiptsFor = (queue, { dispatchId, jobId }) => queue.listRecords()
  .filter((r) => r.dispatchId === dispatchId || (jobId !== undefined && r.jobId === jobId));

// ===========================================================================
// NOTIFY: both failure shapes must settle the bound task with ONE receipt
// ===========================================================================

for (const mode of ['sync-throw', 'async-throw']) {
  test(`notify + ${mode}: 200 with the failed task, same id queryable, exactly one receipt`, async () => {
    await withHub(async ({ base, queue }) => {
      const res = await post(base, spec({ codex_thread_id: CHAT, notify: notify() }));
      const body = await res.json();
      assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(body).slice(0, 200)}`);
      assert.ok(body.job?.id, 'the failed task must be returned with its id');
      assert.equal(body.job.status, 'failed', 'the task must be settled failed');
      assert.match(String(body.job.error ?? ''), /preset/i, 'the real error must be recorded');

      const again = await getJob(base, body.job.id);
      assert.equal(again.status, 200, 'the SAME id must be queryable');
      assert.equal(again.body.job.id, body.job.id);
      assert.equal(again.body.job.status, 'failed');
      assert.ok(again.body.job.endedAt, 'an end time must be recorded');

      const records = receiptsFor(queue, { dispatchId: 'p-notify-1', jobId: body.job.id });
      assert.equal(records.length, 1, 'exactly one receipt');
      assert.equal(records[0].codexThreadId, CHAT, 'carrying the original chat id');
      assert.equal(String(records[0].jobId).startsWith('dispatch-'), false, 'no synthetic dispatch-* record');
      assert.equal(queue.readRoute('p-notify-1').settled, true);
    }, { presetMode: mode });
  });
}

// ===========================================================================
// QUIET: the historical 400 contract is restored
// ===========================================================================

for (const mode of ['sync-throw', 'async-throw']) {
  test(`quiet + ${mode}: HTTP 400 with the original error, no task, no receipt`, async () => {
    await withHub(async ({ base, queue }) => {
      const before = queue.listRecords().length;
      const res = await post(base, spec({ codex_thread_id: CHAT }));
      assert.equal(res.status, 400, `a quiet preset failure must stay a 400 (got ${res.status})`);
      const body = await res.json();
      assert.match(String(body.error ?? ''), /preset/i, 'the ORIGINAL error text must be preserved');
      assert.equal((await listJobs(base)).length, 0, 'no task may be left behind');
      assert.equal(queue.listRecords().length, before, 'no receipt may be produced');
    }, { presetMode: mode });
  });
}

test('quiet success still works and creates no notify record', async () => {
  await withHub(async ({ base, queue }) => {
    const before = queue.listRecords().length;
    const res = await post(base, spec({ codex_thread_id: CHAT }));
    assert.equal(res.status, 200);
    assert.equal(queue.listRecords().length, before);
  }, { presetMode: 'ok' });
});

// ===========================================================================
// Shared queue: accepted, then activation settles or fails as appropriate
// ===========================================================================

test('shared queue honours the old acceptance contract and settles on failure', async () => {
  await withHub(async ({ base, queue }) => {
    const res = await post(base, spec({
      codex_thread_id: CHAT,
      queue_shared: true,
      hub_manages_cwd: true,
      notify: notify({ dispatch_id: 'p-shared' }),
    }));
    const body = await res.json();
    assert.equal(res.status, 200, `expected 200 acceptance, got ${res.status}: ${JSON.stringify(body).slice(0, 160)}`);
    const id = body.job.id;
    assert.ok(id);

    const deadline = Date.now() + 4_000;
    let job;
    while (Date.now() < deadline) {
      const got = await getJob(base, id);
      job = got.body.job;
      if (job && ['failed', 'done', 'cancelled'].includes(job.status)) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(job, 'the queued task must remain queryable (no ghost)');
    assert.equal(job.id, id, 'the SAME id must survive activation');
    assert.equal(job.status, 'failed');
    const records = receiptsFor(queue, { dispatchId: 'p-shared', jobId: id });
    assert.equal(records.length, 1, 'exactly one receipt for the queued task');
    assert.equal(records[0].codexThreadId, CHAT);
  }, { presetMode: 'async-throw' });
});

// ===========================================================================
// Cancellation races: a cancel that lands first is preserved
// ===========================================================================

for (const mode of ['slow-ok', 'slow-throw']) {
  test(`cancel before ${mode} returns keeps the cancelled terminal state`, async () => {
    await withHub(async ({ base, queue }) => {
      const pending = post(base, spec({
        codex_thread_id: CHAT,
        notify: notify({ dispatch_id: `p-race-${mode}` }),
      }));
      // Let the handler register the job, then cancel while the preset is pending.
      await new Promise((r) => setTimeout(r, 50));
      const created = (await listJobs(base)).find((j) => j.notify?.dispatch_id === `p-race-${mode}`);
      assert.ok(created, 'the task must be visible while the preset lookup is pending');
      await fetch(`${base}/_dsh/dsh-adapter/jobs/${encodeURIComponent(created.id)}/cancel`, {
        method: 'POST',
        headers: { 'x-dsh-adapter-token': HUB_TOKEN },
      });
      await pending.catch(() => {});

      const after = await getJob(base, created.id);
      if (after.status === 200) {
        assert.equal(after.body.job.status, 'cancelled', `a cancel must win (got ${after.body.job.status})`);
      }
      // Whatever happened, never more than one receipt.
      assert.ok(receiptsFor(queue, { dispatchId: `p-race-${mode}`, jobId: created.id }).length <= 1);
      // And no worker was started for the cancelled task.
      const all = await listJobs(base);
      const still = all.find((j) => j.id === created.id);
      if (still) assert.notEqual(still.status, 'running', 'a cancelled task must never run later');
    }, { presetMode: mode });
  });
}

// ===========================================================================
// FIFO advances after a failed head
// ===========================================================================

test('after a preset failure the next queued dispatch still runs', async () => {
  await withHub(async ({ base, queue }) => {
    const first = await post(base, spec({
      codex_thread_id: CHAT, queue_shared: true, hub_manages_cwd: true,
      notify: notify({ dispatch_id: 'p-first-fail' }),
    }));
    const firstId = (await first.json()).job.id;
    const second = await post(base, spec({
      codex_thread_id: CHAT, queue_shared: true, hub_manages_cwd: true,
      notify: notify({ dispatch_id: 'p-second' }),
    }));
    const secondBody = await second.json();
    assert.equal(second.status, 200);
    assert.notEqual(secondBody.job.id, firstId);

    const deadline = Date.now() + 6_000;
    let secondJob;
    while (Date.now() < deadline) {
      const got = await getJob(base, secondBody.job.id);
      secondJob = got.body.job;
      if (secondJob && secondJob.status !== 'queued') break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.ok(secondJob);
    assert.notEqual(secondJob.status, 'queued', 'the FIFO must advance past the failed head');
    void queue;
  }, { presetMode: 'async-throw' });
});

// ===========================================================================
// Preserved invariants
// ===========================================================================

test('an invalid notify target is still 400 with no side effects', async () => {
  await withHub(async ({ base, queue }) => {
    const before = queue.listRecords().length;
    const res = await post(base, spec({ notify: notify({ dispatch_id: 'p-bad' }) }));
    assert.equal(res.status, 400);
    assert.equal(queue.readRoute('p-bad'), undefined);
    assert.equal(queue.listRecords().length, before);
  }, { presetMode: 'ok' });
});

test('a duplicate dispatch id is still 409', async () => {
  await withHub(async ({ base, queue }) => {
    const first = await post(base, spec({ codex_thread_id: CHAT, notify: notify({ dispatch_id: 'p-dup' }) }));
    assert.equal(first.status, 200);
    const dup = await post(base, spec({ codex_thread_id: CHAT, notify: notify({ dispatch_id: 'p-dup' }) }));
    assert.equal(dup.status, 409);
    void queue;
  }, { presetMode: 'ok' });
});
