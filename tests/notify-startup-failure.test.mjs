// Startup-failure attribution for a NOTIFY dispatch whose task already exists.
//
// Must be run under the isolation preload (see package.json "test"):
//   npm test    # now loads ./test-isolation-preload.mjs automatically
//
// The observed production bug: after the route was bound to a jobId and the job
// registered, a failure in the AGENT PRESET RESOLUTION path (`presets.resolve`
// throwing) deleted the job from `this.jobs`, released the chat/lock and threw.
// The HTTP handler then returned 400. Resulting state:
//
//   * the notification route stayed bound to the job id and was never `settled`
//   * the notification queue held ZERO records — no receipt ever reached the chat
//   * the task existed nowhere: it was a ghost (silent, unanswered)
//
// Correct behaviour: once the task exists, a failure must settle THAT task
// through the normal terminal publish path — marked `failed`, with the real
// error and an end time — reachable by the same id, with EXACTLY ONE receipt
// carrying the originating chat. A direct dispatch returns the failed task (not
// a 400). No synthetic `dispatch-…` startup_failed record is created.
//
// Everything below drives the REAL `apply()` mount and the REAL HTTP
// `POST /jobs`; terminal records are never injected.

import test from 'node:test';
import assert from 'node:assert/strict';

const CHAT = '01a230e3-0ab8-7c61-b384-3fac2043947f';
const RECV = 'recv-startup';
const HUB_TOKEN = 'startup-hub-token';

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

async function mountHub({ presetBehaviour } = {}) {
  const queue = await import('../src/notify/queue.mjs');
  const hubMod = await import('../src/hub/index.mjs');
  queue.registerReceiver({ id: RECV, label: 'startup harness' });
  const routes = [];
  const ctx = makeCtx({ routes, presetBehaviour });
  const unmount = await hubMod.apply(ctx);
  return { queue, hubMod, routes, unmount };
}

