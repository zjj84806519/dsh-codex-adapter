// MCP stdio server exposing the DSH worker pool to Claude Code / Codex.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { startJob, waitJob, cancelJob, listJobs, getJob, jobView } from './jobs.mjs';
import { hubAvailable, hub, hubSupportsSharedQueue, hubSupportsNotifyQueue } from './hub-client.mjs';
import { startCliJob } from './cli-workers.mjs';
import { listProfiles, resolveProfile } from './worker-profiles.mjs';
import { readInheritedOrigin, extendOrigin, DEFAULT_ORIGIN_DEPTH_LIMIT } from './origin-guard.mjs';
import { acquireCwdLock, releaseCwdLockByJobId, updateCwdLockHolder, getCwdLocks, settledHubLockIds, hubViewTerminal, CwdLockError } from './cwd-lock.mjs';
import { hubSpawnSpec } from './dispatch-spec.mjs';
import { CODEX_CHAT_ID, codexChatId } from './codex-chat-id.mjs';
import { resolveWakePolicy, wakeWaitResult, wakeWaitSeconds } from './codex-wake.mjs';
import { contextLimitExceeded, normalizeChatThreadId } from './shared-sessions.mjs';
import { resolveWorkerCwd } from './paths.mjs';
import { detectOrchestrator } from './process-info.mjs';
import { prepareSandboxTemp } from './sandbox-temp.mjs';
import { requireNotifyReady, newDispatchId, writeLocalRoute, readNotifyBinding } from './notify/receiver-binding.mjs';

// A custom TEMP without inheritable FullControl breaks every sandboxed command;
// switch to the plugin's own directory before any dispatch.
const sandboxTemp = prepareSandboxTemp();

const server = new McpServer({ name: 'dsh-adapter', version: '0.1.46' });

const tierSchema = z.enum(['flash', 'pro']).optional().describe('Worker model tier. flash = mechanical, well-scoped work (single-file edits, lookups, formatting); pro = multi-file changes, debugging, design judgment. Omit to use the session default. Ignored when worker= is set.');
const effortSchema = z.enum(['off', 'high', 'max']).optional().describe('Reasoning effort for the worker. Omit to use the session default. With worker= it only applies when passed explicitly and the profile supports it (agy maps to low/medium/high).');
const workerSchema = z.string().optional().describe('Named CLI worker profile (e.g. "agy" or "grok"). Explicit opt-in only: set it when the user explicitly asks for that external coding CLI, never as a default. When set, dispatch bypasses tier/mode and runs the task through that CLI; the profile pins backend×model×effort. See dsh_worker_config output, worker_profiles field, for the available profiles.');
const allowConcurrentCwdSchema = z.boolean().optional().describe('Allow this dispatch even though another running worker already holds the same cwd (workspace) lock. Default false: concurrent writers corrupt a shared repo, so the second dispatch is refused with the holder info instead of queueing. Set true only for read-only tasks.');
const codexThreadIdSchema = z.string().regex(CODEX_CHAT_ID).optional().describe('Root Codex chat UUID. In Hub mode, Codex supplies this automatically. Pass it explicitly only when the client does not forward Codex chat metadata or the caller supplies the root chat ID.');
const newSessionSchema = z.boolean().optional().describe('Start a new DSH Hub session for this Codex chat. Omit unless the user explicitly requests a new session.');

// Session-level configuration. This MCP server process lives exactly as long
// as one Claude Code / Codex session, so plain memory IS session scope.
// Initial values come from the global config (~/.config/dsh-adapter/config.json,
// edited on the DSH settings page); dsh_worker_config overrides per session.
import { readGlobalConfig } from './install/install.mjs';
import { describeBindings, resolveTierBinding } from './tier-binding.mjs';
const globalDefaults = readGlobalConfig();
// Only these keys belong to a session; keeping an allow-list prevents the
// whole config file (including custom-provider API keys) from being copied
// into sessionConfig and printed by dsh_worker_config.
const SESSION_KEYS = [
  'enabled', 'default_tier', 'default_effort', 'mode', 'default_timeout_seconds',
  'tier_policy', 'escalate_on_failure', 'preset_flash', 'preset_pro',
  'flash_provider', 'flash_model', 'pro_provider', 'pro_model', 'origin_depth_limit',
];
const sessionConfig = {
  enabled: true,
  default_tier: globalDefaults.default_tier,
  default_effort: globalDefaults.default_effort,
  mode: globalDefaults.mode, // auto | hub | standalone
  default_timeout_seconds: globalDefaults.default_timeout_seconds,
  tier_policy: globalDefaults.tier_policy, // auto | flash-only | pro-only
  escalate_on_failure: globalDefaults.escalate_on_failure,
  preset_flash: globalDefaults.preset_flash ?? 'default',
  preset_pro: globalDefaults.preset_pro ?? 'default',
  // Tier -> LLM route. A provider id names a route the HOST already has
  // configured; blank means the tier's built-in DeepSeek default (#10).
  flash_provider: globalDefaults.flash_provider ?? '',
  flash_model: globalDefaults.flash_model ?? '',
  pro_provider: globalDefaults.pro_provider ?? '',
  pro_model: globalDefaults.pro_model ?? '',
  // WPC9: max worker→worker nesting depth before a dispatch is refused.
  origin_depth_limit: DEFAULT_ORIGIN_DEPTH_LIMIT,
};

