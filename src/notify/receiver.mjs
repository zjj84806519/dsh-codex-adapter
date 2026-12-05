// The notification receiver daemon: one long-lived Node process per machine
// (Windows Task Scheduler or Linux `systemd --user`) that pulls this
// receiver's undelivered task-end receipts from the hub and delivers them into
// the originating Codex chat.
//
// Its whole contract with the hub is HTTP ON THE EXISTING LOOPBACK PORT: claim,
// renew, ack, fail. No new inbound listener, no second app-server, no new port.
// The chat side is the local `codex app-server proxy` stdio pipe.
//
// Failure philosophy: NOTHING is dropped because the chat is busy, archived,
// momentarily unreadable or because the app-server is down. The receipt stays
// pending at the hub (which keeps it for 7 days), the daemon reports the
// failure with a readable reason, and it tries again on the next poll.
//
// LEASES are the safety property. Each delivery attempt takes its own fresh
// UUID `owner`, holds the record for 180 s and renews every 30 s. Before the
// only irreversible action in this process — `turn/start` — the attempt
// re-confirms it still holds the lease. If it does not, it abandons the job
// without writing to the chat and without reporting anything to the hub for it:
// a superseded attempt must not be able to speak for the record any more.

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { connectAppServer } from './app-server-rpc.mjs';
import { DELIVERY_OUTCOME, deliverReceipt } from './deliver.mjs';
import { notifyBindingFile, readNotifyBinding } from './receiver-binding.mjs';

/**
 * The monotonic clock used for lease-deadline arithmetic.
 *
 * `performance.now()` is monotonic and unaffected by wall-clock adjustments;
 * it is the only correct source for "is the lease still alive" once the hub has
 * told us how much lease there was.
 */
function defaultMonotonic() {
  const perf = globalThis.performance;
  if (perf && typeof perf.now === 'function') return () => perf.now();
  return () => Number(process.hrtime.bigint() / 1_000_000n);
}

/** Poll cadence when everything is healthy. */
export const DEFAULT_POLL_MS = 5_000;
/** Backoff ceiling while the hub or the app-server is down. */
export const MAX_BACKOFF_MS = 60_000;
/** Lease length asked of the hub; renewed well before it lapses. */
export const LEASE_SECONDS = 180;
/** Rename cadence: a third of the lease, so two renewals may be lost safely. */
/**
 * Renew cadence: 30 s against a 180 s lease.
 *
 * The requirement is a renewal every 30 s, and the margin is deliberate: five
 * consecutive renewals may be lost before the lease lapses, so a slow hub or a
 * brief network hiccup cannot hand the record to another attempt while this one
 * is still working on it.
 */
export const RENEW_EVERY_MS = 30_000;
/** A heartbeat that cannot renew says so; this is the interval it checks at. */
export const DEFAULT_RETRY_DELAY_SECONDS = 30;

/**
 * A REF'D sleep: this timer is what keeps the daemon alive while it waits for
 * the next poll. An unref'd one lets Node exit the moment the queue is empty,
 * which turns "nothing to deliver right now" into "the receiver is gone".
 */
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Read the receiver token that proves this process is that receiver. */
export function receiverTokenFrom(binding) {
  if (typeof binding?.receiver_token === 'string' && binding.receiver_token.trim() !== '') {
    return binding.receiver_token.trim();
  }
  // An explicit override wins over the binding file.
  const env = process.env.DSH_NOTIFY_TOKEN;
  if (typeof env === 'string' && env.trim() !== '') return env.trim();
  const file = process.env.DSH_NOTIFY_TOKEN_FILE
    ?? join(homedir(), '.config', 'dsh-adapter', 'notify-token');
  try {
    const value = readFileSync(file, 'utf8').trim();
    if (value !== '') return value;
  } catch { /* fall through to the binding file */ }
  // `readNotifyBinding()` deliberately does NOT expose the token: the dispatching
  // side must never see a receiver's credential. The service entry point, which
  // IS the receiver, therefore reads its own token from the binding file here.
  // Without this the daemon could never start from an installer-written
  // notify.json (it failed with "a receiver token is required").
  try {
    const raw = JSON.parse(readFileSync(notifyBindingFile(), 'utf8'));
    const token = typeof raw?.receiver_token === 'string' ? raw.receiver_token.trim() : '';
    return token === '' ? undefined : token;
  } catch {
    return undefined;
  }
}

