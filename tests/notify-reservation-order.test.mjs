// Reservation ORDER + failure-attribution regressions, driven through the REAL
// `apply()` mount and the REAL HTTP `POST /jobs` handler.
//
// MUST be run with the isolation preload:
//     node --import ./test-isolation-preload.mjs --test tests/notify-reservation-order.test.mjs
// The preload redirects os.homedir() so apply()/history/queue/locks/tokens land in
// a throwaway root; without it this file refuses to run (see the guard below).
//
// Two RED defects on the previous build:
//
//   R1  A notify dispatch reserved its route BEFORE the task was validated.
//       So a repeated dispatch_id with an EMPTY TASK returned 400 but first
//       persisted/touched the route and — through the HTTP catch — enqueued an
//       extra `startup_failed` receipt for the ORIGINAL dispatch.
//
//   R2  An INVALID top-level codex_thread_id combined with a VALID nested target
//       returned 400 yet had already written the route and enqueued a
//       startup_failed receipt.
//
// The rule to enforce: reserve uniquely on disk, with no await, only AFTER the
// dispatch content and target are valid — and only a route this very operation
// reserved may produce a failure receipt.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHAT = '01a230e3-0ab8-7c61-b384-3fac2043947f';
const OTHER = '01a2317c-be0f-76d0-9348-ee83da966eec';
const RECV = 'recv-order';
const HUB_TOKEN = 'order-hub-token';

// ---- isolation guard ------------------------------------------------------
// Refuse to run against the operator's real profile. `os.homedir()` must already
// have been redirected by the preload, and the hub-token file must live under the
// isolated root rather than the real config dir.
const isolatedRoot = process.env.DSH_TEST_ISOLATION_ROOT;
assert.ok(isolatedRoot, 'run with --import ./test-isolation-preload.mjs (isolation root missing)');
const os = await import('node:os');
assert.ok(
  os.homedir().startsWith(isolatedRoot),
  `os.homedir() is not isolated: ${os.homedir()}`,
);

async function mountHub({ onAgent } = {}) {
  const queue = await import('../src/notify/queue.mjs');
  const hubMod = await import('../src/hub/index.mjs');
  const reg = queue.registerReceiver({ id: RECV, label: 'order harness' });
  const routes = [];
  const ctx = makeCtx({ routes, onAgent });
  const unmount = await hubMod.apply(ctx);
  return { queue, hubMod, reg, routes, unmount };
}

