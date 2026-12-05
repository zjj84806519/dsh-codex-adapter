// One-click installers: register the Claude Code plugin persistently and
// render Codex / agy / grok agent roles with real paths. Called from the CLI
// entry or the DSH settings page. All edits are backed up and idempotent.

import { readFileSync, writeFileSync as fsWriteFileSync, mkdirSync, copyFileSync, existsSync, readdirSync, rmSync, rmdirSync, statSync, renameSync } from 'node:fs';
import { dirname, join, resolve, relative, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MARKETPLACE_NAME = 'dsh-adapter';
const PLUGIN_KEY = `dsh-adapter@${MARKETPLACE_NAME}`;
const MCP_TOOLS = ['dsh_run_worker', 'dsh_spawn_worker', 'dsh_worker_status', 'dsh_worker_result', 'dsh_worker_watch', 'dsh_worker_cancel', 'dsh_worker_config', 'dsh_worker_probe'];

function backup(file) {
  if (!existsSync(file)) return null;
  // One rolling backup per file. Timestamped backups accumulated on every
  // no-op install and made extra copies of credential-bearing configs.
  const bak = `${file}.dsh-adapter-backup`;
  try {
    const current = readFileSync(file);
    if (existsSync(bak) && readFileSync(bak).equals(current)) return null;
    copyFileSync(file, bak);
    // Retain a small ring of backups from older versions; the rolling one
    // above is the only one future installs will create.
    try {
      const dir = dirname(file);
      const name = file.split(/[\\/]/).pop();
      const prefix = `${name}.dsh-adapter-backup-`;
      const old = readdirSync(dir).filter((f) => f.startsWith(prefix)).sort();
      for (const f of old.slice(0, -3)) rmSync(join(dir, f), { force: true });
    } catch {}
    return bak;
  } catch (error) {
    // A failed backup is not "nothing to back up": refuse the destructive
    // write rather than replacing a locked/known-good config with no copy.
    throw new Error(`cannot back up ${file}: ${error?.message ?? error}`);
  }
}

function writeAtomic(file, data) {
  const temp = `${file}.tmp-${process.pid}`;
  fsWriteFileSync(temp, data);
  renameSync(temp, file);
}

function readJson(file, fallback, strict = false) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) {
    // A missing file is a fresh install. A file we cannot parse is NOT empty:
    // silently returning {} and then writing would erase the user's settings.
    if (error?.code === 'ENOENT') return fallback;
    if (strict) throw new Error(`cannot parse ${file}: ${error?.message ?? error}`);
    return fallback;
  }
}

function readText(file) {
  try { return readFileSync(file, 'utf8'); } catch { return ''; }
}

/** Honour the relocation env vars the host applications themselves use. */
function claudeDir(home = homedir()) {
  return process.env.CLAUDE_CONFIG_DIR || join(home, '.claude');
}
function codexDir(home = homedir()) {
  return process.env.CODEX_HOME || join(home, '.codex');
}

/**
 * Remove the [header] section (plus any trailing blank lines) from TOML text.
 * Leaves every other section byte-for-byte intact. Returns input unchanged
 * when the section is absent.
 */
function tomlTableName(line) {
  // Both [table] and [[array-of-tables]] are section boundaries; the latter
  // matters when a child such as [[mcp_servers.dsh-adapter.env]] follows the
  // parent table and must be removed with it.
  const m = /^\s*\[\[?([^\[\]]+)\]\]?/.exec(line);
  return m ? m[1].trim() : null;
}

function hasTomlTable(toml, header) {
  return String(toml).split(/\r?\n/).some((line) => tomlTableName(line) === header);
}

function removeTomlSection(toml, header) {
  const lines = toml.split('\n');
  const start = lines.findIndex((l) => tomlTableName(l) === header);
  if (start === -1) return toml;
  // A table owns its sub-tables: [x] followed by [x.env] is one block. Stop
  // only at a table that is neither, otherwise removing [x] would leave an
  // orphan [x.env] behind (and re-adding [x] would then duplicate it).
  let end = start + 1;
  for (;;) {
    const section = end < lines.length ? tomlTableName(lines[end]) : null;
    if (section !== null && section !== header && !section.startsWith(header + '.')) break;
    if (end >= lines.length) break;
    end++;
  }
  while (end < lines.length && lines[end].trim() === '') end++;
  lines.splice(start, end - start);
  return lines.join('\n');
}

/**
 * Quote a string as a TOML basic string. A raw Windows path between double
 * quotes is not valid TOML: `\U` and `\n` in `C:\Users\...\node_modules`
 * are escape sequences, so the config fails to parse (#12). JSON's escapes
 * are a subset of TOML's, and unlike a '...' literal this survives a quote
 * in the path (a user named O'Brien).
 */
export function tomlString(s) {
  // DEL is the one control character JSON leaves raw and TOML rejects.
  return JSON.stringify(String(s)).replace(/\x7f/g, '\\u007f');
}

// One-time migration of the config dir across renames:
//   dsh-workers -> dsh-adapter (this plugin's older name), then
//   dsh-crew    -> dsh-adapter (the name before the crew->adapter rebrand).
// The newest directory wins: a user who already has dsh-adapter keeps it.
try {
  const { renameSync } = await import('node:fs');
  const newDir = join(homedir(), '.config', 'dsh-adapter');
  for (const legacy of ['dsh-workers', 'dsh-crew']) {
    const oldDir = join(homedir(), '.config', legacy);
    if (existsSync(oldDir) && !existsSync(newDir)) renameSync(oldDir, newDir);
  }
} catch {}

const GLOBAL_CONFIG_FILE = join(CONFIG_DIR_HOME(), 'config.json');
function CONFIG_DIR_HOME() { return join(homedir(), '.config', 'dsh-adapter'); }

