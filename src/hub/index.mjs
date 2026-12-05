// DSH host plugin: workers-hub.
// Runs DeepSeek workers as first-class in-host agent sessions (visible in the
// Web UI session list), exposes a loopback jobs API for the CC/Codex MCP shim,
// and serves the one-click installer endpoints for the settings page.

import { runAttachedWorkerTurn } from '../attached-worker-turn.mjs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { isAbsoluteCwd, canonicalCwd } from '../paths.mjs';
import { acquireCwdLock, CwdLockError } from '../cwd-lock.mjs';
import { createShardWriter, readMergedStatus } from '../status-shard.mjs';
import { procAlive, killWorkerProcess, parsePid, ProcKillRefused } from '../proc-kill.mjs';
import { installWorkerQuestionHandoff } from '../worker-question.mjs';
import { appendHistory, backfillHistory, historyStats, readHistory, readHistoryIds } from '../history.mjs';
import { DEFAULT_STALL_SECONDS, jobProblem, quietSeconds } from '../job-watchdog.mjs';
import { prepareSandboxTemp } from '../sandbox-temp.mjs';
import {
  contextLimitExceeded, normalizeChatThreadId, readSharedSession,
  sharedSessionMaxTurns, writeSharedSession,
} from '../shared-sessions.mjs';
import { wrapWorkerSessionHandle } from '../session-visibility.mjs';
import {
  ackNotification, claimNotifications, confirmLostRoutes, enqueueTerminal,
  expireNotifications, failNotification, listReceivers, notificationStats,
  clearUnverified, isUnverified, markUnverified, pruneExpired, readRecord, readRoute,
  renewLost, renewNotifications, writeRoute,
} from '../notify/queue.mjs';
import { isSafeId, receiptText } from '../notify/protocol.mjs';


/** One readable line per session event, kept in a small per-job ring so a
 *  caller can follow tool calls and commands without reading the transcript. */
function eventRecord(event, seq) {
  const at = new Date().toISOString();
  const clip = (v, n) => (typeof v === 'string' && v.length > n ? v.slice(0, n) + '…' : v);
  const textBlocks = (message) => (Array.isArray(message?.content) ? message.content : [])
    .filter((c) => c?.type === 'text').map((c) => c.text).join('');
  const safeJson = (value) => { try { return JSON.stringify(value ?? ''); } catch { return String(value); } };
  const data = event?.data ?? {};
  switch (event?.type) {
    case 'step/start':
      return { seq, at, kind: 'step', turn: data.turn ?? null, step: data.step ?? null };
    case 'tool/call':
      return { seq, at, kind: 'tool', tool: data.name ?? 'tool', detail: clip(safeJson(data.input ?? data.arguments ?? ''), 300) };
    case 'tool/result': {
      const text = textBlocks(data.message).replace(/\s+/g, ' ');
      const detail = text || (typeof data.error === 'object' ? data.error?.name ?? '' : data.error) || '';
      return { seq, at, kind: 'tool-result', tool: data.name ?? null, ok: data.ok ?? null, detail: clip(String(detail), 400) };
    }
    case 'approval/asked':
      return { seq, at, kind: 'approval', tool: data.tool ?? data.request?.tool ?? null, detail: clip(String(data.reason ?? data.request?.reason ?? 'approval requested'), 300) };
    case 'approval/decided':
      return { seq, at, kind: 'approval-result', detail: clip(String(data.outcome ?? data.decision ?? ''), 120) };
    case 'assistant/message': {
      const text = textBlocks(data.message);
      return { seq, at, kind: 'text', text: clip(text, 500) };
    }
    case 'turn/end':
      return { seq, at, kind: 'turn-end', reason: data.reason?.kind ?? null };
    default:
      return { seq, at, kind: event?.type ?? 'event' };
  }
}

const HISTORY_TERMINAL = new Set(['done', 'failed', 'cancelled', 'needs_input']);
import { probeProvider } from '../provider-probe.mjs';

// No @deepseek-ai imports here on purpose: this plugin is loaded into the
// profile realm, and importing our own package copies would create duplicate
// module realms (symbol identity mismatches in the tool runtime). Everything
// below is either plain data or inlined logic that only touches ctx APIs.

/** Inlined from @deepseek-ai/dsh-agent model-selection.ts (same semantics). */
function installModelSelection(agentCtx, selection) {
  agentCtx.on('system-prompt/assemble', async (_assembly, _cause, next) => {
    const selected = selection.current;
    const assembled = await next();
    selection.assembled = selected;
    if (selected === undefined) return assembled;
    return { ...assembled, variables: { ...assembled.variables, provider: selected.provider, model: selected.model } };
  });
  agentCtx.on('agent/request', async (_payload, next) => {
    const resolved = await next();
    const selected = selection.assembled;
    if (selected === undefined) return resolved;
    const { reasoningEffort: _inherited, ...rest } = resolved;
    return {
      ...rest, provider: selected.provider, model: selected.model,
      ...(selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort }),
    };
  });
}

/** Inlined shape of createUserMessage (role + fresh id, frozen). */
function userMessage(text) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  });
}

/**
 * The rejection a worker's ask_user_question receives. Shaped like the host's
 * UserQuestionError (name + code) so the seam restores it as one and the
 * model sees the message, the same way the host answers a question from a
 * child agent that has no human either (DELEGATED_CALLER).
 */
export function unattendedQuestion() {
  const error = new Error(
    'no one is attending this dsh-adapter worker session, so a question cannot be answered and must not be waited on. '
    + 'Stop and put the unresolved question in your final message so the orchestrator can obtain the required answer or approval. '
    + 'An unanswered question grants no permission; never select an option automatically.',
  );
  error.name = 'UserQuestionError';
  error.code = 'UNATTENDED_WORKER';
  return error;
}

export const name = 'dsh-adapter';
export const inject = ['agents', 'sessions', 'agentDefaultModel', 'tools', 'llm', 'attachments'];

// Optional: the host's durable locale preference seeds server-side strings
// before the panel is ever opened. Absent preference means "browser decides".
function seedLangFromHost(ctx) {
  try {
    const pref = ctx.settings?.get?.('locale')?.preference;
    if (pref) setLang(pref);
  } catch { /* settings service absent or shaped differently — keep the default */ }
}

import { setLang } from '../i18n.mjs';

const ROUTE_BASE = '/_dsh/dsh-adapter';
// Tier -> {provider, model}. The defaults live in tier-binding.mjs; the
// caller may override per dispatch, and the hub's own config is the fallback
// when it does not (the same shape the preset lookup below uses).
import { describeBindings, resolveTierBinding, TIERS } from '../tier-binding.mjs';
import { readGlobalConfig, writeGlobalConfig } from '../install/install.mjs';
import { readCapsCache, writeCapsCache, capsFor, resolveProviderEndpoint, fetchUpstreamCaps } from '../model-caps.mjs';
const CONFIG_DIR = join(homedir(), '.config', 'dsh-adapter');

// A hub process can run for weeks. Keep completed jobs long enough for the
// UI/result calls to read them, then drop them: each job retains its event
// ring, final text and (until settle) the runtime handle, so an unbounded map
// is a slow memory leak in exactly the long-lived process that must stay up.
const SETTLED_JOB_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_SETTLED_JOBS = 500;
// An auto-bound route is a cache entry, not a permanent fact: a local model can
// be unloaded or a provider removed while the host keeps running.
const AUTO_ROUTE_TTL_MS = 5 * 60 * 1000;

// ---------- job registry ----------

/** Bounded task preview with a visible truncation marker (PATTERN-AUDIT D3:
// a silently truncated task reads like the whole brief in status views). */
export function clipTask(task, cap = 300) {
  const text = String(task ?? '');
  return text.length > cap ? text.slice(0, cap) + '…' : text;
}

/**
 * Validate the notify routing fields of a spawn spec.
 *
 * Only the shape is checked here; whether the receiver is REGISTERED is left to
 * the dispatch side, because a queued entry must stay queue-able even if the
 * receiver registration is rotated while it waits. `undefined` means "this
 * dispatch did not ask for a task-end receipt", which is the old behaviour.
 */
export function normalizeNotifySpec(notify, { topLevelChatId } = {}) {
  if (notify === undefined || notify === null) return undefined;
  if (typeof notify !== 'object' || Array.isArray(notify)) {
    throw new Error('notify must be an object: {dispatch_id, receiver_id, codex_thread_id}');
  }
  const dispatchId = typeof notify.dispatch_id === 'string' ? notify.dispatch_id.trim() : '';
  const receiverId = typeof notify.receiver_id === 'string' ? notify.receiver_id.trim() : '';
  if (!isSafeId(dispatchId)) throw new Error('notify.dispatch_id must match [A-Za-z0-9._:-]{1,160}');
  if (!isSafeId(receiverId)) throw new Error('notify.receiver_id must match [A-Za-z0-9._:-]{1,160}');

  // ---- resolve the DELIVERY TARGET -------------------------------------
  // A notify dispatch must know which Codex chat to report to. The adapter sends
  // it as `notify.codex_thread_id`; an older adapter omits it, in which case the
  // job's top-level `codex_thread_id` is accepted as a compatibility fallback.
  // The top-level field itself keeps controlling the SHARED DSH SESSION only —
  // the two are resolved independently so `independent_session` can still report
  // back to the chat it came from.
  const explicitRaw = notify.codex_thread_id;
  // ONLY an absent key means "not specified". Any PRESENT value - including
  // null, '' or a non-string - is an explicit statement of intent and must be a
  // valid UUID. Silently treating null as absent would let a caller that meant
  // to target a chat fall back to a different one.
  const explicitProvided = Object.prototype.hasOwnProperty.call(notify, 'codex_thread_id');
  let explicit;
  if (explicitProvided) {
    const trimmed = typeof explicitRaw === 'string' ? explicitRaw.trim() : undefined;
    if (trimmed === undefined || trimmed === '' || normalizeChatThreadId(trimmed) === undefined) {
      throw new Error('notify.codex_thread_id must be a UUID when provided');
    }
    explicit = trimmed;
  }
  // The TOP-LEVEL id is the shared-session chat. When the caller supplies one it
  // must be a valid UUID: an invalid value must never be silently ignored, since
  // that would let a dispatch proceed on a different chat than the caller named.
  let topLevel;
  if (topLevelChatId !== undefined && topLevelChatId !== null) {
    const raw = typeof topLevelChatId === 'string' ? topLevelChatId.trim() : undefined;
    if (raw === undefined || normalizeChatThreadId(raw) === undefined) {
      throw new Error('codex_thread_id must be a UUID when provided');
    }
    topLevel = normalizeChatThreadId(raw);
  }
  const wanted = normalizeChatThreadId(explicit);

  if (wanted !== undefined && topLevel !== undefined && wanted !== topLevel) {
    // Two different chats: we cannot know which one the user is watching. Refuse
    // rather than guess, because a wrong target silently misdelivers a receipt.
    throw new Error(
      `notify.codex_thread_id (${wanted}) conflicts with codex_thread_id (${topLevel}); `
      + 'they must name the same chat, or omit the top-level field',
    );
  }
  const codexThreadId = wanted ?? topLevel;
  if (codexThreadId === undefined) {
    // No target at all: the receipt would be undeliverable. Refuse BEFORE any
    // route or task exists, so nothing runs that can never be reported on.
    throw new Error(
      'notify requires a delivery target: pass notify.codex_thread_id '
      + '(or codex_thread_id for an older adapter)',
    );
  }
  return { dispatchId, receiverId, codexThreadId };
}

export class WorkerRegistry {
  constructor(ctx, shard = createShardWriter('hub')) {
    this.ctx = ctx;
    this.jobs = new Map();
    this.nextId = 1;
    this.shard = shard;
    // chat id -> job id. A chat's dispatches share ONE real DSH session, so at
    // most one job may attach to that session at a time — including when the
    // caller passed allow_concurrent_cwd (that only relaxes the cwd lock).
    this.chatLocks = new Map();
    // chat id -> [queued job], FIFO. A queue_shared dispatch waits here until
    // the chat's previous job has flushed AND disposed its runtime; only then
    // may the next one attach to the same shared session.
    this.chatQueues = new Map();
    // Chats with an activation in flight (one drainer at a time, so two
    // releases cannot activate the same head twice).
    this.draining = new Set();
    // job id -> notify route. A job whose route is here owes a receipt to that
    // receiver, and the terminal publish below writes it exactly once.
    this.notifyRoutes = new Map();
    // dispatch id -> route for notify dispatches that have not produced a job
    // id yet (spawn failed, or the hub is still validating). Keeping them
    // separate is what lets a failed start still reach the chat.
    this.pendingNotify = new Map();
    this.disposed = false;
  }

  /**
   * Register the notify route for one dispatch.
   *
   * Called with the dispatch id BEFORE spawn, so a spawn that throws in the
   * hub still owns a route and can be reported as a failed start instead of
   * vanishing. `jobId` is attached as soon as the job exists.
   */
  /**
   * Throw a 409-style conflict if `dispatchId` is already reserved.
   *
   * Read-only and synchronous (no await), so it can run before any validation or
   * side effect. Disk is the authority, so a restart reaches the same verdict.
   */
  assertNotifyDispatchAvailable(dispatchId, receiverId, codexThreadId) {
    if (!isSafeId(dispatchId)) return;
    const existing = readRoute(dispatchId);
    if (existing === undefined) return;
    const error = new Error(`notify dispatch ${dispatchId} already exists: a dispatch with this id is already reserved`);
    error.code = 'E_NOTIFY_CONFLICT';
    error.status = 409;
    throw error;
  }

