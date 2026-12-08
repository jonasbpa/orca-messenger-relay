import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { RELAY_CONFIG, type RelayConfig } from '../config/env.js';
import { runProcess, withoutSecrets } from './process.js';
import { pickBin } from './tools.js';

interface Tools {
  ffmpeg?: string;
  whisper?: string;
  /** Why transcription cannot run, when it cannot. */
  problem?: string;
  notes: string[];
}

/** Local speech-to-text: ffmpeg converts the voice note, whisper.cpp transcribes it. */
@Injectable()
export class Transcriber implements OnModuleInit {
  private readonly logger = new Logger(Transcriber.name);

  constructor(@Inject(RELAY_CONFIG) private readonly config: RelayConfig) {}

  onModuleInit(): void {
    const tools = this.tools();
    for (const note of tools.notes) this.logger.warn(note);
    if (tools.problem) {
      this.logger.warn(
        `voice notes will NOT be transcribed: ${tools.problem} (they are forwarded with the audio file and mediaError)`,
      );
    } else {
      this.logger.log(`transcription ready (ffmpeg: ${tools.ffmpeg}, whisper: ${tools.whisper})`);
    }
  }

  /** Why transcription cannot run right now, or undefined when it can. */
  get unavailable(): string | undefined {
    return this.tools().problem;
  }

  async transcribe(audioPath: string): Promise<string> {
    // Resolved on every call: a winget upgrade can move ffmpeg while the relay runs.
    const { ffmpeg, whisper, problem } = this.tools();
    if (problem || !ffmpeg || !whisper) throw new Error(problem ?? 'transcription unavailable');
    const { whisperModel, language } = this.config.transcription;

    const wav = `${audioPath}.16k.wav`;
    try {
      const convert = await runProcess({
        bin: ffmpeg,
        args: [
          '-loglevel',
          'error',
          '-y',
          '-i',
          audioPath,
          '-ar',
          '16000',
          '-ac',
          '1',
          '-c:a',
          'pcm_s16le',
          wav,
        ],
        cwd: this.config.inboxDir,
        env: withoutSecrets(process.env),
        timeoutMs: 60_000,
      });
      if (convert.code !== 0) throw new Error(`ffmpeg failed (exit ${convert.code})`);

      const result = await runProcess({
        bin: whisper,
        args: ['-m', whisperModel!, '-f', wav, '-l', language, '-nt', '-np'],
        cwd: this.config.inboxDir,
        env: withoutSecrets(process.env),
        timeoutMs: 5 * 60_000,
      });
      if (result.code !== 0) throw new Error(`whisper failed (exit ${result.code})`);
      return result.stdout.replace(/\s+/g, ' ').trim();
    } catch (err) {
      this.logger.warn(`transcription failed: ${(err as Error).message}`);
      throw err;
    } finally {
      await rm(wav, { force: true });
    }
  }

  private tools(): Tools {
    const { ffmpegBin, whisperBin, whisperModel } = this.config.transcription;
    const ffmpeg = pickBin('ffmpeg', ffmpegBin, 'ffmpeg', existsSync, findOnPath);
    const whisper = pickBin('whisper.cpp', whisperBin, 'whisper-cli', existsSync, findOnPath);
    const notes = [ffmpeg, whisper].filter((p) => p.bin && p.note).map((p) => p.note!);
    let problem: string | undefined;
    if (!ffmpeg.bin) problem = ffmpeg.note;
    else if (!whisper.bin) problem = whisper.note;
    else if (!whisperModel) problem = 'RELAY_WHISPER_MODEL is not set';
    else if (!existsSync(whisperModel)) problem = `whisper model not found at ${whisperModel}`;
    return {
      ...(ffmpeg.bin ? { ffmpeg: ffmpeg.bin } : {}),
      ...(whisper.bin ? { whisper: whisper.bin } : {}),
      ...(problem ? { problem } : {}),
      notes,
    };
  }
}

/** Full path of a command on PATH, if any. */
function findOnPath(command: string): string | undefined {
  const finder = process.platform === 'win32' ? 'where' : 'which';
  const out = spawnSync(finder, [command], { encoding: 'utf8', windowsHide: true });
  if (out.status !== 0) return undefined;
  return out.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
}
