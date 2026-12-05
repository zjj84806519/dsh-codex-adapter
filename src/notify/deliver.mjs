// Deliver one receipt into one existing Codex chat, through the app-server.
//
// The rules this encodes, in the order they matter:
//
//   1. NEVER create a chat. The receipt goes to the chat id the hub recorded at
//      dispatch time; if that chat cannot be read, the receipt stays queued.
//   2. NEVER switch the user's target. Resume only the recorded thread.
//   3. Wait for the thread to be idle before submitting. A turn started into a
//      busy thread would either be rejected or interleave with the user's own.
//   4. `input: []` + `toolOutput` — the turn carries a structured tool output
//      and no user text, so the chat gets a result-shaped item the agent is
//      asked to summarise in one or two sentences, instead of a fake user
//      message the model would answer as a new request.
//   5. Verify before ACK. The hub is told "delivered" only after the marker is
//      found in the thread's own history. A connection that drops mid-submit is
//      NOT retried blindly: the history is checked first, because a duplicate
//      receipt in a real chat is worse than a late one.

import { NOTIFY_TOOL_NAME, hasMarker, threadHasReceipt } from './protocol.mjs';
import { isServerRejection, serverRejectionOf } from './app-server-rpc.mjs';

export { isServerRejection, serverRejectionOf };

/** Reasons a delivery attempt ended without ACK. */
export const DELIVERY_OUTCOME = Object.freeze({
  DELIVERED: 'delivered',
  THREAD_BUSY: 'thread_busy',
  THREAD_UNREADABLE: 'thread_unreadable',
  ARCHIVED: 'archived',
  APP_SERVER_OFFLINE: 'app_server_offline',
  SUBMIT_FAILED: 'submit_failed',
  INTERRUPTED: 'interrupted',
  // The app-server answered, but not in a way that proves the chat is writable
  // (systemError, or a status this receiver does not recognise). The receipt
  // stays queued instead of being pushed into a chat in an unknown state.
  TARGET_UNVERIFIABLE: 'target_unverifiable',
  // The CALLER cancelled this attempt (shutdown). It is not a delivery failure:
  // no turn was started and nothing should be reported to the hub, because the
  // record simply returns to the queue for the next run.
  ABANDONED: 'abandoned',
  // A turn was (possibly) submitted, but the thread could not be re-read, so
  // nobody knows whether the receipt landed. The ONLY correct follow-up is to
  // re-read the chat later — never to resubmit. The receiver persists this so
  // the doubt survives a restart.
  UNVERIFIED: 'unverified',
  // The app-server explicitly REFUSED the request (a rejection before any turn
  // existed). This is the one case where the doubt can be cleared rather than
  // carried: nothing was accepted, so the receipt may be retried later.
  NOT_SUBMITTED: 'not_submitted',
});

const sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });

const textOf = (value) => (typeof value === 'string' ? value : JSON.stringify(value ?? ''));

/**
 * Thread status type from `thread/read`.
 *
 * Codex 0.170.0 (v2 `ThreadStatus`) is a closed set: `notLoaded`, `idle`,
 * `systemError`, `active{activeFlags}`. Anything else is treated as `unknown`
 * and, by the rules below, as "not safe to write into yet".
 */
export function threadStatusType(thread) {
  const status = thread?.status;
  if (typeof status === 'string') return status;
  if (status && typeof status === 'object' && typeof status.type === 'string') return status.type;
  return 'unknown';
}

/** True when the thread is available for a new turn right now. */
export function threadIdle(thread) {
  const type = threadStatusType(thread);
  // `notLoaded` is idle-on-demand: the thread exists on disk and a resume will
  // load it. `active`/`systemError`/`unknown` are all "do not write now"; the
  // caller retries or reports, it never submits speculatively.
  return type === 'idle' || type === 'notLoaded';
}

/**
 * Whether this thread must be treated as archived (and therefore not written).
 *
 * Codex 0.170.0 gives no `archived` field on `Thread` and no `archived` status:
 * `Thread.section` is an OBJECT (`{ id, name, appearance }`, a user-visible
 * section, not an archive flag), and "archived" exists only as a FILTER on
 * `thread/list` (`archived: true|false`). So the only reliable evidence is an
 * explicit boolean someone actually observed. This function therefore:
 *
 *   - honours an explicit `archived === true` if a newer/older server sends one;
 *   - honours a `section` object only when it carries an explicit archive mark;
 *   - otherwise says "not known to be archived".
 *
 * Being wrong in the "unknown" direction is safe here because the caller still
 * verifies the receipt in the history before ACK; being wrong in the "archived"
 * direction would silently stop delivery to a healthy chat, which is why the
 * conservative outcome is "cannot confirm -> keep the receipt queued, report it".
 */
