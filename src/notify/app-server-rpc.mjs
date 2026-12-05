// JSON-RPC 2.0 over the app-server WebSocket, with the client handshake the
// server requires (`initialize`, then the `initialized` notification).
//
// Kept separate from the delivery logic so the state machine can be driven by a
// stub transport in tests: everything that touches the chat goes through the
// small surface returned here (request / notify / close / on notification).

import { openProxyWebSocket } from './ws-proxy-client.mjs';

/** How long one request may take before it is reported as a timeout. */
export const RPC_TIMEOUT_MS = 30_000;

/**
 * Provenance for errors that came from a SERVER JSON-RPC error FRAME.
 *
 * A `WeakMap`, not a property on the Error: a caller (or any library in the
 * process) must not be able to forge provenance by setting `err.code`, and the
 * map cannot leak because its keys are the error objects themselves.
 *
 * Only `AppServerSession` writes here, and only after it has (a) matched the
 * frame's `id` to a request it actually has in flight, and (b) validated the
 * frame's shape. Everything a caller can synthesise is therefore unmarked.
 */
const SERVER_REJECTIONS = new WeakMap();

/** The recorded server rejection for `err`, or undefined. */
export function serverRejectionOf(err) {
  if (err === null || typeof err !== 'object') return undefined;
  return SERVER_REJECTIONS.get(err);
}

/** True when `err` came from a validated server error frame. */
export function isServerRejection(err) {
  return serverRejectionOf(err) !== undefined;
}

/**
 * Validate ONE inbound frame as a JSON-RPC RESPONSE (success OR error).
 *
 * A single validator serves both branches, because they share the same
 * envelope: body shape, version, id, and "exactly one of result/error". Validating
 * only the error branch previously let a success frame with a bogus version
 * through, and let `error.message` be substituted when missing.
 *
 * Rules:
 *   - the body must be a non-array OBJECT;
 *   - `method` must be absent (that is a server REQUEST, not a response);
 *   - `jsonrpc` may be OMITTED — real Codex app-server on S1 omits it — but if
 *     present it must be exactly "2.0";
 *   - `id` must be present and non-null (the caller matches it to a pending
 *     request by type AND value);
 *   - exactly one of `result` / `error` must be present;
 *   - an `error` must be a non-array object with an integer `code` and a STRING
 *     `message` (an absent message is malformed; an empty string is kept as-is).
 *
 * @returns {{kind:'result', id:any, result:any}
 *          |{kind:'error', id:any, error:{code:number,message:string,data:any}}
 *          |undefined}  undefined when the frame is not a valid response.
 */
export function validateResponseEnvelope(message) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return undefined;
  if (message.method !== undefined) return undefined;
  if (Object.prototype.hasOwnProperty.call(message, 'jsonrpc') && message.jsonrpc !== '2.0') return undefined;
  if (message.id === undefined || message.id === null) return undefined;
  const hasResult = Object.prototype.hasOwnProperty.call(message, 'result');
  const hasError = Object.prototype.hasOwnProperty.call(message, 'error');
  if (hasResult === hasError) return undefined; // neither, or both
  if (hasResult) return { kind: 'result', id: message.id, result: message.result };
  const { error } = message;
  if (error === null || typeof error !== 'object' || Array.isArray(error)) return undefined;
  if (typeof error.code !== 'number' || !Number.isInteger(error.code)) return undefined;
  // A protocol error MUST carry a message string. An absent or non-string one is
  // a malformed frame, and an empty string is preserved rather than replaced.
  if (typeof error.message !== 'string') return undefined;
  return { kind: 'error', id: message.id, error: { code: error.code, message: error.message, data: error.data } };
}

/**
 * Validate one inbound frame as a JSON-RPC ERROR RESPONSE.
 *
 * Deliberately strict about the ambiguous shapes:
 *   - a frame carrying BOTH `result` and `error` is invalid (the protocol
 *     allows exactly one);
 *   - an `error` that is not an object with an integer `code` is invalid;
 *   - a frame carrying `method` is a server REQUEST, not a response to us.
 *
 * `jsonrpc` is NOT required: real Codex app-server replies observed on S1 omit
 * it, so demanding it would reject genuine rejections.
 *
 * @returns {{code:number, message:string, data:any}|undefined}
 */
export function validateErrorResponse(message) {
  // Delegates to the shared envelope validator, so a response can never be a
  // valid error here and an invalid response there (or vice versa).
  const frame = validateResponseEnvelope(message);
  return frame?.kind === 'error' ? frame.error : undefined;
}