export const GLOBAL_CONFIG_DEFAULTS = {
  default_tier: 'flash',
  default_effort: 'max',
  // hub-only by default: the packaged plugin ships no SDK/runtime, so a
  // silent standalone fallback can only fail. Users who want it opt in.
  mode: 'hub',
  default_timeout_seconds: 1800,
  // Hub jobs are failed when the session emits no event for this long; a
  // tool path that awaits forever must not hold a workspace indefinitely.
  stall_timeout_seconds: 600,
  codex_session_max_turns: 48,
  codex_wake_strategy: 'auto_finish',
  codex_wake_interval_seconds: 120,
  hub_url: 'http://127.0.0.1:3080',
  // auto = orchestrator picks the tier; flash-only / pro-only clamp every
  // dispatch to one tier at the tool layer regardless of what was requested.
  tier_policy: 'auto',
  // Register the MCP server globally in ~/.codex/config.toml so the Codex
  // desktop client (which has no subagent spawn UI) can call the worker tools.
  codex_global_mcp: true,
  // When a blocking flash run fails, retry the same task once on pro.
  escalate_on_failure: false,
  // Multimodal bridge: which subscription CLI lends the text-only DS model
  // eyes (describe_image) and a brush (generate_image).
  vision_provider: 'codex', // codex | claude-code | grok | agy | <custom id> | off
  vision_model: 'default', // model passed to the vision CLI; free-form
  imagegen_provider: 'codex', // codex | agy | grok | <custom id> | off
  // User-defined providers, each either an OpenAI-compatible HTTP endpoint or a
  // local command. Entry shape:
  //   { id, name, type: 'api' | 'cli', models: [],
  //     api: base_url, api_key, imagegen_model
  //     cli: vision_command, imagegen_command }
  // CLI commands run via bash with shell-quoted placeholders: vision
  // {image} {question} {model} (stdout is the answer), imagegen
  // {prompt} {output} {size} (must write the file to {output}).
  custom_providers: [],
  // User-added model ids per provider, merged into the panel's model list.
  extra_models: {},
  // Which LLM route each worker tier dispatches to. A provider id names a
  // route the HOST already has configured (ctx.llm.listProviders()) — this
  // plugin deliberately does NOT define providers of its own, so a local
  // model (Ollama and friends) is configured once, in DSH, and merely named
  // here. Empty string = the built-in DeepSeek default for that tier.
  flash_provider: '',
  flash_model: '',
  pro_provider: '',
  pro_model: '',
  // Set when the binding was discovered by the usable-route fallback rather
  // than chosen by the user; such a binding is re-validated when the default
  // effort changes instead of being treated as a deliberate pin.
  flash_auto: false,
  pro_auto: false,
  // Optional per-provider endpoints for upstream capability lookup. Empty
  // entries fall back to the baseURL/apiKeyEnv found in the DSH profile patch.
  upstream_caps: {},
  // How long an upstream catalog stays authoritative, in seconds.
  caps_ttl_seconds: 21600,
  // Hub-mode agent preset per tier: 'default' follows the DSH roster default.
  preset_flash: 'minimal',
  preset_pro: 'default',
};

export function readGlobalConfig() {
  let parsed;
  try { parsed = JSON.parse(readFileSync(GLOBAL_CONFIG_FILE, 'utf8')); }
  catch (error) {
    if (error?.code !== 'ENOENT') {
      // Keep one copy of the broken file for recovery, then fall back to
      // defaults. Never silently pretend the user's real settings were empty.
      const quarantine = `${GLOBAL_CONFIG_FILE}.corrupt`;
      try {
        if (!existsSync(quarantine) || statSync(quarantine).size !== statSync(GLOBAL_CONFIG_FILE).size) {
          copyFileSync(GLOBAL_CONFIG_FILE, quarantine);
        }
      } catch {}
    }
    return { ...GLOBAL_CONFIG_DEFAULTS };
  }
  return { ...GLOBAL_CONFIG_DEFAULTS, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
}

/**
 * Apply a settings patch without letting inherited Object.prototype names
 * through. `'__proto__' in GLOBAL_CONFIG_DEFAULTS` is true even though the
 * defaults never declare it; the old `in` check then assigned
 * `next['__proto__'] = value`, mutating the result's prototype and dropping
 * the value from the written JSON. Only own defaults are valid keys.
 */
export function applyGlobalConfigPatch(current, patch) {
  const next = { ...current };
  const numeric = {
    default_timeout_seconds: [1, 7200],
    stall_timeout_seconds: [1, 86_400],
    codex_session_max_turns: [1, 10_000],
    caps_ttl_seconds: [1, 86_400],
  };
  const shapes = {
    custom_providers: 'array', extra_models: 'object', upstream_caps: 'object',
    enabled: 'boolean', escalate_on_failure: 'boolean', flash_auto: 'boolean', pro_auto: 'boolean', codex_global_mcp: 'boolean',
  };
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v === undefined || !Object.hasOwn(GLOBAL_CONFIG_DEFAULTS, k)) continue;
    if (k === 'codex_wake_strategy' && v !== 'auto_finish' && v !== 'quiet' && v !== 'notify') {
      const error = new Error('codex_wake_strategy must be auto_finish, quiet or notify');
      error.status = 400;
      throw error;
    }
    if (k === 'codex_wake_interval_seconds' && (!Number.isInteger(v) || v < 30 || v > 120)) {
      const error = new Error('codex_wake_interval_seconds must be an integer in 30..120');
      error.status = 400;
      throw error;
    }
    if (shapes[k] === 'array' && !Array.isArray(v)) {
      const error = new Error(`${k} must be an array`); error.status = 400; throw error;
    }
    if (shapes[k] === 'object' && (!v || typeof v !== 'object' || Array.isArray(v))) {
      const error = new Error(`${k} must be an object`); error.status = 400; throw error;
    }
    if (shapes[k] === 'boolean' && typeof v !== 'boolean') {
      const error = new Error(`${k} must be a boolean`); error.status = 400; throw error;
    }
    if (numeric[k]) {
      const n = Number(v);
      if (!Number.isInteger(n) || n < numeric[k][0] || n > numeric[k][1]) {
        const error = new Error(`${k} must be an integer in ${numeric[k][0]}..${numeric[k][1]}`);
        error.status = 400;
        throw error;
      }
      next[k] = n;
      continue;
    }
    next[k] = v;
  }
  return next;
}

