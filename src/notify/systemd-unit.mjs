// Rendering the Linux `systemd --user` unit for the notification receiver.
//
// Kept as pure functions in their own module so the unit text can be asserted in
// an offline test. Getting this file wrong is not a cosmetic problem: a unit
// that cannot find `codex`, or that hides the host's /tmp, silently produces a
// receiver that never delivers anything, and only `systemctl --user status`
// would show it.
//
// Three host facts drive the shape of the generated unit:
//
//   1. The DSH/Codex app-server control socket lives in the HOST's /tmp
//      (`/tmp/codex-daemon-<uid>/<hash>` on S1). `PrivateTmp=true` gives the
//      service its own /tmp namespace, so the socket path would resolve to a
//      private directory that does not contain it. The unit must therefore set
//      `PrivateTmp=false` EXPLICITLY (relying on the distro default is how this
//      broke in the first place).
//   2. A `systemd --user` unit does NOT inherit an interactive shell's PATH, so
//      nvm/asdf/volta shim directories are absent. `codex` on S1 is a shim whose
//      shebang is `#!/usr/bin/env node`, so it needs BOTH an absolute `codex`
//      path and a `PATH` that can still find `node`.
//   3. systemd does its own specifier/variable expansion, so `%` and `$` in a
//      path must be escaped or the unit either fails to load or points elsewhere.

import { existsSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

/**
 * Escape one value for use INSIDE a double-quoted `ExecStart=` argument.
 *
 * systemd rules that matter here, in order:
 *   - `\` and `"` are C-escaped inside a quoted argument;
 *   - `%` starts a specifier, so a literal `%` must be doubled. This is done
 *     AFTER backslash escaping so the two do not interfere;
 *   - `$` starts a variable expansion in ExecStart, so a literal `$` must be
 *     doubled as well.
 *
 * The result is always wrapped in double quotes, so an argument containing
 * spaces (a path under "Application Data", a repo dir with a space) survives as
 * one argument instead of being split.
 */
export function quoteSystemdArg(value) {
  const text = String(value ?? '');
  if (text === '') throw new Error('a systemd ExecStart argument must not be empty');
  // Backslash first, then the quote it escaped, so neither double-escapes.
  let out = text.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  out = out.replace(/%/g, '%%');
  out = out.replace(/\$/g, '$$$$'); // replace() treats $$ as one literal '$'
  return `"${out}"`;
}

/**
 * Escape one value for a `Environment=KEY=value` assignment.
 *
 * Inside a quoted environment value only the C escapes apply; `%` still needs
 * doubling because specifiers are expanded in the whole unit file, but `$` is
 * NOT expanded in Environment= (it is taken literally there), so doubling it
 * would corrupt a path that legitimately contains a dollar sign.
 */
export function quoteSystemdEnvValue(value) {
  const text = String(value ?? '');
  let out = text.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  out = out.replace(/%/g, '%%');
  return `"${out}"`;
}

/** True when `p` is an existing, executable file. */
function isExecutableFile(p) {
  try {
    if (!existsSync(p)) return false;
    const st = statSync(p);
    if (!st.isFile()) return false;
    // A systemd service runs as this user; the execute bits that matter are
    // "any execute bit", because the owner check is done by exec itself.
    return (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * Resolve which `codex` binary the receiver should drive, as an ABSOLUTE path.
 *
 * Order:
 *   1. `DSH_NOTIFY_CODEX` when set — an explicit operator choice. A relative
 *      value is resolved against PATH (never against the cwd, which for a
 *      service is not meaningful); if it still cannot be found this THROWS,
 *      because silently falling back to a different binary than the operator
 *      asked for is worse than failing the install.
 *   2. The first `codex` on PATH.
 *   3. Nothing found: THROW with an actionable message. Without this, the
 *      installer used to write `Environment=DSH_NOTIFY_CODEX=codex` into a unit
 *      with no PATH, and the receiver failed at every poll with ENOENT.
 *
 * @returns {{path: string, source: 'env'|'path'}}
 */
export function resolveCodexExecutable({ env = {}, pathEnv = '', check = isExecutableFile } = {}) {
  const explicit = typeof env.DSH_NOTIFY_CODEX === 'string' ? env.DSH_NOTIFY_CODEX.trim() : '';
  if (explicit !== '') {
    if (isAbsolute(explicit)) {
      if (check(explicit)) return { path: explicit, source: 'env' };
      throw new Error(
        `DSH_NOTIFY_CODEX is set to ${explicit}, but that is not an executable file. `
        + 'Set it to the absolute path of the codex binary (see `command -v codex`).',
      );
    }
    const found = findByPath(explicit, pathEnv, check);
    if (found !== undefined) return { path: found, source: 'env' };
    throw new Error(
      `DSH_NOTIFY_CODEX is set to "${explicit}", which is not an absolute path and was not found on PATH. `
      + 'Use the absolute path of the codex binary.',
    );
  }
  const onPath = findByPath('codex', pathEnv, check);
  if (onPath !== undefined) return { path: onPath, source: 'path' };
  throw new Error(
    'could not find a `codex` executable on PATH, and DSH_NOTIFY_CODEX is not set. '
    + 'A systemd --user unit does not inherit your shell PATH (nvm/asdf shims live there), so pass '
    + '--codex /absolute/path/to/codex (or set DSH_NOTIFY_CODEX) when installing.',
  );
}

/** First `name` entry on PATH that satisfies `check`. */
function findByPath(name, pathEnv, check) {
  for (const dir of String(pathEnv ?? '').split(delimiter)) {
    if (dir === '') continue;
    const candidate = join(dir, name);
    if (check(candidate)) return candidate;
  }
  return undefined;
}

/**
 * The PATH the unit should run with.
 *
 * A `systemd --user` service starts with the systemd user manager's PATH, which
 * is a bare `/usr/local/bin:/usr/bin:/bin` — no nvm, no asdf, no volta. Codex on
 * S1 is a `#!/usr/bin/env node` shim, so it needs `node`'s directory on PATH even
 * though we pass an absolute codex path. This builds that PATH from the
 * directories that actually matter and de-duplicates them, preserving order.
 */
export function systemdServicePath({ codexPath, nodePath, extra = [] }) {
  const dirs = [];
  const push = (dir) => {
    if (typeof dir !== 'string' || dir === '') return;
    if (!dirs.includes(dir)) dirs.push(dir);
  };
  if (codexPath) push(dirname(codexPath));
  if (nodePath) push(dirname(nodePath));
  for (const dir of extra) push(dir);
  // Keep the standard system directories as a fallback for helper binaries the
  // app-server may spawn (git, sh, ...) while still preferring the resolved ones.
  for (const dir of ['/usr/local/bin', '/usr/bin', '/bin']) push(dir);
  return dirs.join(':');
}

/**
 * Render the complete `systemd --user` unit.
 *
 * Deliberately explicit about the two settings that broke delivery on S1
 * (`PrivateTmp=false`) and the PATH problem (`Environment=PATH=...`), and keeps
 * `NoNewPrivileges=true`. It does NOT set `User=`/`Group=`: a `--user` unit
 * already runs as the invoking user, and a `User=` line in a user unit is
 * rejected. That is how "original user identity" is preserved.
 */
export function renderSystemdUnit({
  nodePath,
  receiverPath,
  codexPath,
  receiverId,
  servicePath,
  logPath,
}) {
  if (!isAbsolute(String(nodePath ?? ''))) throw new Error('nodePath must be absolute');
  if (!isAbsolute(String(receiverPath ?? ''))) throw new Error('receiverPath must be absolute');
  if (!isAbsolute(String(codexPath ?? ''))) throw new Error('codexPath must be absolute');
  const execStart = [
    quoteSystemdArg(nodePath),
    quoteSystemdArg(receiverPath),
    quoteSystemdArg('--run'),
  ].join(' ');
  const lines = [
    '[Unit]',
    `Description=DSH task-end notification receiver (${String(receiverId ?? 'unset').replace(/[\r\n]/g, ' ')})`,
    'After=default.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${execStart}`,
    // NO WorkingDirectory. systemd <= 249 does not accept a QUOTED path there and
    // treats `"/abs/path"` as a non-absolute path, so the unit failed to load in
    // production. It is also unnecessary: ExecStart, the codex path and the
    // receiver configuration are all absolute (or read from the binding file via
    // an absolute path), so the service works from any working directory.
    // The service must be able to exec the codex shim's interpreter, so PATH is
    // part of the contract, not an afterthought.
    `Environment=${quoteSystemdEnvValue(`PATH=${servicePath}`)}`,
    `Environment=${quoteSystemdEnvValue(`DSH_NOTIFY_CODEX=${codexPath}`)}`,
    ...(logPath ? [`Environment=${quoteSystemdEnvValue(`DSH_NOTIFY_LOG=${logPath}`)}`] : []),
    'Restart=always',
    'RestartSec=10',
    // EXPLICIT, not inherited: the app-server control socket lives in the host
    // /tmp (/tmp/codex-daemon-<uid>/...). A private /tmp hides it and the
    // receiver can never connect.
    'PrivateTmp=false',
    'NoNewPrivileges=true',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ];
  return lines.join('\n');
}