  /**
   * Reserve a notification route for one dispatch, or confirm an INTERNAL
   * rebind of a route this hub process already owns.
   *
   * Two very different situations share this method:
   *
   *   - `external: true` — a fresh dispatch arriving from an adapter. The route
   *     must not exist yet. ANY existing route for that dispatch id is a
   *     conflict (409), even when the target and receiver are identical, because
   *     a reused dispatch id means the caller is re-sending a dispatch whose
   *     outcome is already owned by an earlier job.
   *   - `external: false` (default) — an INTERNAL step of a dispatch this process
   *     started: binding the job id after the fact, or re-activating a queued
   *     entry. It may only fill in a MISSING jobId, or repeat the same one. It
   *     may never change the receiver, the chat target, or an already-bound job
   *     id.
   *
   * Disk is the source of truth: the check reads the persisted route, so a
   * restart sees the same answer as the process that wrote it.
   */
  attachNotifyRoute({ dispatchId, receiverId, codexThreadId, jobId, cwd, source, external = false }) {
    if (!isSafeId(dispatchId)) throw new Error('dispatchId must match [A-Za-z0-9._:-]{1,160}');
    if (!isSafeId(receiverId)) throw new Error('receiverId must match [A-Za-z0-9._:-]{1,160}');
    const existing = readRoute(dispatchId);
    if (existing !== undefined) {
      const conflict = (detail) => {
        const error = new Error(`notify dispatch ${dispatchId} already exists: ${detail}`);
        error.code = 'E_NOTIFY_CONFLICT';
        error.status = 409;
        return error;
      };
      if (external) {
        // An external caller can never adopt somebody else's route.
        throw conflict('a dispatch with this id is already reserved');
      }
      // Internal: only a *completion*, never a redirection.
      if (existing.receiverId !== receiverId) throw conflict('a different receiver is bound');
      if (codexThreadId !== undefined && existing.codexThreadId !== undefined
        && codexThreadId !== existing.codexThreadId) {
        throw conflict('a different chat target is bound');
      }
      if (jobId !== undefined && existing.jobId !== undefined && existing.jobId !== jobId) {
        throw conflict('a different job id is bound');
      }
    }
    let route;
    if (existing === undefined) {
      route = writeRoute({ dispatchId, receiverId, codexThreadId, jobId, cwd, source });
    } else {
      // Fill in what is missing; never overwrite what is already there.
      route = writeRoute({
        ...existing,
        ...(jobId === undefined ? {} : { jobId }),
        ...(existing.codexThreadId === undefined && codexThreadId !== undefined
          ? { codexThreadId }
          : {}),
      });
    }
    if (route.jobId === undefined) {
      // Remember WHICH reservations this process owns and why, so a failure
      // receipt can only ever be produced for a dispatch we actually created.
      this.pendingNotify.set(dispatchId, external ? { ...route, externalReserved: true } : route);
    } else {
      this.pendingNotify.delete(dispatchId);
      this.notifyRoutes.set(route.jobId, route);
    }
    return route;
  }

  /**
   * Report a notify dispatch that failed BEFORE a task existed.
   *
   * The common causes are a refused workspace lock, an invalid spec and a
   * chat/session preflight error. None of them produced a runtime, so there are
   * no side effects to warn about — but the chat asked to be told, and silence
   * would look like the task is still running.
   */
  reportNotifyStartFailure(dispatchId, error, { cwd } = {}) {
    if (!isSafeId(dispatchId)) return undefined;
    // ONLY a reservation made by THIS process may produce a failure receipt.
    // Looking the route up on disk would let an HTTP catch fabricate a
    // `startup_failed` receipt for somebody else's dispatch — which is exactly
    // how a duplicate request used to leave an extra failed receipt behind.
    const route = this.pendingNotify.get(dispatchId);
    if (route === undefined) return undefined;
    if (route.externalReserved !== true) return undefined;
    const view = {
      id: `dispatch-${dispatchId}`,
      status: 'failed',
      error: `the task was never created: ${error?.message ?? String(error ?? 'unknown error')}`,
      cwd: cwd ?? route.cwd,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      disposing: false,
    };
    try {
      const { record } = enqueueTerminal(view, route, { cause: 'startup_failed' });
      this.pendingNotify.delete(dispatchId);
      return record;
    } catch (err) {
      this.ctx?.logger?.warn?.(`dsh-adapter: could not report failed notify dispatch ${dispatchId}: ${err?.message ?? err}`);
      return undefined;
    }
  }

  /**
   * Settle a task that failed BEFORE its runtime existed, using the ordinary
   * terminal publish path.
   *
   * Used when a notify dispatch already holds a job id and a bound route but the
   * start cannot proceed (today: agent-preset lookup/resolution). Deleting the
   * job — the older behaviour — left a ghost: the route stayed bound and
   * unsettled, the notification queue held nothing, and the chat was never told.
   *
   * Guarantees, all of which the regression tests assert:
   *   - the SAME job id, now `failed`, with the real error and an end time;
   *   - `publish()` runs, so exactly one receipt is queued with the chat id;
   *   - a terminal state that already exists (a cancel that won the race) is
   *     never overwritten, and no worker is started afterwards;
   *   - the chat claim and the managed workspace lock are released, waiters are
   *     woken and the FIFO advances, so nothing blocks behind the failure.
   *
   * @param {object} job the registered job
   * @param {{reason: string, message: string}} detail
   * @returns {object} the same job object, settled
   */
  settleStartupFailure(job, { reason, message }) {
    const text = `${reason}: ${message}`;
    // A cancel (or any other terminal outcome) that landed first WINS: we only
    // transition a non-terminal job, and never touch an existing terminal one's
    // recorded reason.
    if (job.status === 'running' || job.status === 'queued' || job.status === 'needs_input') {
      job.status = 'failed';
      job.stopReason = 'startup_failed';
      job.error = text;
      job.endedAt = new Date().toISOString();
    } else {
      job.error ??= text;
      job.endedAt ??= new Date().toISOString();
    }
    // No runtime was ever created here, so nothing is holding the handle, the
    // chat or the workspace.
    job.handle = null;
    job.currentTool = null;
    job.disposing = false;
    job.runSettled = true;
    const lock = job.cwdLock;
    job.cwdLock = undefined;
    try { lock?.release?.(); } catch { /* best effort */ }
    this.releaseChatFor(job);
    // The single terminal publish: this is what queues the one receipt.
    this.publish();
    for (const w of job.waiters.splice(0)) w();
    // Let a following queued entry advance.
    this.drainAllQueues();
    return job;
  }

  /** The route a job owes a receipt to, if any. */
  notifyRouteFor(jobOrId) {
    const id = typeof jobOrId === 'string' ? jobOrId : jobOrId?.id;
    if (id === undefined) return undefined;
    return this.notifyRoutes.get(id) ?? (jobOrId?.notifyDispatchId === undefined
      ? undefined
      : this.pendingNotify.get(jobOrId.notifyDispatchId));
  }

  /**
   * Queue the terminal receipt for one job, exactly once.
   *
   * `cause` names a terminal reason the status alone cannot express (timeout,
   * a start that never produced a runtime, a restart). The record is written
   * even while the runtime is still disposing: `cleaning` travels with it so
   * the receipt can say the workspace may still be held, rather than delaying
   * the one fact the user needs (the task is over).
   */
  recordNotifyOutcome(job, cause) {
    const route = this.notifyRouteFor(job);
    if (route === undefined) return undefined;
    const view = typeof job.view === 'object' && job.view !== null
      ? job.view
      : { ...this.view(job, true), id: job.id, status: job.status, endedAt: job.endedAt, disposing: job.disposing };
    try {
      const { record, created } = enqueueTerminal({ ...view, id: job.id }, route, { cause });
      if (created) {
        this.ctx?.logger?.info?.(`dsh-adapter: queued task-end receipt for ${job.id} -> ${route.receiverId}`);
      }
      // The job keeps owing nothing once the record exists; the queue owns it.
      this.notifyRoutes.delete(job.id);
      job.notifyRecorded = true;
      return record;
    } catch (err) {
      // A receipt that cannot be persisted must not be forgotten silently, and
      // must not crash the settle path either: log it and keep the route so the
      // publish loop retries on the next state change.
      this.ctx?.logger?.warn?.(`dsh-adapter: could not queue task-end receipt for ${job.id}: ${err?.message ?? err}`);
      return undefined;
    }
  }

  view(job, withResult = false) {
    const v = {
      id: job.id, sessionId: job.sessionId, tier: job.tier, model: job.model, provider: job.provider,
      effort: job.effort, status: job.status, source: job.source, task: clipTask(job.task),
      cwd: job.cwd, turn: job.turn, step: job.step, currentTool: job.currentTool,
      toolCalls: job.toolCalls, tokens: job.tokens, mode: 'hub',
      startedAt: job.startedAt, endedAt: job.endedAt,
      lastEventAt: job.lastEventAt ?? null, timeoutSeconds: job.timeoutSeconds ?? null,
      deadlineAt: job.deadlineAt ?? null, staleSeconds: quietSeconds(job),
      eventSeq: job.eventSeq ?? 0, events: (job.events ?? []).slice(-12),
      disposing: job.disposing === true,
      ...(job.status === 'queued' ? {
        queue: {
          position: this.queuePosition(job),
          queuedAt: job.queuedAt ?? null,
          ...(job.blockedAt === undefined ? {} : { blocked_at: job.blockedAt }),
        },
      } : {}),
      ...(job.questions === undefined ? {} : { questions: job.questions }),
      // Shared-session facts, present only for Codex-chat dispatches: which chat
      // this job belongs to, whether it resumed the chat's session or created
      // one, and how many dispatches that session has now carried.
      ...(job.codexThreadId === undefined ? {} : {
        codex_thread_id: job.codexThreadId,
        shared_session: { action: job.sessionAction ?? null, mode: job.sessionMode ?? null, turns: job.sessionTurns ?? null },
      }),
      // Task-end receipt facts: which dispatch asked for it and whether the
      // hub has already queued a notification for it.
      ...(job.notifyDispatchId === undefined ? {} : {
        notify: {
          dispatch_id: job.notifyDispatchId,
          receiver_id: job.notifyReceiverId ?? null,
          recorded: job.notifyRecorded === true,
        },
      }),
    };
    if (withResult) {
      v.result = job.result; v.error = job.error; v.stopReason = job.stopReason;
      v.reasonDetail = job.reasonDetail;
    }
    return v;
  }

  publish() {
    const jobs = [...this.jobs.values()];
    this.shard.publish(jobs.map((j) => this.view(j)));
    // Task-end receipts are queued where every terminal state already lands
    // (normal settle, cancel, watchdog, start failure), so a new terminal path
    // cannot forget them. recordNotifyOutcome() is idempotent by job id.
    for (const job of jobs) {
      if (!HISTORY_TERMINAL.has(job.status) || job.notifyRecorded === true) continue;
      if (this.notifyRouteFor(job) !== undefined) this.recordNotifyOutcome(job);
    }
    // Persist each terminal job exactly once; the live board forgets on restart.
    this.recorded ??= readHistoryIds();
    for (const job of jobs) {
      if (!HISTORY_TERMINAL.has(job.status) || this.recorded.has(job.id)) continue;
      try { appendHistory(job); this.recorded.add(job.id); } catch { /* history is best-effort */ }
    }
  }

  /**
   * Ask the host what reasoning efforts this exact model accepts. DSH resolves
   * model metadata through the adapter (the same call that rejects an
   * unsupported effort before any provider I/O), so this is the authoritative
   * dictionary - no provider-specific guessing. Returns {effort} for the value
   * to dispatch with, or null when the adapter offers no reasoning metadata.
   */
  /** The provider's own catalog, cached on disk; undefined when unreachable. */
  async upstreamCaps(provider) {
    const cfg = this.getConfig?.() ?? {};
    const ttl = Number(cfg.caps_ttl_seconds) || undefined;
    this.capsCache ??= readCapsCache();
    const cached = capsFor(this.capsCache, provider, ttl);
    if (cached) return cached;
    const endpoint = resolveProviderEndpoint(provider, (cfg.upstream_caps ?? {})[provider]);
    if (!endpoint) return undefined;
    const entry = await fetchUpstreamCaps(provider, endpoint, { ttlSeconds: ttl });
    this.capsCache = writeCapsCache(provider, entry);
    return entry;
  }

  /**
   * Which effort to dispatch with, using the upstream catalog when it answers
   * and the host's local metadata as the fallback. Both describe the same model,
   * so only the intersection is safe: the upstream may have dropped a level the
   * profile still declares (the pro-model thrash this plugin kept hitting).
   *   { effort }  dispatch this effort (undefined = no reasoning option)
   *   { skip: true } the two sources disagree; do not bind this model
   *   null        no local reasoning metadata at all; let the probe decide
   */
  async effortForModel(llm, binding, desired) {
    if (typeof llm.resolveModelInfo !== 'function') return null;
    let info;
    try { info = await llm.resolveModelInfo(binding.provider, binding.model); }
    catch { return null; }
    const reasoning = info?.reasoning;
    if (!reasoning) return { effort: undefined, supported: [] };
    const local = (reasoning.efforts ?? []).map((e) => e.id).filter((id) => typeof id === 'string');
    if (local.length === 0) return null;

    let upstream;
    try {
      const caps = await this.upstreamCaps(binding.provider);
      const entry = caps?.models?.[binding.model];
      if (entry && Array.isArray(entry.efforts)) upstream = entry.efforts;
    } catch { /* catalog optional */ }

    const allowed = upstream ? local.filter((id) => upstream.includes(id)) : local;
    const source = upstream ? 'upstream' : 'local';
    if (allowed.length === 0) return { skip: true, supported: [], source };
    const pick = (wanted) => {
      if (wanted === undefined) return reasoning.defaultEffort && allowed.includes(reasoning.defaultEffort) ? reasoning.defaultEffort : allowed[0];
      if (allowed.includes(wanted)) return wanted;
      // Fall back to the CLOSEST supported effort, not to the most expensive
      // one: effort:'off' must never silently become 'high'.
      const order = ['off', 'minimal', 'low', 'medium', 'high', 'max'];
      const target = order.indexOf(wanted);
      if (target < 0) return allowed[0];
      return [...allowed].sort((a, b) => {
        const da = Math.abs((order.indexOf(a) < 0 ? 99 : order.indexOf(a)) - target);
        const db = Math.abs((order.indexOf(b) < 0 ? 99 : order.indexOf(b)) - target);
        return da - db;
      })[0] ?? allowed[0];
    };
    return { effort: pick(desired), supported: allowed, source };
  }

  /** One bounded capability probe; the route counts as usable when it streams. */
  async probeRoute(llm, binding, effort) {
    try {
      const result = await probeProvider(llm, { ...binding, ...(effort ? { reasoningEffort: effort } : {}) }, { timeoutMs: 12000 });
      // Streaming prose is not enough for a coding worker: require the
      // probe's tool-call nonce, otherwise auto-binding would cache a route
      // that cannot edit anything.
      return result.status === 'verified';
    } catch { return false; }
  }

