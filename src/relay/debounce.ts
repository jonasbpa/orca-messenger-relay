export interface DebounceOptions {
  /** Quiet time after the last message of a chat before its batch is sent. */
  quietMs: number;
  /** Longest a batch stays open after its first message, however busy the chat is. */
  maxWaitMs: number;
  /** Longest one entry may stay pending (media download, transcription) before its fallback is used. */
  pendingTimeoutMs: number;
  /** Pending bound while shutting down, so a stop signal is not held up by a transcription. */
  shutdownPendingTimeoutMs: number;
}

/** Timing of one item: overrides the debouncer's own for the batch it joins. */
export interface BatchTiming {
  quietMs: number;
  maxWaitMs: number;
}

/** Sends one closed batch; a rejection fails every message of the batch. */
export type FlushFn<T> = (key: string, items: T[]) => Promise<void>;

interface Entry<T> {
  /** Resolves with the item, or with the fallback once the work fails or times out. */
  value: Promise<T>;
  pending: boolean;
  done: Deferred<void>;
  /** (Re)arms the pending timeout. */
  bound: (ms: number) => void;
}

interface Batch<T> {
  entries: Entry<T>[];
  quietElapsed: boolean;
  /** Time (ms epoch) the batch closes at the latest. */
  deadline: number;
  quietTimer?: ReturnType<typeof setTimeout>;
  maxTimer?: ReturnType<typeof setTimeout>;
}

interface Deferred<V> {
  promise: Promise<V>;
  resolve: (v: V) => void;
  reject: (err: unknown) => void;
}

function deferred<V>(): Deferred<V> {
  let resolve!: (v: V) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<V>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Groups consecutive items per key (chat) into one batch. Each item restarts the quiet timer;
 * the batch closes once the chat stayed quiet for `quietMs` and no item is still pending, or
 * at `maxWaitMs` after its first item (then it waits for pending items, each bounded by
 * `pendingTimeoutMs`). Batches of one key are flushed in order, one at a time.
 *
 * An item may bring its own timing (an answer to a question: shorter): its quiet time replaces
 * the batch's after it, and its max wait can only bring the batch's deadline closer. It joins
 * the chat's open batch like any other item, so everything waiting goes out together.
 */
export class Debouncer<T> {
  private readonly open = new Map<string, Batch<T>>();
  /** Last flush of each key, so a later batch never overtakes an earlier one. */
  private readonly chains = new Map<string, Promise<void>>();
  /** Entries whose content is still on its way. */
  private readonly pending = new Set<Entry<T>>();
  private closing = false;

  constructor(
    private readonly options: DebounceOptions,
    private readonly flush: FlushFn<T>,
  ) {}

  /** Chats with an open batch (not yet closed). */
  get openKeys(): string[] {
    return [...this.open.keys()];
  }

  /**
   * Adds an item whose content may still be on its way (`work`). It joins the chat's open batch
   * at once. Resolves when that batch was flushed, rejects when the flush failed. `timing`
   * overrides the debouncer's quiet time and max wait for this item (see the class comment).
   */
  add(
    key: string,
    work: T | Promise<T>,
    fallback: (reason: string) => T,
    timing: BatchTiming = this.options,
  ): Promise<void> {
    const deadline = Date.now() + timing.maxWaitMs;
    let batch = this.open.get(key);
    if (!batch) {
      batch = { entries: [], quietElapsed: false, deadline: Infinity };
      this.open.set(key, batch);
    }
    if (deadline < batch.deadline) {
      const opened = batch;
      opened.deadline = deadline;
      clearTimeout(opened.maxTimer);
      opened.maxTimer = setTimeout(() => this.close(key, opened), timing.maxWaitMs);
    }
    const entry = this.entry(work, fallback);
    batch.entries.push(entry);
    const current = batch;
    void entry.value.then(() => this.check(key, current));

    if (this.closing) {
      this.close(key, batch);
    } else {
      clearTimeout(batch.quietTimer);
      batch.quietElapsed = false;
      batch.quietTimer = setTimeout(() => {
        current.quietElapsed = true;
        this.check(key, current);
      }, timing.quietMs);
    }
    return entry.done.promise;
  }

  /**
   * Closes every open batch now and waits until all were flushed (pending items get
   * `shutdownPendingTimeoutMs`). Items added afterwards are flushed at once.
   */
  async flushAll(): Promise<void> {
    this.closing = true;
    for (const entry of this.pending) entry.bound(this.options.shutdownPendingTimeoutMs);
    for (const [key, batch] of [...this.open]) this.close(key, batch);
    await Promise.allSettled([...this.chains.values()]);
  }

  private entry(work: T | Promise<T>, fallback: (reason: string) => T): Entry<T> {
    const value = deferred<T>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const entry: Entry<T> = {
      value: value.promise,
      pending: true,
      done: deferred(),
      bound: (ms) => {
        clearTimeout(timer);
        timer = setTimeout(() => settle(fallback('timed out')), ms);
      },
    };
    const settle = (v: T) => {
      if (!entry.pending) return;
      entry.pending = false;
      clearTimeout(timer);
      this.pending.delete(entry);
      value.resolve(v);
    };
    this.pending.add(entry);
    entry.bound(
      this.closing ? this.options.shutdownPendingTimeoutMs : this.options.pendingTimeoutMs,
    );
    void Promise.resolve(work).then(settle, (err: unknown) =>
      settle(fallback(err instanceof Error ? err.message : String(err))),
    );
    return entry;
  }

  private check(key: string, batch: Batch<T>): void {
    if (this.open.get(key) !== batch) return;
    if (batch.quietElapsed && batch.entries.every((e) => !e.pending)) this.close(key, batch);
  }

  /** Takes a batch out of the open set and queues its flush after the chat's previous one. */
  private close(key: string, batch: Batch<T>): void {
    if (this.open.get(key) !== batch) return;
    this.open.delete(key);
    clearTimeout(batch.quietTimer);
    clearTimeout(batch.maxTimer);
    const previous = this.chains.get(key) ?? Promise.resolve();
    const run = previous.then(async () => {
      const items = await Promise.all(batch.entries.map((e) => e.value));
      await this.flush(key, items);
    });
    const chained = run.then(
      () => batch.entries.forEach((e) => e.done.resolve()),
      (err: unknown) => batch.entries.forEach((e) => e.done.reject(err)),
    );
    this.chains.set(key, chained);
    void chained.then(() => {
      if (this.chains.get(key) === chained) this.chains.delete(key);
    });
  }
}
