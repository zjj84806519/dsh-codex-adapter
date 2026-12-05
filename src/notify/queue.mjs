// Durable task-end notification queue (hub side).
//
// A "notify" dispatch asks the hub to hand the task's terminal receipt back to
// the Codex chat that asked for it. That hand-off must survive everything the
// hub itself survives: the worker finishing, a cancel, a watchdog timeout, an
// unreadable receiver and a hub restart. So the receipt is written to disk the
// moment the job reaches a terminal state, and only a receiver's ACK removes it
// from the pending set.
//
// Layout (one writer per file kind, which is why there is no shared index):
//   <root>/receivers/<receiverId>.json   registration + token hash (admin)
//   <root>/routes/<dispatchId>.json      dispatch -> receiver/chat binding
//   <root>/records/<jobId>.json          the receipt's delivery state
//
// The hub process is the only writer of routes/ and records/; the receiver
// never writes here (it goes through the hub's HTTP API), which keeps a single
// writer per file and makes every mutation a plain atomic temp+rename.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  NOTIFY_LEASE_MS, NOTIFY_RETENTION_MS, NOTIFY_RETRY_DELAY_MS, isSafeId, terminalRecord,
} from './protocol.mjs';

/** Expired records are kept this long after expiry for diagnosis, then pruned. */
const EXPIRED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** Upper bound on one claim response, so one poll cannot flood a receiver. */
export const NOTIFY_CLAIM_MAX = 20;
/** A record is not re-claimed by the same owner until its lease expires. */
const MAX_FAILURE_LOG = 40;

/**
 * Root directory. Read through a function rather than a module constant so
 * tests can redirect it to a temp dir (`DSH_ADAPTER_NOTIFY_DIR`).
 */
export function notifyRoot() {
  const override = process.env.DSH_ADAPTER_NOTIFY_DIR;
  const base = typeof override === 'string' && override.trim() !== ''
    ? override.trim()
    : join(homedir(), '.config', 'dsh-adapter', 'notify');
  return base;
}