export function writeGlobalConfig(patch) {
  mkdirSync(CONFIG_DIR_HOME(), { recursive: true });
  const next = applyGlobalConfigPatch(readGlobalConfig(), patch);
  const temp = `${GLOBAL_CONFIG_FILE}.tmp-${process.pid}`;
  writeAtomic(temp, JSON.stringify(next, null, 2) + '\n');
  renameSync(temp, GLOBAL_CONFIG_FILE);
  return next;
}

/** True when one of `names` is an executable in PATH (Windows PATHEXT aware). */
function executableOnPath(names) {
  const raw = process.env.PATH ?? process.env.Path ?? '';
  if (!raw) return false;
  const dirs = raw.split(delimiter)
    .map((dir) => dir.replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  const exts = process.platform === 'win32'
    ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
    : [''];
  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of exts) {
        try {
          if (statSync(join(dir, name + ext)).isFile()) return true;
        } catch { /* try the next candidate */ }
      }
    }
  }
  return false;
}

/**
 * Whether the host software itself is installed, independent of whether this
 * plugin has written its integration files. A new machine often has Codex
 * already installed but no ds-flash.toml yet; the settings page must still
 * say "detected" instead of "not installed".
 */
function detectHosts(home) {
  const claudeHome = claudeDir(home);
  const codexHome = codexDir(home);
  const exists = (path) => { try { return existsSync(path); } catch { return false; } };
  const file = (path) => { try { return statSync(path).isFile(); } catch { return false; } };
  return {
    claude: executableOnPath(['claude'])
      || exists(claudeHome)
      || file(join(claudeHome, 'settings.json'))
      || exists(join(claudeHome, 'projects'))
      || file(join(home, '.claude.json')),
    codex: executableOnPath(['codex'])
      || exists(codexHome)
      || file(join(codexHome, 'config.toml'))
      || file(join(codexHome, 'auth.json'))
      || exists(join(codexHome, 'sessions')),
    agy: executableOnPath(['agy'])
      || exists(join(home, '.gemini'))
      || exists(join(home, '.gemini', 'antigravity'))
      || exists(join(home, '.gemini', 'antigravity-cli'))
      || exists(join(home, '.gemini', 'antigravity-ide'))
      || file(join(home, '.gemini', 'config', 'mcp_config.json')),
    grok: executableOnPath(['grok'])
      || exists(join(home, '.grok'))
      || file(join(home, '.grok', 'config.toml'))
      || exists(join(home, '.grok', 'sessions')),
  };
}

/** What is currently installed where — drives the settings-page buttons. */
export function installStatus({ home = homedir() } = {}) {
  const settings = readJson(join(claudeDir(home), 'settings.json'), {});
  const enabled = settings.enabledPlugins;
  const claudeInstalled = !!(enabled && !Array.isArray(enabled) && enabled[PLUGIN_KEY]);
  const hudWired = typeof settings.statusLine?.command === 'string'
    && settings.statusLine.command.includes('worker-segment.sh');
  const codexInstalled = existsSync(join(codexDir(home), 'agents', 'ds-flash.toml'));
  const agyMcp = readJson(join(home, '.gemini', 'config', 'mcp_config.json'), {});
  const agyInstalled = !!(agyMcp.mcpServers && agyMcp.mcpServers['dsh-adapter'])
    || existsSync(join(home, '.gemini', 'config', 'agents', 'ds-flash.md'));
  const grokTxt = readText(join(home, '.grok', 'config.toml'));
  const grokInstalled = hasTomlTable(grokTxt, 'mcp_servers.dsh-adapter')
    || existsSync(join(home, '.grok', 'agents', 'ds-flash.md'));
  const detected = detectHosts(home);
  return {
    claude: { installed: claudeInstalled, hud: hudWired, detected: detected.claude },
    codex: { installed: codexInstalled, detected: detected.codex },
    agy: { installed: agyInstalled, detected: detected.agy },
    grok: { installed: grokInstalled, detected: detected.grok },
  };
}

export function uninstallCodex({ home = homedir(), scope } = {}) {
  const actions = [];
  const codexBase = scope === 'project' ? join(process.cwd(), '.codex') : codexDir(home);
  for (const f of ['ds-flash.toml', 'ds-pro.toml']) {
    const p = join(codexBase, 'agents', f);
    if (existsSync(p)) { backup(p); rmSync(p); actions.push(`removed: ${p} (backup kept)`); }
  }
  for (const f of ['dsh-config.md', 'dsh-status.md', 'dsh-playbook.md']) {
    const p = join(codexBase, 'prompts', f);
    if (existsSync(p)) { rmSync(p); actions.push(`removed: ${p}`); }
  }
  const configFile = join(codexBase, 'config.toml');
  if (existsSync(configFile)) {
    const before = readFileSync(configFile, 'utf8');
    if (hasTomlTable(before, 'mcp_servers.dsh-adapter')) {
      backup(configFile);
      writeAtomic(configFile, removeCodexMcp(before));
      actions.push('mcp: removed dsh-adapter from config.toml (backup kept)');
    }
  }
  return { ok: true, actions: actions.length ? actions : ['nothing to remove'] };
}

