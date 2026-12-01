import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { resolveWakePolicy } from '../src/codex-wake.mjs';
import { hub } from '../src/hub-client.mjs';

const quiet = { codex_wake_strategy: 'quiet', codex_wake_interval_seconds: 60 };
const auto = { codex_wake_strategy: 'auto_finish', codex_wake_interval_seconds: 120 };

const cases = [
  ['A: Hub quiet overrides local auto-finish', quiet, auto, {}, 'quiet', 60],
  ['B: Hub auto-finish overrides local quiet', auto, quiet, {}, 'auto_finish', 120],
  ['C: an explicit strategy preserves the Hub interval', quiet, auto, { explicitStrategy: 'auto_finish' }, 'auto_finish', 60],
  ['D: both explicit fields override Hub values', quiet, quiet, { explicitStrategy: 'auto_finish', explicitInterval: 30 }, 'auto_finish', 30],
  ['E: an unavailable Hub falls back to the local policy', undefined, quiet, {}, 'quiet', 60],
  ['F: missing Hub and local values use the defaults', undefined, undefined, {}, 'auto_finish', 120],
];

for (const [name, hubConfig, localConfig, explicit, strategy, interval] of cases) {
  test(name, () => {
    const wake = resolveWakePolicy({ hubConfig, localConfig, ...explicit, timeout: 1800 });
    assert.equal(wake.strategy, strategy);
    assert.equal(wake.interval_seconds, interval);
  });
}

test('invalid Hub intervals fall back without discarding a valid Hub strategy', () => {
  for (const invalid of [10, 200, 60.5, '60', null]) {
    const hubConfig = { ...quiet, codex_wake_interval_seconds: invalid };
    const local = resolveWakePolicy({ hubConfig, localConfig: { ...auto, codex_wake_interval_seconds: 45 }, timeout: 1800 });
    assert.equal(local.strategy, 'quiet');
    assert.equal(local.interval_seconds, 45, JSON.stringify(invalid));
    assert.equal(resolveWakePolicy({ hubConfig, timeout: 1800 }).interval_seconds, 120);
  }
});

test('an explicit interval preserves the Hub strategy and invalid Hub strategies fall back', () => {
  assert.equal(resolveWakePolicy({ hubConfig: quiet, explicitInterval: 30, timeout: 1800 }).strategy, 'quiet');
  const wake = resolveWakePolicy({
    hubConfig: { ...quiet, codex_wake_strategy: 'unknown' }, localConfig: auto, timeout: 1800,
  });
  assert.equal(wake.strategy, 'auto_finish');
  assert.equal(wake.interval_seconds, 60);
});

test('the deadline is computed from the current time each time the policy is resolved', (t) => {
  let now = 10_000;
  t.mock.method(Date, 'now', () => now);
  const first = resolveWakePolicy({ timeout: 45 });
  assert.equal(first.budget_seconds, 45);
  assert.equal(first.deadline_ms, 55_000);
  now += 250;
  assert.equal(resolveWakePolicy({ timeout: 45 }).deadline_ms, 55_250);
});

test('the spawn schema validates overrides and the Hub path skips GET only with both', () => {
  const source = readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
  const spawn = source.slice(source.indexOf("server.registerTool('dsh_spawn_worker'"),
    source.indexOf("server.registerTool('dsh_worker_status'"));
  assert.match(spawn, /wake_strategy: z\.enum\(\['auto_finish', 'quiet'\]\)\.optional\(\)/);
  assert.match(spawn, /wake_interval_seconds: z\.number\(\)\.int\(\)\.min\(30\)\.max\(120\)\.optional\(\)/);
  assert.match(spawn, /wakeFor\(wake_strategy && wake_interval_seconds \? undefined : await hub\.wakeConfig\(\)\)/);
  assert.equal(spawn.match(/hub\.wakeConfig\(\)/g)?.length, 1);
});

test('Hub wake settings use a fresh GET and tolerate unavailable or invalid responses', { timeout: 8000 }, async (t) => {
  let reply = (res) => res.end(JSON.stringify({ ok: true, config: quiet }));
  const requests = [];
  const server = createServer((req, res) => {
    requests.push([req.method, req.url]);
    reply(res);
  });
  const envKey = 'DSHPLUGIN_ADAPTER_HUB';
  const original = process.env[envKey];
  let listening = false;
  const close = () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  t.after(async () => {
    if (original === undefined) delete process.env[envKey];
    else process.env[envKey] = original;
    if (listening) await close();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  listening = true;
  process.env[envKey] = 'http://127.0.0.1:' + server.address().port;

  assert.deepEqual(await hub.wakeConfig(), quiet);
  reply = (res) => res.end(JSON.stringify({ ok: true, config: auto }));
  assert.deepEqual(await hub.wakeConfig(), auto);
  for (const [status, body] of [[404, '{}'], [200, '<html>'], [200, '{"ok":true}']]) {
    reply = (res) => { res.statusCode = status; res.end(body); };
    assert.equal(await hub.wakeConfig(), undefined);
  }

  reply = (res) => { res.write('{"ok":true,'); };
  const start = performance.now();
  assert.equal(await hub.wakeConfig(), undefined);
  const elapsed = performance.now() - start;
  assert.ok(elapsed >= 1900 && elapsed < 5000, 'Observed timeout: ' + elapsed + ' ms');
  t.diagnostic('Stalled response body resolved undefined in ' + Math.round(elapsed) + ' ms');
  assert.equal(requests.length, 6);
  assert.ok(requests.every(([method, path]) => method === 'GET' && path === '/_dsh/dsh-adapter/config'));

  await close();
  listening = false;
  assert.equal(await hub.wakeConfig(), undefined);
});
