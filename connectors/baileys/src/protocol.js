// JSON-RPC 2.0, one JSON message per line (docs/connector-protocol.md). stdout carries protocol
// messages only; everything for people goes to stderr with `log`. Nothing here is about WhatsApp:
// copy it as it is.
import { createInterface } from 'node:readline';

export const codes = {
  failed: -32000,
  unsupported: -32001,
  notFound: -32002,
  rateLimited: -32003,
  tooLarge: -32004,
  notConnected: -32005,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalid: -32602,
};

/** A protocol error with a `data.kind` the relay maps to an HTTP status. */
export class RpcError extends Error {
  constructor(code, kind, message) {
    super(message);
    this.code = code;
    this.kind = kind;
  }
  toJSON() {
    return { code: this.code, message: this.message, ...(this.kind ? { data: { kind: this.kind } } : {}) };
  }
}

export const unsupported = (what) => new RpcError(codes.unsupported, 'unsupported', `unsupported: ${what}`);
export const notFound = (message) => new RpcError(codes.notFound, 'notFound', message);
export const invalid = (message) => new RpcError(codes.invalid, 'invalid', message);
export const tooLarge = (message) => new RpcError(codes.tooLarge, 'tooLarge', message);
export const invalidRequest = (message) => new RpcError(codes.invalidRequest, 'invalid', message);
export const methodNotFound = (method) => new RpcError(codes.methodNotFound, undefined, `method not found: ${method}`);
export const notConnected = () => new RpcError(codes.notConnected, 'notConnected', 'not connected to WhatsApp');

/** One end of the pipe: sends requests and notifications, serves incoming requests. */
export class Peer {
  /** @param {NodeJS.WritableStream} out */
  constructor(out) {
    this.out = out;
    this.nextId = 0;
    /** @type {Map<string | number, {resolve: (v: unknown) => void, reject: (e: Error) => void}>} */
    this.pending = new Map();
    this.closed = false;
  }

  write(message) {
    this.out.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  notify(method, params) {
    this.write({ method, params });
  }

  call(method, params) {
    if (this.closed) return Promise.reject(new Error('relay is gone'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ id, method, params });
    });
  }

  /**
   * Reads messages until EOF; requests go to `handler(method, params)`.
   * @param {NodeJS.ReadableStream} input
   * @param {(method: string, params: any) => Promise<unknown>} handler
   */
  serve(input, handler) {
    const lines = createInterface({ input, crlfDelay: Infinity });
    const running = new Set();
    lines.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        log('warn', 'ignored a line that is not JSON-RPC');
        return;
      }
      if (msg.method !== undefined && msg.id !== undefined && msg.id !== null) {
        const work = Promise.resolve()
          .then(() => handler(msg.method, msg.params ?? {}))
          .then(
            (result) => this.write({ id: msg.id, result: result ?? {} }),
            (err) => this.write({ id: msg.id, error: toRpcError(err).toJSON() }),
          );
        running.add(work);
        void work.finally(() => running.delete(work));
      } else if (msg.method !== undefined) {
        void Promise.resolve(handler(msg.method, msg.params ?? {})).catch(() => undefined);
      } else {
        const waiter = this.pending.get(msg.id);
        if (!waiter) return;
        this.pending.delete(msg.id);
        if (msg.error) waiter.reject(new RpcError(msg.error.code, msg.error.data?.kind, msg.error.message));
        else waiter.resolve(msg.result);
      }
    });
    return new Promise((resolve) => {
      lines.on('close', async () => {
        await Promise.allSettled([...running]);
        this.closed = true;
        for (const waiter of this.pending.values()) waiter.reject(new Error('relay is gone'));
        this.pending.clear();
        resolve();
      });
    });
  }
}

export function toRpcError(err) {
  if (err instanceof RpcError) return err;
  return new RpcError(codes.failed, 'failed', err instanceof Error ? err.message : String(err));
}

export function log(level, message) {
  process.stderr.write(`${level.toUpperCase()} ${message}\n`);
}