  /**
   * Resolve a tier that the user has not pinned. The shipped default route
   * (deepseek-official) fails on installs without DEEPSEEK_API_KEY, and a
   * provider that exists may still have no channel for the requested model —
   * the pro tier hits exactly that. Probe the configured providers, take the
   * first route that streams, and persist it so later dispatches skip the
   * search. Pinned bindings never reach this path.
   */
  async resolveUsableTier(tier, bound, effort) {
    this.autoTier ??= {};
    const cacheKey = tier + ':' + effort + ':' + bound.provider + ':' + bound.model;
    const cached = this.autoTier[cacheKey];
    if (cached && Date.now() - (cached.at ?? 0) < AUTO_ROUTE_TTL_MS) return cached;
    const llm = this.ctx?.get?.('llm') ?? this.ctx?.llm;
    if (!llm) return cached ?? { binding: bound, effort };
    if (cached && await this.probeRoute(llm, cached.binding, cached.effort)) {
      cached.at = Date.now();
      return cached;
    }
    if (cached) delete this.autoTier[cacheKey];
    if (await this.probeRoute(llm, bound, effort)) { this.autoTier[cacheKey] = { binding: bound, effort, at: Date.now() }; return this.autoTier[cacheKey]; }
    const builtin = new Set(['deepseek-official', 'deepseek-account']);
    let ids = [];
    try {
      ids = llm.listProviders().map((p) => p.id).filter((id) => id !== bound.provider);
    } catch { return { binding: bound, effort }; }
    ids.sort((a, b) => Number(builtin.has(a)) - Number(builtin.has(b)));
    const candidates = [];
    for (const id of ids) {
      let models = [];
      try { models = await llm.listModels(id); } catch { continue; }
      for (const m of models.slice(0, 3)) candidates.push({ provider: id, model: m.id });
      if (candidates.length >= 5) break;
    }
    for (const candidate of candidates) {
      const known = await this.effortForModel(llm, candidate, effort);
      let attemptEffort;
      if (known?.skip) continue;
      if (known) {
        // The host already answered which efforts this model accepts; the
        // probe below only proves the route streams.
        attemptEffort = known.supported.length === 0 ? undefined : known.effort;
        if (!(await this.probeRoute(llm, candidate, attemptEffort))) continue;
      } else {
        // No reasoning metadata from the adapter: probe the wanted effort, then
        // 'off', which is the cheapest compatible setting.
        attemptEffort = undefined;
        for (const candidateEffort of effort && effort !== 'off' ? [effort, 'off'] : [effort ?? undefined]) {
          if (await this.probeRoute(llm, candidate, candidateEffort)) { attemptEffort = candidateEffort; break; }
        }
        if (attemptEffort === undefined && !(await this.probeRoute(llm, candidate, undefined))) continue;
      }
      const chosen = { binding: candidate, effort: attemptEffort, at: Date.now() };
      this.autoTier[cacheKey] = chosen;
      try {
        writeGlobalConfig({
          [`${tier}_provider`]: candidate.provider,
          [`${tier}_model`]: candidate.model,
          [`${tier}_auto`]: true,
        });
      } catch { /* read-only home: keep the in-memory choice */ }
      this.ctx?.logger?.info?.(`dsh-adapter: ${tier} auto-bound to ${candidate.provider}/${candidate.model} @ ${attemptEffort ?? '(none)'} [${known?.source ?? 'probe'}]`);
      return chosen;
    }
    this.ctx?.logger?.warn?.(`dsh-adapter: no usable ${tier} route; keeping ${bound.provider}/${bound.model}`);
    return { binding: bound, effort };
  }

  // ---------- shared-chat FIFO queue (queue_shared) ----------

  /** The queued entry's position in its chat's FIFO (1-based; 0 when gone). */
  queuePosition(job) {
    const queue = this.chatQueues.get(job?.codexThreadId);
    if (queue === undefined) return 0;
    const at = queue.indexOf(job);
    return at === -1 ? 0 : at + 1;
  }

  /** Claim a chat for one job (idempotent; the job id is the ownership token). */
  claimChat(chatId, job) {
    if (chatId === undefined || job === undefined) return;
    this.chatLocks.set(chatId, job.id);
  }

  /** Drop one job from its chat's queue (cancel/dispose), keeping FIFO order. */
  dequeue(job) {
    const chatId = job?.codexThreadId;
    if (chatId === undefined) return false;
    const queue = this.chatQueues.get(chatId);
    if (queue === undefined) return false;
    const at = queue.indexOf(job);
    if (at === -1) return false;
    queue.splice(at, 1);
    if (queue.length === 0) this.chatQueues.delete(chatId);
    return true;
  }

  /** Put a queued entry back at the head (a workspace conflict is not a failure). */
  requeue(job) {
    const chatId = job?.codexThreadId;
    if (chatId === undefined) return;
    const queue = this.chatQueues.get(chatId) ?? [];
    if (!queue.includes(job)) queue.unshift(job);
    this.chatQueues.set(chatId, queue);
    job.status = 'queued';
    job.endedAt = null;
    job.handle = null;
    job.disposing = false;
    job.runSettled = false;
  }

  /**
   * Enqueue a dispatch as the next FIFO entry of its codex chat. Nothing is
   * started here: the id, status 'queued' and waiter list handed out now are
   * the same ones the activation keeps, and only activation picks the session
   * (the chat's shared session may rotate while this entry waits).
   *
   * @param {object} spec spawn() arguments (validated here)
   * @returns the queued job, already registered in this.jobs
   */
  enqueueShared(spec = {}, _unused, { external = true } = {}) {
    if (this.disposed) throw new Error('DSH Hub is shutting down');
    // ---- duplicate check FIRST --------------------------------------------
    // Same rule as spawn(): a reused dispatch id is a conflict regardless of the
    // body, so an empty task or a bad cwd must not mask it with a 400. Only an
    // EXTERNAL dispatch can conflict; an internal activation confirms its own.
    if (external === true) {
      const specNotify = normalizeNotifySpec(spec?.notify, { topLevelChatId: spec?.codex_thread_id });
      if (specNotify !== undefined) {
        this.assertNotifyDispatchAvailable(specNotify.dispatchId, specNotify.receiverId, specNotify.codexThreadId);
      }
    }
    const task = spec?.task;
    if (typeof task !== 'string' || task.trim() === '') throw new Error('task must be a non-empty string');
    const tier = spec?.tier ?? 'flash';
    if (!TIERS.includes(tier)) throw new Error(`unknown tier "${tier}"`);
    const effort = spec?.effort ?? 'max';
    if (!['off', 'high', 'max'].includes(effort)) throw new Error(`unknown effort "${effort}"`);
    if (!isAbsoluteCwd(spec?.cwd)) throw new Error('cwd must be an absolute path');
    const cwdPath = canonicalCwd(spec.cwd);
    const chatId = normalizeChatThreadId(
      typeof spec.codex_thread_id === 'string' && spec.codex_thread_id.trim() !== '' ? spec.codex_thread_id : undefined,
    );
    if (chatId === undefined) throw new Error('queue_shared requires a codex_thread_id: the queue is per codex chat');
    // A queued notify dispatch owes its receipt across the whole FIFO wait: the
    // route is persisted now, against the id this entry already has, so even a
    // cancel-before-activation reaches the chat.
    // The notify target is resolved from `notify.codex_thread_id`, falling back
    // to the top-level id for an older adapter. Validation happens HERE, before
    // any job object or route exists.
    const notifyRouteDef = normalizeNotifySpec(spec?.notify, { topLevelChatId: chatId });
    // ---- reserve the route FIRST -----------------------------------------
    // Ordering matters: this is the only side effect that must happen before the
    // job object and the queue entry exist, so a conflict aborts with no ghost
    // in this.jobs, no FIFO entry, no lock and no receipt. A conflict throws
    // before anything below runs.
    if (notifyRouteDef !== undefined) {
      // Reserve (external) or confirm (internal) BEFORE any job/queue/lock side
      // effect. A conflict throws here, leaving nothing behind.
      this.attachNotifyRoute({
        ...notifyRouteDef, cwd: cwdPath, source: spec?.source ?? 'api', external,
      });
    }
    const timeout_seconds = spec?.timeout_seconds;
    if (timeout_seconds !== undefined) {
      const n = Number(timeout_seconds);
      if (!Number.isFinite(n) || n <= 0) throw new Error('timeout_seconds must be a positive number');
    }
    const timeoutSec = Number(timeout_seconds) > 0
      ? Number(timeout_seconds)
      : (Number(this.getConfig?.().default_timeout_seconds) || 1800);
    const bound = resolveTierBinding(tier, this.getConfig?.() ?? {});
    const queuedAt = new Date().toISOString();
    const job = {
      id: `hub-${this.nextId++}-${process.pid.toString(36)}-${Date.now().toString(36)}`,
      // No session yet on purpose: which session this entry joins is decided
      // when it actually activates.
      sessionId: null, tier, effort, provider: bound.provider, model: bound.model,
      task, source: spec?.source ?? 'api', cwd: cwdPath, mode: 'hub', status: 'queued',
      turn: 0, step: 0, currentTool: null, toolCalls: 0,
      tokens: { input: 0, output: 0, reasoning: 0 },
      startedAt: queuedAt, endedAt: null, lastEventAt: null, timeoutSeconds: timeoutSec,
      deadlineAt: null, result: null, error: null, stopReason: null, handle: null, waiters: [],
      lastText: '', events: [], eventSeq: 0, disposing: false,
      queued: true, queuedAt, codexThreadId: chatId,
      sessionAction: null, sessionMode: null, sessionTurns: null,
      queue_shared: true, hub_manages_cwd: spec?.hub_manages_cwd === true,
      ...(notifyRouteDef === undefined ? {} : {
        notifyDispatchId: notifyRouteDef.dispatchId,
        notifyReceiverId: notifyRouteDef.receiverId,
        notifyCodexThreadId: notifyRouteDef.codexThreadId,
      }),
      // Exactly the dispatch to replay at activation (flags and all). The
      // RESOLVED target travels in `notify.codex_thread_id` so activation cannot
      // re-resolve it differently.
      queuedSpec: {
        task, tier, effort, cwd: spec.cwd, source: spec?.source ?? 'api',
        provider: spec?.provider, model: spec?.model, preset: spec?.preset,
        timeout_seconds, allow_concurrent_cwd: spec?.allow_concurrent_cwd === true,
        codex_thread_id: chatId, new_session: spec?.new_session === true,
        queue_shared: true, hub_manages_cwd: spec?.hub_manages_cwd === true,
        ...(notifyRouteDef === undefined ? {} : {
          notify: {
            ...spec.notify,
            codex_thread_id: notifyRouteDef.codexThreadId,
          },
        }),
      },
    };
    this.jobs.set(job.id, job);
    if (notifyRouteDef !== undefined) {
      // Internal completion of the reservation made above.
      this.attachNotifyRoute({
        ...notifyRouteDef, jobId: job.id, cwd: cwdPath, source: job.source, external: false,
      });
    }
    const queue = this.chatQueues.get(chatId) ?? [];
    queue.push(job);
    this.chatQueues.set(chatId, queue);
    this.publish();
    this.startWatchdog();
    this.drainChatQueue(chatId);
    return job;
  }

  /**
   * Activate the head of a chat's FIFO once nothing else drives that chat. The
   * previous job must have flushed AND disposed its runtime — that is exactly
   * when it releases the chat claim — so a drain never overlaps two writers.
   * One drainer per chat keeps two release paths from activating one head.
   */
  drainChatQueue(chatId) {
    if (chatId === undefined || this.disposed === true) return;
    if (this.draining.has(chatId)) return;
    this.draining.add(chatId);
    let head;
    try {
      for (;;) {
        const queue = this.chatQueues.get(chatId);
        if (queue === undefined) break;
        const next = queue[0];
        if (next === undefined) { this.chatQueues.delete(chatId); break; }
        if (next.status !== 'queued') { queue.shift(); continue; }
        // The previous job is still flushing or disposing: neither a start nor
        // a failure — its release will drain again.
        if (this.chatBusy(chatId) !== undefined) break;
        queue.shift();
        if (queue.length === 0) this.chatQueues.delete(chatId);
        head = next;
        break;
      }
    } finally {
      if (head === undefined) this.draining.delete(chatId);
    }
    if (head === undefined) return;
    void this.activateQueued(chatId, head).then((outcome) => {
      this.draining.delete(chatId);
      // A start or a terminal outcome may have advanced the FIFO; a requeued
      // one must wait (it has its own retry timer), never spin here.
      if (outcome !== 'queued') this.drainChatQueue(chatId);
    }, () => { this.draining.delete(chatId); });
  }

  /** Retry a queued entry whose workspace is still held by another writer. */
  scheduleQueueRetry(chatId) {
    if (chatId === undefined || this.disposed === true) return;
    this.queueTimers ??= new Map();
    if (this.queueTimers.has(chatId)) return;
    const timer = setTimeout(() => {
      this.queueTimers.delete(chatId);
      if (this.draining.has(chatId)) { this.scheduleQueueRetry(chatId); return; }
      this.drainChatQueue(chatId);
    }, 2000);
    timer.unref?.();
    this.queueTimers.set(chatId, timer);
  }

  /**
   * Start one queued entry. The hub takes the advisory workspace lock here
   * (queue_shared / hub_manages_cwd), so a workspace another writer still owns
   * is a retry — the entry stays queued instead of failing or double-writing.
   * @returns {'running'|'queued'|'failed'|'cancelled'}
   */
  async activateQueued(chatId, job) {
    // Another entry already drives this chat (claimed before its runtime
    // exists): activation is a no-op, not a failure — its release drains again.
    if (this.chatBusy(chatId, job) !== undefined) {
      this.requeue(job);
      return 'queued';
    }
    // A cancel that landed in the same tick wins over activation.
    if (job.status !== 'queued') return 'cancelled';
    let cwdLock;
    if (job.queuedSpec?.allow_concurrent_cwd !== true) {
      try {
        cwdLock = acquireCwdLock({ cwd: job.cwd, jobId: job.id, backend: 'hub', mode: 'hub', startedAt: new Date().toISOString() });
      } catch (err) {
        if (!(err instanceof CwdLockError)) {
          this.failQueued(job, err);
          return 'failed';
        }
        job.error = err?.message ?? String(err);
        job.blockedAt = new Date().toISOString();
        this.requeue(job);
        this.publish();
        this.scheduleQueueRetry(chatId);
        return 'queued';
      }
    }
    job.cwdLock = cwdLock;
    // Mark the activation window: the chat is claimed before the runtime
    // exists, so jobHoldsChat() must keep a second writer out for this span.
    job.activating = true;
    this.claimChat(chatId, job);
    try {
      await this.spawn(job.queuedSpec, job);
      return 'running';
    } catch (err) {
      try { cwdLock?.release?.(); } catch { /* best effort */ }
      job.cwdLock = undefined;
      this.releaseChatFor(job);
      if (err?.code === 'E_CWD_BUSY') {
        job.error = err?.message ?? String(err);
        job.blockedAt = new Date().toISOString();
        this.requeue(job);
        this.publish();
        this.scheduleQueueRetry(chatId);
        return 'queued';
      }
      if (err?.code === 'E_QUEUE_CANCELLED') return 'cancelled';
      this.failQueued(job, err);
      return 'failed';
    } finally {
      job.activating = false;
    }
  }

  /** Terminate a queued entry that could not be activated at all. */
  failQueued(job, err) {
    this.dequeue(job);
    job.status = 'failed';
    job.error = err?.message ?? String(err);
    job.endedAt = new Date().toISOString();
    job.disposing = false;
    job.runSettled = true;
    this.publish();
    for (const w of job.waiters.splice(0)) w();
  }

