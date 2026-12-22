// JSON-RPC 2.0, one JSON message per line. stdout carries these messages only, so everything
// for people goes to stderr with `log`. You rarely need to change this file.
import { createInterface } from 'node:readline';

/** An error the relay understands: `kind` says what went wrong. */
export class RpcError extends Error {
  constructor(code, kind, message) {
    super(message);
    this.code = code;
    this.kind = kind;
  }
}

export const unsupported = (what) => new RpcError(-32001, 'unsupported', `unsupported: ${what}`);
export const notFound = (message) => new RpcError(-32002, 'notFound', message);
export const notConnected = () => new RpcError(-32005, 'notConnected', 'not connected');
export const invalid = (message) => new RpcError(-32602, 'invalid', message);
export const invalidRequest = (message) => new RpcError(-32600, 'invalid', message);
export const methodNotFound = (method) => new RpcError(-32601, undefined, `method not found: ${method}`);

export function log(level, message) {
  process.stderr.write(`${level.toUpperCase()} ${message}\n`);
}

/** The relay at the other end of the pipe. */
export class Peer {
  #out;
  #nextId = 0;
  #waiting = new Map();
  #closed = false;

  constructor(out) {
    this.#out = out;
  }

  /** Tells the relay something, without an answer (`status`, `pairing`, `log`). */
  notify(method, params) {
    this.#write({ method, params });
  }

  /** Asks the relay something and waits for the answer (`inbound`, `stranger`). */
  call(method, params) {
    if (this.#closed) return Promise.reject(new Error('the relay is gone'));
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      this.#write({ id, method, params });
    });
  }

  /** Serves the relay's requests with `handler(method, params)` until stdin closes. */
  async serve(input, handler) {
    const running = new Set();
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        log('warn', 'ignored a line that is not JSON');
        continue;
      }
      if (message.method === undefined) {
        this.#answered(message);
        continue;
      }
      // Not awaited: the answer to our own calls comes through this same loop.
      const work = this.#serveOne(message, handler);
      running.add(work);
      void work.finally(() => running.delete(work));
    }
    this.#closed = true;
    for (const { reject } of this.#waiting.values()) reject(new Error('the relay is gone'));
    await Promise.allSettled(running);
  }

  async #serveOne({ id, method, params = {} }, handler) {
    try {
      const result = await handler(method, params);
      if (id !== undefined) this.#write({ id, result: result ?? {} });
    } catch (err) {
      if (id === undefined) return log('error', `${method}: ${err.message}`);
      const { code = -32000, kind = code === -32601 ? undefined : 'failed', message } = err;
      this.#write({
        id,
        error: { code: Number.isInteger(code) ? code : -32000, message, ...(kind && { data: { kind } }) },
      });
    }
  }

  #answered({ id, result, error }) {
    const waiter = this.#waiting.get(id);
    this.#waiting.delete(id);
    if (error) waiter?.reject(new RpcError(error.code, error.data?.kind, error.message));
    else waiter?.resolve(result);
  }

  #write(message) {
    this.#out.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }
}
