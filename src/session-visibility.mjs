// Cold-history rows for hub worker sessions.
//
// A worker session is a real in-host agent session, so DSH's sessionController
// publishes it with `api-session/added` while it runs, and emits
// `api-session/removed` the moment its runtime is disposed. That removal is
// right for a live list but it also erases the chat from the Web UI session
// list even though the transcript is still on disk: the next dispatch would
// resume a session the user can no longer see or open.
//
// wrapWorkerSessionHandle swaps a freshly created/resumed handle for one whose
// dispose is:
//   1. idempotent — cancel, the watchdog and the normal run path await the same
//      teardown promise instead of racing several disposes of one runtime;
//   2. cold-row restoring — right after the native teardown, and only when the
//      snapshot really exists, nothing live still holds the id and it was not
//      archived, it re-publishes the row the host just removed, marked
//      running:false / agentAvailable:false so the UI renders history rather
//      than a live session.
//
// The last `api-session/added` the host emits for a session is synchronous with
// `agent/disposed` and carries the accurate title and projections, so it is
// captured by a listener installed before the dispose call and replayed
// verbatim (plus the two overrides) afterwards.

const WRAPPED = Symbol.for('dsh-adapter.workerSessionHandle');

/** The session id a summary describes, in whichever shape the host sent it. */
function summarySessionId(summary) {
  const value = summary?.sessionId ?? summary?.session?.id ?? summary?.id;
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function read(fn) {
  try { return fn(); } catch { return undefined; }
}

function warn(ctx, message) {
  try { read(() => ctx?.logger)?.warn?.(`dsh-adapter: ${message}`); } catch { /* logging is best effort */ }
}

/** A plugin service, whether it is exposed as a property or through ctx.get. */
function serviceOf(ctx, name) {
  return read(() => ctx?.[name]) ?? read(() => ctx?.get?.(name));
}

function registryHas(registry, sessionId) {
  if (registry === undefined || registry === null || typeof registry.get !== 'function') return false;
  return read(() => {
    const found = registry.get(sessionId);
    return found !== undefined && found !== null;
  }) === true;
}

/**
 * True while any host registry still holds a live instance of the id. A worker
 * row must not come back as history while an agent could still be driving the
 * same session (the host's own added/removed pair owns that state then).
 */
function liveInstancePresent(ctx, sessionId) {
  return registryHas(serviceOf(ctx, 'sessions'), sessionId)
    || registryHas(serviceOf(ctx, 'agents'), sessionId);
}

/** True when the workspace registry lists this session as archived. */
function isArchived(ctx, sessionId) {
  const registry = serviceOf(ctx, 'workspaceRegistry');
  if (registry === undefined || registry === null) return false;
  const ids = read(() => registry.archivedSessionIds);
  if (ids === undefined || ids === null || typeof ids === 'string') return false;
  if (typeof ids.has === 'function') return read(() => ids.has(sessionId)) === true;
  if (Array.isArray(ids)) return ids.includes(sessionId);
  if (typeof ids[Symbol.iterator] === 'function') return read(() => [...ids].includes(sessionId)) === true;
  return false;
}

/**
 * True only for a snapshot that is provably on disk. An absent persistence
 * service, a stat error or a negative record all mean "no history to restore",
 * so the row is not invented.
 */
async function hasSnapshot(ctx, sessionId) {
  const persistence = serviceOf(ctx, 'sessionPersistence');
  if (persistence === undefined || persistence === null || typeof persistence.stat !== 'function') return false;
  let stat;
  try { stat = await persistence.stat(sessionId); }
  catch { return false; }
  if (stat === undefined || stat === null || stat === false) return false;
  if (typeof stat === 'object' && stat.exists === false) return false;
  return true;
}

/**
 * Re-publish the removed session as a cold history row. Every check is a
 * reason to stay silent, never to throw: this runs inside a dispose and must
 * not turn a clean shutdown into a failed job.
 */
async function restoreColdRow(ctx, sessionId, summary) {
  if (!(await hasSnapshot(ctx, sessionId))) {
    warn(ctx, `cold history row skipped for ${sessionId}: no session snapshot`);
    return;
  }
  if (liveInstancePresent(ctx, sessionId)) return;
  if (isArchived(ctx, sessionId)) return;
  try { ctx.emit('api-session/added', { ...summary, running: false, agentAvailable: false }); }
  catch (err) { warn(ctx, `cold history row refresh failed for ${sessionId}: ${err?.message ?? err}`); }
}

/**
 * Wrap one worker session handle.
 *
 * The returned handle keeps the native `agent` and replaces `dispose` with a
 * memoized teardown shared by cancel, the watchdog and the normal run path.
 * The listener for the host's last `api-session/added` is bound while the
 * runtime is still alive, so the summary captured during dispose is the one
 * with the final title and projections; it is unbound in a `finally`, whether
 * the native dispose resolved or threw (that error is rethrown unchanged).
 *
 * @param {object} ctx plugin context (needs `on`/`emit` and the host services)
 * @param {object} handle native `ctx.agents.create`/`resume` handle
 * @param {string} sessionId the session the handle drives
 */
export function wrapWorkerSessionHandle(ctx, handle, sessionId) {
  if (handle === undefined || handle === null || typeof handle.dispose !== 'function') return handle;
  if (handle[WRAPPED] === true) return handle;

  const id = typeof sessionId === 'string' && sessionId !== ''
    ? sessionId
    : summarySessionId(read(() => handle.session));
  let latest; // newest native summary for this session, captured before teardown
  let unbind = () => {};
  if (id !== undefined && typeof ctx?.on === 'function') {
    try {
      const off = ctx.on('api-session/added', (summary) => {
        if (summarySessionId(summary) === id) latest = summary;
      });
      let bound = true;
      unbind = () => {
        if (!bound) return;
        bound = false;
        try { off?.(); } catch { /* listener already dropped */ }
      };
    } catch (err) {
      warn(ctx, `session visibility listener unavailable for ${id}: ${err?.message ?? err}`);
    }
  }

  let disposal;
  const dispose = () => disposal ??= (async () => {
    try {
      await handle.dispose();
      // The host's own sessionController already emitted api-session/removed
      // synchronously inside dispose; one macrotask turn (never more) lets its
      // bookkeeping settle before the row is re-published.
      await new Promise((resolve) => setImmediate(resolve));
      if (id !== undefined && latest !== undefined) {
        try { await restoreColdRow(ctx, id, latest); }
        catch (err) { warn(ctx, `cold history row refresh failed for ${id}: ${err?.message ?? err}`); }
      }
    } finally {
      unbind();
    }
  })();

  const wrapped = { agent: handle.agent, dispose };
  Object.defineProperty(wrapped, WRAPPED, { value: true });
  return wrapped;
}
