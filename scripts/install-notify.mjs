#!/usr/bin/env node
// Install (or inspect / remove) the task-end notification receiver as a
// per-user background process.
//
//   node scripts/install-notify.mjs --register --hub http://127.0.0.1:17446 \
//        --receiver win-desktop [--label "Windows Desktop"] [--install]
//   node scripts/install-notify.mjs --status
//   node scripts/install-notify.mjs --uninstall
//
// `--register` only asks the hub for a receiver id/token and writes this
// machine's binding. `--install` additionally registers the OS autostart entry
// (Windows Task Scheduler at logon, Linux `systemd --user`). They are separate
// on purpose: registering credentials is safe to do from a test box, while the
// autostart entry changes a real user's session.
//
// Everything it writes is per-user, under ~/.config/dsh-adapter. It NEVER
// touches the Codex or DSH configuration files and never restarts a running
// service unless --install is passed.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, platform, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readNotifyBinding, writeNotifyBinding } from '../src/notify/receiver-binding.mjs';
import {
  renderSystemdUnit, resolveCodexExecutable, systemdServicePath,
} from '../src/notify/systemd-unit.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const RECEIVER = join(repoRoot, 'src', 'notify', 'receiver.mjs');
const CONFIG_DIR = join(homedir(), '.config', 'dsh-adapter');
const NODE = process.execPath;

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { out._.push(arg); continue; }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) { out[key] = true; continue; }
    out[key] = next;
    i += 1;
  }
  return out;
}

const asFlag = (value) => value === true || value === 'true' || value === '1';

function hubToken() {
  try {
    return readFileSync(join(CONFIG_DIR, 'hub-token'), 'utf8').trim();
  } catch {
    // A missing hub token is not fatal to registration: the hub answers 401 and
    // this script reports that, instead of inventing a credential.
    return '';
  }
}