/**
 * The {provider, model} this session pins for `tier`, or {} when the user has
 * not pinned anything. Sending the resolved default here would look like an
 * explicit choice to the hub and disable its usable-route fallback, which is
 * exactly how an install without DEEPSEEK_API_KEY kept failing.
 */
function bindingForTier(tier) {
  const pinned = [sessionConfig[`${tier}_provider`], sessionConfig[`${tier}_model`]]
    .some((v) => typeof v === 'string' && v.trim() !== '');
  return pinned ? resolveTierBinding(tier, sessionConfig) : {};
}

function presetForTier(tier) {
  const p = tier === 'flash' ? sessionConfig.preset_flash : sessionConfig.preset_pro;
  return !p || p === 'default' ? undefined : p;
}

/** Tool-layer tier enforcement: the policy overrides whatever was requested. */
function applyTierPolicy(tier) {
  if (sessionConfig.tier_policy === 'flash-only') return 'flash';
  if (sessionConfig.tier_policy === 'pro-only') return 'pro';
  return tier ?? sessionConfig.default_tier;
}

function text(obj) {
  return { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] };
}

// Which orchestrator spawned this MCP server — stamped on every job so the
// panel can show where a dispatch came from.
const ORCHESTRATOR = detectOrchestrator();

// ---------- WPC9 guardrails ----------

// Origin chain this adapter instance inherited from whoever spawned it (read at
// startup from the env written by the dispatching adapter — origin-guard.mjs).
// Every dispatch appends its own hop and refuses loops / over-deep chains
// BEFORE anything is spawned, so recursion can never start burning quota.
const INHERITED_ORIGIN = readInheritedOrigin(process.env);
const depthLimitNow = () => sessionConfig.origin_depth_limit ?? DEFAULT_ORIGIN_DEPTH_LIMIT;

// Hub jobs run inside the DSH host and have no settle callback on this side,
// so the origin recorded at spawn time is kept here and re-attached to every
// hub view this session returns (the hub itself ignores the extra spawn
// fields until the hub side adopts them).
const hubOrigins = new Map();
const HUB_ORIGIN_CACHE_MAX = 500;

function rememberHubOrigin(jobId, origin) {
  if (typeof jobId !== 'string' || !origin) return;
  hubOrigins.set(jobId, origin);
  // This MCP process is long-lived; without a cap the map grows once per hub
  // dispatch forever. Old origins only affect the optional origin_chain fields
  // on a later view, never the job result.
  while (hubOrigins.size > HUB_ORIGIN_CACHE_MAX) {
    const oldest = hubOrigins.keys().next().value;
    if (oldest === undefined) break;
    hubOrigins.delete(oldest);
  }
}

function attachOrigin(view, jobId) {
  if (!view || typeof view !== 'object') return view;
  const o = hubOrigins.get(jobId);
  if (o && view.origin_depth === undefined) {
    view.origin_depth = o.depth;
    view.origin_chain = o.chain;
  }
  return view;
}

/** Readable refusal payload for the two origin guard checks. */
function originRefusal(res) {
  return text({ error: `dispatch refused by origin guard: ${res.error.reason}`, ...res.error });
}

/**
 * Acquire the cwd advisory lock for a hub dispatch (job id is unknown until
 * the hub answers, so it is backfilled by updateCwdLockHolder). A conflict
 * against a hub-held lock is re-checked once against the hub: a hub job can
 * settle without this side ever hearing about it, and a stale lock must not
 * permanently block the cwd.
 */
async function acquireDispatchLock({ cwd, backend, mode, allowConcurrent }) {
  for (let attempt = 0; ; attempt++) {
    try {
      return acquireCwdLock({ cwd, jobId: null, backend, mode, startedAt: new Date().toISOString(), allowConcurrent });
    } catch (err) {
      if (!(err instanceof CwdLockError) || attempt > 0) throw err;
      if (err.holder.mode !== 'hub') {
        // A local standalone/CLI job can be terminal while its harness is
        // still closing; only release after the job itself released the lock.
        const local = getJob(err.holder.jobId);
        if (local && local.status !== 'running' && local._releaseCwdLock == null) {
          releaseCwdLockByJobId(err.holder.jobId);
          continue;
        }
        throw err;
      }
      // The holder may still be inside hub.spawn: its jobId is null until the
      // spawn response comes back. "null" is not "no such job" — probing it
      // would release the in-flight lock and let two writers into one cwd.
      if (typeof err.holder.jobId !== 'string' || err.holder.jobId === '') throw err;
      let settled = false;
      try {
        let view = await hub.get(err.holder.jobId, 0);
        // A watchdog/cancel marks the job failed and keeps `disposing` true
        // until its runtime stops. Wait briefly for that terminal edge instead
        // of misreporting the just-failed job as a live lock holder.
        if (view?.disposing === true) {
          for (let waited = 0; waited < 5000 && view?.disposing === true; waited += 200) {
            await new Promise((resolve) => setTimeout(resolve, 200));
            view = await hub.get(err.holder.jobId, 0);
          }
        }
        settled = hubViewTerminal(view);
      } catch (e) {
        if (String(e?.message ?? e).includes('no such job')) settled = true;
      }
      if (!settled) throw err;
      releaseCwdLockByJobId(err.holder.jobId);
    }
  }
}

