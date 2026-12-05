import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../scripts/install-s1-notify.mjs', import.meta.url));
const linux = { skip: process.platform !== 'linux' };

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 's1-service-install-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, 'bin');
  const config = join(home, '.config', 'dsh-adapter');
  mkdirSync(bin); mkdirSync(config, { recursive: true });
  const codex = join(bin, 'codex');
  writeFileSync(codex, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  // A real child process, but no real service manager or Codex is invoked.
  writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$S1_INSTALL_TEST_LOG"\n', { mode: 0o755 });
  const binding = join(config, 'notify.json');
  const log = join(home, 'systemctl.log');
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), CODEX_HOME: join(home, '.codex'),
    DSH_ADAPTER_NOTIFY_BINDING_FILE: binding, PATH: `${bin}:${process.env.PATH}`, S1_INSTALL_TEST_LOG: log };
  return { home, config, codex, binding, log, env };
}

function run(f, args) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { env: f.env, cwd: f.home });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', reject);
    child.on('close', code => resolveRun({ code, stdout, stderr }));
  });
}

test('S1 packaged entry registers and installs a Linux user unit without exposing credentials', linux, async t => {
  const f = fixture(t);
  writeFileSync(join(f.config, 'hub-token'), 'fake-hub-token', { mode: 0o600 });
  const requests = [];
  const hub = createServer((req, res) => {
    let body = ''; req.on('data', data => { body += data; });
    req.on('end', () => {
      requests.push({ path: req.url, token: req.headers['x-dsh-adapter-token'], body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, receiver: { id: 's1-fixture' }, token: 'fixture-receiver-secret' }));
    });
  });
  await new Promise(done => hub.listen(0, '127.0.0.1', done));
  t.after(() => { hub.closeAllConnections(); hub.close(); });
  const result = await run(f, ['--register', '--hub', `http://127.0.0.1:${hub.address().port}`, '--receiver', 's1-fixture', '--codex', f.codex, '--install']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/_dsh/dsh-adapter/notify/receivers');
  assert.equal(requests[0].token, 'fake-hub-token');
  assert.equal(JSON.parse(readFileSync(f.binding, 'utf8')).receiver_token, 'fixture-receiver-secret');
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-receiver-secret|fake-hub-token/);
  const unit = readFileSync(join(f.home, '.config/systemd/user/dsh-notify-receiver.service'), 'utf8');
  assert.match(unit, /PrivateTmp=false/);
  assert.ok(unit.includes(`DSH_NOTIFY_CODEX=${f.codex}`));
  assert.ok(unit.includes(resolve(entry, '../../src/notify/receiver.mjs')));
  assert.match(readFileSync(f.log, 'utf8'), /--user daemon-reload\n--user enable --now dsh-notify-receiver.service/);
});

test('S1 service upgrade reuses exact binding bytes without registration or token rotation', linux, async t => {
  const f = fixture(t);
  const original = '{"version":1,"receiver_id":"s1-existing","receiver_token":"existing-secret","hub_url":"http://127.0.0.1:1"}\n';
  writeFileSync(f.binding, original, { mode: 0o600 });
  const result = await run(f, ['--install', '--codex', f.codex]);
  assert.equal(result.code, 0, result.stderr); // port 1 is unreachable: no registration was attempted.
  assert.equal(readFileSync(f.binding, 'utf8'), original);
  assert.doesNotMatch(result.stdout + result.stderr, /existing-secret/);
  assert.match(readFileSync(f.log, 'utf8'), /enable --now/);
});

test('S1 install without binding refuses before touching a service', linux, async t => {
  const f = fixture(t);
  const result = await run(f, ['--install', '--codex', f.codex]);
  assert.notEqual(result.code, 0);
  assert.equal(existsSync(f.log), false);
  assert.equal(existsSync(join(f.home, '.config/systemd/user/dsh-notify-receiver.service')), false);
});