/**
 * Connect and initialize.
 *
 * @param {{command: string, args?: string[], env?: object, cwd?: string,
 *          clientInfo?: object, timeoutMs?: number, connect?: Function}} options
 */
export async function connectAppServer(options) {
  const connect = options.connect ?? openProxyWebSocket;
  const socket = await connect({
    command: options.command,
    args: options.args,
    env: options.env,
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
  });
  return new AppServerSession(socket, options);
}

export class AppServerSession {
  constructor(socket, options = {}) {
    this.socket = socket;
    this.options = options;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.closedInfo = null;
    this.rpcTimeoutMs = Number(options.rpcTimeoutMs) > 0 ? Number(options.rpcTimeoutMs) : RPC_TIMEOUT_MS;

    socket.on('message', (text) => {
      let message;
      try { message = JSON.parse(text); }
      catch { return; } // a non-JSON frame is not ours to interpret
      // ONE envelope validator for success and error frames alike. A frame that
      // fails it must not settle anything, must not register provenance, and
      // must not disturb the server-request / notification paths below.
      const frame = validateResponseEnvelope(message);
      if (frame === undefined) {
        // A server->client REQUEST (approval prompt, elicitation) carries an id
        // and a method: answer it rather than leaving the server waiting.
        if (message && typeof message === 'object' && message.id !== undefined && typeof message.method === 'string') {
          this.socket.send(JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32000, message: 'the dsh notify receiver cannot answer interactive requests' },
          }));
          return;
        }
        // Everything else (notifications, unparseable shapes) is only forwarded.
        for (const listener of this.listeners) {
          try { listener(message); } catch { /* a listener must not break the transport */ }
        }
        return;
      }
      {
        // Strict id match: `Map.get` already distinguishes 1 from '1' because
        // the key is the exact value we generated (a number).
        const entry = this.pending.get(frame.id);
        if (entry === undefined) return;
        this.pending.delete(frame.id);
        clearTimeout(entry.timer);
        if (frame.kind === 'error') {
          const errorBody = frame.error;
          const error = new Error(errorBody.message);
          error.code = errorBody.code;
          error.data = errorBody.data;
          // Record WHO answered: the method of the request this id belongs to,
          // and the validated error body. Only frames that reached this point
          // (matching in-flight id, well-formed error) are ever marked.
          SERVER_REJECTIONS.set(error, {
            method: entry.method,
            id: frame.id,
            code: error.code,
            message: error.message,
          });
          entry.reject(error);
        } else {
          entry.resolve(frame.result);
        }
        return;
      }
    });
    socket.on('close', (info) => {
      this.closedInfo = info ?? { reason: 'closed' };
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`app-server connection closed: ${this.closedInfo.reason ?? 'closed'}`));
      }
      this.pending.clear();
    });
    socket.on('error', (err) => {
      this.closedInfo ??= { reason: err?.message ?? String(err) };
    });
  }

  get closed() {
    return this.closedInfo !== null;
  }

  /** Fire-and-forget notification (no id, no reply expected). */
  notify(method, params) {
    if (this.closed) throw new Error(`app-server connection is closed: ${this.closedInfo?.reason ?? 'closed'}`);
    this.socket.send(JSON.stringify({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }));
  }

  /** One request/response pair, bounded by rpcTimeoutMs. */
  request(method, params, { timeoutMs } = {}) {
    if (this.closed) return Promise.reject(new Error(`app-server connection is closed: ${this.closedInfo?.reason ?? 'closed'}`));
    const id = this.nextId++;
    const budget = Number(timeoutMs) > 0 ? Number(timeoutMs) : this.rpcTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`app-server did not answer ${method} within ${budget} ms`));
      }, budget);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  /** Subscribe to server notifications; returns an unsubscribe function. */
  onNotification(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Perform the handshake the app-server requires before any other method. */
  async initialize(clientInfo = {}) {
    const result = await this.request('initialize', {
      clientInfo: {
        name: clientInfo.name ?? 'dsh-notify-receiver',
        version: clientInfo.version ?? '0.0.0',
        title: clientInfo.title ?? 'DSH task-end notification receiver',
      },
      capabilities: { experimentalApi: true },
    });
    this.notify('initialized', {});
    return result;
  }

  close() {
    try { this.socket.close(); } catch { /* already gone */ }
  }
}