/**
 * Hub client for the receiver side.
 *
 * `hubUrl` is the adapter's existing base (e.g. http://127.0.0.1:17446); the
 * queue lives under the same /_dsh/dsh-adapter prefix as every other route.
 *
 * Errors carry the HTTP status so the caller can tell "you lost the lease"
 * (409) from "the hub is unreachable" (anything else): the first means abandon
 * the job, the second means retry later.
 */
export function createHubNotifyClient({ hubUrl, hubToken, receiverId, receiverToken, fetchImpl = fetch, timeoutMs = 30_000 }) {
  const base = String(hubUrl ?? '').replace(/\/+$/, '');
  if (base === '') throw new Error('a hub url is required');
  const call = async (path, body) => {
    const res = await fetchImpl(`${base}/_dsh/dsh-adapter/notify${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(hubToken ? { 'x-dsh-adapter-token': hubToken } : {}),
        'x-dsh-notify-token': receiverToken ?? '',
      },
      body: JSON.stringify({ receiver_id: receiverId, ...body }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let parsed;
    try { parsed = text === '' ? {} : JSON.parse(text); }
    catch { throw new Error(`hub notify ${path} → ${res.status}: ${text.slice(0, 200)}`); }
    if (!res.ok || parsed.ok === false) {
      const error = new Error(parsed.error ?? `hub notify ${path} failed (${res.status})`);
      error.status = res.status;
      error.code = parsed.code;
      throw error;
    }
    return parsed;
  };
  return {
    claim: ({ owner, limit }) => call('/claim', { owner, limit, lease_seconds: LEASE_SECONDS }),
    renew: ({ owner, jobIds }) => call('/renew', { owner, job_ids: jobIds, lease_seconds: LEASE_SECONDS }),
    ack: ({ owner, jobId, receipt }) => call('/ack', { owner, job_id: jobId, receipt }),
    fail: ({ owner, jobId, error, retryAfterSeconds }) => call('/fail', {
      owner, job_id: jobId, error,
      ...(retryAfterSeconds === undefined ? {} : { retry_after_seconds: retryAfterSeconds }),
    }),
    unverified: ({ owner, jobId, detail }) => call('/unverified', { owner, job_id: jobId, detail }),
    clearUnverified: ({ owner, jobId }) => call('/clear-unverified', { owner, job_id: jobId }),
  };
}

/**
 * One serialized lease-renewal channel for a single delivery attempt.
 *
 * Everything that wants to renew this attempt's lease goes through the SAME
 * queue: the periodic timer and the pre-`turn/start` confirmation. That is the
 * point of this object, and it is not cosmetic — renewing from two places
 * concurrently means two `renew` requests race, the later response can arrive
 * first, and a stale "lost" reply can mark an attempt dead while a valid lease
 * is still held (or vice versa).
 *
 * Guarantees:
 *   - at most ONE renewal is in flight at any moment (`running` guard);
 *   - `renewNow()` joins the in-flight renewal instead of starting a second one,
 *     so a caller that needs a fresh answer can never overlap the timer;
 *   - `stop()` cancels the timer and waits for the in-flight renewal to settle,
 *     so nothing outlives the attempt that owns it;
 *   - losing the lease latches `lostLease = true` PERMANENTLY. A lapsed or
 *     superseded lease is never revived, by this attempt or any other.
 *
 * `lostLease` is deliberately also set when a renewal *fails* (e.g. the hub is
 * unreachable): not being able to confirm the lease is a reason not to write,
 * which is the conservative direction.
 */
export function createLeaseHeartbeat({
  renew, owner, jobIds, intervalMs = RENEW_EVERY_MS, log = () => {}, onLost = () => {},
  // Injectable so tests drive the clock without waiting in real time.
  setTimer = (fn, ms) => setInterval(fn, ms),
  clearTimer = (handle) => clearInterval(handle),
}) {
  let timer;
  let stopped = false;
  let inFlight = null;
  const state = { lostLease: false, lost: [], renewals: 0, failures: 0, stopped: false };

  /** Mark the attempt dead (idempotent: the first reason is the one kept). */
  const lose = (ids, why) => {
    if (state.lostLease) return;
    state.lostLease = true;
    state.lost = [...ids];
    log(`lost the lease for ${ids.join(', ')}: ${why}`);
    try { onLost([...ids]); } catch { /* a listener must not break the channel */ }
  };

  /**
   * The one and only renewal body. Never called concurrently with itself:
   * `renewNow` and the timer both funnel through `runOnce`.
   */
  const runOnce = () => {
    if (stopped) return Promise.resolve({ ok: false, reason: 'stopped' });
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        const reply = await renew({ owner, jobIds });
        if (stopped) return { ok: false, reason: 'stopped' };
        state.renewals += 1;
        const renewed = Array.isArray(reply?.renewed) ? reply.renewed : [];
        const lost = Array.isArray(reply?.lost) ? reply.lost : jobIds.filter((id) => !renewed.includes(id));
        if (lost.length > 0) {
          lose(lost, 'the hub did not renew it');
          return { ok: false, reason: 'lost', lost };
        }
        return { ok: true };
      } catch (err) {
        state.failures += 1;
        if (!stopped) lose(jobIds, `could not renew (${err?.message ?? err})`);
        return { ok: false, reason: 'error', error: err };
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };

  return {
    state,
    start() {
      if (timer !== undefined || stopped) return;
      timer = setTimer(() => { void runOnce(); }, intervalMs);
      timer?.unref?.();
    },
    /**
     * Renew now, sharing the in-flight request with the timer.
     *
     * Returns {ok:true} only when the hub confirmed the lease for every job;
     * any other outcome means "do not write".
     */
    renewNow: runOnce,
    get lostLease() { return state.lostLease; },
    get stopped() { return stopped; },
    async stop() {
      stopped = true;
      state.stopped = true;
      if (timer !== undefined) { clearTimer(timer); timer = undefined; }
      if (inFlight) { try { await inFlight; } catch { /* already reported */ } }
    },
  };
}

/**
 * Check that a `/notify/unverified` response proves the marker was written for
 * exactly the record this attempt is delivering.
 *
 * Returns `undefined` when the proof holds, or a short reason when it does not.
 * This is deliberately strict: the marker is what makes a restart safe, so
 * accepting an unverified 200 would reintroduce the very gap it exists to close.
 */
export function verifyMarkerWrite(reply, { jobId, receiverId, owner }) {
  // The ENVELOPE must prove a successful write before the record is even
  // examined. Previously a body with no `ok` at all, or `ok: "false"` (a string),
  // was accepted, so an error-shaped reply still authorised a turn.
  if (reply === null || typeof reply !== 'object' || Array.isArray(reply)) {
    return 'the hub did not return a JSON object';
  }
  if (reply.ok !== true) {
    // Strict identity: only the boolean true proves success. `"true"`, `1` and a
    // missing field are all refusals.
    return `the hub response did not report ok:true (got ${JSON.stringify(reply.ok)})`;
  }
  const record = reply.record;
  if (record === undefined || record === null || typeof record !== 'object' || Array.isArray(record)) {
    return 'the response carried no record';
  }
  // A write that has already settled is not a pending marker: this attempt must
  // not start a turn against a record somebody else finished.
  if (record.state !== 'pending') {
    return `the record is ${String(record.state ?? '(no state)')}, not pending`;
  }
  if (record.jobId !== jobId) return `the response was for job ${String(record.jobId)}`;
  if (record.receiverId !== receiverId) return `the response was for receiver ${String(record.receiverId)}`;
  const marked = record.submittedUnverified;
  if (marked === undefined || marked === null) return 'the record does not carry the pending-submit marker';
  const markedOwner = typeof marked === 'object' ? marked.owner : undefined;
  if (markedOwner !== owner) return 'the marker was written by a different delivery attempt';
  // The lease that comes back with the record must still be OURS. If another
  // attempt holds it, this one has been superseded and must not submit — even
  // though the marker names us (both facts have to agree).
  const leaseOwner = record.lease?.owner;
  if (leaseOwner !== owner) {
    return `the record is leased to ${String(leaseOwner ?? '(nobody)')}, not to this attempt`;
  }
  return undefined;
}

/**
 * Turn the hub's lease answer into a CONSERVATIVE local deadline.
 *
 * Why this exists: the hub reports `lease.until` on ITS clock and `server_now_ms`
 * on the same clock. The receiver must not compare those with its own
 * `Date.now()` — a Windows desktop and S1 routinely disagree by seconds, and a
 * skewed local clock would either block healthy deliveries or allow a turn on an
 * expired lease.
 *
 * Instead:
 *   remaining = (leaseUntil - serverNow) - rtt
 * where `rtt` is measured with the LOCAL MONOTONIC clock (immune to wall-clock
 * jumps), and the result is converted into a monotonic local deadline. Every
 * later check is `monotonicNow() < deadlineMono`.
 *
 * Returns {ok:true, remainingMs, deadlineMono} or {ok:false, reason}.
 *
 * @param {{leaseUntilMs:number, serverNowMs:number, rttMs:number, monotonicNow:number}} a
 */
export function leaseDeadlineFrom({
  leaseUntilMs, serverNowMs, rttMs, monotonicNow,
  // The window this attempt asked the hub for. The hub must not report more
  // lease remaining than that; doing so means the reply is not about our claim.
  leaseWindowMs = LEASE_SECONDS * 1000,
}) {
  // Every input is validated as a number BEFORE any arithmetic. `undefined`,
  // `null`, `''`, booleans and numeric strings are all rejected: a value that
  // had to be coerced is not evidence of anything.
  for (const [name, value] of [['leaseUntilMs', leaseUntilMs], ['serverNowMs', serverNowMs]]) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { ok: false, reason: `${name} was not a finite number` };
    }
  }
  if (!Number.isSafeInteger(serverNowMs)) {
    return { ok: false, reason: 'serverNowMs was not a safe integer' };
  }
  // The hub stamps `server_now_ms` with Date.now(), so it must be a valid Date.
  if (serverNowMs <= 0 || !Number.isFinite(new Date(serverNowMs).getTime())) {
    return { ok: false, reason: 'serverNowMs was outside the valid Date range' };
  }
  // A negative or non-finite round trip is an impossible clock reading, not
  // "zero elapsed". Clamping it would hide a broken monotonic source.
  if (typeof rttMs !== 'number' || !Number.isFinite(rttMs) || rttMs < 0) {
    return { ok: false, reason: 'the round-trip measurement was negative or not a finite number' };
  }
  if (typeof monotonicNow !== 'number' || !Number.isFinite(monotonicNow)) {
    return { ok: false, reason: 'no monotonic clock' };
  }
  const untilIsValid = Number.isFinite(leaseUntilMs) && Number.isFinite(new Date(leaseUntilMs).getTime());
  if (!untilIsValid) return { ok: false, reason: 'lease.until was not a valid timestamp' };
  // Remaining lease AT THE HUB'S SAMPLE must be positive and no longer than the
  // window we requested. Both bounds are checked before the round trip is
  // subtracted, so an implausible reply is rejected on its own terms.
  const remainingAtSample = leaseUntilMs - serverNowMs;
  if (remainingAtSample <= 0) {
    return { ok: false, reason: 'the lease had already expired when the hub sampled its clock' };
  }
  if (remainingAtSample > leaseWindowMs) {
    return {
      ok: false,
      reason: `the hub reported ${remainingAtSample} ms of lease, more than the ${leaseWindowMs} ms requested`,
    };
  }
  // The whole round trip is subtracted, not half: the request may have spent
  // all of it before the hub sampled its clock, and guessing optimistically
  // here is what lets a turn start on an expiring lease.
  const remainingMs = remainingAtSample - rttMs;
  if (remainingMs <= 0) {
    return { ok: false, reason: `the lease had ${Math.round(remainingMs)} ms left after the round trip` };
  }
  return { ok: true, remainingMs, deadlineMono: monotonicNow + remainingMs };
}

/**
 * Whether `value` is EXACTLY what `Date#toISOString()` produces.
 *
 * The hub always stamps `lease.until` that way, so a value that does not
 * round-trip character-for-character is either not from this hub or has been
 * mangled in transit. Accepting a looser date would let an offset form or a
 * date-only string pass as if it were a UTC instant.
 */
export function isCanonicalIsoUtc(value) {
  if (typeof value !== 'string') return false;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toISOString() === value;
}

/**
 * Run the receiver loop until `signal` aborts.
 *
 * One receipt per claim: a claim returns at most one record, and the loop
 * handles it to completion (or abandons it) before claiming again. That keeps
 * the lease/owner model honest — one attempt, one owner, one chat — and stops a
 * single slow chat from holding a batch of other receipts hostage.
 *
 * @param {object} options
 * @param {object} options.binding        {receiverId, hubUrl, ...} from notify.json
 * @param {string} options.hubToken       the installation's hub token
 * @param {string} options.receiverToken  this receiver's own token
 * @param {string} options.codexCommand   absolute path to the `codex` binary
 * @param {string[]} [options.codexArgs]  defaults to ['app-server','proxy']
 * @param {number} [options.pollMs]
 * @param {number} [options.renewEveryMs] heartbeat interval
 * @param {number} [options.retryDelaySeconds] pause after a failed attempt
 * @param {Function} [options.log]
 * @param {Function} [options.connect]    transport factory (tests)
 * @param {Function} [options.hubClient]  hub client (tests)
 */
export async function runReceiver(options) {
  const {
    binding,
    hubToken,
    receiverToken,
    codexCommand,
    codexArgs = ['app-server', 'proxy'],
    pollMs = DEFAULT_POLL_MS,
    renewEveryMs = RENEW_EVERY_MS,
    retryDelaySeconds = DEFAULT_RETRY_DELAY_SECONDS,
    // How long one busy chat may hold a delivery before it is reported back as
    // retryable. Configurable so tests do not have to wait minutes.
    busyWaitMs = 180_000,
    // How long an unconfirmed previous submit gets to settle before ONE retry is
    // allowed. Bounded on purpose: after this the doubt is kept, not resolved.
    verifyFirstWaitMs = 120_000,
    log = (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`),
    connect = connectAppServer,
    signal,
    // Test seam: the only irreversible action, so a test can assert it is
    // never reached once the lease is lost.
    turnStarter,
    // Test seam: lets a test drive the renewal timer with a controllable clock
    // instead of waiting in real time. Production uses createLeaseHeartbeat.
    heartbeatFactory = createLeaseHeartbeat,
    // Injectable monotonic clock (tests drive it); defaults to performance.now.
    monotonicClock,
    // Test seam: awaited after each claim is fully handled, so a test can
    // observe a deterministic number of loop iterations.
    onAttemptDone,
  } = options;
  if (!binding?.receiverId) throw new Error('a receiver binding is required (receiver_id)');
  if (!receiverToken) throw new Error('a receiver token is required');
  const hub = options.hubClient ?? createHubNotifyClient({
    hubUrl: binding.hubUrl,
    hubToken,
    receiverId: binding.receiverId,
    receiverToken,
  });
  let session;
  let backoff = pollMs;
  let stopping = false;
  const stop = () => { stopping = true; };
  signal?.addEventListener?.('abort', stop, { once: true });

  const openSession = async () => {
    if (session && !session.closed) return session;
    session = await connect({
      command: codexCommand,
      args: codexArgs,
      clientInfo: { name: 'dsh-notify-receiver', version: '1.1.0' },
    });
    await session.initialize({ name: 'dsh-notify-receiver' });
    log(`connected to the local app-server through ${codexCommand} ${codexArgs.join(' ')}`);
    return session;
  };

  log(`receiver ${binding.receiverId} polling ${binding.hubUrl} every ${pollMs} ms`);

  while (!stopping) {
    let item;
    try {
      // A UNIQUE owner per claim: this is what fences an old attempt out of a
      // record that has since passed to a newer one.
      const owner = `attempt-${randomUUID()}`;
      const result = await hub.claim({ owner, limit: 1 });
      const claimed = Array.isArray(result.notifications) ? result.notifications : [];
      item = claimed[0] === undefined ? undefined : { ...claimed[0], owner };
      backoff = pollMs;
      if (item === undefined) {
        await sleep(pollMs);
        continue;
      }
      await deliverOne(item, owner);
      // Always yield between attempts. Without this a record that stays
      // pending (an ACK that keeps failing, a chat that is always busy) would
      // re-claim in a tight loop, starving the event loop and hammering the
      // hub. The record's own `retryAfter` is the backoff; this is the floor.
      if (!stopping) await sleep(pollMs);
    } catch (err) {
      // The hub being unreachable is normal (DSH not running): back off and
      // keep the receipts queued there. Nothing is lost by waiting.
      log(`claim failed: ${err?.message ?? err}`);
      await sleep(backoff);
      backoff = Math.min(MAX_BACKOFF_MS, Math.round(backoff * 1.6));
    }
  }

  try { session?.close(); } catch { /* already gone */ }
  log('receiver stopped');

  /**
   * Deliver one claimed record under one lease.
   *
   * The order is deliberate: heartbeat starts BEFORE the first irreversible
   * read/write, and every path that reports to the hub is skipped as soon as
   * the lease is lost.
   */
  async function deliverOne(claimed, owner) {
    const record = claimed.record ?? {};
    const text = claimed.text ?? '';
    const jobId = record.jobId;
    let heartbeat;
    let lostNotified = false;

    const abandon = (why) => {
      log(`abandoning ${jobId}: ${why}`);
    };

    try {
      // ONE renewal channel for this attempt: the timer below and the pre-turn
      // confirmation share its in-flight request, so they can never overlap.
      heartbeat = heartbeatFactory({
        renew: ({ owner: o, jobIds }) => hub.renew({ owner: o, jobIds }),
        owner,
        jobIds: [jobId],
        intervalMs: renewEveryMs,
        log,
        onLost: () => { lostNotified = true; },
      });
      // Started BEFORE the first await: a long wait (a busy chat, a slow
      // app-server) spans many renewal periods, and without this the lease
      // would silently lapse mid-wait and the attempt would be working on a
      // record it no longer owns.
      heartbeat.start();

      // A previous attempt may have submitted a turn it could not confirm. The
      // hub tells us so; we must verify against the chat BEFORE writing again.
      const verifyFirst = claimed.unverified !== null && claimed.unverified !== undefined;

      /**
       * The attempt must stop doing anything irreversible. Checked after every
       * async step and again synchronously right before `turn/start`.
       */
      // A local MONOTONIC clock for every lease-deadline decision. It never
      // jumps when the wall clock is corrected, so a time sync cannot extend or
      // shorten a lease.
      const monoNow = monotonicClock ?? defaultMonotonic();
      /** Monotonic deadline derived from the hub's lease answer (ms), or null. */
      let leaseDeadlineMono = null;
      const mustStop = () => stopping || heartbeat.lostLease;
      /**
       * The FINAL synchronous gate. Consulted immediately before every
       * irreversible step; must never await, so its answer cannot go stale.
       */
      const submitGateClosed = () => {
        if (mustStop()) {
          return heartbeat.lostLease
            ? 'the delivery attempt lost its lease'
            : 'the receiver is stopping';
        }
        if (leaseDeadlineMono !== null && monoNow() >= leaseDeadlineMono) {
          return 'the lease deadline passed before the turn could start';
        }
        return undefined;
      };

      let outcome;
      try {
        await openSession();
        if (mustStop()) {
          abandon(stopping ? 'the receiver is stopping' : 'the lease was lost during startup');
          return;
        }
        outcome = await deliverReceipt({
          session,
          record: { jobId, codexThreadId: record.codexThreadId, text },
          busyWaitMs,
          busyPollMs: Math.max(10, Math.min(pollMs, 1_000)),
          verifyFirstWaitMs,
          /**
           * Pre-turn gate. Renews through the SAME serialized channel as the
           * timer (joining any renewal already in flight rather than racing it)
           * and then re-checks the stop/loss state.
           */
          beforeTurnStart: async () => {
            if (mustStop()) {
              return {
                ok: false,
                leaseLost: heartbeat.lostLease,
                stopped: stopping,
                reason: heartbeat.lostLease ? 'the delivery attempt lost its lease' : 'the receiver is stopping',
              };
            }
            const renewed = await heartbeat.renewNow();
            // Re-check AFTER the await: the receiver may have been asked to stop
            // while the renewal was in flight, and the answer may have come back
            // "lost". This is the last instant before the irreversible step.
            if (mustStop()) {
              return {
                ok: false,
                leaseLost: heartbeat.lostLease,
                stopped: stopping,
                reason: heartbeat.lostLease ? 'the delivery attempt lost its lease' : 'the receiver is stopping',
              };
            }
            if (!renewed?.ok) {
              return { ok: false, leaseLost: true, reason: `could not confirm the lease (${renewed?.reason ?? 'unknown'})` };
            }
            return { ok: true };
          },
          verifyFirst,
          shouldAbort: () => submitGateClosed() !== undefined,
          /**
           * Persist "a submit is about to happen" BEFORE the request goes out,
           * under the current lease. If this cannot be written, nothing is sent
           * — an unrecorded submit is exactly what makes a restart resubmit.
           */
          beforeSubmit: async () => {
            if (mustStop()) {
              return {
                ok: false,
                leaseLost: heartbeat.lostLease,
                reason: heartbeat.lostLease ? 'the delivery attempt lost its lease' : 'the receiver is stopping',
              };
            }
            let reply;
            const rttStart = monoNow();
            try {
              reply = await hub.unverified({ owner, jobId, detail: 'a turn/start is about to be sent' });
            } catch (err) {
              if (err?.status === 409) {
                // A stale lease: abandon. Do NOT clear (that would let a
                // superseded attempt invite a resubmit) and do NOT send.
                return { ok: false, leaseLost: true, reason: 'the hub no longer leases this notification to this attempt' };
              }
              // The request WAS sent and may well have been persisted: a timeout,
              // a dropped connection, corrupt JSON or a non-2xx reply all leave
              // the write state unknown. `markerWritten: true` stops the caller
              // from taking the clear-marker path, so the doubt is preserved for
              // the next attempt to verify against the chat.
              return {
                ok: false,
                markerWritten: true,
                reason: `could not record the pending submit (${err?.message ?? err})`,
              };
            }
            // The round trip is measured from the sample taken BEFORE the request
            // to the sample taken as the response arrives. A negative or
            // non-finite result is an impossible clock reading and is REJECTED,
            // never clamped to zero.
            const rttArrival = monoNow();
            const rttMs = rttArrival - rttStart;
            // The write is only durable if the hub's response PROVES it landed for
            // THIS job, THIS receiver and THIS owner. A 200 with a missing or
            // mismatched record (an older hub, a proxy rewriting the body, a
            // wrong-record reply) is not proof, so the submit is refused.
            const proofError = verifyMarkerWrite(reply, { jobId, receiverId: binding.receiverId, owner });
            if (proofError !== undefined) {
              // The hub DID store a marker (we just cannot trust the body we got
              // back), so keep it: the next attempt must verify the chat.
              return { ok: false, markerWritten: true, reason: `the pending-submit marker was not confirmed: ${proofError}` };
            }
            // `server_now_ms` must be a JSON NUMBER before any conversion: a
            // null, boolean, empty string or numeric string is not a hub clock
            // sample, and `Number()` would happily turn several of those into
            // usable values.
            const rawServerNow = reply.server_now_ms;
            if (typeof rawServerNow !== 'number') {
              return { ok: false, markerWritten: true, reason: 'the hub reply did not carry a numeric server_now_ms' };
            }
            // `lease.until` must be the canonical UTC ISO string the hub writes.
            const lease = reply.record.lease;
            if (!isCanonicalIsoUtc(lease?.until)) {
              return { ok: false, markerWritten: true, reason: 'lease.until was not a canonical ISO-8601 UTC timestamp' };
            }
            // Derive the conservative deadline from the HUB's clock, never from
            // the local wall clock. The deadline is anchored to the SAME
            // monotonic sample taken when the response arrived.
            const deadline = leaseDeadlineFrom({
              leaseUntilMs: Date.parse(lease.until),
              serverNowMs: rawServerNow,
              rttMs,
              monotonicNow: rttArrival,
              leaseWindowMs: LEASE_SECONDS * 1000,
            });
            if (!deadline.ok) {
              return {
                ok: false,
                leaseLost: true,
                markerWritten: true,
                reason: `the lease is not usable for a submit: ${deadline.reason}`,
              };
            }
            leaseDeadlineMono = deadline.deadlineMono;
            return { ok: true };
          },
          turnStarter,
          log,
        });
      } catch (err) {
        outcome = { outcome: DELIVERY_OUTCOME.APP_SERVER_OFFLINE, detail: err?.message ?? String(err) };
        try { session?.close(); } catch { /* already gone */ }
        session = undefined;
      }

      // A caller-side cancel is not a delivery failure: nothing was submitted
      // and the record simply returns to the queue for the next run. Reporting it
      // would count as a failure and could clear a lease this attempt no longer
      // owns.
      if (outcome.outcome === DELIVERY_OUTCOME.ABANDONED) {
        abandon(`the receiver is stopping: ${outcome.detail ?? ''}`);
        return;
      }
      // A refusal from the pre-turn lease check means this attempt is no longer
      // the owner of the record. It must not ACK, must not FAIL and must not
      // report anything else: the current holder owns the record now, and any
      // write here would clobber its lease or its outcome.
      if (outcome.outcome === DELIVERY_OUTCOME.INTERRUPTED && outcome.leaseLost === true) {
        abandon(`the lease was lost before the turn: ${outcome.detail ?? ''}`);
        return;
      }
      if (heartbeat.lostLease) {
        // Same rule for a loss noticed by the heartbeat.
        abandon('the lease was lost during delivery; no hub update was sent');
        return;
      }

      if (outcome.outcome === DELIVERY_OUTCOME.DELIVERED) {
        try {
          await hub.ack({
            owner,
            jobId,
            receipt: {
              marker_found: true,
              ...(outcome.turnId ? { turn_id: outcome.turnId } : {}),
              ...(outcome.alreadyPresent ? { deduplicated: true } : {}),
              thread_id: record.codexThreadId ?? null,
              detail: outcome.detail ?? null,
              via: 'codex app-server proxy websocket',
            },
          });
          log(`delivered ${jobId} -> ${record.codexThreadId ?? '(no chat)'}: ${outcome.detail ?? ''}`);
        } catch (err) {
          // The ACK may have failed after the receipt landed. The record stays
          // pending and the NEXT attempt re-reads the chat, finds the marker and
          // acknowledges — so a lost ACK can never cause a second receipt.
          log(`could not acknowledge ${jobId}: ${err?.message ?? err}`);
        }
        return;
      }

      // The request was PROVABLY not accepted (the app-server rejected it, or we
      // refused before sending). Release the pending marker under the lease and
      // let the normal retry delay apply.
      if (outcome.outcome === DELIVERY_OUTCOME.NOT_SUBMITTED
        || (outcome.submitted === false && outcome.markerWritten !== true)) {
        try {
          await hub.clearUnverified({ owner, jobId });
        } catch (err) {
          // Not fatal: the marker stays, and the next attempt will verify the
          // chat before doing anything. That is the safe direction.
          log(`could not clear the pending-submit marker for ${jobId}: ${err?.message ?? err}`);
        }
      }
      // An AMBIGUOUS outcome keeps/records the doubt so it survives a restart.
      if (outcome.outcome === DELIVERY_OUTCOME.UNVERIFIED) {
        try {
          await hub.unverified({ owner, jobId, detail: outcome.detail ?? null });
        } catch (err) {
          log(`could not record the unconfirmed submit for ${jobId}: ${err?.message ?? err}`);
        }
      }

      try {
        await hub.fail({
          owner,
          jobId,
          error: `${outcome.outcome}: ${outcome.detail ?? ''}`.trim(),
          retryAfterSeconds: retryDelaySeconds,
        });
        log(`kept ${jobId} pending (${outcome.outcome}): ${outcome.detail ?? ''}`);
      } catch (err) {
        if (err?.status === 409) {
          abandon('the lease was taken over before the failure could be reported');
        } else {
          log(`could not report ${jobId} to the hub: ${err?.message ?? err}`);
        }
      }
      if (outcome.outcome === DELIVERY_OUTCOME.APP_SERVER_OFFLINE) session = undefined;
    } finally {
      try { await heartbeat?.stop(); } catch { /* already stopped */ }
      try { await onAttemptDone?.({ jobId, owner, heartbeat }); } catch { /* observer only */ }
    }
  }
}

/**
 * Entry point used by both platform launchers: read the binding and tokens,
 * then run until SIGTERM/SIGINT.
 *
 * Refuses to start without a binding instead of inventing a receiver id — the
 * identity is an operator decision, and a silent default would make two hosts
 * claim each other's mail.
 */
export async function main({ argv = process.argv.slice(2), env = process.env } = {}) {
  const binding = readNotifyBinding();
  if (!binding) {
    process.stderr.write(
      'dsh-notify: no receiver binding found. Run the installer (scripts/install-notify.mjs) or write '
      + `${join(homedir(), '.config', 'dsh-adapter', 'notify.json')} with receiver_id/hub_url/receiver_token.\n`,
    );
    process.exit(2);
  }
  const hubUrl = env.DSH_NOTIFY_HUB_URL ?? binding.hubUrl ?? env.DSHPLUGIN_ADAPTER_HUB;
  if (!hubUrl) {
    process.stderr.write('dsh-notify: no hub url (set hub_url in notify.json or DSH_NOTIFY_HUB_URL)\n');
    process.exit(2);
  }
  const receiverToken = receiverTokenFrom(binding);
  const hubToken = env.DSH_HUB_TOKEN ?? readTokenFile(env.DSH_HUB_TOKEN_FILE
    ?? join(homedir(), '.config', 'dsh-adapter', 'hub-token'));
  const codexCommand = env.DSH_NOTIFY_CODEX ?? argv[0] ?? 'codex';
  const controller = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => controller.abort());
  }
  await runReceiver({
    binding: { ...binding, hubUrl },
    hubToken,
    receiverToken,
    codexCommand,
    codexArgs: env.DSH_NOTIFY_CODEX_ARGS ? env.DSH_NOTIFY_CODEX_ARGS.split(' ') : ['app-server', 'proxy'],
    pollMs: Number(env.DSH_NOTIFY_POLL_MS) > 0 ? Number(env.DSH_NOTIFY_POLL_MS) : DEFAULT_POLL_MS,
    renewEveryMs: Number(env.DSH_NOTIFY_RENEW_MS) > 0 ? Number(env.DSH_NOTIFY_RENEW_MS) : RENEW_EVERY_MS,
    retryDelaySeconds: Number(env.DSH_NOTIFY_RETRY_SECONDS) >= 0
      ? Number(env.DSH_NOTIFY_RETRY_SECONDS)
      : DEFAULT_RETRY_DELAY_SECONDS,
    signal: controller.signal,
  });
}

function readTokenFile(file) {
  try { return readFileSync(file, 'utf8').trim() || undefined; } catch { return undefined; }
}

// Only auto-start when executed directly (`node src/notify/receiver.mjs`), so
// importing this module in tests never starts a poll loop.
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  await main();
}
