import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codexChatId } from '../src/codex-chat-id.mjs';
import { hubSpawnSpec } from '../src/dispatch-spec.mjs';
import { hubViewTerminal } from '../src/cwd-lock.mjs';

const chat = '00000000-0000-7000-8000-000000000001';
const flash = '00000000-0000-7000-8000-000000000002';
const pro = '00000000-0000-7000-8000-000000000003';
const otherChat = '00000000-0000-7000-8000-00000000000f';

test('Codex roles resolve independently to their root chat', () => {
  const turn = (thread) => ({ session_id: chat, parent_thread_id: chat, thread_id: thread });
  assert.equal(codexChatId(undefined, {
    threadId: flash, 'x-codex-turn-metadata': turn(flash),
  }), chat);
  assert.equal(codexChatId(undefined, {
    threadId: pro, 'x-codex-turn-metadata': JSON.stringify(turn(pro)),
  }), chat);
});

test('explicit, older metadata, and unscoped clients', () => {
  assert.equal(codexChatId(otherChat.toUpperCase(), { threadId: flash }), otherChat);
  assert.equal(codexChatId(undefined, {
    threadId: flash, 'x-codex-turn-metadata': { parent_thread_id: chat },
  }), chat);
  assert.equal(codexChatId(undefined, { threadId: otherChat }), otherChat);
  assert.equal(codexChatId(undefined, { 'x-codex-turn-metadata': '{' }), undefined);
  assert.equal(codexChatId(undefined, { threadId: '../path' }), undefined);
});

test('dispatch forwards session scope and explicit rotation only when supplied', () => {
  const request = { task: 'Continue.', tier: 'flash', cwd: '/work', timeoutSeconds: 60 };
  assert.equal(hubSpawnSpec(request).codex_thread_id, undefined);
  assert.equal(hubSpawnSpec({ ...request, codexThreadId: chat }).new_session, undefined);
  const rotated = hubSpawnSpec({ ...request, tier: 'pro', codexThreadId: chat, newSession: true });
  assert.equal(rotated.codex_thread_id, chat);
  assert.equal(rotated.new_session, true);
  assert.equal(rotated.tier, 'pro');
});

test('queue requests transfer the workspace lock to the new Hub and remain pending', () => {
  const request = {task: 'Continue.', tier: 'flash', cwd: '/work', timeoutSeconds: 60};
  assert.equal(hubSpawnSpec({...request, codexThreadId:chat, queueShared:true}).queue_shared, true);
  assert.equal(hubSpawnSpec({...request, codexThreadId:chat, hubManagesCwd:true}).hub_manages_cwd, true);
  assert.equal(hubViewTerminal({status:'queued'}),false);
});
