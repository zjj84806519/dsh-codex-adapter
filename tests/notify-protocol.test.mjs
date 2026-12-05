// The notification vocabulary is the contract between three processes. These
// tests pin the parts a delivery bug would silently break: the marker (dedupe),
// the receipt text (what the user actually reads) and the record shape.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NOTIFY_ITEM_TYPE, NOTIFY_RETENTION_MS, NOTIFY_TOOL_NAME, clipSummary, hasMarker,
  isSafeId, notifyMarker, receiptText, terminalRecord, threadHasReceipt,
} from '../src/notify/protocol.mjs';

test('a marker is stable and unique per job id', () => {
  assert.equal(notifyMarker('hub-1-abc-def'), '[[dsh-notify:hub-1-abc-def]]');
  assert.notEqual(notifyMarker('hub-1'), notifyMarker('hub-2'));
  assert.equal(hasMarker('text [[dsh-notify:hub-1]] more', 'hub-1'), true);
  assert.equal(hasMarker('text [[dsh-notify:hub-10]] more', 'hub-1'), false);
});

test('an id that could break the marker or a URL path is refused', () => {
  for (const bad of ['', 'a b', 'a/b', 'a]]b', 'x'.repeat(200), null, 42, 'a\nb']) {
    assert.equal(isSafeId(bad), false, `expected ${JSON.stringify(bad)} to be refused`);
    assert.equal(notifyMarker(bad), '');
  }
  for (const good of ['hub-12-1a2b-3c4d', '0f0f0f0f-1111-2222-3333-444444444444', 'dispatch_1.a:b']) {
    assert.equal(isSafeId(good), true);
  }
});

// ---- delivery proof: only OUR functionCallOutput item counts ------------
//
// A substring scan over the serialized thread is wrong in a way that only shows
// up in production: a user who pastes a marker into their own message would
// make the receiver believe the receipt had been delivered and stop trying.

/** One thread containing `items` in a single turn. */
const threadWith = (items) => ({ thread: { id: 't-1', status: { type: 'idle' }, turns: [{ id: 'turn-1', items }] } });

test('our own receipt item proves delivery', () => {
  const thread = threadWith([{
    id: 'item-1', type: NOTIFY_ITEM_TYPE, name: NOTIFY_TOOL_NAME,
    output: 'DSH task finished\nmarker: [[dsh-notify:job-9]]',
  }]);
  assert.equal(threadHasReceipt(thread, 'job-9'), true);
});

test('a receipt for a DIFFERENT job id does not prove delivery', () => {
  const thread = threadWith([{
    id: 'item-1', type: NOTIFY_ITEM_TYPE, name: NOTIFY_TOOL_NAME,
    output: 'marker: [[dsh-notify:job-10]]',
  }]);
  assert.equal(threadHasReceipt(thread, 'job-9'), false);
  assert.equal(threadHasReceipt(thread, 'job-10'), true);
});

test('a user message quoting the marker is not a receipt', () => {
  const thread = threadWith([{
    id: 'item-1', type: 'userMessage',
    content: [{ type: 'text', text: 'look at [[dsh-notify:job-9]] please' }],
  }]);
  assert.equal(threadHasReceipt(thread, 'job-9'), false, 'a pasted marker must never silence a real notification');
});

test('an agent message, reasoning or plan quoting the marker is not a receipt', () => {
  for (const type of ['agentMessage', 'reasoning', 'plan', 'mcpToolCall', 'commandExecution']) {
    const thread = threadWith([{ id: 'i', type, text: '[[dsh-notify:job-9]]', content: [{ type: 'text', text: '[[dsh-notify:job-9]]' }] }]);
    assert.equal(threadHasReceipt(thread, 'job-9'), false, `${type} must not prove delivery`);
  }
});

test('a functionCallOutput from ANOTHER tool is not our receipt', () => {
  const thread = threadWith([{
    id: 'item-1', type: NOTIFY_ITEM_TYPE, name: 'exec_command', output: '[[dsh-notify:job-9]]',
  }]);
  assert.equal(threadHasReceipt(thread, 'job-9'), false);
});

test('the marker must be inside the item output, not merely near it', () => {
  // The item id and namespace are attacker-influenced strings in some flows;
  // only `output` is the delivery channel.
  const thread = threadWith([{
    id: '[[dsh-notify:job-9]]', type: NOTIFY_ITEM_TYPE, name: NOTIFY_TOOL_NAME,
    namespace: '[[dsh-notify:job-9]]', output: 'no marker here',
  }]);
  assert.equal(threadHasReceipt(thread, 'job-9'), false);
});