  async spawn({
    task, tier = 'flash', effort = 'max', cwd, source = 'api', provider, model, preset, timeout_seconds,
    allow_concurrent_cwd: allowConcurrentCwd = false, codex_thread_id: codexThreadIdArg,
    new_session: newSessionArg = false, queue_shared: queueSharedArg = false,
    hub_manages_cwd: hubManagesCwdArg = false, notify: notifyArg,
  }, queuedJob) {
    if (this.disposed) throw new Error('DSH Hub is shutting down');
    // notify: {dispatch_id, receiver_id}. Validated and persisted BEFORE the
    // first await, so from here on the hub can always say which chat asked for
    // this task — even if the process dies before the runtime exists.
    // Resolve the delivery target BEFORE anything is created. `codexThreadIdArg`
    // is the shared-SESSION id; it doubles as the legacy notify target fallback,
    // but must never be the only source once the adapter sends an explicit one.
    // Resolve and VALIDATE the delivery target. Nothing is written yet.
    const notifyRouteDef = normalizeNotifySpec(notifyArg, { topLevelChatId: codexThreadIdArg });
    // ---- duplicate check FIRST, before content validation ------------------
    // A reused dispatch id is a CONFLICT regardless of the request body. Checking
    // it after the content checks would return 400 for an empty task or a bad
    // cwd and leave the caller believing the id is free.
    if (notifyRouteDef !== undefined && queuedJob === undefined) {
      this.assertNotifyDispatchAvailable(notifyRouteDef.dispatchId, notifyRouteDef.receiverId, notifyRouteDef.codexThreadId);
    }
    if (typeof task !== 'string' || task.trim() === '') {
      throw new Error('task must be a non-empty string');
    }
    if (!TIERS.includes(tier)) throw new Error(`unknown tier "${tier}"`);
    if (!['off', 'high', 'max'].includes(effort)) throw new Error(`unknown effort "${effort}"`);
    // Accept POSIX, Windows drive (D:\x, C:/x) and UNC (\\srv\share) roots.
    if (!isAbsoluteCwd(cwd)) throw new Error('cwd must be an absolute path');
    if (timeout_seconds !== undefined) {
      const n = Number(timeout_seconds);
      if (!Number.isFinite(n) || n <= 0) throw new Error('timeout_seconds must be a positive number');
    }
    // One canonical form for the job, the advisory lock and the workspace
    // lookup: D:/x and D:\x must map to the same workspace on Windows.
    const cwdPath = canonicalCwd(cwd);
    // ---- reserve the dispatch id, once, with NO await ----------------------
    // Every content check above has passed. From here on the only failure that
    // can happen is a conflict (409), and it happens BEFORE the job object, the
    // FIFO entry, the lock and any receipt exist. The check reads DISK, so a
    // restarted process reaches the same verdict.
    if (notifyRouteDef !== undefined && queuedJob === undefined) {
      this.attachNotifyRoute({ ...notifyRouteDef, cwd: cwdPath, source, external: true });
    }
    // Codex-chat dispatch: one chat continues ONE real DSH session, so a Flash
    // call and a later Pro call see the same transcript while each keeps its
    // own job id and its own model selection. A call without codex_thread_id
    // behaves exactly as before (a fresh session per job).
    const newSession = newSessionArg === true;
    const rawChatId = typeof codexThreadIdArg === 'string' && codexThreadIdArg.trim() !== '' ? codexThreadIdArg : undefined;
    const chatId = normalizeChatThreadId(rawChatId);
    if (rawChatId !== undefined && chatId === undefined) throw new Error('codex_thread_id must be a UUID');
    // queue_shared: enqueue behind this chat's previous dispatch instead of
    // refusing (or racing) on the shared session. The entry keeps its own id
    // and waiters while it waits; activation calls back into spawn.
    if (queueSharedArg === true && queuedJob === undefined) {
      if (chatId === undefined) throw new Error('queue_shared requires a codex_thread_id: the queue is per codex chat');
      // FORWARD the notify spec. Without this a shared dispatch lost its
      // delivery target entirely (and with it the receipt).
      return this.enqueueShared({
        task, tier, effort, cwd, source, provider, model, preset, timeout_seconds,
        allow_concurrent_cwd: allowConcurrentCwd, codex_thread_id: codexThreadIdArg,
        new_session: newSessionArg, queue_shared: true, hub_manages_cwd: hubManagesCwdArg,
        ...(notifyArg === undefined ? {} : { notify: notifyArg }),
        // `spawn` already reserved this dispatch id above; the queued entry only
        // CONFIRMS the same route (same receiver, same target), never re-reserves.
      }, undefined, { external: false });
    }
    // A cancelled entry must not come back to life when cancel landed between
    // the activation claim and this point.
    if (queuedJob !== undefined && queuedJob.status !== 'queued') {
      const error = new Error('this queued dispatch was cancelled before it started');
      error.code = 'E_QUEUE_CANCELLED';
      throw error;
    }
    // The hub owns the workspace lock for a managed dispatch (queue_shared /
    // hub_manages_cwd): taken at the real spawn, released when the run chain
    // settles, and that release drains the queues again. A queued entry already
    // holds its lock from the activation (acquiring twice would self-conflict).
    const manageCwd = queuedJob !== undefined || hubManagesCwdArg === true || queueSharedArg === true;
    let spawnCwdLock = queuedJob?.cwdLock;
    // An explicit {provider, model} from the caller wins (the MCP process owns
    // session-level overrides, exactly as it does for presets); otherwise the
    // hub's own stored config decides, and failing that the tier default.
    const tierConfig = this.getConfig?.() ?? {};
    const explicitArgs = [provider, model].some((v) => typeof v === 'string' && v.trim() !== '');
    const configPinned = [tierConfig[`${tier}_provider`], tierConfig[`${tier}_model`]]
      .some((v) => typeof v === 'string' && v.trim() !== '') && tierConfig[`${tier}_auto`] !== true;
    const pinned = explicitArgs || configPinned;
    let bound = resolveTierBinding(tier, tierConfig);
    let dispatchEffort = effort;
    // An unpinned tier gets a route that actually works for this effort; an
    // auto-bound one is re-checked because the model catalog can change.
    if (!pinned) {
      const usable = await this.resolveUsableTier(tier, bound, effort);
      bound = usable.binding;
      // `undefined` is a real answer here: a model whose local metadata
      // declares no reasoning must be dispatched WITHOUT an effort, or DSH
      // rejects the call. Only a missing key falls back to the requested one.
      dispatchEffort = Object.prototype.hasOwnProperty.call(usable, 'effort') ? usable.effort : effort;
    }
    const resolvedProvider = typeof provider === 'string' && provider.trim() !== '' ? provider.trim() : bound.provider;
    const resolvedModel = typeof model === 'string' && model.trim() !== '' ? model.trim() : bound.model;
    // A managed dispatch already holds the workspace's advisory lock, so this
    // in-memory guard only has to refuse a LEGACY running job (one that never
    // took the lock). It is a retryable conflict there, not a caller error, so
    // the queued drain can wait for it instead of failing the entry.
    const cwdHolderError = (holder) => {
      // Nothing started, so the lock this dispatch took must not outlive it.
      try { spawnCwdLock?.release?.(); } catch { /* best effort */ }
      spawnCwdLock = undefined;
      const error = new Error(`workspace ${cwdPath} is already held by running job ${holder.id}`);
      error.code = manageCwd ? 'E_CWD_BUSY' : undefined;
      error.holder = { cwd: cwdPath, jobId: holder.id };
      return error;
    };
    if (!allowConcurrentCwd) {
      const holder = [...this.jobs.values()].find((j) => j.status === 'running' && j.cwd === cwdPath);
      if (holder) throw cwdHolderError(holder);
    }
    // A chat's session can only be driven by one agent at a time. This guard is
    // independent of the cwd lock above: allow_concurrent_cwd relaxes the
    // workspace guardrail, never this one, because two writers on one session
    // interleave turns in the same transcript. A queued entry's activation is
    // the caller's own claim, so it does not block itself.
    if (chatId !== undefined) this.assertChatIdle(chatId, queuedJob);
    await this.ctx.get('loader')?.await();

    // The loader await yields: re-check the cwd lock we just passed. Another
    // dispatch may have claimed the same workspace while plugins loaded, and
    // the pre-await check alone would then let two writers into one repo.
    if (!allowConcurrentCwd) {
      const holder = [...this.jobs.values()].find((j) => j.status === 'running' && j.cwd === cwdPath);
      if (holder) throw cwdHolderError(holder);
    }
    let sharedPlan;
    try {
      if (chatId !== undefined) {
        this.assertChatIdle(chatId, queuedJob);
        sharedPlan = this.planSharedSession(chatId, cwdPath, newSession, sharedSessionMaxTurns(tierConfig));
      }
    } catch (err) {
      // Preflight refused this dispatch after the managed lock was taken and
      // before any job exists: hand the workspace back instead of leaking it.
      try { spawnCwdLock?.release?.(); } catch { /* best effort */ }
      throw err;
    }

    // A queued entry that a cancel settled while this spawn was awaiting the
    // loader/shared-plan must not be revived: the hub already told its waiters
    // it was cancelled and released the workspace on its behalf.
    if (queuedJob !== undefined && (queuedJob.cancelled === true || queuedJob.status !== 'queued')) {
      try { spawnCwdLock?.release?.(); } catch { /* best effort */ }
      this.releaseChatFor(queuedJob);
      const error = new Error('this queued dispatch was cancelled before it started');
      error.code = 'E_QUEUE_CANCELLED';
      throw error;
    }
    // A queued entry keeps the id, status and waiters it was handed at enqueue
    // time; only the runtime facts (session, model, deadline) are decided now.
    const id = queuedJob?.id ?? `hub-${this.nextId++}-${process.pid.toString(36)}-${Date.now().toString(36)}`;
    if (this.disposed) throw new Error('DSH Hub is shutting down');
    if (manageCwd && spawnCwdLock === undefined && !allowConcurrentCwd) {
      try {
        spawnCwdLock = acquireCwdLock({
          cwd: cwdPath, jobId: id, backend: 'hub', mode: 'hub',
          startedAt: new Date().toISOString(),
        });
      } catch (err) {
        const error = new Error(err?.message ?? String(err));
        if (err instanceof CwdLockError) error.code = 'E_CWD_BUSY';
        error.holder = err?.holder;
        throw error;
      }
    }
    const sessionId = sharedPlan?.sessionId ?? `session-${randomUUID()}`;
    const timeoutSec = Number(timeout_seconds) > 0
      ? Number(timeout_seconds)
      : (Number(this.getConfig?.().default_timeout_seconds) || 1800);
    const startedAt = new Date().toISOString();
    const job = queuedJob ?? {};
    Object.assign(job, {
      id, sessionId, tier, model: resolvedModel, provider: resolvedProvider, effort: dispatchEffort, task, source, cwd: cwdPath, mode: 'hub',
      status: 'running', turn: 0, step: 0, currentTool: null, toolCalls: 0,
      tokens: { input: 0, output: 0, reasoning: 0 },
      startedAt, endedAt: null, lastEventAt: startedAt, timeoutSeconds: timeoutSec,
      deadlineAt: new Date(Date.now() + timeoutSec * 1000).toISOString(),
      result: null, error: null, stopReason: null, handle: null,
      waiters: Array.isArray(job.waiters) ? job.waiters : [],
      lastText: '', events: [], eventSeq: 0, disposing: false,
      queued: false, runSettled: false, cwdLock: spawnCwdLock,
      ...(chatId === undefined ? {} : {
        codexThreadId: chatId,
        sessionAction: sharedPlan.action,
        sessionMode: sharedPlan.mode,
        sessionTurns: sharedPlan.turns,
      }),
      ...(notifyRouteDef === undefined ? {} : {
        notifyDispatchId: notifyRouteDef.dispatchId,
        notifyReceiverId: notifyRouteDef.receiverId,
        notifyCodexThreadId: notifyRouteDef.codexThreadId,
      }),
    });
    // The route now has its job id: move it from the pending map onto the job
    // so the terminal publish below knows whom to notify.
    if (notifyRouteDef !== undefined) {
      // INTERNAL: fill the job id onto the route we already reserved.
      this.attachNotifyRoute({ ...notifyRouteDef, jobId: id, cwd: cwdPath, source, external: false });
    }
    const selection = { provider: resolvedProvider, model: resolvedModel, reasoningEffort: dispatchEffort };
    // Register the job and claim the chat before the next await: the checks
    // above are only trustworthy while nothing yields between them and the
    // claim, otherwise two dispatches could both pass them. A queued entry is
    // already registered — re-setting it is a no-op that keeps its identity.
    this.jobs.set(id, job);
    this.claimChat(chatId, job);
    let presetId;
    // Declared here because the setup callback below mounts the preset; only the
    // LOOKUP and RESOLUTION are inside the try.
    let presets;
    try {
      // EVERYTHING preset-related runs inside this try:
      //   - the service lookup itself (`ctx.get` may throw SYNCHRONOUSLY),
      //   - the config read that selects which preset is wanted,
      //   - the awaited resolution.
      // The previous build left the lookup and selection outside, so a
      // synchronous throw escaped as a bare 400 while a notify route was
      // already bound to this job id — a bound task with zero receipts.
      presets = this.ctx.get('agentPresets');
      const cfg = this.getConfig?.() ?? {};
      const wanted = preset ?? (tier === 'flash' ? cfg.preset_flash : cfg.preset_pro);
      presetId = presets === undefined
        ? undefined
        : (await presets.resolve(!wanted || wanted === 'default' ? undefined : wanted)).id;
    } catch (err) {
      const message = err?.message ?? String(err);
      // Two DIFFERENT contracts, decided by whether this dispatch owes a chat a
      // receipt. Both use the existing lifecycle helpers; neither is a new path.
      if (notifyRouteDef !== undefined) {
        // NOTIFY: the task exists and a chat is waiting for it. Settle THAT task
        // (same id, failed, real error, end time) so the terminal publish emits
        // exactly one receipt carrying the original chat.
        this.settleStartupFailure(job, { reason: 'could not resolve the agent preset', message });
        return job;
      }
      // QUIET / auto_finish: no route, so the HISTORICAL contract is restored —
      // undo the registration and let the error propagate (HTTP 400).
      this.jobs.delete(id);
      this.releaseChatFor(job);
      job.cwdLock = undefined;
      job.runSettled = true;
      try { spawnCwdLock?.release?.(); } catch { /* best effort */ }
      this.publish();
      for (const w of job.waiters.splice(0)) w();
      this.drainAllQueues();
      throw err;
    }

    const onEvent = (session, event) => {
      // Late events from a disposed/cancelled session must not revive the live
      // view (or refresh lastEventAt) after the job has settled.
      if (job.status !== 'running') return;
      job.lastEventAt = new Date().toISOString();
      job.events.push(eventRecord(event, ++job.eventSeq));
      if (job.events.length > 200) job.events.splice(0, job.events.length - 200);
      switch (event.type) {
        case 'step/start':
          job.turn = event.data?.turn ?? job.turn;
          job.step = event.data?.step ?? job.step;
          break;
        case 'tool/call': job.currentTool = event.data?.name ?? null; job.toolCalls += 1; break;
        case 'tool/result': job.currentTool = null; break;
        case 'assistant/message': {
          const u = event.data?.usage;
          if (u) {
            job.tokens.input += u.inputTokens ?? 0;
            job.tokens.output += u.outputTokens ?? 0;
            job.tokens.reasoning += u.reasoningTokens ?? 0;
          }
          const text = (event.data?.message?.content ?? [])
            .filter((c) => c?.type === 'text').map((c) => c.text).join('');
          if (text) job.lastText = text;
          break;
        }
        case 'turn/end':
          job.stopReason = event.data?.reason?.kind ?? null;
          job.reasonDetail = event.data?.reason;
          break;
      }
      this.publish();
    };

    // The setup callback is shared by both entry points: ctx.agents.create and
    // ctx.agents.resume take it identically, so a resumed session re-installs
    // the same model routing, preset, question handoff and event listeners.
    // One error sink for both entry points. A created/resumed agent and a turn
    // run on the host's already-attached agent report failures in the same
    // shape, and the attached path must not install its own copy: a listener
    // left behind on the desktop's agent would keep writing into a finished job.
    const onError = (payload) => {
      const err = payload?.error;
      if (job.status !== 'needs_input') job.error = err?.message ?? String(err);
    };
    const setup = async (agentCtx) => {
      installModelSelection(agentCtx, { current: selection, assembled: undefined });
      if (presets !== undefined) await presets.mount(agentCtx, presetId);
      // Nobody attends a worker session, so a question would wait forever
      // (#13). Claim this agent's requests ahead of the Web answerer.
      installWorkerQuestionHandoff(agentCtx, job, () => this.publish());
      agentCtx.on('session/event', onEvent);
      agentCtx.on('agent/error', onError);
    };
    const agentOptions = {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    };

    const run = async () => {
      if (job.status !== 'running') return;
      if (this.disposed) {
        job.status = 'cancelled';
        job.stopReason = 'cancelled';
        return;
      }
      // Resuming reuses the chat's existing DSH session (its real transcript);
      // creating starts a brand-new one. Both carry this call's own model
      // selection, so a Pro call continuing a Flash session switches route
      // without losing the history.
      //
      // `complete` and `settle` are split because the attached path finishes a
      // turn on an agent this hub did not create: it still has to flush the
      // transcript and record the chat's turn count, but it must never dispose
      // the desktop's session.
      const complete = async (agent) => {
        const completed = job.stopReason === 'completed';
        if (job.status === 'running') job.result = job.lastText ?? '';
        const flushed = await this.ctx.sessions.flush(agent.session);
        if (chatId !== undefined) {
          if (flushed === false) throw new Error('DSH session persistence is unavailable');
          this.recordSharedSession(chatId, job, job.sessionTurns + 1, !completed && contextLimitExceeded(job));
        }
        return completed;
      };
      const settle = (completed) => {
        if (job.status !== 'running') return;
        job.status = completed ? 'done' : 'failed';
        if (!completed) job.error ??= `turn ended: ${job.stopReason ?? 'unknown'}`;
      };
      let handle;
      if (job.sessionAction === 'resume') {
        // The chat's DSH session may already be attached to a live agent (the
        // Web UI, or another dispatch still tearing down). Opening a second
        // writer would interleave two turns in one transcript, so the turn is
        // handed to that agent instead of being refused: the desktop keeps the
        // session, the hub owns the turn, and both see one transcript.
        const currentAgent = () => this.ctx.agents.get?.(sessionId);
        while (job.status === 'running') {
          const attached = currentAgent();
          if (attached) {
            // A preset is mounted per agent; a turn cannot switch it midway.
            // (This is a caller-visible error, not a reason to open a second
            // writer: the session is live and belongs to that preset.)
            if (presetId !== undefined && attached.session.header?.agentPreset !== presetId) {
              throw new Error(`Attached DSH session ${sessionId} uses a different agent preset`);
            }
            const ran = await runAttachedWorkerTurn({
              agent: attached, currentAgent, job, message: userMessage(task), selection,
              onEvent, onError, publish: () => this.publish(),
            });
            if (ran === undefined) continue; // the host detached its agent before admission
            // A turn that ends without a terminal status only happens when this
            // job was cancelled or timed out while waiting; the run chain's
            // finally already released the chat and the workspace.
            if (ran) settle(await complete(attached));
            return;
          }
          try {
            handle = await this.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions, setup });
            break;
          } catch (err) {
            // The desktop can attach between the registry check and the
            // persistence open; retry against the agent it just created.
            if (err?.name === 'SessionAlreadyOwnedError' && currentAgent()) continue;
            job.sessionAction = 'resume-failed';
            throw new Error(
              `could not resume the DSH session for this codex chat (${sessionId}): ${err?.message ?? err}. `
              + 'Retry to keep this session, or pass new_session: true to start a new one.',
            );
          }
        }
        // Cancelled before any writer was opened: nothing to tear down.
        if (!handle) return;
      } else {
        handle = await this.ctx.agents.create({
          sessionId,
          meta: { cwd: cwdPath, ...(presetId === undefined ? {} : { agentPreset: presetId }) },
          agentOptions,
          setup,
        });
      }
      // Every task path shares one idempotent teardown: cancel, the watchdog
      // and the normal path all await the same dispose, and the helper restores
      // the session's cold history row once the runtime is really gone.
      handle = wrapWorkerSessionHandle(this.ctx, handle, sessionId);
      job.handle = handle;
      if (job.status !== 'running') {
        try { await handle.dispose(); } catch {}
        job.disposing = false;
        return;
      }
      // Nobody attends a worker session, so an interactive approval would sit
      // until the job timeout (or forever before the watchdog existed).
      // 'never' makes the tool call fail closed immediately with a clear
      // message the model can react to.
      try {
        const approval = this.ctx.get?.('approval') ?? this.ctx.approval;
        approval?.setPolicy?.(handle.agent, 'never');
      } catch { /* older hosts: leave the default policy */ }
      if (job.status === 'needs_input') { await handle.dispose(); return; }
      try {
        // Group the worker session under the workspace of its cwd; create the
        // workspace when none exists yet (resolveByPath is exact-match, so a
        // job cwd never inherits a parent directory's workspace).
        const registry = this.ctx.get('workspaceRegistry');
        if (registry !== undefined && job.sessionAction !== 'resume') {
          const ws = (await registry.resolveByPath(cwdPath)) ?? (await registry.create(cwdPath));
          await ws.attachSession(sessionId);
        }
      } catch (err) {
        this.ctx.logger?.warn?.(`dsh-adapter: workspace attach failed for ${cwdPath}: ${err?.message ?? err}`);
      }
      await handle.agent.whenIdle();
      if (job.status !== 'running') { await handle.dispose(); return; }
      // A resumed session carries its last model in the native projection.
      // Select the requested tier before DSH prepares the next step.
      if (job.sessionAction === 'resume') handle.agent.model?.select?.(selection);
      if (chatId !== undefined && job.sessionAction === 'create') {
        if (await this.ctx.sessions.flush(handle.agent.session) === false) {
          throw new Error('DSH session persistence is unavailable');
        }
        this.recordSharedSession(chatId, job, 0);
      }
      if (job.status !== 'running') { await handle.dispose(); return; }
      handle.agent.followup(userMessage(task));
      await handle.agent.whenIdle();
      const completed = await complete(handle.agent);
      if (chatId !== undefined) {
        await handle.dispose();
      } else {
        try { await handle.dispose(); } catch { /* already disposed */ }
      }
      settle(completed);
    };

    job.promise = run()
      .catch(async (err) => {
        job.error = job.error ?? (err?.message ?? String(err));
        // A throw after agents.create (e.g. sessions.flush) must still
        // unregister the agent; the normal path disposes explicitly, but the
        // catch path used to only null the reference.
        const handle = job.handle;
        if (handle) {
          try { await handle.dispose(); }
          catch {
            if (chatId !== undefined && this.ctx.agents.get?.(sessionId)) job.disposing = true;
          }
        }
        if (job.status === 'running') job.status = 'failed';
      })
      .finally(() => {
        job.endedAt = new Date().toISOString();
        job.currentTool = null;
        job.handle = null;
        if (job.status === 'cancelled' && (!chatId || !this.ctx.agents.get?.(sessionId))) job.disposing = false;
        // Mark this run chain settled and release the chat only when the
        // runtime has also stopped: a job still disposing (watchdog, slow
        // cancel) keeps the chat claimed, and its disposal path releases it.
        job.runSettled = true;
        this.maybeReleaseChat(job);
        // The workspace lock outlives the status flip but not the run chain:
        // release it here, and only when the runtime also stopped (a job still
        // disposing keeps the lock; its disposal path releases it).
        if (job.disposing !== true) this.releaseCwdFor(job);
        this.publish();
        for (const w of job.waiters.splice(0)) w();
      });

    this.publish();
    this.startWatchdog();
    return job;
  }

  // ---------- shared Codex-chat sessions ----------

  /**
   * True while a job may still be reading from or writing to the chat's
   * session: it is running, its runtime is still disposing, or its run chain
   * has not finished its flush/bookkeeping yet. Cancel and watchdog can
   * publish a terminal status before those operations finish.
   */
  jobHoldsChat(job) {
    // A queued entry holds nothing while it waits: it is waiting FOR the chat,
    // and counting it here would make the queue block its own activation. It
    // does claim the chat during activation, so the window before its runtime
    // exists is still closed to a second writer.
    if (job.status === 'queued') return job.activating === true;
    return job.status === 'running' || job.disposing === true || job.runSettled !== true;
  }

  /**
   * The job from this process still driving the chat's session, if any.
   * `disposing` counts as busy: the runtime has not stopped writing yet.
   */
  chatBusy(chatId, selfJob = undefined) {
    const holderId = this.chatLocks.get(chatId);
    if (holderId !== undefined) {
      const holder = this.jobs.get(holderId);
      if (holder === undefined) this.chatLocks.delete(chatId); // stale after a restart/prune
      else if (holder === selfJob) return undefined; // the caller's own claim
      else if (this.jobHoldsChat(holder)) return holder;
      else this.chatLocks.delete(chatId);
    }
    // Defensive sweep: a job that is live on this chat without the map entry
    // (e.g. created by an older build) still blocks a second writer.
    for (const job of this.jobs.values()) {
      if (job !== selfJob && job.codexThreadId === chatId && this.jobHoldsChat(job)) return job;
    }
    return undefined;
  }

  /** Refuse a second concurrent dispatch onto one chat's shared session. */
  assertChatIdle(chatId, selfJob = undefined) {
    const holder = this.chatBusy(chatId, selfJob);
    if (!holder && selfJob === undefined && this.chatQueues.get(chatId)?.length) {
      throw new Error(`codex chat ${chatId} has queued jobs on its shared DSH session`);
    }
    if (holder === undefined) return;
    const stuck = holder.status !== 'running';
    throw new Error(
      `codex chat ${chatId} already has job ${holder.id} ${stuck ? 'still finishing its shared DSH session (flushing or disposing)' : 'running on its shared DSH session'}; `
      + (stuck
        ? 'the runtime has not stopped writing yet, so dispatching again could interleave two writers in one transcript. Retry once it settles.'
        : 'wait for it to finish or cancel it before dispatching again (allow_concurrent_cwd does not lift this).'),
    );
  }

  /** Release the chat claim a given job holds (idempotent, ownership-checked). */
  releaseChatFor(job) {
    const chatId = job?.codexThreadId;
    if (chatId === undefined) return;
    if (this.chatLocks.get(chatId) === job.id) this.chatLocks.delete(chatId);
  }

  /**
   * Release the chat claim only when BOTH conditions hold: the job's run chain
   * has settled (its flush/bookkeeping finished) and its runtime has stopped
   * (disposing is false). Called from every path that can complete one of the
   * two, so whichever finishes last performs the release — and if disposal
   * never finishes, the claim stays held (fail closed, like the cwd lock).
   */
  maybeReleaseChat(job) {
    if (job?.codexThreadId === undefined) return;
    if (job.runSettled !== true || job.disposing === true) return;
    this.releaseChatFor(job);
    // The chat is free: start its next FIFO entry (a no-op when it is empty).
    this.drainChatQueue(job.codexThreadId);
  }

  /**
   * Decide whether this dispatch creates the chat's session or resumes the
   * stored one, and name the reason. Rotation is deliberately narrow:
   *   1. new_session: true — the caller explicitly asked for a fresh session;
   *   2. the stored session reached codex_session_max_turns (default 48);
   *   3. the previous dispatch ended on an explicit context-limit failure.
   * An ordinary failure keeps the mapping: that task may have had side effects,
   * and re-running it in a new session is not a retry the caller asked for.
   * A cwd change is an ERROR (a session's workspace is fixed at creation); the
   * mapping is left untouched so the caller can retry or pass new_session.
   *
   * @returns {{action: 'create'|'resume', mode: string, sessionId: string, turns: number}}
   */
  planSharedSession(chatId, cwdPath, newSession, maxTurns) {
    const create = (mode) => ({ action: 'create', mode, sessionId: `session-${randomUUID()}`, turns: 0 });
    if (newSession) return create('new_session_requested');
    const stored = readSharedSession(chatId);
    if (stored === undefined) return create('new');
    if (stored.cwd !== undefined && stored.cwd !== cwdPath) {
      const error = new Error(
        `this codex chat is bound to DSH session ${stored.sessionId} in ${stored.cwd}, but this dispatch asks for ${cwdPath}. `
        + 'A shared session keeps the workspace it was created in, so it cannot move. '
        + 'Pass new_session: true to start a new session in the new workspace.',
      );
      error.code = 'E_SHARED_CWD';
      error.sessionId = stored.sessionId;
      error.boundCwd = stored.cwd;
      throw error;
    }
    if (stored.contextLimit) return create('context_limit');
    if (stored.turns >= maxTurns) return create('max_turns');
    return { action: 'resume', mode: 'resume', sessionId: stored.sessionId, turns: stored.turns };
  }

  /**
   * Persist the chat's mapping for the session this job just used. Called only
   * after the transcript was flushed, so the stored id can actually be resumed.
   */
  recordSharedSession(chatId, job, turns, contextLimit = false) {
    writeSharedSession(chatId, { sessionId: job.sessionId, cwd: job.cwd, turns, contextLimit });
    job.sessionTurns = turns;
  }

  /**
   * A managed dispatch's workspace lock dies with its run chain: release it
   * here (idempotent) and let the freed workspace drain the waiting queues.
   * The lock is held past the status flip on purpose — a terminal status is
   * not proof that the runtime stopped writing.
   */
  releaseCwdFor(job) {
    const lock = job?.cwdLock;
    if (lock === undefined) return;
    job.cwdLock = undefined;
    try { lock.release?.(); } catch { /* best effort */ }
    this.drainAllQueues();
  }

  /** Give every chat with a waiting entry a chance to advance its FIFO. */
  drainAllQueues() {
    for (const chatId of [...this.chatQueues.keys()]) this.drainChatQueue(chatId);
  }

  /** One interval for every job in this process; cheap and unref'd. */
  startWatchdog() {
    if (this.watchdog) return;
    this.watchdog = setInterval(() => this.sweepStalled(), 30_000);
    this.watchdog.unref?.();
  }

  sweepStalled() {
    const stall = Number(this.getConfig?.().stall_timeout_seconds) > 0
      ? Number(this.getConfig().stall_timeout_seconds)
      : DEFAULT_STALL_SECONDS;
    const now = Date.now();
    for (const job of this.jobs.values()) {
      const problem = jobProblem(job, now, stall);
      if (!problem) continue;
      job.status = 'failed';
      job.stopReason = problem.kind;
      job.error = problem.reason;
      job.endedAt = new Date().toISOString();
      // Keep the cwd lock until the runtime has actually stopped: a status
      // flip alone is not proof that the old session stopped writing.
      job.disposing = true;
      // Queue the receipt now, before disposal: the task IS over, and the
      // record's `cleaning` flag says the workspace may still be held. A
      // timeout is named as such, because "the worker was killed for running
      // too long" and "the worker failed" are different facts for the user.
      this.recordNotifyOutcome(job, problem.kind === 'timeout' ? 'timeout' : undefined);
      this.publish();
      const handle = job.handle;
      let disposal;
      try { disposal = Promise.resolve(handle?.dispose?.()); }
      catch { disposal = Promise.resolve(); }
      disposal
        .then(() => {
          job.disposing = false;
          // The runtime really stopped: if the run chain had already settled,
          // this is the release point for the chat (see maybeReleaseChat).
          this.maybeReleaseChat(job);
          this.releaseCwdFor(job);
          this.publish();
        })
        .catch(() => { /* keep disposing=true: the runtime may still be alive */ });
      for (const w of job.waiters.splice(0)) w();
    }
    this.pruneSettled(now);
  }

  /**
   * Drop settled jobs after a retention window and cap the terminal backlog.
   * The live board is a UI convenience; durable history is already written by
   * publish(), so losing a terminal job here only changes /jobs lookups.
   */
  pruneSettled(now = Date.now()) {
    const terminal = [];
    for (const [id, job] of this.jobs) {
      if (job.status === 'running' || job.disposing === true || !job.endedAt) continue;
      const ended = Date.parse(job.endedAt);
      if (Number.isFinite(ended)) terminal.push({ id, ended });
    }
    terminal.sort((a, b) => a.ended - b.ended);
    for (const { id, ended } of terminal) {
      if (now - ended > SETTLED_JOB_TTL_MS) {
        this.jobs.delete(id);
        this.recorded?.delete(id);
      }
    }
    let settled = [...this.jobs.entries()]
      .filter(([, job]) => job.status !== 'running' && job.disposing !== true && job.endedAt)
      .sort((a, b) => Date.parse(a[1].endedAt) - Date.parse(b[1].endedAt));
    while (settled.length > MAX_SETTLED_JOBS) {
      const [id] = settled.shift();
      this.jobs.delete(id);
      this.recorded?.delete(id);
    }
  }

  async wait(id, timeoutMs) {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    // 'queued' is NOT terminal: an enqueued dispatch keeps waiting, and its
    // waiters survive the activation because the job object is the same one.
    if (job.status !== 'running' && job.status !== 'queued') return job;
    let timer;
    let resolveWaiter;
    const waiter = new Promise((res) => { resolveWaiter = res; job.waiters.push(res); });
    try {
      await Promise.race([
        waiter,
        timeoutMs > 0
          ? new Promise((res) => { timer = setTimeout(res, timeoutMs); timer.unref?.(); })
          : Promise.resolve(),
      ]);
    } finally {
      // A long-poll that timed out must not leave its timer or its waiter
      // behind: one is an event-loop handle, the other grows the job's waiter
      // list for as long as the job runs (every poll added one before).
      if (timer) clearTimeout(timer);
      const at = job.waiters.indexOf(resolveWaiter);
      if (at !== -1) job.waiters.splice(at, 1);
    }
    return job;
  }

  async cancel(id) {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    // A queued entry never started, so there is no runtime to stop: drop it
    // from the FIFO and settle it. Activation will not pick it up again.
    if (job.status === 'queued') {
      this.dequeue(job);
      job.status = 'cancelled';
      // Tell an in-flight activation to stop before it creates a runtime.
      job.cancelled = true;
      job.stopReason = 'cancelled';
      job.error = 'cancelled by request before it started';
      job.endedAt = new Date().toISOString();
      job.disposing = false;
      job.runSettled = true;
      this.releaseCwdFor(job);
      this.releaseChatFor(job);
      this.publish();
      for (const w of job.waiters.splice(0)) w();
      return job;
    }
    if (job.status === 'running') {
      job.status = 'cancelled';
      job.stopReason = 'cancelled';
      job.error = 'cancelled by request';
      job.endedAt = new Date().toISOString();
      job.disposing = true;
      this.publish();
      const hadHandle = job.handle !== null && job.handle !== undefined;
      let disposed = !hadHandle;
      try {
        disposed = await Promise.race([
          Promise.resolve(job.handle?.dispose()).then(() => true, () => false),
          new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
        ]);
      } catch {}
      // A timed-out/rejected dispose is NOT proof the runtime stopped: keep
      // disposing=true so hubViewTerminal() cannot release the cwd lock, and so
      // the chat claim stays held until that disposal really finishes.
      if (hadHandle && disposed) job.disposing = false;
      this.maybeReleaseChat(job);
      // Only a stopped runtime may hand the workspace to the next writer.
      if (job.disposing !== true) this.releaseCwdFor(job);
      this.publish();
      for (const w of job.waiters.splice(0)) w();
    }
    return job;
  }

  async dispose() {
    this.disposed = true;
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = undefined; }
    if (this.queueTimers) {
      for (const timer of this.queueTimers.values()) clearTimeout(timer);
      this.queueTimers.clear();
    }
    // Queued entries never started: they are settled (not run) so their
    // waiters stop and nothing drains them after the hub is gone.
    for (const [chatId, queue] of [...this.chatQueues.entries()]) {
      for (const job of queue.splice(0)) {
        job.status = 'cancelled';
        job.stopReason = 'cancelled';
        job.error = 'the hub was disposed before this queued dispatch started';
        job.endedAt = new Date().toISOString();
        job.disposing = false;
        job.runSettled = true;
        this.recordNotifyOutcome(job);
        this.releaseCwdFor(job);
        for (const w of job.waiters.splice(0)) w();
      }
      this.chatQueues.delete(chatId);
    }
    this.draining.clear();
    for (const job of this.jobs.values()) {
      if (job.status === 'queued') await this.cancel(job.id);
      if (job.status === 'running') { try { await job.handle?.dispose(); } catch {} }
    }
    // Every runtime above has stopped by now, so no chat session is being
    // driven anymore; the map is per-process state and goes with it.
    this.chatLocks.clear();
  }
}

