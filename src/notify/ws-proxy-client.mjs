// A WebSocket client that speaks through the LOCAL `codex app-server proxy`
// process's stdio.
//
// The proxy is a byte pipe to the running app-server's control socket: writing
// JSONL is NOT the protocol. It forwards bytes verbatim, so the way to reach the
// app-server's JSON-RPC API is to perform an HTTP/1.1 Upgrade over that pipe and
// then speak RFC 6455 frames. Measured on S1 (codex-cli 0.170.0): the proxy
// answers `101 Switching Protocols` with a correct `Sec-WebSocket-Accept`.
//
// Why not just start `codex app-server --listen ws://127.0.0.1:PORT`? Because
// that would be a new inbound port and a SECOND app-server instance whose
// thread state is not the one the user's Desktop/CLI session is using. Going
// through the proxy keeps this on the existing control socket and lets the
// receipt land in the real chat.
//
// Only what a client needs is implemented: masked text frames, ping/pong,
// close, and fragmentation of incoming messages. No extensions, no
// compression, no subprotocols.

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

/** RFC 6455 client-to-server masking. */
function maskPayload(payload, mask) {
  const out = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i += 1) out[i] = payload[i] ^ mask[i & 3];
  return out;
}

/** Encode one client frame (always masked, never fragmented). */
export function encodeFrame(opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = body.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  const mask = randomBytes(4);
  return Buffer.concat([header, mask, maskPayload(body, mask)]);
}

/**
 * Incremental frame decoder. Returns { frames, rest } so a caller can feed
 * arbitrary chunk boundaries (the proxy does not respect frame boundaries).
 */
export function decodeFrames(buffer) {
  const frames = [];
  let buf = buffer;
  for (;;) {
    if (buf.length < 2) return { frames, rest: buf };
    const b0 = buf[0];
    const b1 = buf[1];
    let len = b1 & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < 4) return { frames, rest: buf };
      len = buf.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (buf.length < 10) return { frames, rest: buf };
      const big = buf.readBigUInt64BE(2);
      // A frame above 256 MiB is a protocol error, not data we want to buffer.
      if (big > 268_435_456n) throw new Error('websocket frame too large');
      len = Number(big);
      offset = 10;
    }
    const masked = (b1 & 0x80) !== 0;
    const maskLen = masked ? 4 : 0;
    if (buf.length < offset + maskLen + len) return { frames, rest: buf };
    let payload = buf.subarray(offset + maskLen, offset + maskLen + len);
    if (masked) {
      const mask = buf.subarray(offset, offset + 4);
      payload = maskPayload(payload, mask);
    }
    frames.push({
      fin: (b0 & 0x80) !== 0,
      opcode: b0 & 0x0f,
      payload: Buffer.from(payload),
    });
    buf = buf.subarray(offset + maskLen + len);
  }
}

/**
 * Open one connection to the app-server through a fresh `codex app-server
 * proxy` child. Resolves once the Upgrade is confirmed (status 101) and the
 * accept key verifies.
 *
 * @param {{command: string, args?: string[], env?: object, timeoutMs?: number,
 *          cwd?: string, stdin?: NodeJS.WritableStream, stdout?: NodeJS.ReadableStream}} options
 */
