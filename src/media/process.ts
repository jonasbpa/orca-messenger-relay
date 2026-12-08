import { spawn, spawnSync } from 'node:child_process';

export interface RunOptions {
  bin: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Called for every complete stdout line (for JSONL streams). */
  onLine?: (line: string) => void;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  aborted: boolean;
  timedOut: boolean;
}

const isWindows = process.platform === 'win32';

/**
 * On Windows, `.cmd`/`.bat` shims (and bare names that resolve to them) can only be started
 * through cmd.exe. Arguments are then quoted for cmd; anything cmd would still expand is
 * refused instead of escaped, so prompts must always travel over stdin.
 */
export function needsShell(bin: string): boolean {
  return isWindows && !/\.exe$/i.test(bin);
}

const resolved = new Map<string, string>();

/** Resolves a bare command name to its full path on Windows so `.exe` files skip cmd.exe. */
export function resolveBin(bin: string): string {
  if (!isWindows || /[\\/]/.test(bin) || /\.\w+$/.test(bin)) return bin;
  const cached = resolved.get(bin);
  if (cached) return cached;
  const where = spawnSync('where', [bin], { encoding: 'utf8', windowsHide: true });
  const matches =
    where.status === 0
      ? where.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
      : [];
  const result = matches[0] ?? bin;
  resolved.set(bin, result);
  return result;
}

const RELAY_SECRETS = [
  'RELAY_BRIDGE_TOKEN',
  'RELAY_API_TOKEN',
  'RELAY_WEBHOOK_TOKEN',
  'RELAY_TELEGRAM_BOT_TOKEN',
];

/** Environment for helper tools (ffmpeg, whisper.cpp): the relay's credentials stay with it. */
export function withoutSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const key of RELAY_SECRETS) delete copy[key];
  return copy;
}

export function quoteForCmd(arg: string): string {
  if (/["%!^\r\n]/.test(arg)) {
    throw new Error('argument contains characters that cannot be passed safely through cmd.exe');
  }
  return /[\s&|<>()]/.test(arg) || arg === '' ? `"${arg}"` : arg;
}

export function runProcess(opts: RunOptions): Promise<RunResult> {
  const bin = resolveBin(opts.bin);
  const shell = needsShell(bin);
  const spawnOptions = {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
  };

  return new Promise((resolvePromise, reject) => {
    const child = shell
      ? spawn([bin, ...opts.args].map(quoteForCmd).join(' '), { ...spawnOptions, shell: true })
      : spawn(bin, opts.args, spawnOptions);

    let stdout = '';
    let stderr = '';
    let pending = '';
    let aborted = false;
    let timedOut = false;

    const kill = () => killTree(child.pid);
    const onAbort = () => {
      aborted = true;
      kill();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          kill();
        }, opts.timeoutMs)
      : undefined;

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (data: string) => {
      stdout += data;
      if (!opts.onLine) return;
      pending += data;
      let nl: number;
      while ((nl = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, nl).trim();
        pending = pending.slice(nl + 1);
        if (line) opts.onLine(line);
      }
    });
    child.stderr.on('data', (data: string) => {
      // Keep only the tail: stderr is for diagnostics only.
      stderr = (stderr + data).slice(-8_000);
    });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (opts.onLine && pending.trim()) opts.onLine(pending.trim());
      resolvePromise({ code, stdout, stderr, aborted, timedOut });
    });

    if (opts.signal?.aborted) onAbort();
    child.stdin.end(opts.stdin ?? '');
  });
}

/** Kills a process and its children (a shell-wrapped CLI would otherwise survive). */
function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (isWindows) {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
  } else {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Already gone.
      }
    }
  }
}
