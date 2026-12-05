// The Linux `systemd --user` unit, rendered offline.
//
// Two real failures are pinned here:
//
//   1. `PrivateTmp=true` (the shipped default) gave the service its own /tmp
//      namespace, so the DSH app-server control socket at
//      /tmp/codex-daemon-<uid>/<hash> was invisible and the receiver could never
//      connect. The unit must say `PrivateTmp=false` EXPLICITLY.
//   2. A `systemd --user` unit does not inherit an interactive shell's PATH, so
//      `codex` (an `#!/usr/bin/env node` shim under nvm) must be an absolute
//      path AND `node` must still be reachable through the unit's own PATH.
//
// Nothing here starts a service or writes a real unit file.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  quoteSystemdArg, quoteSystemdEnvValue, renderSystemdUnit,
  resolveCodexExecutable, systemdServicePath,
} from '../src/notify/systemd-unit.mjs';

const REAL = {
  nodePath: '/home/operator/.nvm/versions/node/v24.18.0/bin/node',
  receiverPath: '/tmp/dsh-notify-work/src/notify/receiver.mjs',
  repoRoot: '/tmp/dsh-notify-work',
  codexPath: '/home/operator/.nvm/versions/node/v22.23.5/bin/codex',
  receiverId: 's1',
  servicePath: '/home/operator/.nvm/versions/node/v22.23.5/bin:/usr/bin:/bin',
};

const render = (over = {}) => renderSystemdUnit({ ...REAL, ...over });

// ---------- the two settings that decide whether delivery works at all -----

test('the unit disables PrivateTmp EXPLICITLY so the host /tmp socket is visible', () => {
  const unit = render();
  assert.match(unit, /^PrivateTmp=false$/m, 'the app-server control socket lives in the HOST /tmp');
  assert.equal(/^PrivateTmp=true$/m.test(unit), false);
  // Exactly one PrivateTmp line: a later duplicate would win in systemd.
  assert.equal((unit.match(/^PrivateTmp=/gm) ?? []).length, 1);
});

test('NoNewPrivileges is preserved', () => {
  const unit = render();
  assert.match(unit, /^NoNewPrivileges=true$/m);
});

test('the unit keeps the invoking user identity instead of setting User=', () => {
  const unit = render();
  // A `--user` unit already runs as that user; a User= line inside one is an
  // error, and hard-coding a name would break the next host.
  assert.equal(/^User=/m.test(unit), false);
  assert.equal(/^Group=/m.test(unit), false);
  assert.match(unit, /^WantedBy=default\.target$/m);
});

// ---------- ExecStart and the absolute codex path -------------------------

test('ExecStart uses absolute node and receiver paths, plus --run', () => {
  const unit = render();
  const exec = unit.match(/^ExecStart=(.*)$/m)[1];
  assert.ok(exec.includes(`"${REAL.nodePath}"`), exec);
  assert.ok(exec.includes(`"${REAL.receiverPath}"`), exec);
  assert.ok(exec.endsWith('"--run"'), exec);
  // The whole point: node and the receiver must not depend on PATH.
  assert.equal(exec.includes(' node '), false);
});

test('the codex path is absolute and exported to the receiver', () => {
  const unit = render();
  assert.match(unit, /^Environment="DSH_NOTIFY_CODEX=\/home\/operator\/\.nvm\/versions\/node\/v22\.23\.5\/bin\/codex"$/m);
});

test('the unit PATH keeps node reachable for the codex shim', () => {
  // Build the unit the way the installer does: the PATH is COMPOSED from the
  // resolved codex/node directories, not passed in by hand.
  const unit = render({
    servicePath: systemdServicePath({ codexPath: REAL.codexPath, nodePath: REAL.nodePath }),
  });
  const line = unit.match(/^Environment="PATH=(.*)"$/m);
  assert.ok(line, 'the unit must set PATH');
  // `codex` on S1 is `#!/usr/bin/env node`, so node's directory must be on it.
  assert.ok(line[1].includes('/home/operator/.nvm/versions/node/v24.18.0/bin'), line[1]);
  assert.ok(line[1].includes('/home/operator/.nvm/versions/node/v22.23.5/bin'), line[1]);
  // And it does not quietly contain a relative entry.
  for (const dir of line[1].split(':')) assert.ok(dir.startsWith('/'), `relative PATH entry: ${dir}`);
});

test('the service path de-duplicates while preserving order', () => {
  const p = systemdServicePath({
    codexPath: '/opt/codex/bin/codex',
    nodePath: '/opt/codex/bin/node',
    extra: ['/opt/codex/bin', '/home/u/.local/bin'],
  });
  assert.deepEqual(p.split(':'), [
    '/opt/codex/bin', '/home/u/.local/bin', '/usr/local/bin', '/usr/bin', '/bin',
  ]);
});