// ---------- loopback route helpers (pattern from dsh-noema) ----------

export function isIpv4Loopback(a) { return /^127(\.\d{1,3}){3}$/.test(a); }
export function isLoopbackAddress(address) {
  if (!address) return false;
  const n = address.toLowerCase().split('%', 1)[0];
  if (n === '::1' || isIpv4Loopback(n)) return true;
  if (!n.startsWith('::ffff:')) return false;
  return isIpv4Loopback(n.slice(7));
}
/**
 * Host header without its port. IPv6 literals keep their brackets: splitting
 * "[::1]:59306" on every colon yields "[" and would reject every request the
 * browser makes to an IPv6 loopback origin.
 */
export function hostHeaderName(value) {
  const host = String(value ?? '').trim().toLowerCase();
  if (host.startsWith('[')) {
    const close = host.indexOf(']');
    return close === -1 ? host : host.slice(0, close + 1);
  }
  const colon = host.indexOf(':');
  return colon === -1 ? host : host.slice(0, colon);
}
export function isLoopbackRequest(req) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
  const host = hostHeaderName(req.headers?.host);
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || isIpv4Loopback(host);
}

// A browser request aimed at this loopback listener: it carries the DSH
// browser cookie, an Origin/Referer, or Fetch-Site metadata. `sec-fetch-mode`
// is deliberately not listed: Node's own fetch (the bundled MCP client) sends
// `sec-fetch-mode: cors`, while a browser also sends `sec-fetch-site`.
const BROWSER_MARKER_HEADERS = ['origin', 'referer', 'cookie', 'sec-fetch-site', 'sec-fetch-dest'];