export async function installClaudeCode({ home = homedir(), statusline = false } = {}) {
  const actions = [];

  // The repo is its own marketplace: .claude-plugin/marketplace.json lists the
  // plugin with source './'. Pointing at the parent directory instead would
  // need a manifest written into whatever directory the user cloned into.
  const mpDir = ROOT;
  actions.push(`marketplace: ${mpDir} (self-marketplace, source ./)`);

  // 2. settings.json: marketplace + enabledPlugins + permissions allowlist.
  const settingsFile = join(claudeDir(home), 'settings.json');
  mkdirSync(dirname(settingsFile), { recursive: true });
  const bak = backup(settingsFile);
  if (bak) actions.push(`backup: ${bak}`);
  const settings = readJson(settingsFile, {}, true);

  // Both fields are records (see json.schemastore.org/claude-code-settings.json).
  // Older versions of this installer wrote arrays, which Claude Code ignores
  // with a warning — migrate those in place.
  const markets = (settings.extraKnownMarketplaces && !Array.isArray(settings.extraKnownMarketplaces)
    && typeof settings.extraKnownMarketplaces === 'object') ? settings.extraKnownMarketplaces : {};
  if (Array.isArray(settings.extraKnownMarketplaces)) actions.push('migrated legacy extraKnownMarketplaces array');
  markets[MARKETPLACE_NAME] = { source: { source: 'directory', path: mpDir } };
  if (markets['dsh-workers']) {
    delete markets['dsh-workers'];
    actions.push('removed pre-rename dsh-workers marketplace entry');
  }
  settings.extraKnownMarketplaces = markets;

  const enabled = (settings.enabledPlugins && !Array.isArray(settings.enabledPlugins)
    && typeof settings.enabledPlugins === 'object') ? settings.enabledPlugins : {};
  if (Array.isArray(settings.enabledPlugins)) {
    for (const key of settings.enabledPlugins) if (typeof key === 'string') enabled[key] = true;
    actions.push('migrated legacy enabledPlugins array');
  }
  enabled[PLUGIN_KEY] = true;
  if (enabled['dsh-workers@dsh-workers']) {
    delete enabled['dsh-workers@dsh-workers'];
    actions.push('removed pre-rename dsh-workers plugin entry');
  }
  settings.enabledPlugins = enabled;

  settings.permissions = settings.permissions ?? {};
  let allow = Array.isArray(settings.permissions.allow) ? settings.permissions.allow : [];
  const preRename = allow.filter((r) => typeof r === 'string' && r.startsWith('mcp__plugin_dsh-workers_'));
  if (preRename.length) {
    allow = allow.filter((r) => !preRename.includes(r));
    actions.push(`removed ${preRename.length} pre-rename permission rules`);
  }
  for (const tool of MCP_TOOLS) {
    const rule = `mcp__plugin_dsh-adapter_dsh-adapter__${tool}`;
    if (!allow.includes(rule)) allow.push(rule);
  }
  settings.permissions.allow = allow;

  if (statusline && !settings.statusLine) {
    settings.statusLine = { type: 'command', command: `bash ${join(ROOT, 'statusline', 'statusline.sh')}` };
    actions.push('statusline: installed');
  } else if (statusline) {
    actions.push('statusline: skipped (one already configured)');
  }

  writeAtomic(settingsFile, JSON.stringify(settings, null, 2) + '\n');
  actions.push(`settings: registered ${PLUGIN_KEY} + ${MCP_TOOLS.length} permission rules`);

  // Materialize the install through the claude CLI: registers the marketplace
  // in the plugin cache (settings alone leave a stale/absent cache entry) and
  // pulls the plugin so the next session loads it. Best-effort: settings are
  // already correct, so a missing CLI just means one manual `plugin install`.
  if (home !== homedir()) {
    actions.push('cli: skipped (non-default home; test mode)');
    return { ok: true, actions };
  }
  let cliFailed = false;
  try {
    const { execSync } = await import('node:child_process');
    const run = (cmd) => execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
    try { run(`claude plugin marketplace add ${JSON.stringify(mpDir)}`); actions.push('cli: marketplace registered'); }
    catch (err) {
      // Re-adding an existing marketplace is the expected no-op; anything else
      // is a real failure (a missing or invalid manifest, say) and must be said
      // out loud — reporting it as "already registered" hides the cause of the
      // `plugin install` error that follows.
      const msg = String(err?.stdout ?? '') + String(err?.stderr ?? '') + String(err?.message ?? err);
      if (/already/i.test(msg)) actions.push('cli: marketplace add skipped (already registered)');
      else { cliFailed = true; actions.push(`cli: marketplace add failed — ${msg.replace(/\s+/g, ' ').trim().slice(0, 160)}`); }
    }
    // `plugin install` on an already-installed plugin is a no-op and leaves a
    // stale snapshot in ~/.claude/plugins/cache — uninstall first so an update
    // always re-copies the current code.
    try { run(`claude plugin uninstall ${PLUGIN_KEY}`); } catch {}
    run(`claude plugin install ${PLUGIN_KEY} --scope user -y`);
    actions.push(`cli: plugin snapshot refreshed (${PLUGIN_KEY})`);
  } catch (err) {
    cliFailed = true;
    actions.push(`cli: plugin install failed — run manually: claude plugin install ${PLUGIN_KEY} -y (${String(err?.message ?? err).slice(0, 120)})`);
  }
  return { ok: !cliFailed, actions };
}


/** Global Codex MCP entry: the desktop client and any plain session can call
 *  the worker tools without spawning a subagent first. */
function codexMcpBlock(serverPath, launcher) {
  const lines = [
    '[mcp_servers.dsh-adapter]',
    `command = ${tomlString(launcher.command)}`,
    `args = [${tomlString(serverPath)}]`,
    'default_tools_approval_mode = "approve"',
    'tool_timeout_sec = 3600',
  ];
  const env = launcher.env ?? {};
  if (Object.keys(env).length > 0) {
    lines.push('', '[mcp_servers.dsh-adapter.env]');
    for (const [key, value] of Object.entries(env)) lines.push(`${key} = ${tomlString(value)}`);
  }
  return lines.join('\n') + '\n';
}

