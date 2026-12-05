// The dispatch strategies must stay compatible: quiet, auto_finish and the
// explicit wait paths keep working unchanged, and notify is additive.
//
// These tests pin the config validation and the resolution order, which is what
// decides whether an existing installation behaves differently after this
// change. The Hub default is deliberately still auto_finish.

import test from 'node:test';
import assert from 'node:assert/strict';
import { applyGlobalConfigPatch, GLOBAL_CONFIG_DEFAULTS } from '../src/install/install.mjs';
import { resolveWakePolicy, wakeWaitResult, wakeWaitSeconds } from '../src/notify/../codex-wake.mjs';

test('the hub default strategy is unchanged by this feature', () => {
  assert.equal(GLOBAL_CONFIG_DEFAULTS.codex_wake_strategy, 'auto_finish');
  assert.equal(GLOBAL_CONFIG_DEFAULTS.codex_wake_interval_seconds, 120);
});

test('notify is accepted as a configured default, and quiet/auto_finish still are', () => {
  for (const strategy of ['quiet', 'auto_finish', 'notify']) {
    const next = applyGlobalConfigPatch(GLOBAL_CONFIG_DEFAULTS, { codex_wake_strategy: strategy });
    assert.equal(next.codex_wake_strategy, strategy);
  }
  // The pre-existing validator still rejects an unknown strategy. Its message
  // lists only the two historical values; this feature deliberately does not
  // rewrite that wording, so the assertion is on the rejection itself.
  assert.throws(
    () => applyGlobalConfigPatch(GLOBAL_CONFIG_DEFAULTS, { codex_wake_strategy: 'later' }),
    /codex_wake_strategy/,
  );
});

test('the interval bounds are unchanged', () => {
  assert.equal(applyGlobalConfigPatch(GLOBAL_CONFIG_DEFAULTS, { codex_wake_interval_seconds: 30 }).codex_wake_interval_seconds, 30);
  assert.equal(applyGlobalConfigPatch(GLOBAL_CONFIG_DEFAULTS, { codex_wake_interval_seconds: 120 }).codex_wake_interval_seconds, 120);
  assert.throws(() => applyGlobalConfigPatch(GLOBAL_CONFIG_DEFAULTS, { codex_wake_interval_seconds: 29 }), /30\.\.120/);
});

test('the auto-finish wait helper still reports finished / checkpoint / manual', () => {
  const base = { jobId: 'hub-1', interval: 60, startedAt: 0, deadline: 60_000 };
  const done = wakeWaitResult({ id: 'hub-1', status: 'done' }, { ...base, seconds: 60, now: 5_000 });
  assert.equal(done.wake_wait.action, 'finished');
  // A full-slice wait on a still-running job is a checkpoint, not a result.
  // (Anything noticeably shorter than the slice is "returned early" — the host
  // yielded and the id must be handed off instead of resubmitting.)
  const running = wakeWaitResult({ id: 'hub-1', status: 'running' }, { ...base, seconds: 60, now: 59_950 });
  assert.equal(running.wake_wait.action, 'checkpoint');
  const early = wakeWaitResult({ id: 'hub-1', status: 'running' }, { ...base, seconds: 60, now: 5_000 });
  assert.equal(early.wake_wait.reason, 'wait_returned_early');
  // At the deadline the budget is gone: the caller must check manually.
  const exhausted = wakeWaitResult({ id: 'hub-1', status: 'running' }, { ...base, seconds: 60, now: 60_000 });
  assert.equal(exhausted.wake_wait.action, 'manual');
  const missing = wakeWaitResult({}, { ...base, seconds: 0, now: 1 });
  assert.equal(missing.wake_wait.reason, 'result_unavailable');
  assert.equal(wakeWaitSeconds(60, 120_000, 0), 60);
  assert.equal(wakeWaitSeconds(60, 30_000, 0), 30);
  assert.equal(wakeWaitSeconds(60, 10_000, 20_000), 0);
});

test('the spawn spec carries notify only when a route exists', async () => {
  const { hubSpawnSpec } = await import('../src/dispatch-spec.mjs');
  const base = { task: 't', tier: 'flash', effort: 'max', cwd: '/repo', source: 'codex', timeoutSeconds: 60 };
  const plain = hubSpawnSpec(base);
  assert.equal('notify' in plain, false);
  const quiet = hubSpawnSpec({ ...base, queueShared: true, hubManagesCwd: true });
  assert.equal(quiet.queue_shared, true);
  assert.equal(quiet.hub_manages_cwd, true);
  assert.equal('notify' in quiet, false);
  const notified = hubSpawnSpec({ ...base, notify: { dispatch_id: 'd-1', receiver_id: 'recv-a' } });
  assert.deepEqual(notified.notify, { dispatch_id: 'd-1', receiver_id: 'recv-a' });
  // An existing validation still fires with notify present.
  assert.throws(() => hubSpawnSpec({ ...base, timeoutSeconds: 0, notify: { dispatch_id: 'd', receiver_id: 'r' } }), /positive timeout/);
});

test('shared wake policy preserves notify and Hub/explicit precedence', () => {
  const localConfig = { codex_wake_strategy: 'notify' };
  assert.equal(resolveWakePolicy({ localConfig, timeout: 60 }).strategy, 'notify');
  assert.equal(resolveWakePolicy({ localConfig, hubConfig: { codex_wake_strategy: 'quiet' }, timeout: 60 }).strategy, 'quiet');
  assert.equal(resolveWakePolicy({ explicitStrategy: 'notify', hubConfig: { codex_wake_strategy: 'quiet' }, timeout: 60 }).strategy, 'notify');
  assert.equal(resolveWakePolicy({ localConfig: { codex_wake_strategy: 'invalid' }, timeout: 60 }).strategy, 'auto_finish');
});
