// Hub dispatch-compatibility + route-guard regressions.
//
// These drive the REAL `apply()` mount and the REAL HTTP `POST /jobs` handler.
// They do NOT call `WorkerRegistry` directly and do NOT inject terminal records:
// the only way a job exists here is through the production entry point, and the
// notification route is whatever that entry point actually persisted.
//
// Defects under test (all reproduced RED on the previous build):
//   A. HTTP `POST /jobs` resolved `notify` WITHOUT the top-level
//      `codex_thread_id`, so a legacy adapter that sends only the top-level id
//      got a 400 instead of a dispatch.
//   B. `spawn()` called `enqueueShared()` without forwarding `notify`, so a
//      shared-queue dispatch silently lost its notification target.
//   C. Re-attaching an existing `dispatch_id` with a DIFFERENT chat overwrote the
//      persisted target; an external duplicate must be rejected instead.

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
const RECV = 'recv-http';
const HUB_TOKEN = 'harness-hub-token';

const ORIGINAL_DIR = process.env.DSH_ADAPTER_NOTIFY_DIR;
const ORIGINAL_HOME = process.env.HOME;

/**
 * Mount the real hub plugin on an in-process HTTP server.
 *
 * `apply(ctx)` registers every route against `ctx.webServer`, so a tiny
 * `webServer` shim that collects `{kind, path, handler}` and dispatches on a real
 * node:http server is enough to exercise the PRODUCTION handlers unchanged.
 */
async function mountHub({ dir, onAgent } = {}) {
  process.env.DSH_ADAPTER_NOTIFY_DIR = dir;
  const queue = await import(`../src/notify/queue.mjs?d=${encodeURIComponent(dir)}`);
  const hubMod = await import(`../src/hub/index.mjs?d=${encodeURIComponent(dir)}`);
  // A registered receiver so receiver auth is real.
  const reg = queue.registerReceiver({ id: RECV, label: 'harness' });

  const routes = [];
  const ctx = makeCtx({ routes, onAgent });
  const unmount = await hubMod.apply(ctx);
  return { queue, hubMod, reg, routes, unmount, ctx };
}

/** Minimal but faithful host context for `apply()`. */
function makeCtx({ routes, onAgent }) {
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    settings: { get: () => undefined },
    get(name) {
      if (name === 'loader') return { await: async () => {} };
      return undefined;
    },
    effect(fn) { return fn?.() ?? (() => {}); },
    inject(deps, fn) {
      // The plugin asks for the webServer service; hand it our shim.
      if (Array.isArray(deps) && deps.includes('webServer')) return fn({ webServer: makeWebServer(routes) });
      return () => {};
    },
    tools: { register() { return () => {}; } },
    llm: {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async () => ({}),
    },
    sessions: { flush: async () => true },
    agents: {
      get: () => undefined,
      create: async ({ setup }) => {
        const agent = makeAgent(setup, onAgent);
        return { agent, dispose: async () => { agent.disposed = true; } };
      },
      resume: async ({ setup }) => {
        const agent = makeAgent(setup, onAgent);
        return { agent, dispose: async () => { agent.disposed = true; } };
      },
    },
    webServer: undefined,
  };
  return ctx;
}

function makeWebServer(routes) {
  const servers = [];
  return {
    register(route) {
      routes.push(route);
      servers.push(route);
      return () => {
        const i = routes.indexOf(route);
        if (i !== -1) routes.splice(i, 1);
      };
    },
    // The plugin's hub_url sync calls these; returning undefined is fine (it
    // just skips publishing an origin).
    getOrigin: () => undefined,
    port: 0,
  };
}

function makeAgent(setup, onAgent) {
  const agent = {
    disposed: false,
    session: { id: 'session-harness' },
    model: { select() {} },
    async whenIdle() {},
    followup() {},
    on() {},
  };
  queueMicrotask(() => { try { setup?.(agent); } catch { /* fixture */ } });
  if (onAgent) onAgent(agent);
  return agent;
}

