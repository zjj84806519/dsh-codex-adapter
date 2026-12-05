import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureS1Mcp } from '../src/notify/s1-mcp-setup.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 's1-plugin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'lib')); mkdirSync(join(root, '.codex'));
  for (const file of ['server.mjs', 'mapped-server.mjs']) writeFileSync(join(root, 'lib', file), '// fixture');
  return { packageRoot: root, home: root, hubUrl: 'http://127.0.0.1:17646' };
}
test('S1 setup preserves other MCP tables and runtime pipe, backs up replaced entry', t => {
  const f = fixture(t); const file = join(f.home, '.codex/config.toml');
  const original = '[mcp_servers.node_repl.env]\nSKY_CUA_NATIVE_PIPE_DIRECTORY = "keep"\n\n[mcp_servers.dsh-adapter]\ncommand = "old"\nargs = ["old.mjs"]\n';
  writeFileSync(file, original);
  const r = configureS1Mcp({ ...f, mapped: true });
  const next = readFileSync(file, 'utf8');
  assert.equal(readFileSync(r.backup, 'utf8'), original);
  assert.match(next, /SKY_CUA_NATIVE_PIPE_DIRECTORY = "keep"/);
  assert.match(next, /mapped-server\.mjs/);
  assert.match(next, /DSHPLUGIN_ADAPTER_HUB = "http:\/\/127\.0\.0\.1:17646"/);
  assert.equal(configureS1Mcp({ ...f, mapped: true }).changed, false);
});
test('dry run changes no config or receiver binding', t => {
  const f = fixture(t); assert.equal(configureS1Mcp({ ...f, dryRun: true }).changed, true);
  assert.equal(existsSync(join(f.home, '.codex/config.toml')), false);
  assert.equal(existsSync(join(f.home, '.config/dsh-adapter/notify.json')), false);
});
test('invalid endpoint or missing packed bundle refuses before writing config', t => {
  const f = fixture(t);
  for (const hubUrl of ['http://example.com:80', 'http://user:secret@127.0.0.1:80', 'http://127.0.0.1:80/path']) assert.throws(() => configureS1Mcp({ ...f, hubUrl }));
  rmSync(join(f.packageRoot, 'lib/server.mjs'));
  assert.throws(() => configureS1Mcp(f), /built MCP assets missing/);
  assert.equal(existsSync(join(f.home, '.codex/config.toml')), false);
});
