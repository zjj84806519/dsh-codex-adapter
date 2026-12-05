export const CODEX_CHAT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function turnMetadata(meta) {
  const value = meta?.['x-codex-turn-metadata'];
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return undefined; }
}

export function codexChatId(explicit, meta) {
  const turn = turnMetadata(meta);
  // Spawned Codex roles have their own threadId. Their session_id identifies
  // the root chat, so Flash and Pro can resolve it independently.
  const candidates = [explicit, turn?.session_id, turn?.parent_thread_id, turn?.thread_id, meta?.threadId];
  const id = candidates.find((value) => typeof value === 'string' && CODEX_CHAT_ID.test(value));
  return id?.toLowerCase();
}