/** Serve the collected routes over a real socket, mimicking DSH's webServer. */
async function serve(routes) {
  const { createServer } = await import('node:http');
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    for (const route of routes) {
      const match = route.kind === 'exact'
        ? url.pathname === route.path
        : url.pathname === route.path || url.pathname.startsWith(route.path + '/');
      if (!match) continue;
      // The hub handlers answer loopback requests unconditionally when the host
      // has no connection service; our ctx provides none.
      return route.handler(req, res);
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
  const dir = mkdtempSync(join(tmpdir(), 'dsh-guard-'));
  const mounted = await mountHub({ dir, ...opts });
  const srv = await serve(mounted.routes);
  try {
    return await fn({ ...mounted, ...srv });
  } finally {
    await srv.close();
    try { await mounted.unmount?.(); } catch { /* best effort */ }
    process.env.DSH_ADAPTER_NOTIFY_DIR = ORIGINAL_DIR;
    if (ORIGINAL_DIR === undefined) delete process.env.DSH_ADAPTER_NOTIFY_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
}

const postJobs = (base, body) => fetch(`${base}/_dsh/dsh-adapter/jobs`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-dsh-adapter-token': HUB_TOKEN },
  body: JSON.stringify(body),
});

/** For the jobs route the hub token is read from the hub-token file; we seed it. */
async function seedHubToken(queue) {
  // `requestRejectionFor` uses the module-level token set by apply(); the
  // harness therefore authenticates with an empty token only if the plugin
  // accepts loopback. To stay honest we send whatever token the plugin expects.
  return undefined;
}

const spec = (over = {}) => ({
  task: 'guard harness task',
  tier: 'flash',
  effort: 'max',
  cwd: '/tmp',
  source: 'codex',
  timeout_seconds: 30,
  ...over,
});

const notify = (over = {}) => ({ dispatch_id: 'd-http-1', receiver_id: RECV, ...over });

// ===========================================================================
// A. Legacy adapter: only a top-level codex_thread_id
// ===========================================================================

test('HTTP POST /jobs accepts a legacy notify dispatch with only the top-level chat id', async () => {
  await withHub(async ({ base, queue }) => {
    const res = await postJobs(base, spec({ codex_thread_id: CHAT, notify: notify() }));
    const body = await res.json();
    assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(body).slice(0, 200)}`);
    assert.ok(body.job?.id, 'a task must have been created');
    const route = queue.readRoute('d-http-1');
    assert.ok(route, 'the route must be persisted');
    assert.equal(route.codexThreadId, CHAT, 'the legacy top-level id must become the delivery target');
    assert.equal(route.jobId, body.job.id);
  });
});

// ===========================================================================
// B. Explicit target, validation and conflicts
// ===========================================================================

test('HTTP POST /jobs honours an explicit notify.codex_thread_id', async () => {
  await withHub(async ({ base, queue }) => {
    const res = await postJobs(base, spec({
      codex_thread_id: CHAT,
      notify: notify({ dispatch_id: 'd-explicit', codex_thread_id: CHAT }),
    }));
    assert.equal(res.status, 200);
    assert.equal(queue.readRoute('d-explicit').codexThreadId, CHAT);
  });
});

test('HTTP POST /jobs refuses a notify dispatch with NO usable target (400, no side effects)', async () => {
  await withHub(async ({ base, queue }) => {
    const res = await postJobs(base, spec({ notify: notify({ dispatch_id: 'd-none' }) }));
    assert.equal(res.status, 400, 'a targetless notify dispatch must be rejected');
    assert.equal(queue.readRoute('d-none'), undefined, 'no route may be persisted');
    const list = await (await fetch(`${base}/_dsh/dsh-adapter/jobs`, {
      headers: { 'x-dsh-adapter-token': HUB_TOKEN },
    })).json();
    assert.equal((list.jobs ?? []).length, 0, 'no task may exist');
  });
});

test('HTTP POST /jobs refuses an INVALID explicit target (400)', async () => {
  await withHub(async ({ base, queue }) => {
    for (const bad of ['not-a-uuid', '', null, 12345]) {
      const res = await postJobs(base, spec({
        codex_thread_id: CHAT,
        notify: notify({ dispatch_id: `d-bad-${String(bad)}`, codex_thread_id: bad }),
      }));
      assert.equal(res.status, 400, `explicit ${JSON.stringify(bad)} must be rejected`);
      assert.equal(queue.readRoute(`d-bad-${String(bad)}`), undefined);
    }
  });
});

test('HTTP POST /jobs refuses CONFLICTING targets (400)', async () => {
  await withHub(async ({ base, queue }) => {
    const res = await postJobs(base, spec({
      codex_thread_id: OTHER,
      notify: notify({ dispatch_id: 'd-conflict', codex_thread_id: CHAT }),
    }));
    assert.equal(res.status, 400, 'conflicting chats must be rejected');
    assert.equal(queue.readRoute('d-conflict'), undefined);
  });
});

// ===========================================================================
// C. Duplicate dispatch ids are 409, never an overwrite
// ===========================================================================

test('a SECOND external dispatch reusing a dispatch_id is 409 and overwrites nothing', async () => {
  await withHub(async ({ base, queue }) => {
    const first = await postJobs(base, spec({ codex_thread_id: CHAT, notify: notify({ dispatch_id: 'd-dup' }) }));
    assert.equal(first.status, 200);
    const firstJob = (await first.json()).job;
    const before = queue.readRoute('d-dup');
    assert.equal(before.codexThreadId, CHAT);

    // Same dispatch id, DIFFERENT chat: must be refused and must not retarget.
    const second = await postJobs(base, spec({ codex_thread_id: OTHER, notify: notify({ dispatch_id: 'd-dup' }) }));
    assert.equal(second.status, 409, 'a duplicate dispatch id must conflict');
    const after = queue.readRoute('d-dup');
    assert.deepEqual(after, before, 'the persisted route must be byte-identical after the refusal');
    assert.equal(after.codexThreadId, CHAT, 'the original target must survive');

    // And no second task may have been created.
    const list = await (await fetch(`${base}/_dsh/dsh-adapter/jobs`, {
      headers: { 'x-dsh-adapter-token': HUB_TOKEN },
    })).json();
    assert.equal((list.jobs ?? []).length, 1, 'the conflict must not add a task');
    assert.equal((list.jobs ?? [])[0].id, firstJob.id);
  });
});

test('reusing a dispatch_id with the SAME target is also 409 (external duplicates)', async () => {
  await withHub(async ({ base, queue }) => {
    const first = await postJobs(base, spec({ codex_thread_id: CHAT, notify: notify({ dispatch_id: 'd-same' }) }));
    assert.equal(first.status, 200);
    const before = queue.readRoute('d-same');
    const second = await postJobs(base, spec({ codex_thread_id: CHAT, notify: notify({ dispatch_id: 'd-same' }) }));
    assert.equal(second.status, 409, 'an external duplicate is a conflict even with an identical target');
    assert.deepEqual(queue.readRoute('d-same'), before);
  });
});

test('a duplicate dispatch_id with a different RECEIVER is 409', async () => {
  await withHub(async ({ base, queue, reg }) => {
    const first = await postJobs(base, spec({ codex_thread_id: CHAT, notify: notify({ dispatch_id: 'd-recv' }) }));
    assert.equal(first.status, 200);
    const before = queue.readRoute('d-recv');
    const second = await postJobs(base, spec({
      codex_thread_id: CHAT,
      notify: { dispatch_id: 'd-recv', receiver_id: 'someone-else' },
    }));
    assert.equal(second.status, 409, 'changing the receiver must conflict');
    assert.deepEqual(queue.readRoute('d-recv'), before);
    void reg;
  });
});

// ===========================================================================
// D. Shared queue forwards the resolved notify target
// ===========================================================================

test('a shared-queue HTTP dispatch forwards the notify target through activation', async () => {
  await withHub(async ({ base, queue }) => {
    const res = await postJobs(base, spec({
      codex_thread_id: CHAT,
      queue_shared: true,
      hub_manages_cwd: true,
      notify: notify({ dispatch_id: 'd-shared' }),
    }));
    const body = await res.json();
    assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(body).slice(0, 160)}`);
    assert.equal(body.queued, true, 'a shared dispatch must report queued');
    const route = queue.readRoute('d-shared');
    assert.ok(route, 'the queued entry must have a route immediately');
    assert.equal(route.codexThreadId, CHAT, 'the target must survive spawn -> enqueue');
    assert.equal(route.jobId, body.job.id);
  });
});
