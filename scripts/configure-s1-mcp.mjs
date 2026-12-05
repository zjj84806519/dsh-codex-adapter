import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureS1Mcp } from '../src/notify/s1-mcp-setup.mjs';

if (process.platform !== 'linux') {
  console.error('S1 MCP setup is Linux-only; Windows Queue is not installed');
  process.exitCode = 2;
} else {
  const args = process.argv.slice(2);
  const hub = args.indexOf('--hub');
  if (hub < 0 || !args[hub + 1] || args.includes('--help')) {
    console.log('Usage: node scripts/configure-s1-mcp.mjs --hub http://127.0.0.1:PORT [--mapped] [--dry-run]');
    process.exitCode = args.includes('--help') ? 0 : 2;
  } else {
    const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    console.log(JSON.stringify(configureS1Mcp({ packageRoot, hubUrl: args[hub + 1], mapped: args.includes('--mapped'), dryRun: args.includes('--dry-run') }), null, 2));
  }
}
