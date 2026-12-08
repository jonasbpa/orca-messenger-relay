import { describe, expect, it } from 'vitest';
import { chunkText } from './outgoing.js';

describe('chunkText', () => {
  it('keeps short text whole', () => {
    expect(chunkText('  hi  ')).toEqual(['hi']);
  });

  it('splits on paragraph breaks and never exceeds the limit', () => {
    const para = 'x'.repeat(60);
    const text = Array.from({ length: 10 }, () => para).join('\n\n');
    const chunks = chunkText(text, 150);
    expect(chunks.every((c) => c.length <= 150)).toBe(true);
    expect(chunks.join('\n\n')).toBe(text);
  });

  it('hard-cuts text without break points', () => {
    expect(chunkText('y'.repeat(25), 10)).toEqual(['y'.repeat(10), 'y'.repeat(10), 'y'.repeat(5)]);
  });
});