const dirs = () => ({
  receivers: join(notifyRoot(), 'receivers'),
  routes: join(notifyRoot(), 'routes'),
  records: join(notifyRoot(), 'records'),
});

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Atomic replace, so a crash never leaves a half-written record. */
function writeJsonAtomic(file, value) {
  ensureDir(join(file, '..'));
  const temp = `${file}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } catch (err) {
    try { rmSync(temp, { force: true }); } catch { /* best effort */ }
    throw err;
  }
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (err) {
    if (err?.code === 'ENOENT') return undefined;
    // A corrupt record must not silently look absent (that would re-deliver or
    // hide a failure); callers see the error and keep the file for inspection.
    throw new Error(`unreadable notify file ${file}: ${err.message}`, { cause: err });
  }
}

function listJson(dir) {
  let names;
  try { names = readdirSync(dir); } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const value = readJson(join(dir, name));
      if (value && typeof value === 'object') out.push(value);
    } catch { /* skip the individual corrupt file, never the whole listing */ }
  }
  return out;
}

const sha256 = (value) => createHash('sha256').update(String(value), 'utf8').digest();

// ---------- receivers (per-receiver authorization) ----------

/**
 * Register (or re-register) one receiver. Returns the plaintext token ONCE; the
 * queue only ever stores its hash. Registering an existing id rotates the token
 * and keeps the records already queued for it — rotation must not lose mail.
 */
export function registerReceiver({ id, label, token, host, now = Date.now() }) {
  if (!isSafeId(id)) throw new Error('receiver id must match [A-Za-z0-9._:-]{1,160}');
  const secret = typeof token === 'string' && token.trim() !== '' ? token.trim() : randomBytes(32).toString('hex');
  if (!/^[a-zA-Z0-9._-]{24,256}$/.test(secret)) throw new Error('receiver token must be 24-256 url-safe characters');
  const file = join(dirs().receivers, `${id}.json`);
  const existing = readJson(file);
  const record = {
    version: 1,
    id,
    label: typeof label === 'string' && label.trim() !== '' ? label.trim() : (existing?.label ?? id),
    ...(typeof host === 'string' && host.trim() !== '' ? { host: host.trim() } : {}),
    tokenSha256: sha256(secret).toString('hex'),
    createdAt: existing?.createdAt ?? new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
  writeJsonAtomic(file, record);
  return { receiver: { ...record, tokenSha256: undefined }, token: secret };
}

/** All registered receivers, without their secrets. */
export function listReceivers() {
  return listJson(dirs().receivers).map(({ tokenSha256, ...rest }) => rest);
}

/** One receiver's registration (includes the hash) or undefined. */
export function readReceiver(id) {
  if (!isSafeId(id)) return undefined;
  return readJson(join(dirs().receivers, `${id}.json`));
}

/**
 * Constant-time check of a receiver's own token. Loopback alone is not user
 * scoped on a shared machine, so every receiver proves which registration it
 * holds before it may claim or acknowledge anything.
 */
export function verifyReceiverToken(id, token) {
  if (!isSafeId(id) || typeof token !== 'string' || token === '') return false;
  let record;
  try { record = readReceiver(id); } catch { return false; }
  if (!record || typeof record.tokenSha256 !== 'string') return false;
  let expected;
  try { expected = Buffer.from(record.tokenSha256, 'hex'); } catch { return false; }
  if (expected.length !== 32) return false;
  const actual = sha256(token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// ---------- dispatch routes (written before the task id exists) ----------

/**
 * Record that `dispatchId` belongs to `receiverId` / `codexThreadId`.
 *
 * Called by the hub at the START of a notify dispatch, i.e. before any job id
 * exists, so a restart in the middle of spawn can still confirm the dispatch as
 * lost instead of forgetting it. The adapter keeps its own copy of the same
 * binding for the same reason.
 */
export function writeRoute({ dispatchId, receiverId, codexThreadId, jobId, cwd, source, now = Date.now() }) {
  if (!isSafeId(dispatchId)) throw new Error('dispatchId must match [A-Za-z0-9._:-]{1,160}');
  if (!isSafeId(receiverId)) throw new Error('receiverId must match [A-Za-z0-9._:-]{1,160}');
  const file = join(dirs().routes, `${dispatchId}.json`);
  const existing = readJson(file);
  const route = {
    version: 1,
    dispatchId,
    receiverId,
    ...(typeof codexThreadId === 'string' && codexThreadId !== '' ? { codexThreadId } : {}),
    ...(typeof jobId === 'string' && jobId !== '' ? { jobId } : (existing?.jobId ? { jobId: existing.jobId } : {})),
    ...(typeof cwd === 'string' && cwd !== '' ? { cwd } : {}),
    ...(typeof source === 'string' && source !== '' ? { source } : {}),
    createdAt: existing?.createdAt ?? new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    // True once a terminal record exists for this dispatch; restart recovery
    // uses it to tell "still running when we died" from "already reported".
    ...(existing?.settled === true ? { settled: true } : {}),
  };
  writeJsonAtomic(file, route);
  return route;
}

export function readRoute(dispatchId) {
  if (!isSafeId(dispatchId)) return undefined;
  return readJson(join(dirs().routes, `${dispatchId}.json`));
}

export function listRoutes() {
  return listJson(dirs().routes);
}

/** Mark a route as reported so a restart never enqueues a second receipt. */
export function markRouteSettled(dispatchId, jobId, now = Date.now()) {
  const route = readRoute(dispatchId);
  if (!route) return undefined;
  const next = {
    ...route,
    settled: true,
    ...(typeof jobId === 'string' && jobId !== '' ? { jobId } : {}),
    settledAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
  writeJsonAtomic(join(dirs().routes, `${dispatchId}.json`), next);
  return next;
}

// ---------- records (the durable receipts) ----------

function recordFile(jobId) {
  if (!isSafeId(jobId)) throw new Error('job id must match [A-Za-z0-9._:-]{1,160}');
  return join(dirs().records, `${jobId}.json`);
}

export function readRecord(jobId) {
  if (!isSafeId(jobId)) return undefined;
  return readJson(recordFile(jobId));
}

export function listRecords({ receiverId, state } = {}) {
  const all = listJson(dirs().records);
  return all.filter((rec) => (receiverId === undefined || rec.receiverId === receiverId)
    && (state === undefined || rec.state === state));
}

/**
 * Persist a terminal receipt. Idempotent by job id: a second call for the same
 * job (the publish loop runs on every state change) returns the stored record
 * untouched, so a receipt is never queued twice and never overwritten by a
 * later, emptier view of the same job.
 *
 * Returns { record, created }.
 */
export function enqueueNotification(record, { now = Date.now() } = {}) {
  if (!record || !isSafeId(record.jobId)) throw new Error('a notification needs a job id');
  const file = recordFile(record.jobId);
  const existing = readJson(file);
  if (existing) return { record: existing, created: false };
  const stored = {
    version: 1,
    ...record,
    state: 'pending',
    attempts: 0,
    failures: 0,
    failureLog: [],
    createdAt: record.createdAt ?? new Date(now).toISOString(),
    queuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + NOTIFY_RETENTION_MS).toISOString(),
    lease: null,
    deliveredAt: null,
  };
  writeJsonAtomic(file, stored);
  return { record: stored, created: true };
}

/**
 * Build and persist a receipt straight from a terminal job view. Used by the
 * normal settle path, by cancel/timer outcomes, by a failed start and by
 * restart recovery — one code path, so no terminal cause can be forgotten.
 */
export function enqueueTerminal(view, route, { cause, now = Date.now() } = {}) {
  const record = terminalRecord(view, {
    receiverId: route.receiverId,
    dispatchId: route.dispatchId,
    codexThreadId: route.codexThreadId,
    source: route.source,
    cause,
    now,
  });
  const result = enqueueNotification(record, { now });
  if (result.created) markRouteSettled(route.dispatchId, record.jobId, now);
  return result;
}

function saveRecord(record) {
  writeJsonAtomic(recordFile(record.jobId), record);
  return record;
}

/**
 * Whether a record currently carries an UNEXPIRED lease.
 *
 * Expiry is a one-way door: once `until` has passed, that lease can never be
 * extended. This is what stops a stalled receiver from renewing itself back to
 * life after another owner has already taken the record over — or after the
 * record has sat unclaimed long enough that someone else deserves a turn.
 */
function leaseLive(record, now) {
  const until = record?.lease?.until ? Date.parse(record.lease.until) : NaN;
  return Number.isFinite(until) && until > now;
}

/** Canonical owner token saved on a lease (bounded, never empty). */
function normalizeOwner(owner, fallback) {
  const text = typeof owner === 'string' ? owner.trim() : '';
  const value = text === '' ? String(fallback ?? '') : text;
  return value.slice(0, 120);
}

/**
 * True only when `owner` holds the record's CURRENT, unexpired lease.
 *
 * Both halves matter. Checking only the owner would let a stale holder act on a
 * record whose lease lapsed and was re-claimed by a new attempt; checking only
 * liveness would let a different attempt piggyback on someone else's lease.
 */
function leaseHeldBy(record, owner, now) {
  if (!record?.lease) return false;
  if (record.lease.owner !== normalizeOwner(owner, '')) return false;
  return leaseLive(record, now);
}

/**
 * Whether a record is still inside its post-failure delay window.
 *
 * `failNotification` sets `retryAfter`, so a chat that is busy or unreachable is
 * retried after a pause instead of being re-claimed in the same tick. Records
 * with no `retryAfter` (never failed, or written by an older build) are always
 * eligible, which is what keeps this compatible with existing queue files.
 */
function waitingForRetry(record, now) {
  const at = record?.retryAfter ? Date.parse(record.retryAfter) : NaN;
  return Number.isFinite(at) && at > now;
}

/** The error a stale (expired or superseded) lease holder gets. */
function staleLeaseError(message) {
  const error = new Error(message);
  error.code = 'ESTALE';
  return error;
}

/**
 * Claim up to `limit` deliverable records for one receiver.
 *
 * A pending record with an expired lease is claimable again (restart/retry),
 * which is how a receiver that died mid-delivery gets the receipt back.
 */
export function claimNotifications(receiverId, { owner, limit = 5, leaseMs = NOTIFY_LEASE_MS, now = Date.now() } = {}) {
  if (!isSafeId(receiverId)) throw new Error('receiver id must match [A-Za-z0-9._:-]{1,160}');
  // An owner is mandatory: the lease is the only thing that later authorises a
  // renew/ack/fail, and an anonymous claim could never be fenced off.
  const leaseOwner = normalizeOwner(owner, '');
  if (leaseOwner === '') throw new Error('a claim needs an owner token (a fresh UUID per attempt)');
  const capped = Math.max(1, Math.min(NOTIFY_CLAIM_MAX, Number(limit) || 1));
  const held = [];
  const candidates = listRecords({ receiverId, state: 'pending' })
    // A record waiting out its retry delay is skipped, not waited for: another
    // receipt may be perfectly deliverable in the meantime, and a single chat
    // that is busy must not hold up the whole queue.
    .filter((rec) => !leaseLive(rec, now) && !waitingForRetry(rec, now))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .slice(0, capped);
  for (const candidate of candidates) {
    // Re-read right before writing: the claim is the only mutation that makes
    // two receivers race, so it must act on the freshest copy.
    const fresh = readRecord(candidate.jobId);
    if (!fresh || fresh.state !== 'pending' || leaseLive(fresh, now)) continue;
    const claimed = saveRecord({
      ...fresh,
      attempts: (Number(fresh.attempts) || 0) + 1,
      lastAttemptAt: new Date(now).toISOString(),
      lease: {
        owner: leaseOwner,
        until: new Date(now + Math.max(5_000, Number(leaseMs) || NOTIFY_LEASE_MS)).toISOString(),
        claimedAt: new Date(now).toISOString(),
      },
    });
    held.push(claimed);
  }
  return held;
}

/**
 * Extend leases the caller STILL holds.
 *
 * Renewal is the only way a lease outlives its original window, and it is
 * deliberately strict:
 *
 *   - a record this receiver does not own, or that is no longer pending, is
 *     silently skipped (it is not the caller's business);
 *   - a record whose lease belongs to a DIFFERENT owner is skipped — a stale
 *     holder must not be able to extend a lease that has passed to someone else;
 *   - an EXPIRED lease is never revived, even for the same owner. Expiry is the
 *     fence that lets another attempt take over; reviving it would let a stalled
 *     receiver resurrect a claim that was already forfeited.
 *
 * The caller is expected to compare the returned ids with what it asked for:
 * anything missing means "you no longer hold that job" (see `renewLost`).
 *
 * @returns {string[]} ids actually renewed
 */
export function renewNotifications(receiverId, jobIds, { owner, leaseMs = NOTIFY_LEASE_MS, now = Date.now() } = {}) {
  const leaseOwner = normalizeOwner(owner, '');
  if (leaseOwner === '') throw new Error('a renew needs an owner token');
  const renewed = [];
  for (const jobId of Array.isArray(jobIds) ? jobIds : []) {
    if (!isSafeId(jobId)) continue;
    const record = readRecord(jobId);
    if (!record || record.receiverId !== receiverId || record.state !== 'pending') continue;
    if (!leaseHeldBy(record, leaseOwner, now)) continue;
    renewed.push(saveRecord({
      ...record,
      lease: {
        owner: record.lease.owner,
        until: new Date(now + Math.max(5_000, Number(leaseMs) || NOTIFY_LEASE_MS)).toISOString(),
        claimedAt: record.lease.claimedAt ?? null,
        renewedAt: new Date(now).toISOString(),
      },
    }).jobId);
  }
  return renewed;
}

/**
 * Which of `jobIds` the caller NO LONGER holds.
 *
 * Used by a heartbeat: a job that cannot be renewed has been taken over or has
 * settled, so the attempt must stop working on it (in particular it must not
 * start a turn for it and must not report anything for it).
 */
export function renewLost(receiverId, jobIds, { owner, now = Date.now() } = {}) {
  const leaseOwner = normalizeOwner(owner, '');
  const lost = [];
  for (const jobId of Array.isArray(jobIds) ? jobIds : []) {
    if (!isSafeId(jobId)) { continue; }
    const record = readRecord(jobId);
    if (!record || record.receiverId !== receiverId || record.state !== 'pending' || !leaseHeldBy(record, leaseOwner, now)) {
      lost.push(jobId);
    }
  }
  return lost;
}

/**
 * Record that a turn MAY have been submitted but nobody could confirm it.
 *
 * This is the durable half of the "response lost" rule. In memory it is enough
 * for one process to remember the doubt; across a restart it is not, and the
 * failure mode of forgetting is severe: the next attempt would happily submit
 * the receipt a second time into a real chat.
 *
 * The flag is written while the attempt still holds its lease, and it is only
 * cleared by an ACK (delivered) — never by a timeout — so the doubt cannot be
 * aged away. A later attempt that finds a still-unconfirmed record must VERIFY
 * (read the thread) before it may submit; it may not treat "no marker" as proof
 * that nothing was sent, because the previous submit may still be in flight.
 *
 * @returns {object|undefined} the updated record
 */
export function markUnverified(receiverId, jobId, detail, { owner, now = Date.now() } = {}) {
  if (!isSafeId(jobId)) throw new Error('job id must match [A-Za-z0-9._:-]{1,160}');
  const record = readRecord(jobId);
  // A record owned by ANOTHER receiver must be indistinguishable from one that
  // does not exist: returning it (the previous behaviour) both leaked another
  // tenant's record through HTTP 200 and told the caller the id was real. The
  // ownership check is folded into the not-found path on purpose.
  if (!record || record.receiverId !== receiverId) return undefined;
  // A settled record is not an error and carries no secret; it is simply not
  // worth marking, so the caller gets it back unchanged (this keeps the
  // pre-existing behaviour for our OWN records).
  if (record.state !== 'pending') return record;
  if (!leaseHeldBy(record, owner, now)) {
    throw staleLeaseError('this delivery attempt no longer holds the lease for this notification');
  }
  return saveRecord({
    ...record,
    // Survives restarts; cleared only by ackNotification().
    submittedUnverified: {
      at: new Date(now).toISOString(),
      owner: normalizeOwner(owner, ''),
      detail: typeof detail === 'string' ? detail.slice(0, 700) : 'the submit outcome could not be confirmed',
    },
  });
}

/** True when a record carries an unconfirmed submit (see markUnverified). */
export function isUnverified(record) {
  return record?.submittedUnverified !== undefined && record?.submittedUnverified !== null;
}

/**
 * Clear the unconfirmed-submit flag WITHOUT delivering.
 *
 * Used only when a verification read positively proves the receipt is absent
 * (or the chat is confirmed writable and definitely never received the turn).
 * Kept separate from ack so the caller must state that proof explicitly.
 */
export function clearUnverified(receiverId, jobId, { owner, now = Date.now() } = {}) {
  if (!isSafeId(jobId)) throw new Error('job id must match [A-Za-z0-9._:-]{1,160}');
  const record = readRecord(jobId);
  // Same rule as markUnverified: another receiver's record is reported exactly
  // like a missing one, so the endpoint cannot be used to probe which job ids
  // exist on this hub.
  if (!record || record.receiverId !== receiverId) return undefined;
  if (record.state !== 'pending') return record;
  // Fenced like every other mutation: only the attempt that currently holds the
  // record may decide the doubt is resolved. Clearing someone else's marker
  // would let a stale holder invite a resubmit.
  if (!leaseHeldBy(record, owner, now)) {
    throw staleLeaseError('this delivery attempt no longer holds the lease for this notification');
  }
  if (!isUnverified(record)) return record;
  const { submittedUnverified, ...rest } = record;
  return saveRecord({ ...rest, unverifiedClearedAt: new Date(now).toISOString() });
}

/** True when `owner` currently holds a live lease on `jobId`. */
export function holdsLease(receiverId, jobId, { owner, now = Date.now() } = {}) {
  if (!isSafeId(jobId)) return false;
  const record = readRecord(jobId);
  if (!record || record.receiverId !== receiverId || record.state !== 'pending') return false;
  return leaseHeldBy(record, owner, now);
}

/**
 * Mark a receipt delivered. `receipt` records what the receiver observed (the
 * marker it found in the chat, the turn id, timings) so an operator can prove
 * the delivery later without trusting the daemon's log.
 */
export function ackNotification(receiverId, jobId, { owner, receipt, now = Date.now() } = {}) {
  if (!isSafeId(jobId)) throw new Error('job id must match [A-Za-z0-9._:-]{1,160}');
  const record = readRecord(jobId);
  // A record that belongs to ANOTHER receiver must answer exactly like a record
  // that does not exist. Any distinct answer ("belongs to another receiver",
  // or a different status code) would let one registered receiver probe which
  // job ids exist on this hub — a cross-tenant existence oracle. The ownership
  // check is therefore folded into the not-found path instead of being a
  // separate, more descriptive error.
  if (!record || record.receiverId !== receiverId) {
    const error = new Error('no such notification');
    error.code = 'ENOENT';
    throw error;
  }
  // A duplicate ACK is a SUCCESS, and this check deliberately runs BEFORE the
  // lease fence: the common case is exactly this — the receipt was committed,
  // the ACK was written, and the response was lost, so the receiver retries. Its
  // lease is gone by then (the ACK clears it), and answering 409 would make a
  // correct delivery look like a failure.
  if (record.state === 'delivered') return record;
  // Everything else must come from the CURRENT lease holder. A late ACK from an
  // attempt whose lease lapsed must not mark a receipt delivered that another
  // receiver is still working on.
  if (!leaseHeldBy(record, owner, now)) {
    throw staleLeaseError('this delivery attempt no longer holds the lease for this notification');
  }
  return saveRecord({
    ...record,
    state: 'delivered',
    deliveredAt: new Date(now).toISOString(),
    lease: null,
    delivery: {
      ...(receipt && typeof receipt === 'object' ? receipt : {}),
      ackedAt: new Date(now).toISOString(),
    },
  });
}

/**
 * Record a failed delivery attempt and leave the receipt pending. The explicit
 * log is the difference between "still waiting" and "been failing for days":
 * the next attempt, and any operator looking at the queue, sees why.
 */
/**
 * Report a failed attempt and release the lease for the next one.
 *
 * Fenced exactly like `ackNotification`, and for the same reason: a late "it
 * failed" from a superseded attempt must not clear a NEW attempt's lease. That
 * was the concrete bug this rule closes — an old holder reporting a failure
 * would hand the record back to the queue while the new holder was mid-delivery,
 * and two receivers would then write the same receipt.
 *
 * A record that already settled (delivered/expired) is returned untouched, so a
 * late failure cannot downgrade a delivered receipt.
 *
 * @returns {object|null} the updated record, or null when it is not this
 *   receiver's (the caller turns that into a 404).
 * @throws when this receiver owns it but does not hold the current lease (409).
 */
export function failNotification(receiverId, jobId, error, { owner, now = Date.now(), retryDelayMs = NOTIFY_RETRY_DELAY_MS } = {}) {
  if (!isSafeId(jobId)) throw new Error('job id must match [A-Za-z0-9._:-]{1,160}');
  const record = readRecord(jobId);
  if (!record) return undefined;
  if (record.receiverId !== receiverId) return undefined;
  // Already settled: reporting a failure now is meaningless but harmless. It
  // must NOT clear anything or count as a new failure.
  if (record.state !== 'pending') return record;
  if (!leaseHeldBy(record, owner, now)) {
    throw staleLeaseError('this delivery attempt no longer holds the lease for this notification');
  }
  const message = typeof error === 'string' && error.trim() !== '' ? error.trim().slice(0, 700) : 'delivery failed';
  const log = Array.isArray(record.failureLog) ? record.failureLog.slice(-(MAX_FAILURE_LOG - 1)) : [];
  log.push({ at: new Date(now).toISOString(), owner: normalizeOwner(owner, ''), error: message });
  return saveRecord({
    ...record,
    failures: (Number(record.failures) || 0) + 1,
    lastError: message,
    failureLog: log,
    lease: null,
    failedAt: new Date(now).toISOString(),
    // The retry pause lives in the RECORD, not in a receiver's memory: a busy
    // chat must still be backed off from after the receiver restarts.
    retryAfter: new Date(now + Math.max(0, Number(retryDelayMs) || 0)).toISOString(),
  });
}

/**
 * Expire receipts nobody acknowledged within the retention window. The record
 * is kept (state `expired`, with its failure log) so the loss is visible rather
 * than silently dropped, then pruned long after.
 */
export function expireNotifications({ now = Date.now() } = {}) {
  const expired = [];
  for (const record of listRecords({ state: 'pending' })) {
    const until = Date.parse(record.expiresAt ?? '');
    if (!Number.isFinite(until) || now < until) continue;
    expired.push(saveRecord({
      ...record,
      state: 'expired',
      lease: null,
      expiredAt: new Date(now).toISOString(),
    }).jobId);
  }
  return expired;
}

/** Drop expired records once their diagnostic window has passed. */
export function pruneExpired({ now = Date.now() } = {}) {
  let removed = 0;
  for (const record of listRecords({ state: 'expired' })) {
    const at = Date.parse(record.expiredAt ?? record.createdAt ?? '');
    if (Number.isFinite(at) && now - at > EXPIRED_KEEP_MS) {
      try { rmSync(recordFile(record.jobId), { force: true }); removed += 1; } catch { /* best effort */ }
    }
  }
  return removed;
}

/** Counts for the panel and for the daemon's status line. */
export function notificationStats({ now = Date.now() } = {}) {
  const all = listRecords();
  const stats = { pending: 0, delivered: 0, expired: 0, leased: 0, failing: 0, oldestPendingAt: null };
  for (const record of all) {
    if (record.state === 'pending') {
      stats.pending += 1;
      if (leaseLive(record, now)) stats.leased += 1;
      if ((Number(record.failures) || 0) > 0) stats.failing += 1;
      const created = Date.parse(record.createdAt ?? '');
      if (Number.isFinite(created) && (stats.oldestPendingAt === null || created < Date.parse(stats.oldestPendingAt))) {
        stats.oldestPendingAt = record.createdAt;
      }
    } else if (record.state === 'delivered') stats.delivered += 1;
    else if (record.state === 'expired') stats.expired += 1;
  }
  stats.total = all.length;
  return stats;
}

/**
 * Restart recovery: every route with no terminal record whose job the live
 * registry does not know is confirmed LOST and queued as such.
 *
 * "Not known by the live registry" is the whole point — the hub's job map is
 * per-process, so after a restart an in-flight task cannot be resumed and must
 * not be silently forgotten. Nothing is re-run: the receipt says the task did
 * not finish, and the user decides.
 *
 * @param {{liveJobIds?: Set<string>, now?: number}} options
 * @returns {string[]} job/dispatch ids that were confirmed lost
 */
export function confirmLostRoutes({ liveJobIds = new Set(), now = Date.now() } = {}) {
  const confirmed = [];
  for (const route of listRoutes()) {
    if (route.settled === true) continue;
    if (typeof route.jobId === 'string' && liveJobIds.has(route.jobId)) continue;
    if (typeof route.jobId === 'string' && readRecord(route.jobId)) {
      // A record exists but the route was never marked settled (crash between
      // the two writes): mark it now instead of queueing a second receipt.
      markRouteSettled(route.dispatchId, route.jobId, now);
      continue;
    }
    const syntheticId = typeof route.jobId === 'string' && route.jobId !== '' ? route.jobId : `dispatch-${route.dispatchId}`;
    const view = {
      id: syntheticId,
      status: 'failed',
      error: 'the DSH hub restarted while this task was still running, so its result was lost. '
        + 'The task was NOT re-run automatically.',
      cwd: route.cwd,
      startedAt: route.createdAt ?? null,
      endedAt: new Date(now).toISOString(),
      disposing: false,
    };
    enqueueTerminal(view, route, { cause: 'lost', now });
    confirmed.push(syntheticId);
  }
  return confirmed;
}

/** Test helper: is the queue directory present at all? */
export function notifyQueueExists() {
  try { return statSync(notifyRoot()).isDirectory(); } catch { return false; }
}