export function threadArchived(thread) {
  if (thread?.archived === true) return true;
  const section = thread?.section;
  if (section && typeof section === 'object') {
    if (section.archived === true || section.isArchived === true) return true;
  }
  return false;
}

/**
 * Thread states Codex 0.170.0 (v2 `ThreadStatus`) can report. This is a CLOSED
 * set, so anything outside it means this receiver and the app-server disagree
 * about the protocol and no safe decision can be made from the status.
 */
export const KNOWN_THREAD_STATUSES = Object.freeze(['notLoaded', 'idle', 'systemError', 'active']);

/**
 * Whether `thread/read` proves the target chat is reachable for delivery.
 *
 *   - `idle` / `notLoaded`: yes (write now, or resume first).
 *   - `active`: yes, but the caller must WAIT for it to go idle.
 *   - `systemError`: no — the chat is broken; writing would add noise.
 *   - absent, or a status this receiver does not know: no. "I do not understand
 *     this thread's state" must fail closed and keep the receipt queued, because
 *     a speculative turn in a chat in an unknown state can interleave with the
 *     user's own work.
 *
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function threadDeliverable(thread) {
  const type = threadStatusType(thread);
  if (type === 'systemError') {
    return { ok: false, reason: 'the app-server reports this chat in a systemError state; nothing was written to it' };
  }
  if (!KNOWN_THREAD_STATUSES.includes(type)) {
    return {
      ok: false,
      reason: `the chat status ${type === 'unknown' ? 'could not be read' : `is unrecognised ("${type}")`}`
        + ' — it is not safe to write into it, so the receipt stays queued',
    };
  }
  return { ok: true };
}

/**
 * Three-state answer to "may a new receipt be added to this chat right now?".
 *
 * Only `RECEIVABLE` authorises writing. `ARCHIVED` and `UNKNOWN` both leave the
 * receipt queued; they differ only in what the operator is told.
 */
export const ELIGIBILITY = Object.freeze({
  RECEIVABLE: 'receivable',
  ARCHIVED: 'archived',
  UNKNOWN: 'unknown',
});

/** Why a `thread/list` page walk ended. */
const WALK = Object.freeze({ FOUND: 'found', ABSENT: 'absent', UNKNOWN: 'unknown' });

/** Default page size. Only affects RPC count, never whether a thread is found. */
export const THREAD_LIST_PAGE = 100;
/** Hard cap on pages, so a server that always returns a cursor cannot spin. */
export const THREAD_LIST_MAX_PAGES = 50;

/**
 * Walk ONE `thread/list` filter to completion, looking for an exact id match.
 *
 * Pagination is the whole point: a busy profile can easily push the target chat
 * past the first page, and a single-page probe would then report "not archived"
 * for a chat it never looked at. So the walk follows `nextCursor` until it is
 * null/absent, and reports:
 *
 *   FOUND   — an exact `row.id === threadId` on some page. This is the ONLY
 *             positive evidence any caller may act on.
 *   ABSENT  — every page was read and the id was not there.
 *   UNKNOWN — anything that means "we did not actually see the whole listing":
 *             an RPC error, a timeout, a malformed payload, a cursor that
 *             repeats (a server loop), or more pages than the cap.
 *
 * A malformed page counts as UNKNOWN rather than ABSENT: `data` missing or not
 * an array means the server did not answer the question we asked, and treating
 * that as "not in this list" is exactly how an archived chat gets written to.
 */
async function walkThreadList(session, threadId, archived, {
  limit = THREAD_LIST_PAGE, maxPages = THREAD_LIST_MAX_PAGES, deadline = Infinity,
} = {}) {
  const seenCursors = new Set();
  let cursor = null;
  for (let page = 0; page < maxPages; page += 1) {
    if (Date.now() >= deadline) {
      return { status: WALK.UNKNOWN, reason: `the thread/list scan exceeded its time budget after ${page} page(s)` };
    }
    let reply;
    try {
      reply = await session.request('thread/list', {
        archived,
        limit,
        ...(cursor === null ? {} : { cursor }),
      });
    } catch (err) {
      return { status: WALK.UNKNOWN, reason: `thread/list (archived=${archived}) failed: ${err?.message ?? err}` };
    }
    const rows = reply?.data;
    if (!Array.isArray(rows)) {
      return { status: WALK.UNKNOWN, reason: `thread/list (archived=${archived}) returned no data array` };
    }
    for (const row of rows) {
      if (row && typeof row === 'object' && row.id === threadId) return { status: WALK.FOUND, page: page + 1 };
    }
    const next = reply?.nextCursor;
    if (next === null || next === undefined) {
      // A complete walk: the id is genuinely not in this listing.
      return { status: WALK.ABSENT, pages: page + 1 };
    }
    if (typeof next !== 'string') {
      return { status: WALK.UNKNOWN, reason: `thread/list (archived=${archived}) returned a non-string cursor` };
    }
    if (seenCursors.has(next)) {
      // The server handed back a cursor we already consumed: continuing would
      // loop forever, and stopping early would mean the listing was not fully
      // read. Neither proves absence, so this is UNKNOWN.
      return { status: WALK.UNKNOWN, reason: `thread/list (archived=${archived}) repeated a cursor; the listing was not fully read` };
    }
    seenCursors.add(next);
    cursor = next;
  }
  return { status: WALK.UNKNOWN, reason: `thread/list (archived=${archived}) exceeded ${maxPages} page(s)` };
}