async function callHub(base, path, body) {
  const token = hubToken();
  const res = await fetch(`${base.replace(/\/+$/, '')}/_dsh/dsh-adapter${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { 'x-dsh-adapter-token': token } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let parsed;
  try { parsed = text === '' ? {} : JSON.parse(text); }
  catch { throw new Error(`hub ${path} → ${res.status}: ${text.slice(0, 300)}`); }
  if (!res.ok || parsed.ok === false) throw new Error(parsed.error ?? `hub ${path} failed (${res.status})`);
  return parsed;
}

/** Windows: a logon-triggered Task Scheduler entry in the CURRENT user's context. */
function installWindows({ receiverId, env }) {
  const taskName = 'DSH Notify Receiver';
  const logFile = join(CONFIG_DIR, 'notify-receiver.log');
  const args = [
    '/Create', '/F', '/TN', taskName,
    // Interactive-logon trigger: the receiver needs the same desktop session's
    // app-server control socket, so it must run as this user at logon, not as a
    // service under another account.
    '/SC', 'ONLOGON',
    '/RL', 'LIMITED',
    '/TR', `"${NODE}" "${RECEIVER}" --run --codex "${env.DSH_NOTIFY_CODEX ?? 'codex'}" > "${logFile}" 2>&1`,
  ];
  execFileSync('schtasks.exe', args, { stdio: 'inherit' });
  return { kind: 'windows-task-scheduler', taskName, logFile };
}

function installWindowsXml({ receiverId, env }) {
  // Alternative to schtasks /Create: an explicit XML definition pins the
  // working directory, the logon delay and "restart on failure", which the
  // command line cannot express. Written next to the config so an operator can
  // inspect exactly what was registered.
  const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Delivers DSH background-task receipts into the originating Codex chat (receiver ${receiverId}).</Description>
    <URI>\\DSHNotifyReceiver</URI>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <Delay>PT20S</Delay>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <GroupId>S-1-5-32-545</GroupId>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${NODE}</Command>
      <Arguments>"${RECEIVER}" --run --codex "${env.DSH_NOTIFY_CODEX ?? 'codex'}"</Arguments>
      <WorkingDirectory>${repoRoot}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
  const file = join(CONFIG_DIR, 'notify-receiver-task.xml');
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  // schtasks expects UTF-16LE XML.
  writeFileSync(file, Buffer.from(xml, 'utf16le'));
  execFileSync('schtasks.exe', ['/Create', '/F', '/TN', 'DSH Notify Receiver', '/XML', file], { stdio: 'inherit' });
  return { kind: 'windows-task-scheduler-xml', taskFile: file };
}

/**
 * Linux: a `systemd --user` unit, enabled for the current user only.
 *
 * Two things this must get right, both learned from the real S1 host:
 *   - `PrivateTmp=false`: the app-server control socket is in the HOST /tmp
 *     (/tmp/codex-daemon-<uid>/...), so a private /tmp makes it unreachable.
 *   - an ABSOLUTE codex path plus an explicit PATH: a `--user` unit does not
 *     inherit an interactive shell's PATH, and `codex` on S1 is an
 *     `#!/usr/bin/env node` shim that still needs to find `node`.
 *
 * The unit text itself is rendered by src/notify/systemd-unit.mjs, which is
 * pure and covered by an offline test. This function only resolves the host
 * facts and installs the result.
 */
function installSystemd({ receiverId, env }) {
  const unitDir = join(homedir(), '.config', 'systemd', 'user');
  mkdirSync(unitDir, { recursive: true });
  // Resolve BEFORE writing anything: a missing codex must fail the install with
  // a readable message, not produce a unit that dies at every poll.
  const codex = resolveCodexExecutable({
    env: { DSH_NOTIFY_CODEX: env.DSH_NOTIFY_CODEX },
    pathEnv: env.PATH ?? '',
  });
  const unit = renderSystemdUnit({
    nodePath: NODE,
    receiverPath: RECEIVER,
    codexPath: codex.path,
    receiverId,
    servicePath: systemdServicePath({
      codexPath: codex.path,
      nodePath: NODE,
      extra: [join(homedir(), '.local', 'bin')],
    }),
    logPath: join(CONFIG_DIR, 'notify-receiver.log'),
  });
  const file = join(unitDir, 'dsh-notify-receiver.service');
  writeFileSync(file, unit, { mode: 0o600 });
  execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
  execFileSync('systemctl', ['--user', 'enable', '--now', 'dsh-notify-receiver.service'], { stdio: 'inherit' });
  return {
    kind: 'systemd-user',
    unitFile: file,
    codex_path: codex.path,
    codex_source: codex.source,
    private_tmp: false,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const binding = readNotifyBinding();

  if (asFlag(args.status)) {
    const report = {
      platform: platform(),
      receiver_binding: binding ?? null,
      receiver_script: RECEIVER,
      receiver_script_exists: existsSync(RECEIVER),
      node: NODE,
      config_dir: CONFIG_DIR,
      autostart: platform() === 'win32'
        ? { kind: 'windows-task-scheduler', taskName: 'DSH Notify Receiver' }
        : { kind: 'systemd-user', unitFile: join(homedir(), '.config', 'systemd', 'user', 'dsh-notify-receiver.service') },
    };
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return;
  }

  if (asFlag(args.uninstall)) {
    if (platform() === 'win32') {
      execFileSync('schtasks.exe', ['/Delete', '/F', '/TN', 'DSH Notify Receiver'], { stdio: 'inherit' });
    } else {
      try { execFileSync('systemctl', ['--user', 'disable', '--now', 'dsh-notify-receiver.service'], { stdio: 'inherit' }); }
      catch { /* not installed */ }
    }
    process.stdout.write('autostart entry removed; the receiver binding and queued receipts were left alone\n');
    return;
  }

  if (asFlag(args.install) && !asFlag(args.register)) {
    if (!binding) throw new Error('no receiver binding; use --register for the first installation');
    const env = { ...process.env, DSH_NOTIFY_CODEX: typeof args.codex === 'string' ? args.codex : process.env.DSH_NOTIFY_CODEX };
    const installed = platform() === 'win32'
      ? (asFlag(args.xml) ? installWindowsXml({ receiverId: binding.receiverId, env }) : installWindows({ receiverId: binding.receiverId, env }))
      : installSystemd({ receiverId: binding.receiverId, env });
    process.stdout.write(JSON.stringify({ receiver_id: binding.receiverId, autostart: installed }, null, 2) + '\n');
    return;
  }

  if (!asFlag(args.register)) {
    process.stderr.write('nothing to do: pass --register, --install, --status or --uninstall\n');
    process.exit(2);
  }

  const hubUrl = typeof args.hub === 'string' ? args.hub : (binding?.hubUrl ?? 'http://127.0.0.1:17446');
  const receiverId = typeof args.receiver === 'string' ? args.receiver : binding?.receiverId;
  if (!receiverId) {
    process.stderr.write('--receiver <id> is required the first time (e.g. win-desktop or s1)\n');
    process.exit(2);
  }
  const registered = await callHub(hubUrl, '/notify/receivers', {
    id: receiverId,
    label: typeof args.label === 'string' ? args.label : undefined,
    host: userInfo().hostname,
  });
  const bindingFile = writeNotifyBinding({
    receiverId,
    label: typeof args.label === 'string' ? args.label : registered.receiver?.label,
    receiverToken: registered.token,
    hubUrl,
  });
  const summary = { receiver_id: receiverId, hub_url: hubUrl, binding_file: bindingFile };
  if (asFlag(args.install)) {
    const env = { ...process.env, DSH_NOTIFY_CODEX: typeof args.codex === 'string' ? args.codex : process.env.DSH_NOTIFY_CODEX };
    const installed = platform() === 'win32'
      ? (asFlag(args.xml) ? installWindowsXml({ receiverId, env }) : installWindows({ receiverId, env }))
      : installSystemd({ receiverId, env });
    process.stdout.write(JSON.stringify({ ...summary, autostart: installed }, null, 2) + '\n');
    return;
  }
  process.stdout.write(JSON.stringify({
    ...summary,
    next: `re-run with --install to register the ${platform() === 'win32' ? 'Windows Task Scheduler' : 'systemd --user'} entry, `
      + 'or start it by hand with: node src/notify/receiver.mjs --run',
  }, null, 2) + '\n');
}

// `--run` is the entry the autostart launchers use: it just runs the receiver.
if (asFlag(parseArgs(process.argv.slice(2)).run)) {
  const mod = await import(pathToFileURL(RECEIVER).href);
  await mod.main();
} else {
  await main();
}