function dispatchDisabled() {
  return text({
    error: 'worker dispatch is disabled for this session (set via dsh_worker_config). Report this to the user instead of doing the task yourself.',
  });
}

async function resolveMode() {
  if (sessionConfig.mode === 'standalone') return 'standalone';
  const up = await hubAvailable();
  if (sessionConfig.mode === 'hub' && !up) throw new Error('session mode is "hub" but the DSH workers hub is not reachable');
  return up ? 'hub' : 'standalone';
}

server.registerTool('dsh_run_worker', {
  title: 'Run DSH worker (blocking)',
  description: 'Run one DSH (DeepSeek Harness) coding agent task and block until it finishes. Tier guidance: flash for mechanical, well-scoped work (single-file edits, lookups, formatting); pro for multi-file changes, debugging, and design judgment. In Hub mode calls from the same Codex chat can continue one DSH session across tiers. Include absolute paths, acceptance criteria, and constraints. Set worker="agy" or "grok" only when the user explicitly asks for that CLI, never as a default. Guardrails refuse (never queue) worker→worker recursion beyond the origin-chain depth cap and a second writer on the same cwd; allow_concurrent_cwd: true only for read-only tasks.',
  inputSchema: {
    task: z.string().describe('Full task description for the worker, self-contained'),
    tier: tierSchema,
    effort: effortSchema,
    worker: workerSchema,
    cwd: z.string().optional().describe('Workspace directory for the worker. Relative paths resolve against the caller\'s current workspace; "." or "current" mean the current workspace. Omit for the current workspace.'),
    timeout_seconds: z.number().int().positive().max(7200).optional(),
    allow_concurrent_cwd: allowConcurrentCwdSchema,
    codex_thread_id: codexThreadIdSchema,
    new_session: newSessionSchema,
  },
}, async ({ task, tier, effort, worker, cwd, timeout_seconds, allow_concurrent_cwd, codex_thread_id, new_session }, extra) => {
  if (!sessionConfig.enabled) return dispatchDisabled();
  const workDir = resolveWorkerCwd(cwd);
  const e = effort ?? sessionConfig.default_effort;
  const timeout = timeout_seconds ?? sessionConfig.default_timeout_seconds;
  const depthLimit = depthLimitNow();
  const codexThreadId = codexChatId(codex_thread_id, extra?._meta ?? extra?.requestInfo?._meta);

  // CLI profile dispatch: worker= names a profile and bypasses the
  // hub/standalone tier logic entirely (no tier policy, no escalation — the
  // profile pins backend×model×effort). Calls without worker= are untouched.
  if (worker) {
    const profile = resolveProfile(worker); // throws listing the available profile names
    const origin = extendOrigin({ inherited: INHERITED_ORIGIN, backend: profile.backend, cwd: workDir, source: ORCHESTRATOR, depthLimit });
    if (!origin.ok) return originRefusal(origin);
    let job;
    try {
      job = await startCliJob({ worker, task, cwd: workDir, timeoutMs: timeout * 1000, source: ORCHESTRATOR, effort, origin: origin.origin, allowConcurrentCwd: !!allow_concurrent_cwd });
    } catch (err) {
      if (err instanceof CwdLockError) return text({ error: err.message, rejected_by: 'cwd-lock', holder: err.holder });
      throw err;
    }
    await waitJob(job.id, timeout * 1000);
    const view = jobView(job, { withResult: true });
    if (view.status === 'running') return text({ ...view, note: `still running after ${timeout}s; poll with dsh_worker_result` });
    return text(view);
  }

  const runOnce = async (t, newSession) => {
    if ((await resolveMode()) === 'hub') {
      const origin = extendOrigin({ inherited: INHERITED_ORIGIN, backend: 'hub', cwd: workDir, source: ORCHESTRATOR, depthLimit });
      if (!origin.ok) return { refusal: originRefusal(origin) };
      const hubManagesCwd = Boolean(codexThreadId) && await hubSupportsSharedQueue();
      let lock;
      try {
        if (!hubManagesCwd) lock = await acquireDispatchLock({ cwd: workDir, backend: 'hub', mode: 'hub', allowConcurrent: !!allow_concurrent_cwd });
      } catch (err) {
        if (err instanceof CwdLockError) return { refusal: text({ error: err.message, rejected_by: 'cwd-lock', holder: err.holder }) };
        throw err;
      }
      let spawned;
      try {
        spawned = await hub.spawn(hubSpawnSpec({
          task, tier: t, effort: e, cwd: workDir, source: ORCHESTRATOR,
          preset: presetForTier(t), timeoutSeconds: timeout,
          binding: bindingForTier(t), origin: origin.origin, allowConcurrentCwd: !!allow_concurrent_cwd,
          codexThreadId, newSession, hubManagesCwd,
        }));
        if (lock?.holder) updateCwdLockHolder({ cwd: workDir, jobId: spawned.id });
        rememberHubOrigin(spawned.id, origin.origin);
      } catch (err) {
        lock?.release();
        throw err;
      }
      // The hub client slices this wait internally; a single request that
      // waits minutes would be cut by undici's 300 s header timeout and
      // reported as a bare "fetch failed" while the job kept running.
      let got;
      try { got = await hub.get(spawned.id, timeout); }
      catch (err) {
        // The worker did start; losing its id to a transient poll failure
        // would orphan a running job. Return the spawn claim plus the error.
        const message = String(err?.message ?? err);
        return { view: { ...spawned, note: `spawned, but the status poll failed: ${message}; poll with dsh_worker_result`, poll_error: message } };
      }
      attachOrigin(got, spawned.id);
      if (hubViewTerminal(got)) releaseCwdLockByJobId(spawned.id);
      return { view: got };
    }
    const origin = extendOrigin({ inherited: INHERITED_ORIGIN, backend: 'standalone', cwd: workDir, source: ORCHESTRATOR, depthLimit });
    if (!origin.ok) return { refusal: originRefusal(origin) };
    let job;
    try {
      job = await startJob({ task, tier: t, effort: e, cwd: workDir, timeoutMs: timeout * 1000, source: ORCHESTRATOR, origin: origin.origin, allowConcurrentCwd: !!allow_concurrent_cwd, ...bindingForTier(t) });
    } catch (err) {
      if (err instanceof CwdLockError) return { refusal: text({ error: err.message, rejected_by: 'cwd-lock', holder: err.holder }) };
      throw err;
    }
    await waitJob(job.id, timeout * 1000);
    return { view: jobView(job, { withResult: true }) };
  };

  const firstTier = applyTierPolicy(tier);
  let res = await runOnce(firstTier, new_session);
  if (res.refusal) return res.refusal;
  let job = res.view;
  if (job.status === 'running') return text({ ...job, note: `still running after ${timeout}s; poll with dsh_worker_result` });

  // Escalate on evidence, not prediction: a failed flash run retries once on
  // pro — unless the policy pins the tier to flash.
  if (job.status === 'failed' && sessionConfig.escalate_on_failure
      && !(codexThreadId && contextLimitExceeded(job))
      && firstTier === 'flash' && sessionConfig.tier_policy !== 'flash-only') {
    const firstError = job.error ?? job.stopReason ?? 'unknown failure';
    res = await runOnce('pro');
    if (res.refusal) {
      const refusal = res.refusal?.content?.[0]?.text ?? String(res.refusal);
      return text({
        error: 'escalation refused after flash failure',
        flash_failure: String(firstError).slice(0, 200),
        escalation_refused: refusal,
      });
    }
    job = res.view;
    if (job.status === 'running') return text({ ...job, escalated: true, note: `escalated to pro, still running after ${timeout}s; poll with dsh_worker_result` });
    return text({ ...job, escalated: true, flash_failure: String(firstError).slice(0, 200) });
  }
  return text(job);
});

