import { spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, win32 } from 'node:path';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const mapPath = resolve(homedir(), '.config/dsh-adapter/workspace-map.json');
const dispatchTools = new Set(['dsh_run_worker', 'dsh_spawn_worker']);

function mappedCwd(input) {
  if (input !== undefined && typeof input !== 'string') throw new Error('cwd must be a string');
  const map = JSON.parse(readFileSync(mapPath, 'utf8'));
  const rows = Object.entries(map).sort(([a], [b]) => b.length - a.length);
  const isWindows = /^[a-z]:[/\\]|^\\\\/i.test(input ?? '');
  if (isWindows) {
    const key = win32.normalize(input).toLowerCase();
    const entry = rows.find(([, target]) => win32.normalize(target).toLowerCase() === key);
    if (entry) return entry;
    throw new Error('The supplied Windows cwd is not registered in the DSH project map');
  }
  const path = realpathSync(resolve(!input || input === 'current' ? '.' : input));
  for (const [root, target] of rows) {
    let canonicalRoot;
    try { canonicalRoot = realpathSync(root); } catch { continue; }
    const subpath = relative(canonicalRoot, path);
    if (subpath === '' || (subpath !== '..' && !subpath.startsWith('../') && !isAbsolute(subpath))) {
      return [canonicalRoot, target];
    }
  }
  throw new Error('No DSH workspace mapping for ' + path);
}

function transform(message) {
  if (message.method !== 'tools/call') return;
  const { name, arguments: args = {} } = message.params ?? {};
  if (name === 'dsh_worker_config' && args.mode && args.mode !== 'hub') {
    throw new Error('This remote Adapter only supports hub mode');
  }
  if (!dispatchTools.has(name)) return;
  if (args.worker) throw new Error('This remote Adapter only dispatches to Windows DSH Hub tiers');
  if (typeof args.task !== 'string') return;
  const [root, cwd] = mappedCwd(args.cwd);
  message.params.arguments = {
    ...args,
    cwd,
    task: `这是已注册的 DSH Remote SSH 工作区。实际项目根目录是 ${root}。请使用 remote_ssh_* 工具在远程项目中执行；本地 cwd 只用于选择 DSH 工作区。\n\n${args.task}`,
  };
}

const child = spawn(process.execPath, [resolve(here, 'server.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] });
child.stdout.pipe(process.stdout);
child.stdin.on('error', () => {});
child.on('error', (error) => { console.error(error.message); process.exit(1); });
child.on('exit', (code) => { process.exit(code ?? 1); });
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { child.stdin.write(line + '\n'); return; }
  try {
    transform(message);
    child.stdin.write(JSON.stringify(message) + '\n');
  } catch (error) {
    if (message.id === undefined) return;
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result: { isError: true, content: [{ type: 'text', text: error.message }] },
    }) + '\n');
  }
});
lines.on('close', () => child.stdin.end());
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { child.kill(signal); });
