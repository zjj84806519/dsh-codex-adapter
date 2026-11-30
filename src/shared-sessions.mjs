// Per-Codex-chat DSH session mapping (hub side).
//
// A Codex chat is one stable root chat UUID that may dispatch many worker jobs
// over its lifetime. When the MCP shim forwards that id (codex_thread_id), every
// dispatch for the chat continues ONE real DSH session, so a Flash worker and a
// Pro worker share the actual transcript while each call keeps its own job id
// and its own model selection. Dispatch without a chat id never reads or writes
// anything here, which keeps the old call shape untouched.
//
// Storage: one small JSON file per chat inside the adapter's existing data dir
// (~/.config/dsh-adapter/shared-sessions/<uuid>.json). Per-chat files keep the
// records independent and prevents contention between different chats.
//
// The record is deliberately tiny: { sessionId, cwd, turns } plus a little
// diagnostic state (last job/status, a context-limit marker). The rotation rules
// that read it live in the hub next to the dispatch logic.

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CODEX_CHAT_ID } from './codex-chat-id.mjs';

/** Fallback when the hub config does not set codex_session_max_turns. */
export const DEFAULT_SHARED_SESSION_MAX_TURNS = 48;

/** The adapter's own data directory (same root as history.jsonl, cwd-locks/). */
export function adapterDataDir() {
  return join(homedir(), '.config', 'dsh-adapter');
}

/**
 * Directory holding one mapping file per chat. Read through a function rather
 * than a module constant so tests (and a relocated profile) can redirect it.
 */
export function sharedSessionDir() {
  const override = process.env.DSH_ADAPTER_SHARED_SESSION_DIR;
  return typeof override === 'string' && override.trim() !== ''
    ? override.trim()
    : join(adapterDataDir(), 'shared-sessions');
}

/**
 * Canonical (lower-case) form of a Codex chat UUID, or undefined. UUIDs are
 * case-insensitive, so one chat must map to one file whatever casing the client
 * forwards; anything that is not a UUID is rejected before it can reach a path.
 */
export function normalizeChatThreadId(value) {
  if (typeof value !== 'string') return undefined;
  const id = value.trim().toLowerCase();
  return CODEX_CHAT_ID.test(id) ? id : undefined;
}

/** Absolute path of one chat's mapping file. */
export function sharedSessionFile(chatId) {
  const id = normalizeChatThreadId(chatId);
  if (id === undefined) throw new Error(`not a codex chat id: ${String(chatId)}`);
  return join(sharedSessionDir(), `${id}.json`);
}

const asString = (value) => (typeof value === 'string' && value !== '' ? value : undefined);

/**
 * Read one chat's mapping. Only an absent file means this chat has no binding.
 * Corrupt or inaccessible bindings must not silently start a different session.
 */
export function readSharedSession(chatId) {
  const file = sharedSessionFile(chatId);
  let raw;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); }
  catch (err) {
    if (err?.code === 'ENOENT') return undefined;
    throw new Error(`Could not read the DSH session binding for ${chatId}: ${err.message}`, { cause: err });
  }
  const sessionId = asString(raw?.sessionId);
  if (!sessionId?.startsWith('session-') || !CODEX_CHAT_ID.test(sessionId.slice(8)) || !asString(raw.cwd)) {
    throw new Error(`Invalid DSH session binding for ${chatId}; use new_session: true to replace it explicitly`);
  }
  return {
    sessionId,
    cwd: asString(raw.cwd),
    turns: Number.isInteger(raw.turns) && raw.turns >= 0 ? raw.turns : 0,
    createdAt: asString(raw.createdAt),
    updatedAt: asString(raw.updatedAt),
    lastJobId: asString(raw.lastJobId),
    lastStatus: asString(raw.lastStatus),
    // A previous run that explicitly ran out of context. The next dispatch
    // must start a new session: resuming would fail the same way.
    contextLimit: raw.contextLimit === true,
  };
}

/**
 * Persist one chat's mapping atomically (temp file + rename), so a crash or a
 * concurrent reader never sees a half-written record. Returns the file path.
 */
export function writeSharedSession(chatId, record) {
  const file = sharedSessionFile(chatId);
  mkdirSync(sharedSessionDir(), { recursive: true });
  const payload = {
    version: 1,
    sessionId: record.sessionId,
    cwd: record.cwd,
    turns: Number.isInteger(record.turns) && record.turns >= 0 ? record.turns : 0,
    createdAt: record.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...(record.lastJobId === undefined ? {} : { lastJobId: record.lastJobId }),
    ...(record.lastStatus === undefined ? {} : { lastStatus: record.lastStatus }),
    ...(record.contextLimit === true ? { contextLimit: true } : {}),
  };
  const temp = `${file}.tmp-${randomUUID()}`;
  try {
    writeFileSync(temp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } catch (err) {
    try { unlinkSync(temp); } catch { /* best effort */ }
    throw err;
  }
  return file;
}

/**
 * The chat's turn budget before a new session is started (explicit
 * new_session:true and a context-limit overflow rotate earlier). A config value
 * that is not a positive integer falls back to the default.
 */
export function sharedSessionMaxTurns(config) {
  const raw = config?.codex_session_max_turns;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_SHARED_SESSION_MAX_TURNS;
}

// Stop reasons that name an exhausted context window outright.
const CONTEXT_LIMIT_KINDS = new Set([
  'context_limit',
  'context_limit_exceeded',
  'context_window',
  'context_window_exceeded',
  'context_overflow',
]);
// Provider errors that state the same thing in prose. Kept narrow on purpose:
// only an explicit context-limit failure may rotate the chat's session, because
// rotating silently would fork the chat's history.
const CONTEXT_LIMIT_TEXT = /context[_ ](?:window|length|limit)[_ ](?:exceeded|overflow)|(?:exceeded|overflows?) (?:the )?(?:model'?s? )?context (?:window|length|limit)|maximum context length|too many tokens in (?:the )?context|context_length_exceeded/i;

/**
 * True only for an EXPLICIT context-limit termination: a stop reason that names
 * it, or an error message that says so. An ordinary model failure returns false
 * — a failed task may have had side effects and must not be silently retried in
 * a new session.
 */
export function contextLimitExceeded({ stopReason, error, message } = {}) {
  if (typeof stopReason === 'string' && CONTEXT_LIMIT_KINDS.has(stopReason.trim().toLowerCase())) return true;
  const text = [error, message]
    .filter((value) => typeof value === 'string' && value.trim() !== '')
    .join(' ');
  return text !== '' && CONTEXT_LIMIT_TEXT.test(text);
}