server.registerTool('dsh_worker_probe', {
  title: 'Probe a configured worker model route',
  description: 'Explicitly test one DSH-configured provider/model with a small no-op tool-call request. Requires the hub. Does not start a worker, touch files, or change bindings; it may consume one model request. A listed provider is not proof of agent/tool support. Results are observations at checked_at, not a permanent capability guarantee.',
  inputSchema: { tier: z.enum(['flash', 'pro']).optional(), provider: z.string().optional(), model: z.string().optional() },
}, async ({ tier, provider, model }) => {
  if (!(await hubAvailable())) return text({ status: 'hub_unavailable', tool_call_verified: false });
  const t = applyTierPolicy(tier ?? sessionConfig.default_tier);
  const bound = bindingForTier(t);
  const fallback = resolveTierBinding(t, sessionConfig);
  return text(await hub.probe({
    provider: provider?.trim() || bound.provider || fallback.provider,
    model: model?.trim() || bound.model || fallback.model,
  }));
});

server.registerTool('dsh_worker_config', {
  title: 'Session worker configuration',
  description: 'Read or update session-level worker settings: enable/disable dispatch, default tier/effort/timeout, execution mode (auto = prefer hub, hub = require the DSH hub, standalone = never use it), tier policy, failure escalation, and which LLM route each tier dispatches to. Call with no arguments to read. To run workers on a local model (Ollama and the like), configure that provider ONCE in DSH and then name it here with flash_provider/flash_model or pro_provider/pro_model — this plugin never defines providers of its own. available_providers lists what the host has configured (hub mode only); bindings shows what each tier currently resolves to. The output includes worker_profiles — the external-CLI backends (agy, grok) usable via the worker= parameter of dsh_run_worker / dsh_spawn_worker — and origin, the inherited worker→worker dispatch chain with its depth limit. Session-only.',
  inputSchema: {
    enabled: z.boolean().optional().describe('false = refuse all worker dispatch this session'),
    default_tier: z.enum(['flash', 'pro']).optional(),
    default_effort: z.enum(['off', 'high', 'max']).optional(),
    mode: z.enum(['auto', 'hub', 'standalone']).optional(),
    default_timeout_seconds: z.number().int().positive().max(7200).optional(),
    tier_policy: z.enum(['auto', 'flash-only', 'pro-only']).optional().describe('flash-only / pro-only clamp every dispatch to one tier'),
    escalate_on_failure: z.boolean().optional().describe('retry a failed blocking flash run once on pro'),
    preset_flash: z.string().optional().describe('hub-mode agent preset for flash workers (preset id, or "default")'),
    preset_pro: z.string().optional().describe('hub-mode agent preset for pro workers (preset id, or "default")'),
    flash_provider: z.string().optional().describe('LLM provider route the flash tier dispatches to. Must be a provider DSH already has configured — see available_providers in this tool\'s output. Empty string restores the built-in DeepSeek default. Configure the provider itself in DSH, not here.'),
    flash_model: z.string().optional().describe('Model id for the flash tier, as that provider names it (e.g. a local Ollama model). Empty string restores the default.'),
    pro_provider: z.string().optional().describe('LLM provider route the pro tier dispatches to. Same rules as flash_provider.'),
    pro_model: z.string().optional().describe('Model id for the pro tier. Empty string restores the default.'),
    origin_depth_limit: z.number().int().min(1).max(32).optional().describe('Max worker→worker origin-chain depth (default 3). Deeper dispatches are refused to stop recursive self-amplification; raise only for deliberate deep delegation.'),
    reset: z.boolean().optional().describe('true = restore all defaults first'),
  },
}, async ({ reset, ...patch }) => {
  if (reset) {
    const defaults = Object.fromEntries(SESSION_KEYS.map((key) => [key, globalDefaults[key]]));
    Object.assign(sessionConfig, defaults, { enabled: true, origin_depth_limit: DEFAULT_ORIGIN_DEPTH_LIMIT });
  }
  for (const [k, v] of Object.entries(patch)) if (v !== undefined) sessionConfig[k] = v;
  const reachable = await hubAvailable();
  // Only the hub can enumerate the host's LLM routes (this process has no
  // ctx.llm), so in standalone mode the list is honestly absent rather than
  // empty — "we cannot see them" is not "there are none".
  const available = reachable ? (await hub.providers()).providers : null;
  const bindings = describeBindings(sessionConfig);
  const custom = Object.entries(bindings).filter(([, b]) => b.custom).map(([tier]) => tier);
  const unknown = available === null
    ? []
    : custom.filter((tier) => !available.some((p) => p.id === bindings[tier].provider));
  const availableModels = available === null
    ? null
    : Object.fromEntries(available.map((p) => [p.id, p.models ?? []]));
  const sessionView = Object.fromEntries(SESSION_KEYS.map((key) => [key, sessionConfig[key]]));
  return text({
    ...sessionView,
    hub_reachable: reachable,
    bindings,
    available_providers: available,
    available_models: availableModels,
    ...(available === null && custom.length > 0
      ? { providers_note: 'The hub is not reachable, so the configured provider ids could not be checked against what DSH actually has. A route DSH does not know will fail at dispatch, not here.' }
      : {}),
    ...(unknown.length > 0
      ? { providers_warning: `DSH has no provider route named ${unknown.map((t) => JSON.stringify(bindings[t].provider)).join(', ')} (bound to: ${unknown.join(', ')}). Configure it in DSH first, or these dispatches will fail.` }
      : {}),
    ...(custom.length > 0
      ? { route_caveat: 'Appearing in available_providers only means an adapter is registered, NOT that it can run a worker. Measured: a route registered purely to re-route another provider fails a dispatch with "registration.adapter.prepareCall is not a function". Nor does DSH report tool-calling support anywhere, and a worker that cannot call tools returns prose and touches no files. A tier bound to a custom route is therefore UNVERIFIED until you call dsh_worker_probe for the configured route; the probe observes one request and is not a permanent capability guarantee.' }
      : {}),
    worker_profiles: listProfiles(),
    origin: { chain: INHERITED_ORIGIN.chain, depth: INHERITED_ORIGIN.depth, depth_limit: depthLimitNow() },
  });
});