/** True when this binary runs a Node the plugin's server can use. */
function nodeUsable(binary) {
  try {
    const out = execFileSync(binary, ['-v'], { encoding: 'utf8', timeout: 5000 }).trim();
    const major = Number(/^v(\d+)/.exec(out)?.[1] ?? 0);
    return major >= 18;
  } catch { return false; }
}

/** Any node.exe shipped inside the DSH app resources. */
function findBundledNode() {
  const roots = [
    join(dirname(process.execPath), 'resources', 'runtime'),
    join(dirname(process.execPath), 'resources'),
  ];
  const names = process.platform === 'win32' ? ['node.exe'] : ['node'];
  const walk = (dir, depth) => {
    if (depth > 4) return undefined;
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return undefined; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isFile() && names.includes(entry.name)) {
        if (nodeUsable(full)) return full;
      }
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const found = walk(join(dir, entry.name), depth + 1);
        if (found) return found;
      }
    }
    return undefined;
  };
  for (const root of roots) {
    const found = walk(root, 0);
    if (found) return found;
  }
  return undefined;
}

/**
 * Which binary should launch the MCP server on this machine. A GUI client's
 * PATH often lacks the shim a terminal has, and a machine that runs DSH does
 * not necessarily have Node installed at all:
 *   1. explicit override            DSH_ADAPTER_NODE
 *   2. a system node >= 18
 *   3. a node bundled inside DSH
 *   4. the DSH Electron binary in ELECTRON_RUN_AS_NODE mode
 *   5. bare "node" (last resort; the action line says what happened)
 */
function resolveNodeLauncher() {
  const override = process.env.DSH_ADAPTER_NODE;
  if (override && existsSync(override) && nodeUsable(override)) return { command: override, source: 'env' };
  try {
    const which = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(which, ['node'], { encoding: 'utf8', timeout: 5000 });
    for (const line of out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
      if (existsSync(line) && nodeUsable(line)) return { command: line, source: 'system' };
    }
  } catch { /* keep looking */ }
  const bundled = findBundledNode();
  if (bundled) return { command: bundled, source: 'bundled' };
  if (process.versions?.electron && existsSync(process.execPath)) {
    return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' }, source: 'electron' };
  }
  return { command: 'node', source: 'fallback' };
}

/** End (exclusive) of the dsh-adapter MCP table and its sub-tables. */
function codexMcpEnd(lines, start) {
  let end = start + 1;
  for (;;) {
    const section = end < lines.length ? tomlTableName(lines[end]) : null;
    if (section !== null && section !== 'mcp_servers.dsh-adapter' && !section.startsWith('mcp_servers.dsh-adapter.')) break;
    if (end >= lines.length) break;
    end += 1;
  }
  return end;
}

export function upsertCodexMcp(text, serverPath, launcher = { command: 'node', source: 'fallback' }) {
  const block = codexMcpBlock(serverPath, launcher);
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => tomlTableName(line) === 'mcp_servers.dsh-adapter');
  if (start === -1) return (text.trimEnd() ? text.trimEnd() + '\n\n' : '') + block;
  // Replace the whole table INCLUDING [mcp_servers.dsh-adapter.env]. Otherwise
  // a launcher change leaves the old env behind, and an Electron launcher
  // (which writes its own env table) produces a duplicate TOML table that no
  // longer parses.
  const end = codexMcpEnd(lines, start);
  const before = lines.slice(0, start).join('\n').trimEnd();
  const after = lines.slice(end).join('\n').trim();
  return [before, block.trimEnd(), after].filter(Boolean).join('\n\n') + '\n';
}

export function removeCodexMcp(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => tomlTableName(line) === 'mcp_servers.dsh-adapter');
  if (start === -1) return text;
  const end = codexMcpEnd(lines, start);
  return [...lines.slice(0, start), ...lines.slice(end)].join('\n');
}

export function installCodex({ home = homedir(), scope, globalMcp = true } = {}) {
  const actions = [];
  const agentsDir = scope === 'project' ? join(process.cwd(), '.codex', 'agents') : join(codexDir(home), 'agents');
  mkdirSync(agentsDir, { recursive: true });
  const srcDir = join(ROOT, 'codex', 'agents');
  for (const f of readdirSync(srcDir).filter((f) => f.endsWith('.toml'))) {
    const dest = join(agentsDir, f);
    const bak = backup(dest);
    if (bak) actions.push(`backup: ${bak}`);
    const launcher = resolveNodeLauncher();
    const rendered = readFileSync(join(srcDir, f), 'utf8')
      .replace(/command = "node"/, () => `command = ${tomlString(launcher.command)}`)
      .replace(/^args = \[.*\]$/m, () => `args = [${tomlString(join(ROOT, 'src', 'server.mjs'))}]`);
    writeAtomic(dest, rendered);
    actions.push(`role: ${dest}`);
  }
  const promptsDir = scope === 'project' ? join(process.cwd(), '.codex', 'prompts') : join(codexDir(home), 'prompts');
  mkdirSync(promptsDir, { recursive: true });
  const promptsSrc = join(ROOT, 'codex', 'prompts');
  for (const f of readdirSync(promptsSrc).filter((f) => f.endsWith('.md'))) {
    writeAtomic(join(promptsDir, f), readFileSync(join(promptsSrc, f), 'utf8'));
    actions.push(`prompt: ${join(promptsDir, f)}`);
  }
  // The desktop client has no subagent spawn UI; a global MCP entry lets any
  // session call dsh_run_worker directly. Agent roles above stay for the CLI.
  try {
    const configFile = scope === 'project' ? join(process.cwd(), '.codex', 'config.toml') : join(codexDir(home), 'config.toml');
    mkdirSync(dirname(configFile), { recursive: true });
    const before = existsSync(configFile) ? readFileSync(configFile, 'utf8') : '';
    if (!globalMcp) {
      if (hasTomlTable(before, 'mcp_servers.dsh-adapter')) {
        const bak = backup(configFile);
        if (bak) actions.push(`backup: ${bak}`);
        writeAtomic(configFile, removeCodexMcp(before));
        actions.push('mcp: global registration disabled — entry removed');
      } else {
        actions.push('mcp: global registration disabled');
      }
      return { ok: true, actions };
    }
    const bak = backup(configFile);
    if (bak) actions.push(`backup: ${bak}`);
    const launcher = resolveNodeLauncher();
    const next = upsertCodexMcp(before, join(ROOT, 'src', 'server.mjs'), launcher);
    if (next !== before) {
      writeAtomic(configFile, next);
      actions.push(`mcp: registered dsh-adapter globally (launcher: ${launcher.source}, approve, 3600s) — restart Codex to load it`);
    } else {
      actions.push('mcp: dsh-adapter already registered');
    }
  } catch (err) {
    actions.push(`mcp: registration failed — ${String(err?.message ?? err).slice(0, 160)}`);
  }
  return { ok: true, actions };
}

