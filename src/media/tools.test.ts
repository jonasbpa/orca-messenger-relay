import { describe, expect, it } from 'vitest';
import { pickBin } from './tools.js';

describe('pickBin', () => {
  const exists = (p: string) => p === 'C:\\ffmpeg-9\\bin\\ffmpeg.exe';
  const onPath = (c: string) => (c === 'ffmpeg' ? 'C:\\winget\\ffmpeg.exe' : undefined);
  const pick = (configured: string | undefined, fallback = 'ffmpeg') =>
    pickBin('ffmpeg', configured, fallback, exists, onPath);

  it('uses a configured path that exists', () => {
    expect(pick('C:\\ffmpeg-9\\bin\\ffmpeg.exe')).toEqual({ bin: 'C:\\ffmpeg-9\\bin\\ffmpeg.exe' });
  });

  it('falls back to PATH when the configured path is gone, and says so', () => {
    expect(pick('C:\\ffmpeg-8\\bin\\ffmpeg.exe')).toEqual({
      bin: 'C:\\winget\\ffmpeg.exe',
      note: 'ffmpeg not found at C:\\ffmpeg-8\\bin\\ffmpeg.exe; using C:\\winget\\ffmpeg.exe from PATH',
    });
    expect(pick('C:\\gone\\whisper-cli.exe', 'whisper-cli').bin).toBeUndefined();
  });

  it('looks bare names and unset settings up on PATH', () => {
    expect(pick('ffmpeg')).toEqual({ bin: 'C:\\winget\\ffmpeg.exe' });
    expect(pick(undefined)).toEqual({ bin: 'C:\\winget\\ffmpeg.exe' });
    expect(pick('avconv').note).toBe('ffmpeg "avconv" is not on PATH');
  });
});