server.registerTool('dsh_spawn_worker', {
  title: 'Spawn DSH worker (async)',
  description: 'Start a DSH coding agent and return immediately with a job ID. For Codex Flash/Pro, follow the returned wake policy: quiet reports the ID immediately; auto_finish calls dsh_worker_result with the same ID, wait_seconds=wake.interval_seconds, and wake_deadline_ms=wake.deadline_ms. Only repeat on a checkpoint. With functions.exec set yield_time_ms to the interval in milliseconds plus 4000. If the host yields early, hand off the ID for on-demand checks without resubmitting. Tasks for a shared Codex chat queue in submission order. Use independent_session for a separate Hub session. Flash is for well-scoped work; Pro is for debugging and multi-file changes. worker="agy" or "grok" is explicit opt-in. Origin cycles and conflicting workspace writers are refused; allow_concurrent_cwd is for read-only fan-out.',
  inputSchema: {
    task: z.string().describe('Full task description for the worker, including absolute paths, acceptance criteria and constraints'),
    tier: tierSchema,
    effort: effortSchema,
    worker: workerSchema,
    cwd: z.string().optional().describe('Workspace directory for the worker. Relative paths resolve against the caller\'s current workspace; "." or "current" mean the current workspace. Omit for the current workspace.'),
    allow_concurrent_cwd: allowConcurrentCwdSchema,
    codex_thread_id: codexThreadIdSchema,
    new_session: newSessionSchema,
    independent_session: z.boolean().optional().describe('Run in a separate DSH Hub session without changing the shared Codex chat session. Cannot be combined with new_session. Workspace concurrency rules still apply.'),
    wake_strategy: z.enum(['auto_finish', 'quiet', 'notify']).optional().describe('Override the wake strategy for this job only. The spawn tool still returns immediately. "notify" hands the terminal receipt back to THIS chat from the Hub queue (survives restarts, cancels and timeouts) and requires a configured receiver on this host and a Hub with the notification queue; it is refused before any task is created otherwise. "quiet" returns the job ID only; "auto_finish" keeps the periodic check-in.'),
    wake_interval_seconds: z.number().int().min(30).max(120).optional().describe('Override the Codex auto-finish check interval for this job only.'),
  },
}, async ({ task, tier, effort, worker, cwd, allow_concurrent_cwd, codex_thread_id, new_session, independent_session, wake_strategy, wake_interval_seconds }, extra) => {
  if (!sessionConfig.enabled) return dispatchDisabled();
  if (independent_session && new_session) throw new Error('independent_session and new_session are mutually exclusive');
  if (independent_session && worker) throw new Error('independent_session requires a DSH Hub worker');
  const workDir = resolveWorkerCwd(cwd);
  const depthLimit = depthLimitNow();
  // This tool starts the job and returns immediately, so the cap is the
  // session default (there is no per-call timeout_seconds in its schema).
  const timeout = sessionConfig.default_timeout_seconds;
  const localConfig = readGlobalConfig();
  // Existing Hub/local preferences keep their precedence. notify is an
  // explicit per-call option; installing the receiver does not change defaults.
  const wakeFor = (hubConfig = {}) => resolveWakePolicy({
    explicitStrategy: wake_strategy, explicitInterval: wake_interval_seconds,
    hubConfig, localConfig, timeout,
  });
  const resolveStrategy = (hubConfig = {}) => wakeFor(hubConfig).strategy;
  if (worker) {
    // CLI profile dispatch; no hub/standalone involvement, no tier policy.
    // A CLI worker has no hub job id and the hub owns the only durable queue,
    // so notify is refused here instead of silently degrading to quiet.
    if (resolveStrategy() === 'notify') {
      return text({
        error: 'wake_strategy "notify" is not available for CLI worker profiles (worker=): the task-end receipt '
          + 'queue lives in the DSH hub, which a CLI job never enters. Use a flash/pro tier dispatch, or quiet/auto_finish.',
      });
    }
    const profile = resolveProfile(worker);
    const origin = extendOrigin({ inherited: INHERITED_ORIGIN, backend: profile.backend, cwd: workDir, source: ORCHESTRATOR, depthLimit });
    if (!origin.ok) return originRefusal(origin);
    try {
      const job = await startCliJob({ worker, task, cwd: workDir, timeoutMs: timeout * 1000, source: ORCHESTRATOR, effort, origin: origin.origin, allowConcurrentCwd: !!allow_concurrent_cwd });
      return text({ ...jobView(job), wake: wakeFor() });
    } catch (err) {
      if (err instanceof CwdLockError) return text({ error: err.message, rejected_by: 'cwd-lock', holder: err.holder });
      throw err;
    }
  }
  const t = applyTierPolicy(tier);
  const e = effort ?? sessionConfig.default_effort;
  const mode = await resolveMode();
  // The ORIGINAL chat id, resolved unconditionally: it is the delivery
  // address of a task-end receipt and has nothing to do with which DSH session
  // or workspace the worker uses. independent_session below drops it from the
  // session plan only, so an independent worker still reports back to the chat
  // that asked for it.
  const originChatId = codexChatId(codex_thread_id, extra?._meta ?? extra?.requestInfo?._meta);
  const strategy = resolveStrategy(mode === 'hub' ? await hub.wakeConfig() : {});
  // Everything notify needs is checked BEFORE a task exists: a missing receiver
  // binding, standalone mode or an old hub must fail here, not leave a running
  // worker whose receipt has nowhere to go.
  let notifyBinding;
  if (strategy === 'notify') {
    try {
      notifyBinding = requireNotifyReady({ mode, hubSupportsNotify: mode === 'hub' && await hubSupportsNotifyQueue() });
    } catch (err) {
      return text({ error: err?.message ?? String(err), rejected_by: 'notify-precondition', wake_strategy: 'notify' });
    }
  }
  if (mode === 'hub') {
    const origin = extendOrigin({ inherited: INHERITED_ORIGIN, backend: 'hub', cwd: workDir, source: ORCHESTRATOR, depthLimit });
    if (!origin.ok) return originRefusal(origin);
    const codexThreadId = independent_session ? undefined : originChatId;
    const queueShared = Boolean(codexThreadId) && await hubSupportsSharedQueue();
    // Persist the dispatch -> receiver/chat route locally BEFORE the hub is
    // asked to create anything: the hub returns a task id only after the job
    // exists, so this is the last moment at which a crash in between can still
    // be recognised as "that chat is owed a receipt".
    // A notify dispatch is undeliverable without a chat to report to. The adapter
    // is the only place that KNOWS the originating chat, so it must refuse here —
    // before writing a local route or asking the hub to create anything — rather
    // than shipping a job whose receipt has no destination.
    if (notifyBinding !== undefined && normalizeChatThreadId(originChatId) === undefined) {
      return text({
        error: 'wake_strategy "notify" needs the originating Codex chat id, but this call carried no usable '
          + 'codex_thread_id. Pass codex_thread_id explicitly, or use quiet/auto_finish.',
        rejected_by: 'notify-precondition',
        wake_strategy: 'notify',
      });
    }
    const notifyTargetChat = normalizeChatThreadId(originChatId);
    const notifyDispatchId = notifyBinding === undefined ? undefined : newDispatchId();
    if (notifyDispatchId !== undefined) {
      try {
        writeLocalRoute({
          dispatchId: notifyDispatchId,
          receiverId: notifyBinding.receiverId,
          codexThreadId: originChatId,
          cwd: workDir,
          source: ORCHESTRATOR,
        });
      } catch (err) {
        return text({
          error: `notify was requested but its dispatch route could not be persisted, so nothing was started: ${err?.message ?? err}`,
          rejected_by: 'notify-precondition',
        });
      }
    }
    let lock;
    try {
      if (!queueShared) lock = await acquireDispatchLock({ cwd: workDir, backend: 'hub', mode: 'hub', allowConcurrent: !!allow_concurrent_cwd });
    } catch (err) {
      if (err instanceof CwdLockError) return text({ error: err.message, rejected_by: 'cwd-lock', holder: err.holder });
      throw err;
    }
    // UI preferences live on the Hub and can change between dispatches.
    const wake = wakeFor(wake_strategy && wake_interval_seconds ? undefined : await hub.wakeConfig());
    let spawned;
    try {
      spawned = await hub.spawn(hubSpawnSpec({
        task, tier: t, effort: e, cwd: workDir, source: ORCHESTRATOR,
        preset: presetForTier(t), timeoutSeconds: timeout,
        binding: bindingForTier(t), origin: origin.origin, allowConcurrentCwd: !!allow_concurrent_cwd,
        codexThreadId, newSession: new_session, queueShared,
        ...(notifyDispatchId === undefined
          ? {}
          : {
            notify: {
              dispatch_id: notifyDispatchId,
              receiver_id: notifyBinding.receiverId,
              // The DELIVERY target, resolved independently of the shared
              // session below: `codexThreadId` is undefined for
              // independent_session, but the receipt still belongs to this chat.
              codex_thread_id: notifyTargetChat,
            },
          }),
      }));
      if (lock?.holder) updateCwdLockHolder({ cwd: workDir, jobId: spawned.id });
      rememberHubOrigin(spawned.id, origin.origin);
    } catch (err) {
      lock?.release();
      throw err;
    }
    attachOrigin(spawned, spawned.id);
    return text({
      ...spawned,
      wake,
      // What the caller can rely on for a notify dispatch: the receipt is
      // queued by the hub at terminal state and delivered to the chat later, so
      // this response is intentionally NOT a place to wait for a result.
      ...(notifyDispatchId === undefined ? {} : {
        notify: {
          dispatch_id: notifyDispatchId,
          receiver_id: notifyBinding.receiverId,
          delivered_to_chat: originChatId ?? null,
          note: 'the hub queues this task\'s receipt and the receiver delivers it to the chat above; '
            + 'do not poll for it, and do not re-dispatch the same task.',
        },
      }),
    });
  }
  if (independent_session) throw new Error('independent_session requires a DSH Hub worker');
  const origin = extendOrigin({ inherited: INHERITED_ORIGIN, backend: 'standalone', cwd: workDir, source: ORCHESTRATOR, depthLimit });
  if (!origin.ok) return originRefusal(origin);
  try {
    const job = await startJob({ task, tier: t, effort: e, cwd: workDir, timeoutMs: timeout * 1000, source: ORCHESTRATOR, origin: origin.origin, allowConcurrentCwd: !!allow_concurrent_cwd, ...bindingForTier(t) });
    return text({ ...jobView(job), wake: wakeFor() });
  } catch (err) {
    if (err instanceof CwdLockError) return text({ error: err.message, rejected_by: 'cwd-lock', holder: err.holder });
    throw err;
  }
});