// ---------- agy (Antigravity CLI) ----------
// Global MCP config: ~/.gemini/config/mcp_config.json
//   { "mcpServers": { "<name>": { "command", "args", "disabled", "env"? } } }
// Global agents: ~/.gemini/config/agents/<name>.md (frontmatter: name,
//   description required; model flash|pro, subagent, tools, ... optional).
// Global skills: ~/.gemini/config/skills/<name>/SKILL.md.
// After a server runs once, agy keeps tool-schema caches under
// ~/.gemini/{antigravity,antigravity-cli,antigravity-ide}/mcp/<name>/ —
// uninstall removes those too.

export function installAgy({ home = homedir() } = {}) {
  const actions = [];
  const serverPath = join(ROOT, 'lib', 'server.mjs');
  if (!existsSync(serverPath)) {
    actions.push(`warning: ${serverPath} missing — run pnpm build:mcp so the registered server can start`);
  }

  // 1. MCP server entry (idempotent; existing entry is replaced).
  const mcpFile = join(home, '.gemini', 'config', 'mcp_config.json');
  mkdirSync(dirname(mcpFile), { recursive: true });
  const bak = backup(mcpFile);
  if (bak) actions.push(`backup: ${bak}`);
  const cfg = readJson(mcpFile, {}, true);
  if (!cfg.mcpServers || typeof cfg.mcpServers !== 'object' || Array.isArray(cfg.mcpServers)) cfg.mcpServers = {};
  const launcher = resolveNodeLauncher();
  cfg.mcpServers['dsh-adapter'] = {
    command: launcher.command,
    args: [serverPath],
    disabled: false,
    ...(launcher.env ? { env: launcher.env } : {}),
  };
  writeAtomic(mcpFile, JSON.stringify(cfg, null, 2) + '\n');
  actions.push(`mcp: registered dsh-adapter (${launcher.source} launcher) in ${mcpFile}`);

  // 2. Agent definitions (no path rendering needed — agy reads the global MCP
  //    config itself, so the roles never embed a server path).
  const agentsDir = join(home, '.gemini', 'config', 'agents');
  mkdirSync(agentsDir, { recursive: true });
  for (const f of ['ds-flash.md', 'ds-pro.md']) {
    const dest = join(agentsDir, f);
    const b = backup(dest);
    if (b) actions.push(`backup: ${b}`);
    writeAtomic(dest, readFileSync(join(ROOT, 'agy', 'agents', f), 'utf8'));
    actions.push(`agent: ${dest}`);
  }

  // 3. Skills (agy's command/prompt packaging — /skills in the CLI).
  for (const s of ['dsh-config', 'dsh-status', 'dsh-playbook']) {
    const dest = join(home, '.gemini', 'config', 'skills', s, 'SKILL.md');
    mkdirSync(dirname(dest), { recursive: true });
    const b = backup(dest);
    if (b) actions.push(`backup: ${b}`);
    writeAtomic(dest, readFileSync(join(ROOT, 'agy', 'skills', s, 'SKILL.md'), 'utf8'));
    actions.push(`skill: ${dest}`);
  }
  return { ok: true, actions };
}

export function uninstallAgy({ home = homedir() } = {}) {
  const actions = [];

  const mcpFile = join(home, '.gemini', 'config', 'mcp_config.json');
  const cfg = readJson(mcpFile, null, true);
  if (cfg && cfg.mcpServers && typeof cfg.mcpServers === 'object' && !Array.isArray(cfg.mcpServers) && cfg.mcpServers['dsh-adapter']) {
    backup(mcpFile);
    delete cfg.mcpServers['dsh-adapter'];
    writeAtomic(mcpFile, JSON.stringify(cfg, null, 2) + '\n');
    actions.push(`mcp: removed dsh-adapter from ${mcpFile} (backup kept)`);
  }

  for (const f of ['ds-flash.md', 'ds-pro.md']) {
    const p = join(home, '.gemini', 'config', 'agents', f);
    if (existsSync(p)) {
      backup(p);
      rmSync(p);
      actions.push(`removed: ${p} (backup kept)`);
    }
  }

  for (const s of ['dsh-config', 'dsh-status', 'dsh-playbook']) {
    const dir = join(home, '.gemini', 'config', 'skills', s);
    const sk = join(dir, 'SKILL.md');
    if (existsSync(sk)) {
      rmSync(sk);
      try { rmdirSync(dir); } catch {}
      actions.push(`removed skill: ${dir}`);
    }
  }

  // Tool-schema caches (regenerable — agy re-creates them on next server use).
  for (const flavour of ['antigravity', 'antigravity-cli', 'antigravity-ide']) {
    const p = join(home, '.gemini', flavour, 'mcp', 'dsh-adapter');
    if (existsSync(p)) {
      rmSync(p, { recursive: true, force: true });
      actions.push(`removed mcp cache: ${p}`);
    }
  }

  return { ok: true, actions: actions.length ? actions : ['nothing to remove'] };
}