export async function openProxyWebSocket(options) {
  const {
    command,
    args = ['app-server', 'proxy'],
    env = process.env,
    timeoutMs = 15_000,
    cwd = process.cwd(),
  } = options;
  if (typeof command !== 'string' || command === '') throw new Error('a codex command is required');

  const socket = new EventEmitter();
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env, cwd, windowsHide: true });
  const key = randomBytes(16).toString('base64');
  const expectedAccept = createHash('sha1').update(key + WS_GUID).digest('base64');

  let handshakeBuf = Buffer.alloc(0);
  let frameBuf = Buffer.alloc(0);
  let upgraded = false;
  let fragments = [];
  let closed = false;
  let stderrTail = '';

  socket.child = child;
  socket.send = (text) => {
    if (!upgraded || closed) throw new Error('websocket is not open');
    child.stdin.write(encodeFrame(OP_TEXT, text));
  };
  socket.close = () => {
    if (closed) return;
    closed = true;
    try { child.stdin.write(encodeFrame(OP_CLOSE, Buffer.alloc(0))); } catch { /* already gone */ }
    try { child.kill(); } catch { /* already gone */ }
  };

  child.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000);
  });
  child.on('error', (err) => {
    socket.emit('error', new Error(`could not start the app-server proxy (${command}): ${err.message}`));
  });
  child.on('exit', (code, signal) => {
    if (!closed) {
      closed = true;
      socket.emit('close', {
        code,
        signal,
        reason: upgraded
          ? 'the app-server proxy exited'
          : `the app-server proxy exited before the WebSocket upgrade (code ${code ?? 'null'}${signal ? `, signal ${signal}` : ''})${stderrTail ? `: ${stderrTail.slice(-400)}` : ''}`,
      });
    }
  });

  child.stdout.on('data', (chunk) => {
    let incoming = chunk;
    if (!upgraded) {
      handshakeBuf = Buffer.concat([handshakeBuf, incoming]);
      const end = handshakeBuf.indexOf('\r\n\r\n');
      if (end === -1) {
        if (handshakeBuf.length > 64 * 1024) {
          socket.emit('error', new Error('the app-server proxy sent an oversized handshake response'));
          socket.close();
        }
        return;
      }
      const head = handshakeBuf.subarray(0, end).toString('latin1');
      // Whatever arrived after the header block is already frame data; keep it
      // in the frame buffer rather than in the handshake buffer, or the first
      // frame would be decoded twice.
      incoming = handshakeBuf.subarray(end + 4);
      handshakeBuf = Buffer.alloc(0);
      const lines = head.split('\r\n');
      const status = lines[0] ?? '';
      if (!/^HTTP\/1\.1 101\b/.test(status)) {
        // A non-101 here means the proxy did not treat this as an Upgrade; the
        // body is not a WebSocket stream and cannot be recovered.
        socket.emit('error', new Error(
          `the app-server proxy refused the WebSocket upgrade: ${status || '(no status line)'}`
          + (stderrTail ? ` — ${stderrTail.slice(-300)}` : ''),
        ));
        socket.close();
        return;
      }
      const accept = lines.slice(1)
        .map((line) => line.split(':'))
        .find(([name]) => name?.trim().toLowerCase() === 'sec-websocket-accept');
      if (accept === undefined || accept.slice(1).join(':').trim() !== expectedAccept) {
        socket.emit('error', new Error('the app-server proxy returned an invalid Sec-WebSocket-Accept'));
        socket.close();
        return;
      }
      upgraded = true;
      socket.emit('open', { status, headers: lines.slice(1) });
      if (incoming.length === 0) return;
    }
    let frames;
    try {
      ({ frames, rest: frameBuf } = decodeFrames(Buffer.concat([frameBuf, incoming])));
    } catch (err) {
      socket.emit('error', err);
      socket.close();
      return;
    }
    for (const frame of frames) {
      if (frame.opcode === OP_CLOSE) {
        closed = true;
        socket.emit('close', { code: frame.payload.readUInt16BE(0), reason: 'peer closed' });
        try { child.kill(); } catch { /* already gone */ }
        return;
      }
      if (frame.opcode === OP_PING) {
        try { child.stdin.write(encodeFrame(OP_PONG, frame.payload)); } catch { /* gone */ }
        continue;
      }
      if (frame.opcode === OP_PONG) continue;
      if (frame.opcode === OP_TEXT || frame.opcode === OP_BINARY) {
        fragments.push(frame.payload);
        if (!frame.fin) continue;
        const payload = Buffer.concat(fragments);
        fragments = [];
        socket.emit('message', payload.toString('utf8'));
        continue;
      }
      if (frame.opcode === 0x0) {
        // Continuation frame of the current message.
        fragments.push(frame.payload);
        if (!frame.fin) continue;
        const payload = Buffer.concat(fragments);
        fragments = [];
        socket.emit('message', payload.toString('utf8'));
      }
    }
  });

  child.stdin.on('error', () => { /* surfaced through child exit/close */ });

  // The request line is HTTP/1.1 + Upgrade. The path is irrelevant to the
  // control socket (measured against 0.170.0), but `/` is what the proxy-side
  // handlers expect, so it is pinned rather than guessed.
  child.stdin.write(
    'GET / HTTP/1.1\r\n'
    + 'Host: localhost\r\n'
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + `Sec-WebSocket-Key: ${key}\r\n`
    + 'Sec-WebSocket-Version: 13\r\n\r\n',
  );

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      try { child.kill(); } catch { /* gone */ }
      reject(new Error(`the app-server proxy did not complete the WebSocket upgrade within ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref?.();
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener('open', onOpen);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    };
    const onOpen = () => { cleanup(); resolve(); };
    const onError = (err) => { cleanup(); reject(err); };
    const onClose = (info) => {
      cleanup();
      reject(new Error(info?.reason ?? 'the app-server proxy closed the connection during the upgrade'));
    };
    socket.once('open', onOpen);
    socket.once('error', onError);
    socket.once('close', onClose);
  });

  return socket;
}