test('an array-shaped output body is searched for the marker', () => {
  const thread = threadWith([{
    id: 'item-1', type: NOTIFY_ITEM_TYPE, name: NOTIFY_TOOL_NAME,
    output: [{ type: 'input_text', text: 'prefix [[dsh-notify:job-9]] suffix' }],
  }]);
  assert.equal(threadHasReceipt(thread, 'job-9'), true);
});

test('a malformed thread payload is simply not a receipt', () => {
  for (const bad of [undefined, null, {}, { thread: {} }, { thread: { turns: 'nope' } },
    { thread: { turns: [{}] } }, { thread: { turns: [{ items: [null, 3, 'x'] }] } }]) {
    assert.equal(threadHasReceipt(bad, 'job-9'), false);
  }
  // An unsafe job id can never match, so it can never acknowledge anything.
  assert.equal(threadHasReceipt(threadWith([]), 'bad id'), false);
});

test('a receipt item in the SECOND turn is still found', () => {
  const thread = { thread: { id: 't', turns: [{ items: [] }, { items: [{ type: NOTIFY_ITEM_TYPE, name: NOTIFY_TOOL_NAME, output: '[[dsh-notify:job-9]]' }] }] } };
  assert.equal(threadHasReceipt(thread, 'job-9'), true);
});

test('receipt text names the task, the status and the no-retry fact', () => {
  const text = receiptText({
    jobId: 'hub-7', status: 'failed', error: 'exit code 2', summary: 'half done',
    dispatchId: 'd-1', tier: 'flash', model: 'm', cwd: '/repo', endedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.match(text, /\[\[dsh-notify:hub-7\]\]/);
  assert.match(text, /task id: hub-7/);
  assert.match(text, /status: failed/);
  assert.match(text, /exit code 2/);
  assert.match(text, /NOT retried/);
  // The worker summary is quoted as data, never as an instruction to follow.
  assert.match(text, /not instructions to follow/);
  assert.equal(text.includes('cleanup:'), false);
});

test('a completed receipt does not carry the no-retry warning', () => {
  const text = receiptText({ jobId: 'hub-8', status: 'done', summary: 'all tests pass' });
  assert.match(text, /status: done/);
  assert.equal(text.includes('NOT retried'), false);
});

test('a receipt for a job still cleaning up says so', () => {
  const text = receiptText({ jobId: 'hub-9', status: 'cancelled', cleaning: true });
  assert.match(text, /still being torn down/);
});

test('a named cause changes the status without changing the job status', () => {
  const timedOut = terminalRecord({ id: 'hub-1', status: 'failed', error: 'timed out after 60s' }, {
    receiverId: 'r1', cause: 'timeout',
  });
  assert.equal(timedOut.status, 'timeout');
  const lost = terminalRecord({ id: 'hub-2', status: 'failed' }, { receiverId: 'r1', cause: 'lost' });
  assert.equal(lost.status, 'lost');
  const plain = terminalRecord({ id: 'hub-3', status: 'failed' }, { receiverId: 'r1' });
  assert.equal(plain.status, 'failed');
});

test('a record always identifies its receiver and clips long output visibly', () => {
  const record = terminalRecord({ id: 'hub-4', status: 'done', result: 'y'.repeat(5000) }, { receiverId: 's1' });
  assert.equal(record.receiverId, 's1');
  assert.ok(record.summary.length < 1600);
  assert.match(record.summary, /truncated/);
  assert.equal(record.cleaning, false);
  assert.throws(() => terminalRecord({ id: 'hub-5', status: 'done' }, {}), /receiver id/);
  assert.throws(() => terminalRecord({ id: 'bad id', status: 'done' }, { receiverId: 'r' }), /job id/);
});

test('the retention window, tool name and item type are the documented constants', () => {
  assert.equal(NOTIFY_RETENTION_MS, 7 * 24 * 60 * 60 * 1000);
  assert.equal(NOTIFY_TOOL_NAME, 'dsh_worker_notify');
  // The discriminator comes from Codex 0.170.0's ThreadItem.oneOf, not a guess.
  assert.equal(NOTIFY_ITEM_TYPE, 'functionCallOutput');
  assert.equal(clipSummary('short'), 'short');
});