/**
 * Decide whether this chat can receive a NEW receipt.
 *
 *   1. `thread/list {archived:false}` — the non-archived listing. An exact id
 *      match means the chat is live and writable: `RECEIVABLE`.
 *   2. Otherwise `thread/list {archived:true}` — a match means it really is
 *      archived: `ARCHIVED`.
 *   3. Neither list contains it, or either walk was inconclusive: `UNKNOWN`.
 *
 * `UNKNOWN` is a first-class outcome, not a failure to be guessed away. The
 * caller must not resume the thread or start a turn on an `UNKNOWN`, because
 * the two things it cannot distinguish — "archived" and "we failed to read the
 * listing" — have opposite correct actions.
 *
 * Note what this does NOT use: a `Thread.archived` field, a `section ===
 * 'archived'` string, or a status of `archived`. Codex 0.170.0 has none of
 * those (see threadArchived()); `thread/list`'s two filters are the only
 * documented way to ask.
 *
 * @returns {Promise<{state: string, reason?: string, page?: number}>}
 */
export async function probeThreadEligibility(session, threadId, {
  limit = THREAD_LIST_PAGE, maxPages = THREAD_LIST_MAX_PAGES, timeoutMs = 20_000,
} = {}) {
  const deadline = Number.isFinite(timeoutMs) ? Date.now() + timeoutMs : Infinity;
  const live = await walkThreadList(session, threadId, false, { limit, maxPages, deadline });
  if (live.status === WALK.FOUND) return { state: ELIGIBILITY.RECEIVABLE, page: live.page };
  const archived = await walkThreadList(session, threadId, true, { limit, maxPages, deadline });
  if (archived.status === WALK.FOUND) {
    return {
      state: ELIGIBILITY.ARCHIVED,
      page: archived.page,
      reason: 'the chat appears in the app-server archived listing; it was not reopened or replaced',
    };
  }
  const reasons = [live.reason, archived.reason].filter(Boolean);
  return {
    state: ELIGIBILITY.UNKNOWN,
    reason: reasons.length > 0
      ? reasons.join('; ')
      : 'the chat was found in neither the live nor the archived listing, so it cannot be confirmed writable',
  };
}

/**
 * The toolOutput item for one receipt.
 *
 * `output` is a plain string, which is the simplest accepted form of
 * FunctionCallOutputBody; `name` is stable so a reader can tell a task-end
 * receipt apart from a real tool result.
 */
export function receiptToolOutput(text) {
  return { name: NOTIFY_TOOL_NAME, output: text, retain: true };
}

/**
 * Deliver one record.
 *
 * Order of decisions (each one is a reason NOT to write if it fails):
 *   1. read the thread; an existing receipt means "already delivered";
 *   2. ask `thread/list` whether the chat is live (`archived:false`), archived
 *      (`archived:true`), or unknown — only "live" permits a new receipt;
 *   3. wait for the chat to go idle, re-asking the listing while waiting;
 *   4. resume the SAME thread if it is notLoaded, then re-confirm the receipt
 *      and the writability right before writing (a resume changes the status);
 *   5. submit `input: []` + `toolOutput`;
 *   6. verify the receipt in the thread history before the caller ACKs.
 *
 * Returns { outcome, detail } and never throws for an expected condition: the
 * caller's job is to keep the receipt pending and record why.
 *
 * @param {object} args
 * @param {import('./app-server-rpc.mjs').AppServerSession} args.session
 * @param {{jobId: string, codexThreadId: string, text: string}} args.record
 * @param {number} [args.busyWaitMs] how long a busy thread may keep us waiting
 * @param {number} [args.busyPollMs]
 * @param {number} [args.verifyTimeoutMs] how long the thread gets to persist the
 *   receipt before the delivery is reported as failed (not acknowledged)
 */
