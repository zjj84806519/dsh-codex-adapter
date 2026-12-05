import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { upsertCodexMcp } from '../install/install.mjs';

export function configureS1Mcp({ packageRoot, hubUrl, mapped = false, home = homedir(), nodePath = process.execPath, dryRun = false }) {
  const url = new URL(hubUrl);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
      || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('S1 Hub URL must be loopback HTTP without credentials, query or path');
  }
  if (!isAbsolute(nodePath) || !existsSync(nodePath)) throw new Error('an existing absolute Node executable is required');
  const entry = join(packageRoot, 'lib', mapped ? 'mapped-server.mjs' : 'server.mjs');
  if (!existsSync(entry) || !existsSync(join(packageRoot, 'lib', 'server.mjs'))) throw new Error('built MCP assets missing; run npm run build:mcp or install the packed plugin');
  const config = join(home, '.codex', 'config.toml');
  const prior = existsSync(config) ? readFileSync(config, 'utf8') : '';
  const next = upsertCodexMcp(prior, entry, { command: nodePath, env: { DSHPLUGIN_ADAPTER_HUB: url.href.replace(/\/$/, '') } });
  if (dryRun) return { changed: next !== prior, config, entry, dryRun: true };
  mkdirSync(join(home, '.codex'), { recursive: true, mode: 0o700 });
  if (next === prior) return { changed: false, config, entry };
  const backup = existsSync(config) ? `${config}.before-s1-notify-${randomUUID()}` : undefined;
  if (backup) writeFileSync(backup, prior, { flag: 'wx', mode: 0o600 });
  const temp = `${config}.s1-${randomUUID()}`;
  // Refuse a concurrent edit instead of replacing it with the planned text.
  if ((existsSync(config) ? readFileSync(config, 'utf8') : '') !== prior) throw new Error('Codex configuration changed during preparation');
  writeFileSync(temp, next, { flag: 'wx', mode: 0o600 });
  renameSync(temp, config);
  return { changed: true, config, entry, ...(backup ? { backup } : {}) };
}
