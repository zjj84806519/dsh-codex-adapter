import assert from 'node:assert/strict';
import test from 'node:test';
import { wakeWaitResult, wakeWaitSeconds } from '../src/codex-wake.mjs';
import { applyGlobalConfigPatch, GLOBAL_CONFIG_DEFAULTS } from '../src/install/install.mjs';

test('Codex wake settings default to 120s auto-finish and reject invalid patches atomically', () => {
  assert.equal(GLOBAL_CONFIG_DEFAULTS.codex_wake_strategy, 'auto_finish');
  assert.equal(GLOBAL_CONFIG_DEFAULTS.codex_wake_interval_seconds, 120);
  const patch = { codex_wake_strategy: 'quiet', codex_wake_interval_seconds: 60 };
  const config = applyGlobalConfigPatch(GLOBAL_CONFIG_DEFAULTS, patch);
  for (const key of Object.keys(patch)) assert.equal(config[key], patch[key]);
  for (const invalid of [29, 121, 60.5, '60', null, '']) {
    assert.throws(() => applyGlobalConfigPatch(config, { codex_wake_strategy: 'auto_finish', codex_wake_interval_seconds: invalid }), { status: 400 });
    assert.equal(config.codex_wake_strategy, 'quiet');
  }
  assert.throws(() => applyGlobalConfigPatch(config, { codex_wake_strategy: 'invalid' }), { status: 400 });
});

test('automatic waiting finishes on terminal states and stops scheduling checks at the budget or an early exit', () => {
  const jobId = 'hub-1';
  const startedAt = 1_000;
  const deadline = 300_000;
  const wait = (status, now, overrides) => wakeWaitResult({ id: jobId, status, error: status === 'failed' ? 'worker failed' : undefined }, {
    jobId, interval: 60, seconds: 60, startedAt, deadline, now, ...overrides,
  });
  for (const terminal of ['done', 'failed', 'cancelled', 'needs_input']) {
    assert.equal(wait(terminal, 1_500).wake_wait.action, 'finished');
  }
  for (const pending of ['running', 'queued']) {
    assert.equal(wait(pending, 61_000).wake_wait.action, 'checkpoint');
    assert.equal(wait(pending, 1_500).wake_wait.reason, 'wait_returned_early');
    const short = wait(pending, 11_000, { seconds: 10, deadline: 11_000 });
    assert.equal(short.wake_wait.reason, 'budget_exhausted');
    assert.equal(short.id, jobId);
  }
  assert.equal(wakeWaitSeconds(60, deadline, startedAt), 60);
  assert.equal(wakeWaitSeconds(60, deadline, 289_600), 10);
  assert.equal(wakeWaitSeconds(60, deadline, 300_000), 0);
});