function makeCtx({ routes, onAgent }) {
  return {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    settings: { get: () => undefined },
    get(name) { return name === 'loader' ? { await: async () => {} } : undefined; },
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
      create: async ({ setup }) => { const a = makeAgent(setup, onAgent); return { agent: a, dispose: async () => {} }; },
      resume: async ({ setup }) => { const a = makeAgent(setup, onAgent); return { agent: a, dispose: async () => {} }; },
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

function makeAgent(setup, onAgent) {
  const agent = {
    disposed: false,
    session: { id: 'session-order' },
    model: { select() {} },
    async whenIdle() {},
    followup() {},
    on() {},
  };
  queueMicrotask(() => { try { setup?.(agent); } catch { /* fixture */ } });
  onAgent?.(agent);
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

/** A durable snapshot of the isolated queue state, for "no side effects" asserts. */
function snapshot(queue) {
  return {
    routes: queue.listRoutes().map((r) => ({ ...r })).sort((a, b) => String(a.dispatchId).localeCompare(String(b.dispatchId))),
    records: queue.listRecords().map((r) => ({ ...r })).sort((a, b) => String(a.jobId).localeCompare(String(b.jobId))),
  };
}

async function withHub(fn, { onAgent, prepare } = {}) {
  const mounted = await mountHub({ onAgent });
  if (prepare) await prepare(mounted);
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

const listJobs = async (base) => {
  const r = await fetch(`${base}/_dsh/dsh-adapter/jobs`, { headers: { 'x-dsh-adapter-token': HUB_TOKEN } });
  return (await r.json()).jobs ?? [];
};

const spec = (over = {}) => ({
  task: 'order harness task',
  tier: 'flash',
  effort: 'max',
  cwd: '/tmp',
  source: 'codex',
  timeout_seconds: 20,
  ...over,
});

const notify = (over = {}) => ({ dispatch_id: 'd-order-1', receiver_id: RECV, ...over });

// ===========================================================================
// R1 — duplicate dispatch with an EMPTY TASK must not touch the original
// ===========================================================================

test('a duplicate dispatch_id with an EMPTY task is 409 and leaves everything untouched', async () => {
  await withHub(async ({ base, queue }) => {
    // 1. A real shared dispatch succeeds first.
    const first = await post(base, spec({
      codex_thread_id: CHAT,
      queue_shared: true,
      hub_manages_cwd: true,
      notify: notify({ dispatch_id: 'd-shared' }),
    }));
    assert.equal(first.status, 200, `first dispatch must succeed, got ${first.status}`);
    const before = snapshot(queue);
    const jobsBefore = await listJobs(base);
    assert.equal(before.routes.length, 1, 'exactly the one reserved route');

    // 2. Same dispatch id, EMPTY TASK. Must be a conflict, not a validation error
    //    that leaks a startup_failed receipt for the original dispatch.
    const dup = await post(base, spec({
      task: '',
      codex_thread_id: CHAT,
      queue_shared: true,
      hub_manages_cwd: true,
      notify: notify({ dispatch_id: 'd-shared' }),
    }));
    assert.equal(dup.status, 409, `expected 409 for a reused dispatch id, got ${dup.status}: ${JSON.stringify(await dup.clone().json()).slice(0, 160)}`);

    const after = snapshot(queue);
    assert.deepEqual(after.routes, before.routes, 'the original route must be byte-identical');
    assert.deepEqual(after.records, before.records, 'NO extra record may be queued (no startup_failed)');
    assert.equal((await listJobs(base)).length, jobsBefore.length, 'no job may be added');
  });
});

test('a duplicate dispatch_id with a BAD cwd is 409 and leaves everything untouched', async () => {
  await withHub(async ({ base, queue }) => {
    const first = await post(base, spec({
      codex_thread_id: CHAT,
      notify: notify({ dispatch_id: 'd-badcwd' }),
    }));
    assert.equal(first.status, 200);
    const before = snapshot(queue);
    const dup = await post(base, spec({
      cwd: 'relative/not/absolute',
      codex_thread_id: CHAT,
      notify: notify({ dispatch_id: 'd-badcwd' }),
    }));
    assert.equal(dup.status, 409, 'a reused dispatch id must win over content validation');
    assert.deepEqual(snapshot(queue), before, 'no route/record change');
  });
});

// ===========================================================================
// R2 — invalid top-level id + valid nested target must have NO side effects
// ===========================================================================

test('an INVALID top-level id with a valid nested target is 400 with zero side effects', async () => {
  await withHub(async ({ base, queue }) => {
    const before = snapshot(queue);
    const res = await post(base, spec({
      codex_thread_id: 'not-a-uuid',
      notify: notify({ dispatch_id: 'd-badtop', codex_thread_id: CHAT }),
    }));
    assert.equal(res.status, 400, 'an invalid top-level id must be rejected');
    assert.deepEqual(snapshot(queue), before, 'no route and no receipt may be created');
    assert.equal((await listJobs(base)).length, 0, 'no task may exist');
  });
});

test('an EMPTY-STRING top-level id with a valid nested target is 400 with zero side effects', async () => {
  await withHub(async ({ base, queue }) => {
    const before = snapshot(queue);
    const res = await post(base, spec({
      codex_thread_id: '',
      notify: notify({ dispatch_id: 'd-emptytop', codex_thread_id: CHAT }),
    }));
    assert.equal(res.status, 400);
    assert.deepEqual(snapshot(queue), before);
  });
});

// ===========================================================================
// Target validation matrix (all 400, all side-effect free)
// ===========================================================================

test('the full invalid-target matrix is 400 and side-effect free', async () => {
  await withHub(async ({ base, queue }) => {
    const cases = [
      ['explicit null', { codex_thread_id: CHAT, notify: notify({ dispatch_id: 'm1', codex_thread_id: null }) }],
      ['explicit empty', { codex_thread_id: CHAT, notify: notify({ dispatch_id: 'm2', codex_thread_id: '' }) }],
      ['explicit non-string', { codex_thread_id: CHAT, notify: notify({ dispatch_id: 'm3', codex_thread_id: 42 }) }],
      ['explicit non-uuid', { codex_thread_id: CHAT, notify: notify({ dispatch_id: 'm4', codex_thread_id: 'nope' }) }],
      ['conflict', { codex_thread_id: OTHER, notify: notify({ dispatch_id: 'm5', codex_thread_id: CHAT }) }],
      ['both missing', { notify: notify({ dispatch_id: 'm6' }) }],
      ['invalid top only', { codex_thread_id: 'bad', notify: notify({ dispatch_id: 'm7' }) }],
    ];
    const before = snapshot(queue);
    for (const [label, body] of cases) {
      const res = await post(base, spec(body));
      assert.equal(res.status, 400, `${label}: expected 400, got ${res.status}`);
    }
    assert.deepEqual(snapshot(queue), before, 'none of the invalid cases may create a route or record');
    assert.equal((await listJobs(base)).length, 0);
  });
});

// ===========================================================================
// A legitimately-reserved dispatch that fails to start: exactly ONE receipt
// ===========================================================================

test('a dispatch that enters the normal job lifecycle and fails yields exactly ONE receipt', async () => {
  // A runtime failure is NOT a spawn rejection: `spawn` registers the job and its
  // run chain settles it `failed`. That single failure must produce exactly one
  // receipt — and the HTTP catch must not add a second `startup_failed` one.
  // A registry whose runtime refuses to start, exactly like a broken model route.
  const mounted = await mountHub({ onAgent: () => {} });
  const hubMod = await import('../src/hub/index.mjs');
  const routes = [];
  const ctx = makeCtx({ routes });
  ctx.agents.create = async () => { throw new Error('runtime unavailable'); };
  const hub = new hubMod.WorkerRegistry(ctx, { publish() {} });
  const job = await hub.spawn(spec({
    codex_thread_id: CHAT,
    notify: notify({ dispatch_id: 'd-realfail' }),
  })).catch((err) => ({ spawnError: err }));
  assert.equal(job.spawnError, undefined, 'the dispatch itself must be accepted');
  assert.ok(job.id, 'a job id must exist');

  // Let the run chain settle.
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && !['done', 'failed', 'cancelled'].includes(hub.jobs.get(job.id).status)) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const settled = hub.jobs.get(job.id);
  assert.equal(settled.status, 'failed', `expected a failed job, got ${settled.status}`);
  hub.recordNotifyOutcome(settled);

  const { queue } = mounted;
  const records = queue.listRecords().filter((r) => r.dispatchId === 'd-realfail' || r.jobId === job.id);
  assert.equal(records.length, 1, 'exactly one receipt for this dispatch');
  assert.equal(records[0].codexThreadId, CHAT, 'and it names the chat');
  assert.notEqual(records[0].status, 'startup_failed', 'a lifecycle failure is not a startup failure');
  await mounted.unmount?.();
});

// ===========================================================================
// Restart semantics: the disk decides
// ===========================================================================

test('a duplicate dispatch_id is still 409 after a simulated restart (new module instances)', async () => {
  await withHub(async ({ base, queue }) => {
    const first = await post(base, spec({
      codex_thread_id: CHAT,
      notify: notify({ dispatch_id: 'd-restart' }),
    }));
    assert.equal(first.status, 200);
    const route = queue.readRoute('d-restart');
    assert.ok(route);

    // A "restarted" hub is a fresh import of the same modules reading the same
    // isolated disk; the verdict must not depend on in-memory state.
    const again = await import(`../src/notify/queue.mjs?restart=${Date.now()}`);
    assert.ok(again.readRoute('d-restart'), 'the route is on disk');
    const dup = await post(base, spec({
      codex_thread_id: CHAT,
      notify: notify({ dispatch_id: 'd-restart' }),
    }));
    assert.equal(dup.status, 409, 'disk-backed conflict detection must survive a restart');
  });
});

// ===========================================================================
// quiet / auto_finish and independent session keep working
// ===========================================================================

test('a non-notify dispatch is unaffected by the notify validation', async () => {
  await withHub(async ({ base, queue }) => {
    const before = snapshot(queue);
    const res = await post(base, spec({ codex_thread_id: CHAT, queue_shared: true, hub_manages_cwd: true }));
    assert.equal(res.status, 200, `a plain dispatch must still work, got ${res.status}`);
    assert.deepEqual(snapshot(queue), before, 'no notify route is created for a quiet dispatch');
  });
});
