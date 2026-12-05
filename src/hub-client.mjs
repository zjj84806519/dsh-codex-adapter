// Client for the in-host workers-hub jobs API. When a DSH web instance with the
// dsh-adapter bundle is running, jobs run inside it (sessions visible in the
// Web UI); otherwise the MCP server falls back to standalone runtimes.

import { readGlobalConfig } from './install/install.mjs';
import { pluginEnv } from './plugin-env.mjs';
import { readHubToken } from './hub-token.mjs';

/**
 * Resolved per call: DSH picks a fresh port on every launch and the hub URL is
 * synced into the config afterwards, so a long-lived MCP process must not pin
 * the value it saw at startup (that made the desktop/CLI session report the
 * hub as unreachable after one DSH restart, then fall into standalone mode).
 */
function apiBase() {
  const base = (pluginEnv('ADAPTER_HUB') ?? readGlobalConfig().hub_url ?? '').replace(/\/+$/, '');
  return `${base}/_dsh/dsh-adapter`;
}

let lastProbe = { at: 0, ok: false };
const JOB_ID = /^[A-Za-z0-9._-]{1,128}$/;
function safeId(id) {
  const value = String(id ?? '');
  if (!JOB_ID.test(value)) throw new Error('invalid job id');
  return encodeURIComponent(value);
}

export async function hubAvailable() {
  const base = apiBase();
  if (lastProbe.base === base && Date.now() - lastProbe.at < 10_000) return lastProbe.ok;
  try {
    const token = readHubToken();
    const res = await fetch(`${base}/ping`, {
      signal: AbortSignal.timeout(800),
      ...(token ? { headers: { 'x-dsh-adapter-token': token } } : {}),
    });
    const body = await res.json();
    lastProbe = {
      base,
      at: Date.now(),
      ok: res.ok && body?.service === 'dsh-adapter-hub',
      sharedQueue: body?.shared_queue === true,
      // A hub old enough to lack the task-end notification queue must be
      // refused for an explicit notify dispatch BEFORE a task is created.
      notifyQueue: body?.notify_queue === true,
    };
  } catch {
    lastProbe = { base, at: Date.now(), ok: false };
  }
  return lastProbe.ok;
}

export async function hubSupportsSharedQueue() {
  return (await hubAvailable()) && lastProbe.sharedQueue === true;
}

/** Whether the reachable hub has the durable task-end notification queue. */
export async function hubSupportsNotifyQueue() {
  return (await hubAvailable()) && lastProbe.notifyQueue === true;
}

async function call(path, init) {
  const token = readHubToken();
  const res = await fetch(`${apiBase()}${path}`, {
    ...init,
    ...(token ? { headers: { ...(init?.headers ?? {}), 'x-dsh-adapter-token': token } } : {}),
  });
  const text = await res.text();
  let body;
  try { body = text === '' ? {} : JSON.parse(text); }
  catch {
    throw new Error(`hub ${init?.method ?? 'GET'} ${path} → ${res.status} ${res.statusText}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || body.ok === false) throw new Error(body.error ?? `hub request failed (${res.status})`);
  return body;
}

/**
 * One long-poll may never outlive the runtime's request timeouts. Node's
 * fetch (undici) aborts a request whose response headers have not arrived
 * within 300 s, and the hub sends nothing until the job settles — so a
 * `?wait=2700` poll dies at five minutes with a bare "fetch failed" while the
 * job keeps running server-side. Measured on 2026-08-19: dispatches of 2 s and
 * 4 m 03 s returned normally; 14 m, 22 m, 35 m and 41 m all failed that way.
 * Slicing the wait keeps every individual request short enough that no
 * runtime, proxy or load balancer can cut it.
 */
const MAX_POLL_SLICE_SECONDS = 60;

export const hub = {
  probe: (binding) => call('/worker-probe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(binding) }).then(b => b.result),
  spawn: (spec) => call('/jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(spec),
  }).then((b) => b.job),
  list: () => call('/jobs').then((b) => b.jobs),
  wakeConfig: () => call('/config', { signal: AbortSignal.timeout(2000) })
    .then((b) => b.config ?? undefined).catch(() => undefined),
  // The LLM routes the HOST has configured. Only the hub can answer this: the
  // MCP server is a separate process with no ctx.llm. Returns [] rather than
  // throwing when the hub is too old to serve the route, so a stale hub
  // degrades to "cannot enumerate" instead of breaking the config tool.
  providers: () => call('/providers').then((b) => ({
    providers: b.providers ?? [],
    bindings: b.bindings ?? null,
  })).catch(() => ({ providers: null, bindings: null, unavailable: true })),
  // `waitSeconds = 0` keeps the plain "read it now" semantics; anything longer
  // is served by repeated short waits until the job settles or the budget ends.
  get: async (id, waitSeconds = 0, signal) => {
    const deadline = Date.now() + waitSeconds * 1000;
    for (;;) {
      const remaining = Math.ceil((deadline - Date.now()) / 1000);
      const slice = waitSeconds <= 0 ? 0 : Math.max(1, Math.min(MAX_POLL_SLICE_SECONDS, remaining));
      const body = await call(`/jobs/${safeId(id)}?wait=${slice}`, { signal });
      const job = body.job;
      // A foreign shard snapshot is immutable from this process; waiting again
      // would busy-loop until the whole budget expired.
      if (body.foreign || (job.status !== 'running' && job.status !== 'queued') || waitSeconds <= 0 || Date.now() >= deadline) return job;
    }
  },
  cancel: (id) => call(`/jobs/${safeId(id)}/cancel`, { method: 'POST' }).then((b) => b.job),
  // Incremental live events: tool calls, results and assistant text. Served by
  // a short server-side long-poll so a caller can follow a job cheaply.
  events: (id, after = 0, waitSeconds = 0) => call(
    `/jobs/${safeId(id)}/events?after=${Math.max(0, Number(after) || 0)}&wait=${Math.max(0, Math.min(300, Number(waitSeconds) || 0))}`,
  ),
};