server.registerTool('dsh_worker_status', {
  title: 'DSH worker status',
  description: 'List all DSH worker jobs in this session with live progress (turn/step, current tool, token usage) plus the cwd advisory locks (kind: "cwd-lock" entries show which workspace is held by which running job). Use it before dispatching into a busy workspace and to see whether spawned jobs are still running.',
  inputSchema: {},
}, async () => {
  const hubUp = await hubAvailable();
  // null means "the list did not arrive" (hub down or the fetch failed); []
  // means the hub answered and has no jobs. Only the latter may release locks:
  // a down hub says nothing about whether its jobs still run.
  const remote = hubUp ? await hub.list().catch(() => null) : null;
  // Only an actual array is an authoritative answer. A hub that answered 200
  // without a jobs field yields undefined, which must not be converted to []
  // and then treated as "the hub has no jobs" (that would release every lock).
  const arrived = Array.isArray(remote);
  const remoteJobs = arrived ? remote : [];
  if (arrived) {
    // The list actually arrived: hub-held locks whose job is settled or gone
    // release now.
    for (const jobId of settledHubLockIds(remoteJobs, getCwdLocks())) releaseCwdLockByJobId(jobId);
  }
  for (const j of remoteJobs) attachOrigin(j, j.id);
  const local = listJobs().map((j) => jobView(j));
  // /jobs merges the hub shard with every MCP shard, including this same
  // process's mcp-<pid>.json. Showing those rows twice (remote + local) is
  // confusing and makes the panel count a job as two workers.
  const localIds = new Set(local.map((j) => j.id));
  const remoteOnly = remoteJobs.filter((j) => !localIds.has(j?.id));
  const locks = getCwdLocks().map((l, i) => ({
    kind: 'cwd-lock',
    id: `cwd-lock-${i + 1}`,
    cwd: l.cwd,
    holder: l.holder,
    note: 'advisory workspace lock: a running worker holds this cwd, so a new dispatch to it is refused (unless allow_concurrent_cwd is set)',
  }));
  return text([...remoteOnly, ...local, ...locks]);
});