// ---------- escaping -----------------------------------------------------

test('quoted arguments escape backslash, quote, percent and dollar', () => {
  assert.equal(quoteSystemdArg('/plain/path'), '"/plain/path"');
  assert.equal(quoteSystemdArg('/a b/c'), '"/a b/c"');
  assert.equal(quoteSystemdArg('/a"b'), '"/a\\"b"');
  assert.equal(quoteSystemdArg('/a\\b'), '"/a\\\\b"');
  // `%` is a systemd specifier and `$` an ExecStart expansion; both are doubled.
  assert.equal(quoteSystemdArg('/100%/x'), '"/100%%/x"');
  assert.equal(quoteSystemdArg('/cost$x'), '"/cost$$x"');
  assert.throws(() => quoteSystemdArg(''), /must not be empty/);
});

test('an environment value escapes quotes and percent but not dollar', () => {
  assert.equal(quoteSystemdEnvValue('/a b'), '"/a b"');
  assert.equal(quoteSystemdEnvValue('/a"b'), '"/a\\"b"');
  assert.equal(quoteSystemdEnvValue('/100%'), '"/100%%"');
  // Environment= does NOT expand $, so doubling it would corrupt a real "$" path.
  assert.equal(quoteSystemdEnvValue('/cost$x'), '"/cost$x"');
});

test('a path with spaces, a percent or a quote survives into the unit intact', () => {
  const unit = render({
    nodePath: '/opt/my node/bin/node',
    receiverPath: '/srv/D&S 100%/src/notify/receiver.mjs',
    repoRoot: '/srv/D&S 100%',
    codexPath: '/opt/co"dex/bin/codex',
  });
  assert.ok(unit.includes('"/opt/my node/bin/node"'), unit);
  assert.ok(unit.includes('/srv/D&amp;S'.replace('&amp;', '&')), 'ampersand must not be mangled');
  assert.ok(unit.includes('100%%'), 'percent must be doubled');
  assert.ok(unit.includes('my node'), 'a space must survive as one quoted argument');
  // A raw single % would be read as a specifier.
  assert.equal(/[^%]%[^%]/.test(unit.replace(/%%/g, '')), false);
});

test('rendering refuses a relative path where systemd needs an absolute one', () => {
  assert.throws(() => render({ nodePath: 'node' }), /nodePath must be absolute/);
  assert.throws(() => render({ receiverPath: 'src/notify/receiver.mjs' }), /receiverPath must be absolute/);
  assert.throws(() => render({ codexPath: 'codex' }), /codexPath must be absolute/);
});

// ---------- resolving the codex executable -------------------------------

test('an executable DSH_NOTIFY_CODEX wins', () => {
  const r = resolveCodexExecutable({
    env: { DSH_NOTIFY_CODEX: '/opt/codex/bin/codex' },
    pathEnv: '/usr/bin',
    check: (p) => p === '/opt/codex/bin/codex',
  });
  assert.deepEqual(r, { path: '/opt/codex/bin/codex', source: 'env' });
});

test('a relative DSH_NOTIFY_CODEX is resolved through PATH', () => {
  const r = resolveCodexExecutable({
    env: { DSH_NOTIFY_CODEX: 'codex' },
    pathEnv: '/nvm/bin:/usr/bin',
    check: (p) => p === '/nvm/bin/codex',
  });
  assert.deepEqual(r, { path: '/nvm/bin/codex', source: 'env' });
});

test('codex is found on PATH when nothing is configured', () => {
  const r = resolveCodexExecutable({
    env: {},
    pathEnv: '/nvm/bin:/usr/bin',
    check: (p) => p === '/nvm/bin/codex',
  });
  assert.deepEqual(r, { path: '/nvm/bin/codex', source: 'path' });
});

test('a configured codex that is not executable is a hard error, not a fallback', () => {
  // Silently driving a DIFFERENT binary than the operator named is worse than
  // failing the install.
  assert.throws(
    () => resolveCodexExecutable({
      env: { DSH_NOTIFY_CODEX: '/opt/missing/codex' },
      pathEnv: '/nvm/bin',
      check: () => false,
    }),
    /not an executable file/,
  );
});

test('a relative configured codex that PATH cannot find is a hard error', () => {
  assert.throws(
    () => resolveCodexExecutable({ env: { DSH_NOTIFY_CODEX: 'nope' }, pathEnv: '/usr/bin', check: () => false }),
    /not found on PATH/,
  );
});