export async function deliverReceipt({
  session, record, busyWaitMs = 180_000, busyPollMs = 5_000,
  verifyTimeoutMs = 60_000, verifyPollMs = 2_000,
  // Budget for one `thread/list` page walk. A slow server must not be able to
  // hold the delivery open; an overrun becomes TARGET_UNVERIFIABLE (queued).
  eligibilityTimeoutMs = 20_000,
  // Called once, immediately before `turn/start`. The receiver uses it to
  // re-confirm it still holds the hub lease, so a superseded attempt cannot
  // write into the chat. Returning {ok:false} aborts without submitting.
  beforeTurnStart,
  // When true, a submit is only allowed if the chat is positively confirmed to
  // NOT already contain the receipt. Set when a previous attempt's submit was
  // unconfirmed, so the doubt is resolved instead of duplicated.
  verifyFirst = false,
  // How long an unconfirmed previous submit gets to settle before one retry.
  verifyFirstWaitMs = 120_000,
  // Called immediately BEFORE `turn/start`, to persist the fact that a submit
  // is about to happen. Returning {ok:false} aborts without sending.
  beforeSubmit,
  // Polled while waiting; true means the caller is shutting down and the
  // attempt must abandon without writing or reporting.
  shouldAbort,
  turnStarter,
  log = () => {},
}) {
  const threadId = record.codexThreadId;
  if (typeof threadId !== 'string' || threadId === '') {
    // Nothing to deliver to: the dispatch had no originating chat. This is a
    // permanent condition for the record, not a transient one.
    return { outcome: DELIVERY_OUTCOME.THREAD_UNREADABLE, detail: 'the receipt has no originating chat id' };
  }

  // ---- 1. read the thread (also the dedupe check) -------------------------
  let read;
  try {
    read = await session.request('thread/read', { threadId, includeTurns: true });
  } catch (err) {
    return { outcome: DELIVERY_OUTCOME.THREAD_UNREADABLE, detail: `thread/read failed: ${err?.message ?? err}` };
  }
  const thread = read?.thread ?? read;
  if (!thread || typeof thread !== 'object') {
    return { outcome: DELIVERY_OUTCOME.THREAD_UNREADABLE, detail: 'thread/read returned no thread' };
  }
  // An explicit archive mark, if this server sends one at all, is authoritative.
  if (threadArchived(thread)) {
    return { outcome: DELIVERY_OUTCOME.ARCHIVED, detail: 'the target chat is archived; it was not reopened or replaced' };
  }
  // Already there? Then a previous attempt DID commit and only its ACK was
  // lost. This is the interrupted-submit case, and the reason delivery is
  // deduplicated on the thread's own history rather than on a local flag.
  // Only an actual `functionCallOutput` item carrying OUR tool name counts, so
  // a user pasting the marker cannot silence a real notification. This is
  // checked BEFORE the listing probe: an already-delivered receipt needs no
  // writability decision at all.
  if (threadHasReceipt(thread, record.jobId)) {
    return {
      outcome: DELIVERY_OUTCOME.DELIVERED,
      detail: 'the receipt was already present in the thread history',
      alreadyPresent: true,
    };
  }
  // A previous attempt may have submitted a turn it could not confirm. That is
  // resolved BEFORE anything else: the settle wait below doubles as the "wait
  // for the chat to go idle" step, and an unresolved doubt must never reach a
  // writability decision, let alone a submit.
  // `verifyFirst` means a previous attempt submitted a turn it could not
  // confirm. Absence in one read is NOT proof that nothing was sent: that turn
  // may still be in flight, and submitting again would put two receipts in the
  // chat. The doubt is resolved by waiting for the chat to SETTLE — once the
  // thread is idle and a fresh read still has no receipt, the earlier submit is
  // conclusively absent and one retry is safe.
  if (verifyFirst === true) {
    // A previous attempt's submit is unconfirmed. Read the chat and look for OUR
    // receipt item ONLY. There is deliberately no "the chat is idle and the
    // marker is missing, therefore the old submit never landed" inference: a
    // receipt can be slow to persist, and an idle chat proves nothing about what
    // was submitted. Absence keeps the doubt and the receipt queued.
    const checked = await settleUnconfirmedSubmit(session, threadId, record.jobId, {
      timeoutMs: verifyFirstWaitMs,
      pollMs: Math.max(100, verifyPollMs),
    });
    if (checked.delivered) {
      return {
        outcome: DELIVERY_OUTCOME.DELIVERED,
        detail: 'the previously unconfirmed submit is present in the thread history',
        alreadyPresent: true,
        turnId: checked.turnId,
      };
    }
    return {
      outcome: DELIVERY_OUTCOME.UNVERIFIED,
      detail: 'a previous attempt left an unconfirmed submit and the receipt was not observed in the chat '
        + `history within ${Math.round(verifyFirstWaitMs / 1000)}s (${checked.reason ?? 'not observed'}); `
        + 'it stays unconfirmed rather than being resubmitted',
      submitted: false,
    };
  }

  // `thread/read` cannot prove writability on 0.170.0: archival exists only as
  // a `thread/list` FILTER. Only an exact match in the live listing permits a
  // new receipt; archived and inconclusive both keep it queued.
  const eligibility = await probeThreadEligibility(session, threadId, { timeoutMs: eligibilityTimeoutMs });
  if (eligibility.state === ELIGIBILITY.ARCHIVED) {
    return { outcome: DELIVERY_OUTCOME.ARCHIVED, detail: eligibility.reason };
  }
  if (eligibility.state !== ELIGIBILITY.RECEIVABLE) {
    return { outcome: DELIVERY_OUTCOME.TARGET_UNVERIFIABLE, detail: eligibility.reason };
  }
  const deliverable = threadDeliverable(thread);
  if (!deliverable.ok) {
    return { outcome: DELIVERY_OUTCOME.TARGET_UNVERIFIABLE, detail: deliverable.reason };
  }

  // ---- 2. wait for idle ---------------------------------------------------
  let waited = 0;
  let current = thread;
  while (!threadIdle(current)) {
    // The receiver may be shutting down while we park on a busy chat. Check on
    // every pass so a stop does not have to wait out the whole busy budget (and
    // so it can never be followed by a turn).
    if (typeof shouldAbort === 'function' && shouldAbort()) {
      return { outcome: DELIVERY_OUTCOME.ABANDONED, detail: 'the receiver is stopping; the receipt stays queued', submitted: false };
    }
    if (threadArchived(current)) {
      return { outcome: DELIVERY_OUTCOME.ARCHIVED, detail: 'the target chat became archived; it was not reopened or replaced' };
    }
    // A long wait can outlive the chat: the user may archive it while this
    // receiver is parked. Re-ask the listing each pass (not just the archive
    // flag, which 0.170.0 does not send) so the queued receipt is not pushed
    // into a chat that was archived during the wait.
    if (waited > 0) {
      const still = await probeThreadEligibility(session, threadId, { timeoutMs: eligibilityTimeoutMs });
      if (still.state === ELIGIBILITY.ARCHIVED) {
        return { outcome: DELIVERY_OUTCOME.ARCHIVED, detail: `the chat was archived while waiting: ${still.reason}` };
      }
      if (still.state !== ELIGIBILITY.RECEIVABLE) {
        return { outcome: DELIVERY_OUTCOME.TARGET_UNVERIFIABLE, detail: still.reason };
      }
    }
    if (waited >= busyWaitMs) {
      return {
        outcome: DELIVERY_OUTCOME.THREAD_BUSY,
        detail: `the chat stayed busy (${threadStatusType(current)}) for ${Math.round(waited / 1000)}s; the receipt stays queued`,
      };
    }
    await sleep(busyPollMs);
    waited += busyPollMs;
    try {
      read = await session.request('thread/read', { threadId, includeTurns: true });
      current = read?.thread ?? read;
    } catch (err) {
      return { outcome: DELIVERY_OUTCOME.THREAD_UNREADABLE, detail: `thread/read failed while waiting: ${err?.message ?? err}` };
    }
    if (!current || typeof current !== 'object') {
      return { outcome: DELIVERY_OUTCOME.THREAD_UNREADABLE, detail: 'the thread disappeared while waiting for idle' };
    }
    if (threadHasReceipt(current, record.jobId)) {
      return { outcome: DELIVERY_OUTCOME.DELIVERED, detail: 'the receipt appeared in the thread while waiting', alreadyPresent: true };
    }
  }

  // ---- 3. resume the SAME thread (never create, never switch) ------------
  if (threadStatusType(current) === 'notLoaded') {
    try {
      await session.request('thread/resume', { threadId });
      log(`resumed thread ${threadId} to deliver ${record.jobId}`);
    } catch (err) {
      return { outcome: DELIVERY_OUTCOME.THREAD_UNREADABLE, detail: `thread/resume failed: ${err?.message ?? err}` };
    }
  }

  // ---- 3b. re-confirm immediately before writing --------------------------
  // Everything above was decided some time ago: the thread may have been
  // archived, resumed, or already received the receipt (a concurrent attempt,
  // or our own earlier submit whose ACK was lost) in the meantime. Resuming a
  // thread changes its status, so the decision has to be re-taken AFTER the
  // resume, not before it. Both checks are cheap reads; a wrong submit here is
  // a duplicate message in a real chat.
  let preflight;
  try {
    preflight = await session.request('thread/read', { threadId, includeTurns: true });
  } catch (err) {
    return { outcome: DELIVERY_OUTCOME.THREAD_UNREADABLE, detail: `thread/read failed before the turn: ${err?.message ?? err}` };
  }
  const preflightThread = preflight?.thread ?? preflight;
  if (!preflightThread || typeof preflightThread !== 'object') {
    return { outcome: DELIVERY_OUTCOME.THREAD_UNREADABLE, detail: 'thread/read returned no thread before the turn' };
  }
  if (threadHasReceipt(preflightThread, record.jobId)) {
    return {
      outcome: DELIVERY_OUTCOME.DELIVERED,
      detail: 'the receipt appeared in the thread before the turn was started',
      alreadyPresent: true,
    };
  }
  if (threadArchived(preflightThread)) {
    return { outcome: DELIVERY_OUTCOME.ARCHIVED, detail: 'the chat was archived before the turn could start' };
  }
  const lastCheck = await probeThreadEligibility(session, threadId, { timeoutMs: eligibilityTimeoutMs });
  if (lastCheck.state === ELIGIBILITY.ARCHIVED) {
    return { outcome: DELIVERY_OUTCOME.ARCHIVED, detail: `the chat was archived before the turn could start: ${lastCheck.reason}` };
  }
  if (lastCheck.state !== ELIGIBILITY.RECEIVABLE) {
    return { outcome: DELIVERY_OUTCOME.TARGET_UNVERIFIABLE, detail: lastCheck.reason };
  }
  if (!threadIdle(preflightThread)) {
    // It became busy again between the wait and here. Do not queue behind the
    // user's turn: report it and let the next poll retry with a fresh wait.
    return {
      outcome: DELIVERY_OUTCOME.THREAD_BUSY,
      detail: `the chat became busy (${threadStatusType(preflightThread)}) before the turn could start; the receipt stays queued`,
    };
  }

  // ---- 3c. the caller's final veto (lease re-confirmation) ---------------
  if (typeof beforeTurnStart === 'function') {
    let verdict;
    try {
      verdict = await beforeTurnStart({ threadId, jobId: record.jobId, verifyFirst });
    } catch (err) {
      return { outcome: DELIVERY_OUTCOME.INTERRUPTED, detail: `the pre-turn check failed: ${err?.message ?? err}` };
    }
    if (verdict !== undefined && verdict?.ok === false) {
      return {
        outcome: DELIVERY_OUTCOME.INTERRUPTED,
        // Distinguishes "I may no longer act on this record" (abandon silently)
        // from "the submit failed" (report it): the caller must not write to the
        // hub for a record another attempt now owns.
        leaseLost: verdict.leaseLost === true,
        detail: `refusing to start the turn: ${verdict.reason ?? 'the pre-turn check did not pass'}`,
      };
    }
  }

  // ---- 3d. the submit gate -------------------------------------------------
  //
  // The order here is load-bearing and must not be rearranged:
  //
  //   (a) confirm the lease                          (beforeSubmit, which the
  //                                                   receiver implements as the
  //                                                   serialized pre-turn renew);
  //   (b) persist the "a submit is about to happen" marker and VERIFY that the
  //       response proves THIS job / THIS receiver / THIS owner was recorded;
  //   (c) synchronously re-check stop / lost lease / expired lease;
  //   (d) send the request — with NO await between (c) and the send.
  //
  // (b) before (d) is what makes a hard kill survivable: an unrecorded submit is
  // exactly the state that makes a restart resubmit. (c) immediately before (d)
  // is what makes a stop or a lost lease actually stop the turn: awaiting
  // anything after the last check would reopen the window this fixes.
  if (typeof beforeSubmit === 'function') {
    let mark;
    try {
      mark = await beforeSubmit({ threadId, jobId: record.jobId });
    } catch (err) {
      // The write failed, timed out, or the connection dropped. We cannot prove
      // the marker is durable, so nothing may be sent.
      return {
        outcome: DELIVERY_OUTCOME.UNVERIFIED,
        detail: `could not record the pending submit (${err?.message ?? err}); nothing was sent`,
        submitted: false,
      };
    }
    // Ambiguous or negative answer: treat as "not recorded", so no send.
    if (mark === undefined || mark === null || mark?.ok !== true) {
      return {
        outcome: DELIVERY_OUTCOME.INTERRUPTED,
        leaseLost: mark?.leaseLost === true,
        // `markerWritten` tells the receiver whether a durable pending-submit
        // record exists on the hub. If it does, the marker must be KEPT (the
        // next attempt has to verify the chat). Only a call that never wrote
        // anything may be treated as a provable non-send.
        markerWritten: mark?.markerWritten === true,
        detail: `refusing to submit: ${mark?.reason ?? 'the pending-submit marker was not confirmed'}`,
        submitted: false,
      };
    }
  }

  // ---- 3e. the LAST synchronous gate --------------------------------------
  // No `await` may follow this block before the request leaves. `shouldAbort`
  // is a synchronous predicate on the live stop/loss/expiry state.
  if (typeof shouldAbort === 'function' && shouldAbort()) {
    return {
      outcome: DELIVERY_OUTCOME.ABANDONED,
      leaseLost: true,
      detail: 'the attempt was cancelled (stop, lost lease or expired lease) after the marker was written; nothing was sent',
      submitted: false,
    };
  }

  // ---- 4. submit the receipt ---------------------------------------------
  // NOTE: deliberately no await between 3e and this request.
  const toolOutput = receiptToolOutput(record.text);
  try {
    const submit = typeof turnStarter === 'function' ? turnStarter : (payload) => session.request('turn/start', payload);
    await submit({
      threadId,
      // No user text: the receipt is a tool result, not a new instruction.
      input: [],
      toolOutput,
    });
  } catch (err) {
    // A connection that dies mid-submit is the one case where the outcome is
    // genuinely unknown. Check the thread once; only an absent marker means
    // the receipt may be retried.
    const message = err?.message ?? String(err);
    if (/closed|ECONNRESET|EPIPE|socket|timed out/i.test(message)) {
      let after;
      try {
        after = await session.request('thread/read', { threadId, includeTurns: true });
      } catch (readErr) {
        // The submit may or may not have committed, and we could not even look.
        // This is the one case where a naive retry would duplicate a receipt in
        // a real chat, so it is reported as UNVERIFIED and the receiver records
        // that doubt durably before anything else happens.
        return {
          outcome: DELIVERY_OUTCOME.UNVERIFIED,
          detail: `the submit was interrupted (${message}) and the thread could not be re-read `
            + `(${readErr?.message ?? readErr}); delivery is unconfirmed and must be checked, not retried`,
        };
      }
      const post = after?.thread ?? after;
      if (threadHasReceipt(post, record.jobId)) {
        return { outcome: DELIVERY_OUTCOME.DELIVERED, detail: 'the submit reported an error but the receipt is in the thread', alreadyPresent: true };
      }
      return {
        outcome: DELIVERY_OUTCOME.INTERRUPTED,
        detail: `the submit was interrupted (${message}) and the receipt is not in the thread; it stays queued for a retry`,
      };
    }
    // Everything below decides whether the pending-submit marker may be released.
    // It is classified ONLY from the structured JSON-RPC error the app-server
    // returned, never from the wording of the message: error text is not a
    // protocol, it changes between versions and locales, and a false positive
    // here invites a duplicate receipt.
    //
    // The protocol guarantees that a `turn/start` REQUEST ERROR carrying a
    // JSON-RPC error code was rejected before any turn was created. A transport
    // failure (no code, connection reset, timeout) may or may not have been
    // applied and therefore stays ambiguous.
    const rejectKind = classifyRejection(err);
    if (rejectKind === 'not_implemented') {
      // The method does not exist, so no turn can have been created: the pending
      // marker may be released and the receipt retried under the usual rules.
      return {
        outcome: DELIVERY_OUTCOME.NOT_SUBMITTED,
        detail: `the app-server does not implement turn/start (json-rpc -32601): ${message}`,
        rejected: true,
      };
    }
    // Everything else — generic/internal/protocol errors, timeouts, disconnects,
    // explicit non-send boundaries — keeps the pending marker. A non-send is
    // signalled separately via `submitted:false` (see the beforeSubmit path).
    return { outcome: DELIVERY_OUTCOME.SUBMIT_FAILED, detail: `turn/start failed: ${message}` };
  }

  // ---- 5. verify in the thread before telling the hub it is delivered ----
  // The ACK is what removes the receipt from the queue, so it must follow
  // observed evidence, not the absence of an error.
  const verify = await waitForMarker(session, threadId, record.jobId, {
    timeoutMs: verifyTimeoutMs,
    pollMs: verifyPollMs,
  });
  if (verify.found) {
    return {
      outcome: DELIVERY_OUTCOME.DELIVERED,
      detail: 'the receipt is present in the thread history',
      turnId: verify.turnId,
    };
  }
  // The turn WAS accepted, so something may still land later. Re-submitting
  // would then produce a second receipt; the safe state is "unconfirmed".
  return {
    outcome: DELIVERY_OUTCOME.UNVERIFIED,
    detail: `the turn was accepted but the receipt marker was not found in the thread history within ${Math.round(verify.waitedMs / 1000)}s`
      + (verify.error ? ` (${verify.error})` : ''),
  };
}