function hasBrowserMarkers(req) {
  const headers = req?.headers ?? {};
  return BROWSER_MARKER_HEADERS.some((name) => headers[name] !== undefined);
}

/**
 * DSH's `connection` service is the authority on browser trust. Its
 * `requestRejection()` applies the Host/Origin fence (defeating DNS rebinding
 * and cross-site calls) and requires an authenticated live Peer. These routes
 * used to check only `isLoopbackRequest`, which accepts a request from any Web
 * page open in the user's browser — a page can reach 127.0.0.1 even though it
 * cannot read the response, and state-changing POSTs would still run.
 *
 * The bundled MCP server is a local non-browser client: it has no browser
 * cookie, so `requestRejection()` returns 401 for it. A 401 on a plain
 * loopback request with no browser markers is therefore allowed through; the
 * MCP process can already do anything the signed-in user can do locally.
 * Anything carrying browser markers, or coming from a non-loopback peer, is
 * subject to the rejection unchanged.
 *
 * @returns undefined when the request may proceed, otherwise 401 or 403.
 */
let hubToken = '';
export function setHubToken(token) { hubToken = String(token ?? ''); }

export function requestRejectionFor(ctx, req) {
  let connection;
  try {
    connection = ctx?.get?.('connection') ?? ctx?.connection;
  } catch {
    connection = undefined;
  }
  if (connection === undefined || typeof connection?.requestRejection !== 'function') {
    // Older DSH without the connection service: keep the previous loopback gate.
    return isLoopbackRequest(req) ? undefined : 403;
  }
  let rejection;
  try {
    rejection = connection.requestRejection(req);
  } catch {
    rejection = 403;
  }
  if (rejection === undefined) return undefined;
  if (rejection === 401 && isLoopbackRequest(req) && !hasBrowserMarkers(req)) {
    // With a token configured (normal runtime), require the MCP child to
    // prove it read our 0600 token. Empty token keeps old/test callers usable.
    if (!hubToken || String(req?.headers?.['x-dsh-adapter-token'] ?? '') === hubToken) return undefined;
  }
  return rejection;
}
function sendJson(res, status, value, headers = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
    ...headers,
  });
  res.end(body);
}
/**
 * The panel is the authority on the active locale (DSH's setting may be unset,
 * leaving it to the browser), so it tags requests with ?lang= / body.lang and
 * the hub adopts it. Conversation-side paths with no request behind them —
 * pasted-image transcription — then follow the same language.
 */
function adoptLang(value) {
  if (value === 'zh' || value === 'en') setLang(value);
}

/**
 * `?wait` as a non-negative integer second count. Absent/empty means 0;
 * anything non-numeric, fractional or negative is null (HTTP 400) — a
 * garbage wait must be an error, never a silent no-wait (PATTERN-AUDIT D2:
 * `?wait=abc` used to return immediately with 200 OK because
 * Math.min(NaN, 600) is NaN and the wait promise resolved instantly).
 */
export function parseWaitSeconds(value) {
  if (value === undefined || value === null || value === '') return 0;
  if (!/^\d+$/.test(String(value))) return null;
  const n = Number(value);
  if (!Number.isSafeInteger(n)) return null;
  return n;
}

async function readBody(req, limit = 64 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.length;
    if (bytes > limit) {
      const error = new Error('payload too large');
      error.code = 'E_TOO_LARGE';
      throw error;
    }
    chunks.push(buf);
  }
  // Decode once: concatenating Buffer.toString() per chunk splits multi-byte
  // UTF-8 characters and silently replaces them with U+FFFD.
  const body = Buffer.concat(chunks).toString('utf8');
  return body.trim() === '' ? {} : JSON.parse(body);
}

// ---------- plugin entry ----------