server.registerTool('dsh_worker_result', {
  title: 'DSH worker result',
  description: 'Fetch the final result of a worker job, optionally waiting up to wait_seconds. Always call this for spawned jobs: the dsh_spawn_worker response returns only the job id and status claims, never the result. If a result seems missing or stale (for example after a hub restart orphaned the job), verify against the working tree and dsh_worker_status instead of trusting the summary.',
  inputSchema: {
    job_id: z.string(),
    wait_seconds: z.number().int().min(0).max(7200).default(0).describe('0 = return current state immediately'),
    wake_deadline_ms: z.number().int().positive().optional().describe('For auto-finish only: pass wake.deadline_ms from the spawn response to cap automatic waiting. The result includes wake_wait with the next action.'),
  },
}, async ({ job_id, wait_seconds, wake_deadline_ms }, extra) => {
  const startedAt = Date.now();
  const seconds = wake_deadline_ms === undefined
    ? wait_seconds
    : wakeWaitSeconds(wait_seconds, wake_deadline_ms, startedAt);
  const result = (view) => text(wake_deadline_ms === undefined ? view : wakeWaitResult(view, {
    jobId: job_id, interval: wait_seconds, seconds, startedAt, deadline: wake_deadline_ms, now: Date.now(),
  }));
  if (job_id.startsWith('hub-')) {
    if (!(await hubAvailable())) return result({ error: 'hub not reachable' });
    const signal = wake_deadline_ms === undefined ? undefined : AbortSignal.any([
      extra.signal, AbortSignal.timeout(seconds * 1000 + 2000),
    ]);
    const view = await hub.get(job_id, seconds, signal).catch((e) => ({ error: e.message }));
    if (view && view.id) {
      attachOrigin(view, view.id);
      if (hubViewTerminal(view)) releaseCwdLockByJobId(job_id);
    }
    return result(view ?? { error: 'job result unavailable' });
  }
  if (!getJob(job_id)) return result({ error: `no such job: ${job_id}` });
  const job = await waitJob(job_id, seconds > 0 ? seconds * 1000 : 1);
  return result(jobView(job, { withResult: true }));
});


