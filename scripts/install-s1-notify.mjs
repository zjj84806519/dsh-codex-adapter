// Receiver registration is an explicit operator step, never a package postinstall.
if (process.platform !== 'linux') {
  console.error('S1 receiver setup requires Linux; Windows Queue remains out of scope');
  process.exitCode = 2;
} else if (process.argv.includes('--help')) {
  console.log('Usage: node scripts/install-s1-notify.mjs --register --hub URL --receiver UNIQUE_ID --codex /absolute/codex [--install]\nUpgrade existing service: --install --codex /absolute/codex (no --register)\nSee docs/s1-notify.md. Do not re-register an existing receiver: this rotates its token.');
} else {
  await import('./install-notify.mjs');
}