/**
 * Resolve the doubt left by an unconfirmed submit.
 *
 * Waits (bounded) for the thread to be IDLE, then reads it once more:
 *
 *   {delivered: true}                    the receipt is there -> ACK it
 *   {resolved: true, delivered: false}   the chat is idle and the receipt is
 *                                        absent -> the old submit never landed,
 *                                        so a new one is safe
 *   {resolved: false, reason}            the chat never settled (still active,
 *                                        unreadable, or an unknown status) ->
 *                                        keep the doubt, write nothing
 *
 * The last case is the important one: "I could not tell" must never be rounded
 * down to "nothing was sent".
 */
export async function settleUnconfirmedSubmit(session, threadId, jobId, { timeoutMs = 120_000, pollMs = 2_000 } = {}) {
  const startedAt = Date.now();
  let lastReason;
  for (;;) {
    let thread;
    try {
      const read = await session.request('thread/read', { threadId, includeTurns: true });
      thread = read?.thread ?? read;
    } catch (err) {
      // A failed read proves nothing about what was submitted.
      lastReason = `thread/read failed: ${err?.message ?? err}`;
      thread = undefined;
    }
    if (thread && typeof thread === 'object' && threadHasReceipt(thread, jobId)) {
      // The one and only positive result: OUR receipt item is in the history.
      return { delivered: true, found: true, turnId: thread?.lastTurnId ?? null };
    }
    if (Date.now() - startedAt >= timeoutMs) {
      // Absence is NOT evidence. Whether the chat is idle, busy, notLoaded or
      // unreadable, "I did not see the receipt" must never authorise a resend:
      // the earlier turn may simply not have persisted yet.
      return {
        delivered: false,
        found: false,
        reason: lastReason ?? 'the receipt was not observed in the chat history',
      };
    }
    await sleep(pollMs);
  }
}