export async function apply(ctx) {
  seedLangFromHost(ctx);
  const { ensureHubToken } = await import('../hub-token.mjs');
  setHubToken(ensureHubToken());
  // Sandboxed commands need a temp root this user can grant on; fix that
  // before any worker session exists (see sandbox-temp.mjs).
  const sandboxTemp = prepareSandboxTemp();
  ctx.logger?.info?.(`dsh-adapter: sandbox temp ${sandboxTemp.root}${sandboxTemp.switched ? ' (switched: ' + sandboxTemp.reason + ')' : ''}`);
  const hub = new WorkerRegistry(ctx);
  // Providers DSH already has configured are offered to the multimodal bridge
  // as ready-made entries, so a vision model needs no manual base URL or key.
  let autoProviders = [];
  const mergeAutoProviders = (cfg) => {
    const user = Array.isArray(cfg.custom_providers) ? cfg.custom_providers : [];
    const extra = autoProviders.filter((a) => !user.some((u) => u.id === a.id));
    return extra.length === 0 ? cfg : { ...cfg, custom_providers: [...user, ...extra] };
  };
  const refreshAutoProviders = async () => {
    try {
      const cfg = readGlobalConfig();
      const list = [];
      for (const p of ctx.llm.listProviders()) {
        const endpoint = resolveProviderEndpoint(p.id, (cfg.upstream_caps ?? {})[p.id]);
        if (!endpoint?.baseUrl) continue;
        const models = [];
        try {
          for (const m of await ctx.llm.listModels(p.id)) {
            try {
              const info = await ctx.llm.resolveModelInfo(p.id, m.id);
              if ((info.inputModalities ?? []).includes('image')) models.push(m.id);
            } catch { /* model without metadata */ }
          }
        } catch { /* adapter without a catalog */ }
        if (models.length === 0) continue;
        list.push({
          id: 'dsh-' + p.id,
          name: (p.name ?? p.id) + ' (DSH)',
          type: 'api',
          base_url: endpoint.baseUrl,
          ...(endpoint.apiKeyEnv === undefined ? {} : { api_key_env: endpoint.apiKeyEnv }),
          models,
          auto: true,
        });
      }
      autoProviders = list;
    } catch { /* multimodal stays manual */ }
  };
  try {
    const { readGlobalConfig } = await import('../install/install.mjs');
    hub.getConfig = () => mergeAutoProviders(readGlobalConfig());
    try { backfillHistory(); } catch { /* best effort */ }
    hub.refreshAutoProviders = refreshAutoProviders;
    void refreshAutoProviders();
  } catch {}
  const disposers = [];

  // Restart recovery runs BEFORE any new dispatch can appear: a route that has
  // no terminal record and no live job in this fresh process belongs to a task
  // that died with the previous hub process. It is confirmed lost (never
  // re-run) and its chat gets a receipt saying so.
  try {
    const lost = confirmLostRoutes({ liveJobIds: new Set(hub.jobs.keys()) });
    if (lost.length > 0) {
      ctx.logger?.warn?.(`dsh-adapter: confirmed ${lost.length} task(s) lost across a hub restart: ${lost.join(', ')}`);
    }
  } catch (err) {
    ctx.logger?.warn?.(`dsh-adapter: task-end notification recovery failed: ${err?.message ?? err}`);
  }
  // Retention and pruning are housekeeping, not delivery: a receipt nobody
  // acknowledged within 7 days is expired (and kept, with its failure log, so
  // the loss stays visible) instead of being dropped on the floor.
  const notifySweep = setInterval(() => {
    try {
      expireNotifications();
      pruneExpired();
    } catch (err) {
      ctx.logger?.warn?.(`dsh-adapter: task-end notification sweep failed: ${err?.message ?? err}`);
    }
  }, 60 * 60 * 1000);
  notifySweep.unref?.();
  disposers.push(() => clearInterval(notifySweep));

  // Multimodal bridge: register describe_image / generate_image for the DS
  // model. Config is read per call so settings-page edits apply live.
  try {
    const { createMultimodalTools } = await import('../multimodal.mjs');
    const { readGlobalConfig } = await import('../install/install.mjs');
    for (const tool of createMultimodalTools(() => hub.getConfig())) {
      disposers.push(ctx.effect(() => ctx.tools.register(tool), `dsh-adapter: ${tool.name} tool`));
    }
  } catch (err) {
    ctx.logger?.warn?.(`dsh-adapter: multimodal tools unavailable: ${err?.message ?? err}`);
  }

  // Vision route: image paste on the text-only DS models (admission adapter +
  // pre-step transcription).
  try {
    const { installVisionRoute } = await import('../vision-route.mjs');
    const { readGlobalConfig } = await import('../install/install.mjs');
    disposers.push(installVisionRoute(ctx, () => hub.getConfig()));
  } catch (err) {
    ctx.logger?.warn?.(`dsh-adapter: vision route unavailable: ${err?.message ?? err}`);
  }

  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.webServer;
    const disposers = [];

    // The desktop host binds an OS-assigned port on every launch, so a fixed
    // hub_url goes stale after each restart and the host-side MCP shim falls
    // back to standalone mode. Publish this instance's origin into the shared
    // config instead; a hub_url that names another machine is left untouched.
    const originOf = () => {
      try {
        const value = webServer.getOrigin?.();
        if (typeof value === 'string' && value) return value;
      } catch { /* listener not bound yet */ }
      try {
        const port = webServer.port;
        if (Number.isInteger(port) && port > 0) return 'http://127.0.0.1:' + port;
      } catch { /* port accessor unavailable */ }
      return undefined;
    };
    const syncHubUrl = (attempt = 0) => {
      const origin = originOf();
      if (!origin) {
        // The listener can bind well after plugins apply; keep trying quietly.
        if (attempt < 15) { setTimeout(() => syncHubUrl(attempt + 1), 2000).unref?.(); return; }
        ctx.logger?.warn?.('dsh-adapter: hub_url sync gave up waiting for the listener');
        return;
      }
      try {
        const current = readGlobalConfig();
        const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(current.hub_url ?? '');
        if ((!current.hub_url || isLocal) && current.hub_url !== origin) {
          writeGlobalConfig({ hub_url: origin });
          ctx.logger?.info?.('dsh-adapter: hub_url synced to ' + origin);
        }
      } catch (err) {
        ctx.logger?.warn?.('dsh-adapter: hub_url sync skipped: ' + (err?.message ?? err));
      }
    };
    syncHubUrl();

    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/worker-probe`,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' }, { allow: 'POST' });
        if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return sendJson(res, 415, { ok: false, error: 'application/json required' });
        try {
          const body = await readBody(req);
          if (typeof body.provider !== 'string' || body.provider.trim() === '' || typeof body.model !== 'string' || body.model.trim() === '') return sendJson(res, 400, { ok: false, error: 'provider and model required' });
          const result = await probeProvider(ctx.llm, { provider: body.provider.trim(), model: body.model.trim() });
          return sendJson(res, 200, { ok: true, result });
        } catch { return sendJson(res, 400, { ok: false, error: 'invalid probe request' }); }
      },
    }));

    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/ping`,
      handler: (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        return sendJson(res, 200, {
          ok: true,
          service: 'dsh-adapter-hub',
          shared_queue: true,
          // Advertised so the adapter can refuse an explicit notify dispatch
          // BEFORE creating a task on a hub too old to queue its receipt.
          notify_queue: true,
        });
      },
    }));

    // WPC14: liveness probe for a ghost job's recorded pid. The panel probes
    // orphaned tombstones that carry a pid so it can offer the "process still
    // alive" badge and a kill button; same process.kill(pid, 0) probe the
    // status shard uses for writer liveness (status-shard.mjs writerProcessAlive).
    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/proc-alive`,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' }, { allow: 'GET' });
        try {
          const url = new URL(req.url, 'http://localhost');
          const pid = parsePid(url.searchParams.get('pid'));
          if (pid === null) return sendJson(res, 400, { ok: false, error: 'pid must be a positive integer' });
          return sendJson(res, 200, { ok: true, alive: procAlive(pid) });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    // WPC14: verified kill of a ghost job's recorded pid. The pid may have
    // been recycled since the job died, so the command line is read (ps) and
    // must match a process shape this plugin spawns (DSH runtime / agy /
    // grok) before anything is signalled; then SIGTERM (whole group when a
    // pgid is given) and SIGKILL after a ~3s grace. Refusals are readable,
    // in the origin-guard style.
    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/proc-kill`,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' }, { allow: 'POST' });
        try {
          const body = await readBody(req);
          adoptLang(body?.lang);
          const pid = parsePid(body?.pid);
          if (pid === null) return sendJson(res, 400, { ok: false, error: 'pid must be a positive integer' });
          const jobId = typeof body?.job_id === 'string' ? body.job_id : '';
          if (!jobId) return sendJson(res, 400, { ok: false, error: 'job_id is required for a verified kill' });
          let pgid = null;
          if (body.pgid !== undefined && body.pgid !== null) {
            pgid = parsePid(body.pgid);
            if (pgid === null) return sendJson(res, 400, { ok: false, error: 'pgid must be a positive integer' });
          }
          const known = hub.jobs.get(jobId) ?? readMergedStatus({ excludeWriter: hub.shard.writer }).find((j) => j.id === jobId);
          if (!known) return sendJson(res, 404, { ok: false, error: 'no such job' });
          if (known.status === 'running' || known.status === 'needs_input') return sendJson(res, 409, { ok: false, error: 'refusing to kill a running job through the orphan endpoint' });
          if (known.pid !== undefined && known.pid !== null && known.pid !== pid) {
            return sendJson(res, 409, { ok: false, error: 'pid does not match the recorded job pid' });
          }
          const result = await killWorkerProcess({ pid, pgid });
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          if (err instanceof ProcKillRefused) {
            return sendJson(res, 403, { ok: false, error: err.message, code: err.code, pid: err.pid ?? null });
          }
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    disposers.push(webServer.register({
      kind: 'prefix', path: `${ROUTE_BASE}/jobs`,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        try {
          const url = new URL(req.url, 'http://localhost');
          const suffix = url.pathname.slice(`${ROUTE_BASE}/jobs`.length);
          // The slots API matches this route by prefix; without a boundary,
          // /jobsAnything would be treated as job id "Anything".
          if (suffix !== '' && !suffix.startsWith('/')) return sendJson(res, 404, { ok: false, error: 'not found' });
          const parts = suffix.split('/').filter(Boolean);
          if (req.method === 'GET' && parts.length === 0) {
            // Machine-wide view: this hub's live jobs plus fresh shards from
            // other writers (standalone MCP sessions, other hub instances).
            const own = [...hub.jobs.values()].map((j) => ({ ...hub.view(j), origin: hub.shard.writer }));
            const foreign = readMergedStatus({ excludeWriter: hub.shard.writer });
            return sendJson(res, 200, { ok: true, jobs: [...own, ...foreign] });
          }
          if (req.method === 'GET' && parts.length === 1) {
            const wait = parseWaitSeconds(url.searchParams.get('wait'));
            if (wait === null) return sendJson(res, 400, { ok: false, error: 'wait must be a non-negative integer number of seconds' });
            const job = await hub.wait(parts[0], Math.min(wait, 600) * 1000);
            if (!job) {
              // A job listed from another writer's shard has no local handle
              // to wait on, but its current snapshot is still readable.
              const foreign = readMergedStatus({ excludeWriter: hub.shard.writer }).find((j) => j.id === parts[0]);
              if (foreign) return sendJson(res, 200, { ok: true, job: foreign, foreign: true });
              return sendJson(res, 404, { ok: false, error: 'no such job' });
            }
            return sendJson(res, 200, { ok: true, job: hub.view(job, true) });
          }
          if (req.method === 'POST' && parts.length === 0) {
            const payload = await readBody(req);
            // queue_shared: FIFO behind this codex chat's previous dispatch
            // instead of refusing the dispatch. Without the flag (and without
            // a chat id) the old behaviour is untouched.
            // Pass the top-level id so a LEGACY adapter (which sends only
            // `codex_thread_id`) still dispatches. Validation happens inside, and
            // it is the same resolver the direct and queued paths use.
            const notifySpec = normalizeNotifySpec(payload?.notify, {
              topLevelChatId: payload?.codex_thread_id,
            });
            if (payload?.queue_shared === true && typeof payload?.codex_thread_id === 'string' && payload.codex_thread_id.trim() !== '') {
              let job;
              try {
                // Forward the RESOLVED notify spec so the queued path cannot
                // re-resolve it to something else.
                job = hub.enqueueShared({
                  ...payload,
                  ...(notifySpec === undefined ? {} : {
                    notify: { ...payload.notify, codex_thread_id: notifySpec.codexThreadId },
                  }),
                });
              } catch (err) {
                if (err?.code === 'E_NOTIFY_CONFLICT') {
                  return sendJson(res, 409, { ok: false, error: err.message, code: 'E_NOTIFY_CONFLICT' });
                }
                if (notifySpec !== undefined) {
                  hub.reportNotifyStartFailure(notifySpec.dispatchId, err, { cwd: payload?.cwd });
                }
                throw err;
              }
              return sendJson(res, 200, { ok: true, job: hub.view(job), queued: true });
            }
            let job;
            try {
              job = await hub.spawn(payload);
            } catch (err) {
              // The route was persisted at the top of spawn(), so a refusal
              // here (workspace lock, preflight) is reported as a failed start
              // rather than leaving the chat waiting forever.
              //
              // EXCEPT for a route CONFLICT: nothing of ours was reserved, so no
              // receipt may be produced and the existing route must stay intact.
              if (err?.code === 'E_NOTIFY_CONFLICT') {
                return sendJson(res, 409, { ok: false, error: err.message, code: 'E_NOTIFY_CONFLICT' });
              }
              if (notifySpec !== undefined) {
                hub.reportNotifyStartFailure(notifySpec.dispatchId, err, { cwd: payload?.cwd });
              }
              throw err;
            }
            // A dispatch that settled DURING spawn (e.g. the agent preset could
            // not be resolved) is returned as that failed task, including the
            // reason, rather than as a bare 400 with a ghost behind it.
            const terminal = HISTORY_TERMINAL.has(job.status);
            return sendJson(res, 200, { ok: true, job: hub.view(job, terminal) });
          }
          if (req.method === 'GET' && parts.length === 2 && parts[1] === 'events') {
            const after = Math.max(0, Number(url.searchParams.get('after')) || 0);
            const wait = parseWaitSeconds(url.searchParams.get('wait'));
            // A garbage `wait` must be an error, never a silent no-wait: the
            // sibling /jobs/:id route already rejects it, and `?? 0` here made
            // `?wait=abc` look like a successful immediate poll.
            if (wait === null) return sendJson(res, 400, { ok: false, error: 'wait must be a non-negative integer number of seconds' });
            const deadline = Date.now() + Math.min(wait, 300) * 1000;
            for (;;) {
              const live = hub.jobs.get(parts[0]);
              if (!live) {
                const foreign = readMergedStatus({ excludeWriter: hub.shard.writer }).some((j) => j.id === parts[0]);
                return sendJson(res, foreign ? 409 : 404, {
                  ok: false,
                  error: foreign ? 'this job belongs to another writer; live events are only available from its writer' : 'no such job',
                  ...(foreign ? { foreign: true } : {}),
                });
              }
              const events = (live.events ?? []).filter((e) => e.seq > after);
              // 'queued' keeps the poll waiting too: the entry can still start
              // and produce events, so an early return would read as terminal.
              if (events.length > 0 || (live.status !== 'running' && live.status !== 'queued') || Date.now() >= deadline) {
                return sendJson(res, 200, {
                  ok: true,
                  status: live.status,
                  events,
                  cursor: live.eventSeq ?? after,
                  staleSeconds: quietSeconds(live),
                  currentTool: live.currentTool ?? null,
                });
              }
              await new Promise((resolve) => setTimeout(resolve, 500));
            }
          }
          if (req.method === 'POST' && parts.length === 2 && parts[1] === 'cancel') {
            const job = await hub.cancel(parts[0]);
            if (!job) {
              const foreign = readMergedStatus({ excludeWriter: hub.shard.writer }).some((j) => j.id === parts[0]);
              if (foreign) return sendJson(res, 409, { ok: false, error: 'this job belongs to another writer; cancel it from that writer', foreign: true });
              return sendJson(res, 404, { ok: false, error: 'no such job' });
            }
            return sendJson(res, 200, { ok: true, job: hub.view(job, true) });
          }
          return sendJson(res, 404, { ok: false, error: 'unknown jobs endpoint' });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    // Task-end notification queue: claim / renew / ack / fail, plus the
    // receiver registration an operator drives. Every route requires BOTH the
    // hub token (this installation) and, where it acts as a receiver, that
    // receiver's own token — two receivers on one hub must not see each other's
    // mail, and loopback alone is not user-scoped on a shared machine.
    const receiverAuth = async (req, res, receiverId) => {
      const rejection = requestRejectionFor(ctx, req);
      if (rejection !== undefined) {
        sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        return false;
      }
      const token = typeof req.headers['x-dsh-notify-token'] === 'string' ? req.headers['x-dsh-notify-token'] : '';
      const { verifyReceiverToken } = await import('../notify/queue.mjs');
      if (typeof receiverId !== 'string' || receiverId === '' || !verifyReceiverToken(receiverId, token)) {
        // 403, not 401: the hub token was fine, this receiver's credential was
        // not. The receiver id is never echoed back in the error.
        sendJson(res, 403, { ok: false, error: 'receiver authentication failed' });
        return false;
      }
      return true;
    };

    disposers.push(webServer.register({
      kind: 'prefix', path: `${ROUTE_BASE}/notify`,
      handler: async (req, res) => {
        try {
          const url = new URL(req.url, 'http://localhost');
          const suffix = url.pathname.slice(`${ROUTE_BASE}/notify`.length);
          if (suffix !== '' && !suffix.startsWith('/')) return sendJson(res, 404, { ok: false, error: 'not found' });
          const parts = suffix.split('/').filter(Boolean);
          // POST /notify/receivers — register or rotate one receiver (hub token
          // only: this is an administrative action of the host installation).
          if (req.method === 'POST' && parts.length === 1 && parts[0] === 'receivers') {
            const rejection = requestRejectionFor(ctx, req);
            if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
            const body = await readBody(req);
            const { registerReceiver } = await import('../notify/queue.mjs');
            const result = registerReceiver({
              id: body?.id, label: body?.label, token: body?.token, host: body?.host,
            });
            return sendJson(res, 200, { ok: true, receiver: result.receiver, token: result.token });
          }
          if (req.method === 'GET' && parts.length === 1 && parts[0] === 'receivers') {
            const rejection = requestRejectionFor(ctx, req);
            if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
            return sendJson(res, 200, { ok: true, receivers: listReceivers() });
          }
          // GET /notify/stats — queue depth, oldest pending, failure counts.
          if (req.method === 'GET' && parts.length === 1 && parts[0] === 'stats') {
            const rejection = requestRejectionFor(ctx, req);
            if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
            return sendJson(res, 200, { ok: true, stats: notificationStats() });
          }
          // GET /notify/records/:jobId — one record, for the panel and doctor.
          if (req.method === 'GET' && parts.length === 2 && parts[0] === 'records') {
            const rejection = requestRejectionFor(ctx, req);
            if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
            const { readRecord } = await import('../notify/queue.mjs');
            const record = readRecord(parts[1]);
            if (!record) return sendJson(res, 404, { ok: false, error: 'no such notification' });
            return sendJson(res, 200, { ok: true, record });
          }
          // POST /notify/claim {receiver_id, owner, limit, lease_seconds}
          if (req.method === 'POST' && parts.length === 1 && parts[0] === 'claim') {
            const body = await readBody(req);
            if (!(await receiverAuth(req, res, body?.receiver_id))) return undefined;
            const claimed = claimNotifications(body.receiver_id, {
              owner: body?.owner,
              limit: body?.limit,
              leaseMs: Number(body?.lease_seconds) > 0 ? Number(body.lease_seconds) * 1000 : undefined,
            });
            return sendJson(res, 200, {
              ok: true,
              // The receipt text is rendered here so both the daemon and any
              // other receiver deliver byte-identical text.
              // `unverified` tells the receiver this record's previous submit
              // may already be in the chat: it must verify before writing.
              notifications: claimed.map((record) => ({
                record,
                text: receiptText(record),
                unverified: isUnverified(record) ? record.submittedUnverified : null,
              })),
            });
          }
          // POST /notify/renew {receiver_id, owner, job_ids:[]}
          //
          // A heartbeat is a QUESTION ("do I still hold these?"), not a no-op:
          // the response lists what was renewed and, separately, what was lost.
          // A job whose lease lapsed (or passed to another attempt) cannot be
          // revived, and the caller must stop working on it.
          if (req.method === 'POST' && parts.length === 1 && parts[0] === 'renew') {
            const body = await readBody(req);
            if (!(await receiverAuth(req, res, body?.receiver_id))) return undefined;
            const requested = Array.isArray(body?.job_ids) ? body.job_ids : [];
            try {
              const renewed = renewNotifications(body.receiver_id, requested, {
                owner: body?.owner,
                leaseMs: Number(body?.lease_seconds) > 0 ? Number(body.lease_seconds) * 1000 : undefined,
              });
              const lost = renewLost(body.receiver_id, requested, { owner: body?.owner });
              return sendJson(res, 200, { ok: true, renewed, lost });
            } catch (err) {
              return sendJson(res, 400, { ok: false, error: err?.message ?? String(err) });
            }
          }
          // POST /notify/ack {receiver_id, owner, job_id, receipt}
          if (req.method === 'POST' && parts.length === 1 && parts[0] === 'ack') {
            const body = await readBody(req);
            if (!(await receiverAuth(req, res, body?.receiver_id))) return undefined;
            try {
              const record = ackNotification(body.receiver_id, body?.job_id, {
                owner: body?.owner,
                receipt: body?.receipt,
              });
              return sendJson(res, 200, { ok: true, record });
            } catch (err) {
              if (err?.code === 'ENOENT') return sendJson(res, 404, { ok: false, error: 'no such notification' });
              // 409 = "you are not (or no longer) the lease holder". A duplicate
              // ACK for an already-delivered receipt never reaches here: the
              // queue returns the record first, so it stays an idempotent 200.
              if (err?.code === 'ESTALE' || err?.code === 'ELEASED') {
                return sendJson(res, 409, { ok: false, error: err.message, code: 'estale' });
              }
              return sendJson(res, 400, { ok: false, error: err?.message ?? String(err) });
            }
          }
          // POST /notify/fail {receiver_id, owner, job_id, error}
          //
          // Fenced like ack: a late failure report from a superseded attempt
          // must NOT release the lease a NEW attempt is holding, or two
          // receivers would work the same receipt at once.
          if (req.method === 'POST' && parts.length === 1 && parts[0] === 'fail') {
            const body = await readBody(req);
            if (!(await receiverAuth(req, res, body?.receiver_id))) return undefined;
            try {
              const record = failNotification(body.receiver_id, body?.job_id, body?.error, {
                owner: body?.owner,
                ...(Number(body?.retry_after_seconds) >= 0
                  ? { retryDelayMs: Number(body.retry_after_seconds) * 1000 }
                  : {}),
              });
              if (!record) return sendJson(res, 404, { ok: false, error: 'no such notification for this receiver' });
              return sendJson(res, 200, { ok: true, record });
            } catch (err) {
              if (err?.code === 'ESTALE' || err?.code === 'ELEASED') {
                return sendJson(res, 409, { ok: false, error: err.message, code: 'estale' });
              }
              return sendJson(res, 400, { ok: false, error: err?.message ?? String(err) });
            }
          }
          // POST /notify/clear-unverified {receiver_id, owner, job_id}
          //
          // Releases the doubt ONLY when the app-server provably rejected the
          // request (no turn was ever accepted). Lease-fenced: a stale holder
          // must not be able to invite a resubmit.
          if (req.method === 'POST' && parts.length === 1 && parts[0] === 'clear-unverified') {
            const body = await readBody(req);
            if (!(await receiverAuth(req, res, body?.receiver_id))) return undefined;
            try {
              const record = clearUnverified(body.receiver_id, body?.job_id, { owner: body?.owner });
              if (!record) return sendJson(res, 404, { ok: false, error: 'no such notification for this receiver' });
              return sendJson(res, 200, { ok: true, record });
            } catch (err) {
              if (err?.code === 'ESTALE' || err?.code === 'ELEASED') {
                return sendJson(res, 409, { ok: false, error: err.message, code: 'estale' });
              }
              return sendJson(res, 400, { ok: false, error: err?.message ?? String(err) });
            }
          }
          // POST /notify/unverified {receiver_id, owner, job_id, detail}
          // Records durably that a turn MAY have been submitted. Only the
          // current lease holder may say so, and only an ACK clears it.
          if (req.method === 'POST' && parts.length === 1 && parts[0] === 'unverified') {
            const body = await readBody(req);
            if (!(await receiverAuth(req, res, body?.receiver_id))) return undefined;
            try {
              const record = markUnverified(body.receiver_id, body?.job_id, body?.detail, { owner: body?.owner });
              if (!record) return sendJson(res, 404, { ok: false, error: 'no such notification for this receiver' });
              // `server_now_ms` is sampled on THIS hub's clock AFTER the marker is
              // persisted, so the receiver can derive "how much lease is left"
              // without ever comparing its own wall clock with the hub's. The
              // read-back is deliberate: the timestamp must describe the state
              // that actually reached disk, not the state before the write.
              const persisted = readRecord(body?.job_id) ?? record;
              return sendJson(res, 200, {
                ok: true,
                record: persisted,
                server_now_ms: Date.now(),
              });
            } catch (err) {
              if (err?.code === 'ESTALE' || err?.code === 'ELEASED') {
                return sendJson(res, 409, { ok: false, error: err.message, code: 'estale' });
              }
              return sendJson(res, 400, { ok: false, error: err?.message ?? String(err) });
            }
          }
          return sendJson(res, 404, { ok: false, error: 'unknown notify endpoint' });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/config`,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        try {
          const { readGlobalConfig, writeGlobalConfig } = await import(`../install/install.mjs?t=${Date.now()}`);
          if (req.method === 'GET') {
            adoptLang(new URL(req.url, 'http://localhost').searchParams.get('lang'));
            await hub.refreshAutoProviders?.();
            return sendJson(res, 200, { ok: true, config: hub.getConfig() });
          }
          if (req.method === 'POST') {
            writeGlobalConfig(await readBody(req));
            return sendJson(res, 200, { ok: true, config: hub.getConfig() });
          }
          return sendJson(res, 405, { ok: false, error: 'GET or POST' }, { allow: 'GET, POST' });
        } catch (err) {
          return sendJson(res, err?.status === 400 ? 400 : 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/presets`,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        try {
          const presets = ctx.get('agentPresets');
          if (presets === undefined) return sendJson(res, 200, { ok: true, presets: [] });
          const list = await presets.list();
          return sendJson(res, 200, {
            ok: true,
            defaultId: presets.defaultId,
            presets: list.map((p) => ({ id: p.id, name: p.name ?? p.id, trust: p.trust })),
          });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    // The MCP server runs as its own process and cannot reach ctx.llm, so the
    // routes the HOST has configured are published here. This is the whole
    // point of issue #10: a local model is configured once in DSH, and the
    // worker config names it instead of redefining it.
    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/providers`,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        try {
          const { readGlobalConfig } = await import('../install/install.mjs');
          await hub.refreshAutoProviders?.();
          const providers = [];
          for (const p of ctx.llm.listProviders()) {
            let models = [];
            const modelInfo = {};
            try { models = (await ctx.llm.listModels(p.id)).map((m) => m.id); } catch { /* adapter without a catalog */ }
            for (const id of models) {
              try {
                const info = await ctx.llm.resolveModelInfo(p.id, id);
                modelInfo[id] = {
                  efforts: (info?.reasoning?.efforts ?? []).map((e) => e.id),
                  ...(info?.reasoning?.defaultEffort === undefined ? {} : { defaultEffort: info.reasoning.defaultEffort }),
                };
              } catch { /* metadata optional */ }
            }
            providers.push({ id: p.id, name: p.name ?? p.id, models, model_info: modelInfo });
          }
          return sendJson(res, 200, {
            ok: true,
            providers,
            bindings: describeBindings(readGlobalConfig()),
          });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/model-caps`,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        try {
          const cfg = readGlobalConfig();
          if (req.method === 'POST') {
            const body = await readBody(req);
            const provider = typeof body?.provider === 'string' ? body.provider.trim() : '';
            if (!provider) return sendJson(res, 400, { ok: false, error: 'provider required' });
            const endpoint = resolveProviderEndpoint(provider, (cfg.upstream_caps ?? {})[provider]);
            const entry = await fetchUpstreamCaps(provider, endpoint, { ttlSeconds: cfg.caps_ttl_seconds });
            const cache = writeCapsCache(provider, entry);
            return sendJson(res, 200, { ok: true, entry, cached: cache.providers[provider] });
          }
          const endpoints = {};
          for (const p of ctx.llm.listProviders()) {
            const endpoint = resolveProviderEndpoint(p.id, (cfg.upstream_caps ?? {})[p.id]);
            endpoints[p.id] = endpoint ? { baseUrl: endpoint.baseUrl, apiKeyEnv: endpoint.apiKeyEnv, source: endpoint.source } : null;
          }
          return sendJson(res, 200, { ok: true, cache: readCapsCache(), endpoints });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/vision-models`,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        try {
          const url = new URL(req.url, 'http://localhost');
          const provider = url.searchParams.get('provider');
          const force = url.searchParams.get('refresh') === '1';
          const lang = url.searchParams.get('lang');
          adoptLang(lang);
          const { listVisionModels } = await import('../multimodal.mjs');
          const { readGlobalConfig } = await import('../install/install.mjs');
          return sendJson(res, 200, { ok: true, models: await listVisionModels(provider, force, () => readGlobalConfig(), lang) });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/provider-test`,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
        try {
          // The entry comes from the panel form so unsaved edits can be probed.
          const entry = await readBody(req);
          adoptLang(entry?.lang);
          const { testProvider } = await import('../multimodal.mjs');
          const result = await testProvider(entry, entry?.lang);
          return sendJson(res, 200, { ok: true, result });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/install/status`,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        try {
          const { installStatus } = await import(`../install/install.mjs?t=${Date.now()}`);
          return sendJson(res, 200, { ok: true, status: installStatus() });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/install`,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' }, { allow: 'POST' });
        try {
          const { target, statusline } = await readBody(req);
          // Cache-busted import: the installer must always run the code
          // currently on disk, not whatever this process first loaded —
          // a stale cached copy once re-broke user settings after a fix.
          const {
            installClaudeCode, installCodex, installHudSegment, uninstallClaudeCode, uninstallCodex,
            installAgy, installGrok, uninstallAgy, uninstallGrok,
          } = await import(`../install/install.mjs?t=${Date.now()}`);
          if (target === 'claude') {
            const base = await installClaudeCode({ statusline: !!statusline });
            const hud = installHudSegment({});
            return sendJson(res, 200, {
              ok: base.ok,
              actions: [...base.actions, ...hud.actions.map((a) => `hud: ${a}`)],
            });
          }
          if (target === 'codex') return sendJson(res, 200, installCodex({ globalMcp: hub.getConfig().codex_global_mcp !== false }));
          if (target === 'agy') return sendJson(res, 200, installAgy({}));
          if (target === 'grok') return sendJson(res, 200, installGrok({}));
          if (target === 'claude-uninstall') return sendJson(res, 200, await uninstallClaudeCode({}));
          if (target === 'codex-uninstall') return sendJson(res, 200, uninstallCodex({}));
          if (target === 'agy-uninstall') return sendJson(res, 200, uninstallAgy({}));
          if (target === 'grok-uninstall') return sendJson(res, 200, uninstallGrok({}));
          return sendJson(res, 400, { ok: false, error: 'target must be claude | codex | agy | grok | claude-uninstall | codex-uninstall | agy-uninstall | grok-uninstall' });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));


    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/history`,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' });
        try {
          const url = new URL(req.url, 'http://localhost');
          const filter = {
            tier: url.searchParams.get('tier') || undefined,
            status: url.searchParams.get('status') || undefined,
            source: url.searchParams.get('source') || undefined,
          };
          const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
          const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
          const { records, total } = readHistory({ ...filter, limit, offset });
          return sendJson(res, 200, { ok: true, records, total, stats: historyStats(filter) });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));


    disposers.push(webServer.register({
      kind: 'exact', path: `${ROUTE_BASE}/doctor`,
      handler: async (req, res) => {
        const rejection = requestRejectionFor(ctx, req);
        if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: rejection === 401 ? 'authentication required' : 'forbidden' });
        try {
          const cfg = hub.getConfig();
          return sendJson(res, 200, {
            ok: true,
            hub_url: cfg.hub_url,
            mode: cfg.mode,
            temp: prepareSandboxTemp(),
            hub_reachable: true,
          });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }));

    return () => { for (const d of disposers.reverse()) d(); };
  });

  ctx.logger?.info?.('dsh-adapter hub mounted (jobs API + installer endpoints + multimodal tools)');
  return async () => {
    for (const d of disposers.reverse()) { try { d(); } catch {} }
    await hub.dispose();
  };
}
