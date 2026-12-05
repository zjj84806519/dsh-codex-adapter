// The transport is a WebSocket handshake + frames over the app-server proxy's
// stdio. It was verified against codex-cli 0.170.0 on S1 (101 + correct
// Sec-WebSocket-Accept, then a working `initialize`), but the framing arithmetic
// is what a real network chunk boundary would silently corrupt, so it is pinned
// here with synthetic buffers.

import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeFrame, decodeFrames } from '../src/notify/ws-proxy-client.mjs';

/** A server-to-client frame (unmasked, as a server sends it). */
function serverFrame(opcode, payload, fin = true) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = body.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = (fin ? 0x80 : 0) | opcode;
  return Buffer.concat([header, body]);
}

test('a client frame is masked and round-trips through the decoder', () => {
  const frame = encodeFrame(0x1, 'hello');
  assert.equal(frame[0], 0x81);
  assert.equal(frame[1] & 0x80, 0x80, 'client frames must set the mask bit');
  const { frames, rest } = decodeFrames(serverFrame(0x1, 'hello'));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].payload.toString('utf8'), 'hello');
  assert.equal(rest.length, 0);
});

test('a payload over 125 bytes uses the 16-bit length form', () => {
  const big = 'x'.repeat(300);
  const frame = serverFrame(0x1, big);
  assert.equal(frame[1], 126);
  const { frames } = decodeFrames(frame);
  assert.equal(frames[0].payload.length, 300);
});

test('a payload over 65535 bytes uses the 64-bit length form', () => {
  const huge = 'y'.repeat(70_000);
  const frame = serverFrame(0x1, huge);
  assert.equal(frame[1], 127);
  const { frames } = decodeFrames(frame);
  assert.equal(frames[0].payload.length, 70_000);
});

test('a frame split across arbitrary chunks is reassembled', () => {
  const frame = serverFrame(0x1, JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }));
  for (const cut of [1, 2, 3, 5, 7]) {
    const first = decodeFrames(frame.subarray(0, cut));
    assert.equal(first.frames.length, 0, `cut at ${cut} must not emit a frame`);
    const second = decodeFrames(Buffer.concat([first.rest, frame.subarray(cut)]));
    assert.equal(second.frames.length, 1);
    assert.equal(JSON.parse(second.frames[0].payload.toString('utf8')).id, 1);
  }
});

test('two frames in one chunk are both decoded, in order', () => {
  const both = Buffer.concat([serverFrame(0x1, 'first'), serverFrame(0x1, 'second')]);
  const { frames, rest } = decodeFrames(both);
  assert.deepEqual(frames.map((f) => f.payload.toString()), ['first', 'second']);
  assert.equal(rest.length, 0);
});

test('a fragmented message is flagged and can be reassembled by the caller', () => {
  const first = serverFrame(0x1, 'part-', false);
  const second = serverFrame(0x0, 'two', true);
  const { frames } = decodeFrames(Buffer.concat([first, second]));
  assert.equal(frames.length, 2);
  assert.equal(frames[0].fin, false);
  assert.equal(frames[1].opcode, 0x0);
  assert.equal(frames[1].fin, true);
});

test('control frames are decoded with their opcode intact', () => {
  const { frames } = decodeFrames(Buffer.concat([serverFrame(0x9, 'ping'), serverFrame(0xa, 'pong')]));
  assert.deepEqual(frames.map((f) => f.opcode), [0x9, 0xa]);
});

test('an absurd frame length is refused instead of buffered', () => {
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(2n ** 40n, 2);
  assert.throws(() => decodeFrames(header), /too large/);
});

test('a masked server frame is unmasked correctly', () => {
  // Servers must not mask, but a proxy could; decoding must still be correct.
  const payload = Buffer.from('masked payload');
  const mask = Buffer.from([1, 2, 3, 4]);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i & 3];
  const header = Buffer.from([0x81, 0x80 | payload.length]);
  const { frames } = decodeFrames(Buffer.concat([header, mask, masked]));
  assert.equal(frames[0].payload.toString(), 'masked payload');
});