function makeCtx({ routes, presetBehaviour }) {
  return {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    settings: { get: () => undefined },
    get(name) {
      if (name === 'loader') return { await: async () => {} };
      if (name === 'agentPresets') {
        return {
          // The production failure mode: resolution rejects.
          async resolve() {
            if (presetBehaviour === 'throw') throw new Error('preset store unavailable');
            if (presetBehaviour === 'slow-throw') {
              await new Promise((r) => setTimeout(r, 120));
              throw new Error('preset store timed out');
            }
            return { id: 'minimal' };
          },
          async mount() {},
          defaultId: 'minimal',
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
      create: async ({ setup }) => {
        const agent = makeAgent(setup);
        return { agent, dispose: async () => {} };
      },
      resume: async ({ setup }) => {
        const agent = makeAgent(setup);
        return { agent, dispose: async () => {} };
      },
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
    session: { id: 'session-startup' },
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
  const mounted = await mountHub(opts);
  const srv = await serve(mounted.routes);
  try {
    return await fn({ ...mounted, ...srv });
  } finally {
    await srv.close();
    try { await mounted.unmount?.(); } catch { /* best effort */ }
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

const spec = (over = {}) => ({
  task: 'startup failure fixture',
  tier: 'flash',
  effort: 'max',
  cwd: '/tmp',
  source: 'codex',
  timeout_seconds: 20,
  ...over,
});

const notify = (over = {}) => ({ dispatch_id: 'd-startup-1', receiver_id: RECV, ...over });

/** Receipts that belong to one dispatch, by dispatch id or job id. */
const receiptsFor = (queue, { dispatchId, jobId }) => queue.listRecords()
  .filter((r) => r.dispatchId === dispatchId || (jobId !== undefined && r.jobId === jobId));

// ===========================================================================
// RED: preset resolution fails after the task already exists
// ===========================================================================

test('a direct notify dispatch whose preset resolution fails returns the FAILED task, not a 400', async () => {
  await withHub(async ({ base, queue }) => {
    const res = await post(base, spec({ codex_thread_id: CHAT, notify: notify() }));
    const body = await res.json();
    assert.equal(res.status, 200, `expected the failed task back, got ${res.status}: ${JSON.stringify(body).slice(0, 200)}`);
    assert.ok(body.job?.id, 'the response must carry the task id');
    assert.equal(body.job.status, 'failed', 'the task must be settled failed');
    assert.match(String(body.job.error), /preset/i, 'the real error must be recorded');

    // Reachable by the SAME id, with an end time.
    const again = await getJob(base, body.job.id);
    assert.equal(again.status, 200, 'the task must be queryable by its id');
    assert.equal(again.body.job.id, body.job.id);
    assert.equal(again.body.job.status, 'failed');
    assert.ok(again.body.job.endedAt, 'an end time must be recorded');

    // EXACTLY ONE receipt, naming the originating chat.
    const records = receiptsFor(queue, { dispatchId: 'd-startup-1', jobId: body.job.id });
    assert.equal(records.length, 1, 'exactly one receipt for this task');
    assert.equal(records[0].codexThreadId, CHAT, 'the receipt must target the original chat');
    // NOT a synthetic dispatch-scoped startup record.
    assert.equal(String(records[0].jobId).startsWith('dispatch-'), false, 'no synthetic dispatch-… record');
    assert.equal(queue.readRoute('d-startup-1').settled, true, 'the route must be marked settled');
  }, { presetBehaviour: 'throw' });
});

test('a shared-queue activation whose preset resolution fails settles that queued task exactly once', async () => {
  await withHub(async ({ base, queue }) => {
    const res = await post(base, spec({
      codex_thread_id: CHAT,
      queue_shared: true,
      hub_manages_cwd: true,
      notify: notify({ dispatch_id: 'd-shared-startup' }),
    }));
    const body = await res.json();
    assert.equal(res.status, 200, `expected 200 from the queued dispatch, got ${res.status}: ${JSON.stringify(body).slice(0, 160)}`);
    // The queued entry keeps its id through activation.
    assert.ok(body.job?.id);

    // Give activation a chance to run and fail.
    const deadline = Date.now() + 4_000;
    let job;
    while (Date.now() < deadline) {
      const got = await getJob(base, body.job.id);
      job = got.body.job;
      if (job && ['failed', 'done', 'cancelled'].includes(job.status)) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(job, 'the queued task must still be queryable (no ghost)');
    assert.equal(job.id, body.job.id, 'the SAME id must survive activation');
    assert.equal(job.status, 'failed', `expected failed, got ${job.status}`);
    const records = receiptsFor(queue, { dispatchId: 'd-shared-startup', jobId: job.id });
    assert.equal(records.length, 1, 'exactly one receipt for the queued task');
    assert.equal(records[0].codexThreadId, CHAT);
  }, { presetBehaviour: 'throw' });
});

// ===========================================================================
// Race: cancel lands before the preset failure surfaces
// ===========================================================================

test('a cancel that lands before the preset failure wins: terminal state is not overwritten', async () => {
  await withHub(async ({ base, queue }) => {
    // Start a SLOW-failing preset resolution, then cancel while it is pending.
    const pending = post(base, spec({
      codex_thread_id: CHAT,
      notify: notify({ dispatch_id: 'd-race' }),
    }));
    // Give the handler time to register the job, then cancel it.
    await new Promise((r) => setTimeout(r, 40));
    const list = await (await fetch(`${base}/_dsh/dsh-adapter/jobs`, {
      headers: { 'x-dsh-adapter-token': HUB_TOKEN },
    })).json();
    const created = (list.jobs ?? []).find((j) => j.notify?.dispatch_id === 'd-race');
    assert.ok(created, 'the task must be visible while the preset lookup is pending');
    await fetch(`${base}/_dsh/dsh-adapter/jobs/${encodeURIComponent(created.id)}/cancel`, {
      method: 'POST',
      headers: { 'x-dsh-adapter-token': HUB_TOKEN },
    });

    // Now let the pending request finish however it finishes.
    await pending.catch(() => {});

    const after = await getJob(base, created.id);
    if (after.status === 200) {
      assert.equal(after.body.job.status, 'cancelled', `a cancel must not be overwritten (got ${after.body.job.status})`);
    }
    const records = receiptsFor(queue, { dispatchId: 'd-race', jobId: created.id });
    assert.ok(records.length <= 1, 'a cancel + failure race must not produce two receipts');
  }, { presetBehaviour: 'slow-throw' });
});

// ===========================================================================
// The queue keeps moving after a failed task
// ===========================================================================

test('after a preset failure the NEXT queued dispatch still runs', async () => {
  await withHub(async ({ base, queue }) => {
    const first = await post(base, spec({
      codex_thread_id: CHAT,
      queue_shared: true,
      hub_manages_cwd: true,
      notify: notify({ dispatch_id: 'd-first-fail' }),
    }));
    const firstId = (await first.json()).job.id;
    const second = await post(base, spec({
      codex_thread_id: CHAT,
      queue_shared: true,
      hub_manages_cwd: true,
      notify: notify({ dispatch_id: 'd-second-ok' }),
    }));
    const secondBody = await second.json();
    assert.equal(second.status, 200);
    assert.ok(secondBody.job?.id);
    assert.notEqual(secondBody.job.id, firstId, 'the second dispatch gets its own id');

    // The FIFO must not be blocked forever by the failed head.
    const deadline = Date.now() + 6_000;
    let secondJob;
    while (Date.now() < deadline) {
      const got = await getJob(base, secondBody.job.id);
      secondJob = got.body.job;
      if (secondJob && !['queued'].includes(secondJob.status)) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.ok(secondJob, 'the second task must exist');
    assert.notEqual(secondJob.status, 'queued', 'the queue must advance past the failed entry');
    void queue;
  }, { presetBehaviour: 'throw' });
});

// ===========================================================================
// Preserved behaviour
// ===========================================================================

test('a quiet (non-notify) dispatch keeps its previous interface', async () => {
  await withHub(async ({ base, queue }) => {
    const before = queue.listRecords().length;
    const res = await post(base, spec({ codex_thread_id: CHAT }));
    assert.equal(res.status, 200, 'a plain dispatch must still be accepted');
    assert.equal(queue.listRecords().length, before, 'no notify record for a quiet dispatch');
  }, { presetBehaviour: 'ok' });
});

test('an invalid target is still a 400 with no side effects', async () => {
  await withHub(async ({ base, queue }) => {
    const before = queue.listRecords().length;
    const res = await post(base, spec({ notify: notify({ dispatch_id: 'd-bad' }) }));
    assert.equal(res.status, 400);
    assert.equal(queue.readRoute('d-bad'), undefined);
    assert.equal(queue.listRecords().length, before);
  }, { presetBehaviour: 'ok' });
});
