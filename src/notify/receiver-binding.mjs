// Adapter-side binding for task-end notifications.
//
// Two separate facts must be true before a notify dispatch is allowed to create
// a task:
//
//   1. this host has a TRUSTED receiver binding — a receiver id that an
//      operator wrote into the adapter's own config directory, not something
//      the model or the chat content can choose. A prompt-injected "notify me
//      at attacker-42" must have nowhere to go;
//   2. the hub it is about to dispatch to is new enough to have a durable
//      notification queue.
//
// Both checks happen BEFORE the task exists, so a request that cannot be
// honoured fails loudly instead of leaving a running worker whose receipt goes
// nowhere. The route itself is persisted (dispatch id -> receiver id + chat id)
// before the hub is called, because the hub returns the task id only after it
// has created the job.

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isSafeId } from './protocol.mjs';

/** The receiver binding file, written by the installer / receiver daemon. */
export function notifyBindingFile() {
  const override = process.env.DSH_ADAPTER_NOTIFY_BINDING_FILE;
  return typeof override === 'string' && override.trim() !== ''
    ? override.trim()
    : join(homedir(), '.config', 'dsh-adapter', 'notify.json');
}

/** Where the adapter keeps its own copy of dispatch -> chat routes. */
export function notifyRouteDir() {
  const override = process.env.DSH_ADAPTER_NOTIFY_ROUTE_DIR;
  return typeof override === 'string' && override.trim() !== ''
    ? override.trim()
    : join(homedir(), '.config', 'dsh-adapter', 'notify-routes');
}

/**
 * The trusted receiver binding for this host, or undefined.
 *
 * Only `receiver_id` matters here: the adapter asks the hub to queue a receipt
 * for that receiver and never speaks for it. `receiver_token` is present in the
 * file because the same file is written on the machine that RUNS the receiver;
 * the dispatching side deliberately ignores it.
 */
export function readNotifyBinding() {
  const file = notifyBindingFile();
  let raw;
  try { raw = readFileSync(file, 'utf8'); }
  catch (err) {
    if (err?.code === 'ENOENT') return undefined;
    throw new Error(`could not read ${file}: ${err.message}`, { cause: err });
  }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error(`${file} is not valid JSON; fix or remove it before dispatching with notify`); }
  const id = typeof parsed?.receiver_id === 'string' ? parsed.receiver_id.trim() : '';
  if (!isSafeId(id)) {
    throw new Error(`${file} does not name a usable receiver_id (must match [A-Za-z0-9._:-]{1,160})`);
  }
  return {
    receiverId: id,
    ...(typeof parsed?.label === 'string' && parsed.label.trim() !== '' ? { label: parsed.label.trim() } : {}),
    ...(typeof parsed?.hub_url === 'string' ? { hubUrl: parsed.hub_url } : {}),
  };
}

/** Write the receiver binding (used by the install/registration paths). */
export function writeNotifyBinding({ receiverId, label, receiverToken, hubUrl }) {
  if (!isSafeId(receiverId)) throw new Error('receiver_id must match [A-Za-z0-9._:-]{1,160}');
  const file = notifyBindingFile();
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
  const payload = {
    version: 1,
    receiver_id: receiverId,
    ...(label ? { label } : {}),
    ...(receiverToken ? { receiver_token: receiverToken } : {}),
    ...(hubUrl ? { hub_url: hubUrl } : {}),
    updated_at: new Date().toISOString(),
  };
  const temp = `${file}.tmp-${randomUUID()}`;
  try {
    writeFileSync(temp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } catch (err) {
    try { rmSync(temp, { force: true }); } catch { /* best effort */ }
    throw err;
  }
  return file;
}

/**
 * Persist the dispatch route locally before the hub is asked to create the task.
 *
 * A dispatch id is generated here and travels with the spawn spec; the hub
 * stores the same id, so either side can answer "which chat asked for task X?"
 * even if the other side restarted between the two writes.
 */
export function writeLocalRoute({ dispatchId, receiverId, codexThreadId, cwd, source }) {
  if (!isSafeId(dispatchId)) throw new Error('dispatch id must match [A-Za-z0-9._:-]{1,160}');
  const dir = notifyRouteDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${dispatchId}.json`);
  const payload = {
    version: 1,
    dispatchId,
    receiverId,
    ...(codexThreadId ? { codexThreadId } : {}),
    ...(cwd ? { cwd } : {}),
    ...(source ? { source } : {}),
    createdAt: new Date().toISOString(),
  };
  const temp = `${file}.tmp-${randomUUID()}`;
  try {
    writeFileSync(temp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } catch (err) {
    try { rmSync(temp, { force: true }); } catch { /* best effort */ }
    throw err;
  }
  return payload;
}

/** Read one locally stored route (diagnostics / result reporting). */
export function readLocalRoute(dispatchId) {
  if (!isSafeId(dispatchId)) return undefined;
  const file = join(notifyRouteDir(), `${dispatchId}.json`);
  if (!existsSync(file)) return undefined;
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; }
}

/** New dispatch id for a notify dispatch. */
export function newDispatchId() {
  return randomUUID();
}

/**
 * Everything a notify dispatch must have before a task may be created.
 *
 * Throws one readable error per missing precondition; the caller turns the
 * throw into a tool-level refusal, which is what keeps "explicit notify on an
 * old hub / standalone / unconfigured host" from silently degrading.
 *
 * @param {{mode: 'hub'|'standalone', hubSupportsNotify: boolean}} env
 */
export function requireNotifyReady(env) {
  const binding = readNotifyBinding();
  if (!binding) {
    throw new Error(
      'notify was requested but this host has no receiver binding '
      + `(${notifyBindingFile()} is missing). Install the notification receiver on the machine that should `
      + 'receive receipts, or drop the notify request and use quiet/auto_finish.',
    );
  }
  if (env.mode !== 'hub') {
    throw new Error(
      'notify requires the DSH hub (the durable notification queue lives there) but this session is in '
      + `${env.mode} mode. Start DSH with the adapter hub, or use quiet/auto_finish instead.`,
    );
  }
  if (env.hubSupportsNotify !== true) {
    throw new Error(
      'notify requires a hub with the notification queue, but the reachable hub does not report it '
      + '(it is older than this adapter). Update the DSH adapter bundle, or use quiet/auto_finish instead.',
    );
  }
  return binding;
}