/**
 * Classify a `turn/start` failure from STRUCTURED protocol evidence only.
 *
 * - `rejected` — the app-server returned a JSON-RPC error object (a numeric
 *   `code`), which the protocol defines as "this request failed"; no turn was
 *   created by it. Safe to release the pending marker and retry later.
 * - `busy`    — a JSON-RPC error whose `data` names the thread as busy/active.
 *   Also a rejection, but reported separately so the caller can back off.
 * - `undefined` — anything else (no code, transport error, timeout, socket
 *   close). The request may have been applied, so the doubt is KEPT.
 *
 * Deliberately does NOT look at `err.message`: an error string is diagnostic
 * text, not a contract, and matching keywords on it is how a genuinely
 * ambiguous failure gets misread as "definitely not submitted".
 */
export function classifyRejection(err, { method } = {}) {
  // PROVENANCE FIRST. `err.code` alone proves nothing: a local bug, a wrapper or
  // a proxy can produce any code. Only an error that the RPC boundary recorded —
  // meaning a validated server error FRAME whose id matched a request we had in
  // flight — may be treated as evidence at all.
  const provenance = serverRejectionOf(err);
  if (provenance === undefined) return undefined;
  // The frame must answer the method we are classifying (default: turn/start,
  // which is the only call whose rejection can matter to the marker).
  const expected = method ?? 'turn/start';
  if (provenance.method !== expected) return undefined;
  // -32601 "method not found" is the ONLY code that proves the request never
  // became a turn: the server could not even find the method. Every other code
  // (-32602 invalid params, -32603 internal error, -32000 generic server error)
  // is returned by a server that DID receive the request and may have applied
  // it, so the doubt must be kept.
  if (provenance.code !== -32601) return undefined;
  return 'not_implemented';
}

/**
 * Poll the thread until the receipt's marker shows up.
 *
 * The app-server persists items as the turn runs, so a short poll loop is both
 * simpler and more accurate than trying to correlate item notifications with
 * the turn we started (an item id is not known up front).
 */
export async function waitForMarker(session, threadId, jobId, { timeoutMs = 60_000, pollMs = 2_000 } = {}) {
  const startedAt = Date.now();
  let lastError;
  for (;;) {
    try {
      const read = await session.request('thread/read', { threadId, includeTurns: true });
      const thread = read?.thread ?? read;
      if (threadHasReceipt(thread, jobId)) {
        return { found: true, waitedMs: Date.now() - startedAt, turnId: thread?.lastTurnId ?? thread?.last_turn_id ?? null };
      }
    } catch (err) {
      lastError = err?.message ?? String(err);
    }
    if (Date.now() - startedAt >= timeoutMs) {
      return { found: false, waitedMs: Date.now() - startedAt, error: lastError };
    }
    await sleep(pollMs);
  }
}

/** Does this text carry the receipt marker for `jobId`? (exported for tests) */
export { hasMarker, textOf };
