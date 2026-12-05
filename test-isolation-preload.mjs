// TEST-ONLY preload: confine every DSH path to a throwaway root.
//
// Why this exists: `apply()` and the modules it imports compute their storage
// directories from `os.homedir()` AT IMPORT TIME (`history.mjs`,
// `status-shard.mjs`, `cwd-lock.mjs`, `shared-sessions.mjs`, `hub-token.mjs`,
// `notify/queue.mjs`). A test that only set `DSH_ADAPTER_NOTIFY_DIR` therefore
// still read and wrote the REAL user profile — hub token, history, shared-session
// copies, status shards and locks. That is how an earlier acceptance round
// polluted the operator's profile.
//
// The fix is to override `os.homedir()` itself, before any of those modules is
// imported, and to re-export the patched binding with
// `syncBuiltinESMExports()` so already-linked ESM importers see it too.
//
// Deliberately NOT done: HOME / USERPROFILE are never reassigned and no
// production credential is read, copied or printed. The fake root is a fresh
// temp directory created for this process only.
//
// Load with:  node --import ./test-isolation-preload.mjs ...
// or:         node --require ./test-isolation-preload.cjs   (CJS wrapper)

import { mkdirSync, mkdtempSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---- 1. pick a private root ------------------------------------------------
// Prefer an explicit parent (CI/ops can point it at a scratch volume); otherwise
// the OS temp dir. Never a production path.
const parent = process.env.DSH_TEST_ISOLATION_PARENT || tmpdir();
const root = mkdtempSync(join(parent, 'dsh-isolated-home-'));
const fakeHome = join(root, 'home');
const configDir = join(fakeHome, '.config', 'dsh-adapter');

for (const dir of [
  configDir,
  join(configDir, 'notify'),
  join(configDir, 'notify', 'receivers'),
  join(configDir, 'notify', 'routes'),
  join(configDir, 'notify', 'records'),
  join(configDir, 'notify-routes'),
  join(configDir, 'cwd-locks'),
  join(configDir, 'shared-sessions'),
  join(configDir, 'status.d'),
  join(fakeHome, '.codex'),
]) mkdirSync(dir, { recursive: true, mode: 0o700 });

// A throwaway hub token so auth code has something to read. It is generated here
// and belongs to the isolated root only — never the operator's credential.
writeFileSync(join(configDir, 'hub-token'), 'a'.repeat(64) + '\n', { mode: 0o600 });
writeFileSync(join(configDir, 'config.json'), JSON.stringify({ mode: 'hub', default_effort: 'high' }) + '\n', { mode: 0o600 });

// ---- 2. redirect os.homedir ------------------------------------------------
// The ESM namespace object of a builtin is FROZEN, so `os.homedir = ...` on the
// imported namespace throws. Patch the DEFAULT EXPORT (the mutable module
// object) and then propagate it to the named ESM bindings — verified working:
// after syncBuiltinESMExports(), `import { homedir } from 'node:os'` returns the
// patched function too.
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
const realHomedir = os.homedir.bind(os);
os.homedir = () => fakeHome;
syncBuiltinESMExports();

// ---- 3. point every DSH_ADAPTER_* override at the isolated root ------------
// Any inherited value could name a real directory, so they are all overwritten.
process.env.DSH_TEST_ISOLATION_ROOT = root;
process.env.DSH_TEST_ISOLATION_HOME = fakeHome;
process.env.DSH_ADAPTER_NOTIFY_DIR = join(configDir, 'notify');
process.env.DSH_ADAPTER_NOTIFY_ROUTE_DIR = join(configDir, 'notify-routes');
process.env.DSH_ADAPTER_NOTIFY_BINDING_FILE = join(configDir, 'notify.json');
process.env.DSH_ADAPTER_LOCK_DIR = join(configDir, 'cwd-locks');
process.env.DSH_ADAPTER_SHARED_SESSION_DIR = join(configDir, 'shared-sessions');

// ---- 4. refuse to run against a production path ---------------------------
const REAL_CONFIG = join(realHomedir(), '.config', 'dsh-adapter');
for (const [name, value] of Object.entries({
  DSH_ADAPTER_NOTIFY_DIR: process.env.DSH_ADAPTER_NOTIFY_DIR,
  DSH_ADAPTER_NOTIFY_ROUTE_DIR: process.env.DSH_ADAPTER_NOTIFY_ROUTE_DIR,
  DSH_ADAPTER_LOCK_DIR: process.env.DSH_ADAPTER_LOCK_DIR,
  DSH_ADAPTER_SHARED_SESSION_DIR: process.env.DSH_ADAPTER_SHARED_SESSION_DIR,
})) {
  if (value === REAL_CONFIG || value.startsWith(REAL_CONFIG + require$sep())) {
    throw new Error(`test isolation refused: ${name} points at the real profile`);
  }
}

function require$sep() {
  return process.platform === 'win32' ? '\\' : '/';
}

// ---- 5. clean up the temp root when the process exits ---------------------
// Only resources created by THIS process under THIS root are removed.
const cleanup = () => {
  if (process.env.DSH_TEST_ISOLATION_KEEP === '1') return;
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
};
process.once('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => { cleanup(); process.exit(128 + (sig === 'SIGINT' ? 2 : 15)); });
}

// A single line so a test can assert the isolation is live.
if (process.env.DSH_TEST_ISOLATION_VERBOSE === '1') {
  process.stderr.write(`[test-isolation] root=${root}\n`);
}
