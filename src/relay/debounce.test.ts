import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DebounceOptions, Debouncer } from './debounce.js';

const options: DebounceOptions = {
  quietMs: 8_000,
  maxWaitMs: 30_000,
  pendingTimeoutMs: 420_000,
  shutdownPendingTimeoutMs: 3_000,
};

/** A debouncer whose flushes are recorded as [key, items]. */
function setup(opts: Partial<DebounceOptions> = {}) {
  const flushed: [string, string[]][] = [];
  const debouncer = new Debouncer<string>({ ...options, ...opts }, (key, items) => {
    flushed.push([key, items]);
    return Promise.resolve();
  });
  return { debouncer, flushed };
}

const fallback = (reason: string) => `fallback (${reason})`;

/** A promise settled by hand, for work still on its way (a transcription). */
function later<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('Debouncer', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sends a single message once the chat stayed quiet', async () => {
    const { debouncer, flushed } = setup();
    const done = vi.fn();
    void debouncer.add('a', 'hi', fallback).then(done);

    await vi.advanceTimersByTimeAsync(7_999);
    expect(flushed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(flushed).toEqual([['a', ['hi']]]);
    expect(done).toHaveBeenCalledOnce();
  });

  it('merges a burst into one flush, each message restarting the quiet timer', async () => {
    const { debouncer, flushed } = setup();
    const one = debouncer.add('a', 'one', fallback);
    await vi.advanceTimersByTimeAsync(5_000); // 5 s after "one": "two" arrives
    const two = debouncer.add('a', 'two', fallback);
    const all = Promise.all([one, two]);
    await vi.advanceTimersByTimeAsync(7_000); // 7 s after "two": still open
    expect(flushed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(flushed).toEqual([['a', ['one', 'two']]]);
    await all;
  });

  it('closes a long burst at the max wait and starts a new batch after it', async () => {
    const { debouncer, flushed } = setup();
    for (let t = 0; t < 40_000; t += 5_000) {
      void debouncer.add('a', `m${t / 5_000}`, fallback);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    // m0..m5 arrived before 30 s (m6 at exactly 30 s opens the next batch).
    expect(flushed).toEqual([['a', ['m0', 'm1', 'm2', 'm3', 'm4', 'm5']]]);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(flushed).toEqual([
      ['a', ['m0', 'm1', 'm2', 'm3', 'm4', 'm5']],
      ['a', ['m6', 'm7']],
    ]);
  });

  it('keeps chats independent', async () => {
    const { debouncer, flushed } = setup();
    void debouncer.add('a', 'a1', fallback);
    await vi.advanceTimersByTimeAsync(4_000);
    void debouncer.add('b', 'b1', fallback);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(flushed).toEqual([['a', ['a1']]]);
    void debouncer.add('a', 'a2', fallback);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(flushed).toEqual([
      ['a', ['a1']],
      ['b', ['b1']],
    ]);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(flushed.at(-1)).toEqual(['a', ['a2']]);
  });

  it('holds the batch open while a voice note is still being transcribed', async () => {
    const { debouncer, flushed } = setup();
    const voice = later<string>();
    void debouncer.add('a', voice.promise, fallback);
    await vi.advanceTimersByTimeAsync(2_000);
    void debouncer.add('a', 'text after the voice note', fallback);

    await vi.advanceTimersByTimeAsync(20_000); // quiet window long over, transcript not yet
    expect(flushed).toEqual([]);
    voice.resolve('voice: hello');
    await vi.advanceTimersByTimeAsync(0);
    expect(flushed).toEqual([['a', ['voice: hello', 'text after the voice note']]]);
  });

  it('waits for pending work at the max wait, then the pending timeout uses the fallback', async () => {
    const { debouncer, flushed } = setup({ pendingTimeoutMs: 60_000 });
    const stuck = later<string>();
    void debouncer.add('a', stuck.promise, fallback);
    await vi.advanceTimersByTimeAsync(30_000);
    // Closed at the max wait: a new message starts the next batch, sent after this one.
    void debouncer.add('a', 'next', fallback);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(flushed).toEqual([]);
    await vi.advanceTimersByTimeAsync(20_000); // 60 s after the voice note
    expect(flushed).toEqual([
      ['a', ['fallback (timed out)']],
      ['a', ['next']],
    ]);
    stuck.resolve('late transcript'); // ignored: never sent alone
    await vi.advanceTimersByTimeAsync(60_000);
    expect(flushed).toHaveLength(2);
  });

  it('uses the fallback when the work fails', async () => {
    const { debouncer, flushed } = setup();
    void debouncer.add('a', Promise.reject(new Error('boom')), fallback);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(flushed).toEqual([['a', ['fallback (boom)']]]);
  });

  it('flushes open batches at shutdown, bounding pending work', async () => {
    const { debouncer, flushed } = setup();
    const voice = later<string>();
    void debouncer.add('a', 'a1', fallback);
    void debouncer.add('b', voice.promise, fallback);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(debouncer.openKeys.sort()).toEqual(['a', 'b']);

    const stopped = debouncer.flushAll();
    await vi.advanceTimersByTimeAsync(0);
    expect(flushed).toEqual([['a', ['a1']]]);
    await vi.advanceTimersByTimeAsync(3_000);
    await stopped;
    expect(flushed).toEqual([
      ['a', ['a1']],
      ['b', ['fallback (timed out)']],
    ]);

    // After the stop signal a new message is not held back.
    void debouncer.add('a', 'late', fallback);
    await vi.advanceTimersByTimeAsync(0);
    expect(flushed.at(-1)).toEqual(['a', ['late']]);
  });

  it('rejects every message of a batch whose flush failed', async () => {
    const debouncer = new Debouncer<string>(options, () => Promise.reject(new Error('down')));
    const one = debouncer.add('a', 'one', fallback);
    const two = debouncer.add('a', 'two', fallback);
    const results = Promise.allSettled([one, two]);
    await vi.advanceTimersByTimeAsync(8_000);
    expect((await results).map((r) => r.status)).toEqual(['rejected', 'rejected']);
  });

  it('flushes the batches of one chat in order', async () => {
    const order: string[] = [];
    const slow = later<void>();
    const debouncer = new Debouncer<string>(options, async (_key, items) => {
      if (items[0] === 'first') await slow.promise;
      order.push(items.join(','));
    });
    void debouncer.add('a', 'first', fallback);
    await vi.advanceTimersByTimeAsync(8_000); // first batch closed, its POST is slow
    void debouncer.add('a', 'second', fallback);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(order).toEqual([]);
    slow.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(['first', 'second']);
  });
  describe('item timing (answers)', () => {
    const answer = { quietMs: 3_000, maxWaitMs: 10_000 };

    it('sends answers close together as one batch after their own quiet time', async () => {
      const { debouncer, flushed } = setup();
      void debouncer.add('a', 'A1', fallback, answer);
      await vi.advanceTimersByTimeAsync(2_000);
      void debouncer.add('a', 'B2', fallback, answer);
      await vi.advanceTimersByTimeAsync(2_999);
      expect(flushed).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(flushed).toEqual([['a', ['A1', 'B2']]]);
    });

    it('closes a run of answers at their max wait', async () => {
      const { debouncer, flushed } = setup();
      for (let i = 0; i < 6; i++) {
        void debouncer.add('a', `q${i}`, fallback, answer);
        await vi.advanceTimersByTimeAsync(2_000);
      }
      // q0..q4 arrived before 10 s; q5 at exactly 10 s opens the next batch.
      expect(flushed).toEqual([['a', ['q0', 'q1', 'q2', 'q3', 'q4']]]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(flushed.at(-1)).toEqual(['a', ['q5']]);
    });

    it('folds an open batch of typed messages into the answer', async () => {
      const { debouncer, flushed } = setup();
      void debouncer.add('a', 'typed', fallback);
      await vi.advanceTimersByTimeAsync(1_000);
      void debouncer.add('a', 'A1', fallback, answer);
      await vi.advanceTimersByTimeAsync(3_000); // 4 s after "typed": its 8 s not over
      expect(flushed).toEqual([['a', ['typed', 'A1']]]);
    });

    it('a typed message after an answer stays within the answer deadline', async () => {
      const { debouncer, flushed } = setup();
      void debouncer.add('a', 'A1', fallback, answer);
      await vi.advanceTimersByTimeAsync(2_500);
      void debouncer.add('a', 'typed', fallback); // restarts an 8 s quiet timer
      await vi.advanceTimersByTimeAsync(7_499);
      expect(flushed).toEqual([]);
      await vi.advanceTimersByTimeAsync(1); // 10 s after the answer
      expect(flushed).toEqual([['a', ['A1', 'typed']]]);
    });

    it('never pushes an earlier deadline further out', async () => {
      const { debouncer, flushed } = setup({ maxWaitMs: 12_000, quietMs: 5_000 });
      void debouncer.add('a', 't0', fallback); // closes at 12 s at the latest
      await vi.advanceTimersByTimeAsync(4_000);
      void debouncer.add('a', 'A1', fallback, answer); // its own cap would be 14 s
      await vi.advanceTimersByTimeAsync(2_000);
      void debouncer.add('a', 't1', fallback);
      await vi.advanceTimersByTimeAsync(3_000);
      void debouncer.add('a', 't2', fallback); // quiet until 14 s
      await vi.advanceTimersByTimeAsync(2_999);
      expect(flushed).toEqual([]);
      await vi.advanceTimersByTimeAsync(1); // 12 s
      expect(flushed).toEqual([['a', ['t0', 'A1', 't1', 't2']]]);
    });
  });
});
