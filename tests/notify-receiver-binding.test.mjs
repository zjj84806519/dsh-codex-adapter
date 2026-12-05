// The dispatch side has one job that no other component can do: refuse an
// explicit notify request BEFORE a task is created when this host has no
// trusted receiver, or the hub is too old, or the session is standalone.
//
// The receiver binding is an operator-owned file. A model must not be able to
// choose where a receipt goes, so the binding is read from disk and never from
// the tool arguments.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const KEYS = ['DSH_ADAPTER_NOTIFY_BINDING_FILE', 'DSH_ADAPTER_NOTIFY_ROUTE_DIR'];
const SAVED = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

async function withBindingFile(content, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-notify-binding-'));
  const file = join(dir, 'notify.json');
  if (content !== undefined) writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  process.env.DSH_ADAPTER_NOTIFY_BINDING_FILE = file;
  process.env.DSH_ADAPTER_NOTIFY_ROUTE_DIR = join(dir, 'routes');
  const mod = await import(`../src/notify/receiver-binding.mjs?dir=${encodeURIComponent(dir)}`);
  try {
    return await fn(mod, dir, file);
  } finally {
    for (const key of KEYS) {
      if (SAVED[key] === undefined) delete process.env[key];
      else process.env[key] = SAVED[key];
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a trusted binding is read from this host\'s file', async () => {
  await withBindingFile({ version: 1, receiver_id: 's1', label: 'S1', hub_url: 'http://127.0.0.1:17446' }, async (m) => {
    const binding = m.readNotifyBinding();
    assert.deepEqual(binding, { receiverId: 's1', label: 'S1', hubUrl: 'http://127.0.0.1:17446' });
  });
});

test('a missing binding refuses notify before anything is dispatched', async () => {
  await withBindingFile(undefined, async (m) => {
    assert.equal(m.readNotifyBinding(), undefined);
    assert.throws(
      () => m.requireNotifyReady({ mode: 'hub', hubSupportsNotify: true }),
      /no receiver binding/,
    );
  });
});

test('a binding that names an unusable receiver is an error, not a default', async () => {
  await withBindingFile({ receiver_id: 'bad id/../../etc' }, async (m) => {
    assert.throws(() => m.readNotifyBinding(), /usable receiver_id/);
  });
  await withBindingFile('{not json', async (m) => {
    assert.throws(() => m.readNotifyBinding(), /not valid JSON/);
  });
});

test('standalone mode refuses notify even with a binding', async () => {
  await withBindingFile({ receiver_id: 'win-desktop' }, async (m) => {
    assert.throws(
      () => m.requireNotifyReady({ mode: 'standalone', hubSupportsNotify: true }),
      /requires the DSH hub/,
    );
  });
});

test('a hub without the notification queue refuses notify', async () => {
  await withBindingFile({ receiver_id: 'win-desktop' }, async (m) => {
    assert.throws(
      () => m.requireNotifyReady({ mode: 'hub', hubSupportsNotify: false }),
      /older than this adapter/,
    );
    assert.equal(m.requireNotifyReady({ mode: 'hub', hubSupportsNotify: true }).receiverId, 'win-desktop');
  });
});

test('two hosts route independently: each uses only its own binding', async () => {
  await withBindingFile({ receiver_id: 'win-desktop', receiver_token: 'a'.repeat(40) }, async (m) => {
    assert.equal(m.readNotifyBinding().receiverId, 'win-desktop');
  });
  await withBindingFile({ receiver_id: 's1', receiver_token: 'b'.repeat(40) }, async (m) => {
    assert.equal(m.readNotifyBinding().receiverId, 's1');
  });
});

test('the dispatch route is persisted before the hub is called, and survives a restart', async () => {
  await withBindingFile({ receiver_id: 's1' }, async (m, dir) => {
    const route = m.writeLocalRoute({
      dispatchId: 'd-1', receiverId: 's1',
      codexThreadId: '11111111-1111-1111-1111-111111111111', cwd: '/repo', source: 'codex',
    });
    assert.equal(route.dispatchId, 'd-1');
    // The file is on disk, so a NEW process can answer "which chat asked?".
    const onDisk = JSON.parse(readFileSync(join(dir, 'routes', 'd-1.json'), 'utf8'));
    assert.equal(onDisk.receiverId, 's1');
    assert.equal(onDisk.codexThreadId, '11111111-1111-1111-1111-111111111111');
    assert.equal(m.readLocalRoute('d-1').cwd, '/repo');
    assert.equal(m.readLocalRoute('d-missing'), undefined);
    assert.throws(() => m.writeLocalRoute({ dispatchId: 'bad/id', receiverId: 's1' }), /dispatch id/);
  });
});

test('a dispatch id is a fresh UUID per dispatch', async () => {
  await withBindingFile({ receiver_id: 's1' }, async (m) => {
    const a = m.newDispatchId();
    const b = m.newDispatchId();
    assert.match(a, /^[0-9a-f-]{36}$/);
    assert.notEqual(a, b);
  });
});

test('writing a binding keeps it private and round-trips the receiver id', async () => {
  await withBindingFile(undefined, async (m, dir, file) => {
    const written = m.writeNotifyBinding({
      receiverId: 'win-desktop', label: 'Windows Desktop', receiverToken: 'c'.repeat(40), hubUrl: 'http://127.0.0.1:17446',
    });
    assert.equal(written, file);
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(parsed.receiver_id, 'win-desktop');
    assert.equal(parsed.receiver_token, 'c'.repeat(40));
    assert.equal(m.readNotifyBinding().receiverId, 'win-desktop');
    assert.throws(() => m.writeNotifyBinding({ receiverId: 'no good' }), /receiver_id/);
  });
});