test('a missing codex explains the systemd PATH problem', () => {
  assert.throws(
    () => resolveCodexExecutable({ env: {}, pathEnv: '', check: () => false }),
    (err) => {
      assert.match(err.message, /could not find a `codex` executable/);
      assert.match(err.message, /does not inherit your shell PATH/);
      assert.match(err.message, /--codex/);
      return true;
    },
  );
});

test('an empty PATH entry is skipped rather than resolving to the cwd', () => {
  const r = resolveCodexExecutable({
    env: {},
    pathEnv: ':/nvm/bin:',
    check: (p) => p === '/nvm/bin/codex',
  });
  assert.equal(r.path, '/nvm/bin/codex');
});

// ---------------------------------------------------------------------------
// systemd <= 249 rejected the generated unit because WorkingDirectory was QUOTED
// ---------------------------------------------------------------------------

test('the unit carries NO WorkingDirectory line', () => {
  // systemd 249 does not accept a quoted path there and reports a non-absolute
  // path, so the whole service failed to load in production. The directive is
  // unnecessary: everything the receiver needs is absolute or comes from the
  // binding file by absolute path.
  const unit = render();
  assert.equal(/^WorkingDirectory=/m.test(unit), false, 'WorkingDirectory must be gone');
});

test('the unit generator no longer accepts a repoRoot parameter', () => {
  // The parameter existed only to feed WorkingDirectory; keeping it would invite
  // the directive to creep back in.
  const unit = renderSystemdUnit({
    nodePath: REAL.nodePath,
    receiverPath: REAL.receiverPath,
    codexPath: REAL.codexPath,
    receiverId: 's1',
    servicePath: REAL.servicePath,
    repoRoot: '/some/dir', // accepted but ignored
  });
  assert.equal(unit.includes('/some/dir'), false, 'repoRoot must not reach the unit');
  assert.equal(/^WorkingDirectory=/m.test(unit), false);
});

test('ExecStart, codex path and config are all absolute so cwd does not matter', () => {
  const unit = render();
  const exec = unit.match(/^ExecStart=(.*)$/m)[1];
  // Both executables are absolute quoted paths.
  assert.ok(exec.startsWith(`"${REAL.nodePath}"`), exec);
  assert.ok(exec.includes(`"${REAL.receiverPath}"`), exec);
  // The codex binary is absolute.
  assert.match(unit, /^Environment="DSH_NOTIFY_CODEX=\/.*"$/m);
  // The binding file the receiver reads is resolved from $HOME (absolute), and no
  // relative path appears anywhere in the unit.
  for (const line of unit.split('\n')) {
    if (/^(ExecStart|Environment)=/.test(line)) {
      assert.equal(/=\s*(?!")(\.|\/)?[A-Za-z0-9_.-]+\s/.test(line), false, `relative path in: ${line}`);
    }
  }
});

test('PrivateTmp=false and NoNewPrivileges=true survive the change', () => {
  const unit = render();
  assert.match(unit, /^PrivateTmp=false$/m);
  assert.match(unit, /^NoNewPrivileges=true$/m);
});

test('systemd-analyze --user verify accepts the generated unit', (t) => {
  // The real check that would have caught the production failure. Run in an
  // isolated temp $HOME-like dir with a temporary unit file; nothing is
  // installed, enabled or started, and no production unit path is touched.
  const dir = mkdtempSync(join(tmpdir(), 'dsh-unit-verify-'));
  try {
    const unitDir = join(dir, 'systemd', 'user');
    mkdirSync(unitDir, { recursive: true });
    const unit = render({ nodePath: process.execPath });
    const file = join(unitDir, 'dsh-notify-receiver.service');
    writeFileSync(file, unit, { mode: 0o600 });
    const out = spawnSync('systemd-analyze', ['--user', 'verify', file], {
      encoding: 'utf8',
      env: { ...process.env, XDG_CONFIG_HOME: dir },
      timeout: 20_000,
    });
    if (out.error && out.error.code === 'ENOENT') {
      t.skip('systemd-analyze is not available on this host');
      return;
    }
    // ExecStart uses the current real Node; the remaining paths are fixture
    // arguments, so verification never depends on the original operator home.
    const text = `${out.stdout ?? ''}${out.stderr ?? ''}`;
    assert.equal(/WorkingDirectory=[^\n]*is not absolute/i.test(text), false, text);
    assert.equal(/is not absolute/i.test(text), false, `unit rejected as non-absolute:\n${text}`);
    assert.equal(out.status, 0, `systemd-analyze verify failed:\n${text}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