// ---------- grok (Grok Build CLI) ----------
// User MCP config: ~/.grok/config.toml
//   [mcp_servers.<name>]
//   command = "..."   args = [...]   enabled = true
// User agents: ~/.grok/agents/<name>.md (frontmatter: name, description,
//   prompt_mode, model, permission_mode, tools, mcpInheritance, ...).
// User slash commands: ~/.grok/commands/<name>.md (flat files, CC legacy
//   layout — filename stem becomes the command, $ARGUMENTS is substituted).

export function installGrok({ home = homedir() } = {}) {
  const actions = [];
  const serverPath = join(ROOT, 'lib', 'server.mjs');
  if (!existsSync(serverPath)) {
    actions.push(`warning: ${serverPath} missing — run pnpm build:mcp so the registered server can start`);
  }

  // 1. MCP server section in ~/.grok/config.toml (idempotent: replace the
  //    existing [mcp_servers.dsh-adapter] block if present, keep the rest).
  const cfgFile = join(home, '.grok', 'config.toml');
  mkdirSync(dirname(cfgFile), { recursive: true });
  const bak = backup(cfgFile);
  if (bak) actions.push(`backup: ${bak}`);
  let toml = readText(cfgFile);
  toml = removeTomlSection(toml, 'mcp_servers.dsh-adapter').replace(/\n+$/, '');
  // Resolve the launcher the same way the Codex installer does: a GUI host's
  // PATH often has no `node`, while DSH ships one (or runs its own Electron
  // binary in ELECTRON_RUN_AS_NODE mode). Hardcoding `node` made agy/grok
  // integrations fail to start even though Codex worked.
  const launcher = resolveNodeLauncher();
  let block = `[mcp_servers.dsh-adapter]\ncommand = ${tomlString(launcher.command)}\nargs = [${tomlString(serverPath)}]\nenabled = true\n`;
  if (launcher.env && Object.keys(launcher.env).length > 0) {
    block += '\n[mcp_servers.dsh-adapter.env]\n'
      + Object.entries(launcher.env).map(([key, value]) => `${key} = ${tomlString(value)}`).join('\n') + '\n';
  }
  toml += `\n\n${block}`;
  writeAtomic(cfgFile, toml);
  actions.push(`mcp: registered dsh-adapter (${launcher.source} launcher) in ${cfgFile}`);

  // 2. Agent definitions.
  const agentsDir = join(home, '.grok', 'agents');
  mkdirSync(agentsDir, { recursive: true });
  for (const f of ['ds-flash.md', 'ds-pro.md']) {
    const dest = join(agentsDir, f);
    const b = backup(dest);
    if (b) actions.push(`backup: ${b}`);
    writeAtomic(dest, readFileSync(join(ROOT, 'grok', 'agents', f), 'utf8'));
    actions.push(`agent: ${dest}`);
  }

  // 3. Slash commands (/dsh-config, /dsh-status, /dsh-playbook).
  const commandsDir = join(home, '.grok', 'commands');
  mkdirSync(commandsDir, { recursive: true });
  for (const f of ['dsh-config.md', 'dsh-status.md', 'dsh-playbook.md']) {
    const dest = join(commandsDir, f);
    const b = backup(dest);
    if (b) actions.push(`backup: ${b}`);
    writeAtomic(dest, readFileSync(join(ROOT, 'grok', 'commands', f), 'utf8'));
    actions.push(`command: ${dest}`);
  }
  return { ok: true, actions };
}

export function uninstallGrok({ home = homedir() } = {}) {
  const actions = [];

  const cfgFile = join(home, '.grok', 'config.toml');
  if (existsSync(cfgFile)) {
    const before = readText(cfgFile);
    let after = removeTomlSection(before, 'mcp_servers.dsh-adapter');
    // Drop dsh-adapter from any disabled_mcp_servers list grok may have written.
    after = after.split('\n').map((l) => (l.includes('disabled_mcp_servers') && l.includes('dsh-adapter')
      ? l.replace(/"dsh-adapter"\s*,?\s*/g, '').replace(/,\s*\]/g, ']')
      : l)).join('\n');
    if (after !== before) {
      backup(cfgFile);
      writeAtomic(cfgFile, after.replace(/\n{3,}$/, '\n'));
      actions.push(`mcp: removed dsh-adapter from ${cfgFile} (backup kept)`);
    }
  }

  for (const f of ['ds-flash.md', 'ds-pro.md']) {
    const p = join(home, '.grok', 'agents', f);
    if (existsSync(p)) {
      backup(p);
      rmSync(p);
      actions.push(`removed: ${p} (backup kept)`);
    }
  }

  for (const f of ['dsh-config.md', 'dsh-status.md', 'dsh-playbook.md']) {
    const p = join(home, '.grok', 'commands', f);
    if (existsSync(p)) {
      rmSync(p);
      actions.push(`removed: ${p}`);
    }
  }

  return { ok: true, actions: actions.length ? actions : ['nothing to remove'] };
}

/**
 * Wire the DSH worker segment into an existing claude-hud statusline via its
 * --extra-cmd hook (requires CLAUDE_HUD_ALLOW_EXTRA_CMD=1). Idempotent.
 */