server.registerTool('dsh_worker_watch', {
  title: 'Follow a DSH worker live',
  description: 'Return the next slice of a running worker live events: tool calls (with their arguments), tool results, assistant text, step boundaries, as they happen. Call it repeatedly with the returned cursor to narrate real progress to the user instead of guessing. Blocks up to wait_seconds while waiting for something to happen. Hub mode only.',
  inputSchema: {
    job_id: z.string(),
    after: z.number().int().min(0).default(0).describe('Cursor from the previous response; 0 starts from the earliest retained event'),
    wait_seconds: z.number().int().min(0).max(120).default(30).describe('How long to wait for new events before returning an empty slice'),
  },
}, async ({ job_id, after, wait_seconds }) => {
  if (!(await hubAvailable())) return text({ error: 'hub not reachable; live events are only available in hub mode' });
  try {
    return text(await hub.events(job_id, after, wait_seconds));
  } catch (err) {
    return text({ error: err?.message ?? String(err) });
  }
});

server.registerTool('dsh_worker_cancel', {
  title: 'Cancel DSH worker',
  description: 'Cancel a queued or running worker job. Cancelling a running job releases the workspace lock after its runtime stops. Use it when a workspace lock is held by a job that is stuck or no longer needed, so a new dispatch to that cwd can proceed.',
  inputSchema: { job_id: z.string() },
}, async ({ job_id }) => {
  if (job_id.startsWith('hub-')) {
    if (!(await hubAvailable())) return text({ error: 'hub not reachable' });
    const view = await hub.cancel(job_id).catch((e) => ({ error: e.message }));
    if (view && view.id) {
      attachOrigin(view, view.id);
      if (hubViewTerminal(view)) releaseCwdLockByJobId(job_id);
    }
    return text(view);
  }
  if (!getJob(job_id)) return text({ error: `no such job: ${job_id}` });
  return text(jobView(await cancelJob(job_id), { withResult: true }));
});

await server.connect(new StdioServerTransport());