export function installHudSegment({ home = homedir() } = {}) {
  const settingsFile = join(claudeDir(home), 'settings.json');
  const settings = readJson(settingsFile, null, true);
  if (!settings) return { ok: false, actions: ['settings.json not found'] };
  const cmd = settings.statusLine?.command;
  if (typeof cmd !== 'string' || !cmd.includes('claude-hud')) {
    return { ok: false, actions: ['statusLine is not claude-hud; use statusline/statusline.sh directly instead'] };
  }
  const segment = join(ROOT, 'statusline', 'worker-segment.sh');
  if (cmd.includes(segment)) return { ok: true, actions: ['already wired'] };
  if (cmd.includes('worker-segment.sh')) {
    // Wired to a stale copy (e.g. pre-rename path) — repoint the --extra-cmd at the current segment.
    const next = cmd.replace(/--extra-cmd "bash [^"]*worker-segment\.sh"/, `--extra-cmd "bash ${segment}"`);
    if (next === cmd) return { ok: false, actions: ['worker-segment.sh present but path not replaceable; rewire manually'] };
    const bak = backup(settingsFile);
    settings.statusLine.command = next;
    writeAtomic(settingsFile, JSON.stringify(settings, null, 2) + '\n');
    return { ok: true, actions: [...(bak ? [`backup: ${bak}`] : []), `statusLine: repointed worker-segment.sh to ${segment}`] };
  }
  let next = cmd;
  if (!next.includes('CLAUDE_HUD_ALLOW_EXTRA_CMD')) {
    next = next.replace(/exec\s+/, 'exec env CLAUDE_HUD_ALLOW_EXTRA_CMD=1 ');
    if (!next.includes('CLAUDE_HUD_ALLOW_EXTRA_CMD')) return { ok: false, actions: ['could not find exec in statusLine command; wire manually'] };
  }
  const extra = ` --extra-cmd "bash ${segment}"`;
  if (next.endsWith("'")) next = next.slice(0, -1) + extra + "'";
  else next += extra;
  const bak = backup(settingsFile);
  settings.statusLine.command = next;
  writeAtomic(settingsFile, JSON.stringify(settings, null, 2) + '\n');
  return { ok: true, actions: [...(bak ? [`backup: ${bak}`] : []), 'statusLine: claude-hud now runs worker-segment.sh via --extra-cmd'] };
}

/**
 * Array-form extraKnownMarketplaces entries are keyed objects shaped like
 * { "dsh-adapter": { source: { source: 'directory', path } } } — never arrays
 * of paths. Match any element that names this marketplace, or whose
 * directory (source.path, or a top-level path for safety) resolves to the
 * repo ROOT this installer registers.
 */
function isDshMarketplaceEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (Object.prototype.hasOwnProperty.call(entry, MARKETPLACE_NAME)) return true;
  const candidates = [entry, ...Object.values(entry).filter((v) => v && typeof v === 'object')];
  return candidates.some((v) => {
    const p = v.path ?? v.source?.path;
    return typeof p === 'string' && resolve(p) === ROOT;
  });
}

export async function uninstallClaudeCode({ home = homedir() } = {}) {
  const actions = [];
  const settingsFile = join(claudeDir(home), 'settings.json');
  const settings = readJson(settingsFile, null, true);
  if (!settings) return { ok: true, actions: ['settings.json not found'] };
  backup(settingsFile);
  if (Array.isArray(settings.extraKnownMarketplaces)) {
    settings.extraKnownMarketplaces = settings.extraKnownMarketplaces.filter((m) => !isDshMarketplaceEntry(m));
  } else if (settings.extraKnownMarketplaces) {
    delete settings.extraKnownMarketplaces[MARKETPLACE_NAME];
  }
  if (Array.isArray(settings.enabledPlugins)) {
    settings.enabledPlugins = settings.enabledPlugins.filter((p) => p !== PLUGIN_KEY);
  } else if (settings.enabledPlugins) {
    delete settings.enabledPlugins[PLUGIN_KEY];
  }
  if (settings.permissions?.allow) {
    settings.permissions.allow = settings.permissions.allow.filter((r) => !r.startsWith('mcp__plugin_dsh-adapter_'));
  }
  writeAtomic(settingsFile, JSON.stringify(settings, null, 2) + '\n');
  actions.push('settings: unregistered from settings.json (backup kept)');

  // Mirror install: the CLI keeps its own plugin state — known_marketplaces
  // and the cache snapshot in ~/.claude/plugins/ — that rewriting settings
  // alone never removes, so `claude plugin list` would still show the plugin
  // as disabled. Best-effort, exactly like install: settings are already
  // clean, so a missing CLI just leaves the two commands below manual.
  if (home !== homedir()) {
    actions.push('cli: skipped (non-default home; test mode)');
    actions.push('unregistered from settings.json (backup kept)');
    return { ok: true, actions };
  }
  const cliErrors = [];
  try {
    const { execSync } = await import('node:child_process');
    const run = (cmd) => execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
    for (const cmd of ['claude plugin uninstall ' + PLUGIN_KEY, 'claude plugin marketplace remove ' + MARKETPLACE_NAME]) {
      try { run(cmd); } catch (err) {
        const msg = String(err?.stdout ?? '') + String(err?.stderr ?? '') + String(err?.message ?? err);
        cliErrors.push(msg.replace(/\s+/g, ' ').trim().slice(0, 160));
      }
    }
  } catch (err) {
    cliErrors.push(String(err?.message ?? err).slice(0, 120));
  }
  if (cliErrors.length) {
    actions.push('cli: cleanup failed — run manually: claude plugin uninstall ' + PLUGIN_KEY + '; claude plugin marketplace remove ' + MARKETPLACE_NAME + ' (' + cliErrors.join(' | ') + ')');
    actions.push('settings.json was cleaned (backup kept) but the Claude Code CLI cleanup failed — run the commands above manually');
    return { ok: true, actions };
  }
  actions.push('cli: uninstalled ' + PLUGIN_KEY + ' and removed marketplace ' + MARKETPLACE_NAME);
  actions.push('uninstalled from Claude Code CLI and unregistered from settings.json (backup kept)');
  return { ok: true, actions };
}
