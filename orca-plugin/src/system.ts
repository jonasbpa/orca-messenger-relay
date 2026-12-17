// What the worker needs from the machine, behind one object so tests replace it: files,
// programs, child processes and HTTP. The real one uses Node's modules.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, copyFile, chmod, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import type { Fetch } from './relay'

export type RunResult = { code: number | null; stdout: string; stderr: string }

/** A relay the worker started itself ("inside Orca"). */
export type Child = {
  pid: number | undefined
  /** Closing it stops the relay (`--exit-with-stdin`), as the worker's own end does. */
  closeInput(): void
  kill(): void
  onExit(handler: (code: number | null) => void): void
}

export type Sys = {
  platform: NodeJS.Platform
  arch: string
  env: Record<string, string | undefined>
  home: string
  /** The program running the worker (Orca's own executable inside Orca). */
  execPath: string
  fetch: Fetch
  readText(path: string): Promise<string>
  writeText(path: string, text: string): Promise<void>
  makeDir(path: string): Promise<void>
  list(dir: string): Promise<string[]>
  exists(path: string): Promise<boolean>
  /** Runs a program to its end (no shell), with a time limit. */
  run(program: string, args: string[], timeoutMs?: number, env?: Record<string, string | undefined>): Promise<RunResult>
  /** Starts a long-running program with a pipe on its standard input. */
  start(program: string, args: string[], logFile?: string): Child
  /** Whether a TCP port on 127.0.0.1 is free. */
  portFree(port: number): Promise<boolean>
  /** Downloads to a temporary file and returns its path and SHA-256 (hex). */
  download(url: string): Promise<{ path: string; sha256: string }>
  tempDir(): Promise<string>
  copy(from: string, to: string): Promise<void>
  remove(path: string): Promise<void>
  sleep(ms: number): Promise<void>
}

export function realSys(): Sys {
  return {
    platform: process.platform,
    arch: process.arch,
    env: process.env,
    home: homedir(),
    execPath: process.execPath,
    fetch: (url, init) => fetch(url, init),
    readText: (p) => readFile(p, 'utf8'),
    writeText: async (p, text) => {
      await writeFile(p, text, { mode: 0o600 })
    },
    makeDir: async (p) => {
      await mkdir(p, { recursive: true })
    },
    list: async (dir) => {
      try {
        return await readdir(dir)
      } catch {
        return []
      }
    },
    exists: async (p) => {
      try {
        await readFile(p)
        return true
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'EISDIR'
      }
    },
    run: (program, args, timeoutMs = 60000, env) =>
      new Promise((resolve) => {
        const r = spawnSync(program, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, ...(env ? { env } : {}) })
        resolve({ code: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? String(r.error ?? '') })
      }),
    start: (program, args) => {
      const child: ChildProcess = spawn(program, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
      // A failed spawn (no such program) is reported through onExit.
      child.on('error', () => undefined)
      return {
        pid: child.pid,
        closeInput: () => child.stdin?.end(),
        kill: () => {
          child.kill()
        },
        onExit: (handler) => {
          child.on('exit', (code) => handler(code))
          child.on('error', () => handler(null))
        }
      }
    },
    portFree: (port) =>
      new Promise((resolve) => {
        const server = createServer()
        server.once('error', () => resolve(false))
        server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
      }),
    download: async (url) => {
      const res = await fetch(url, { redirect: 'follow' })
      if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`)
      const data = Buffer.from(await res.arrayBuffer())
      const dir = await mkdtemp(join(tmpdir(), 'orca-relay-download-'))
      const path = join(dir, url.split('/').pop() ?? 'archive')
      await writeFile(path, data)
      return { path, sha256: createHash('sha256').update(data).digest('hex') }
    },
    tempDir: () => mkdtemp(join(tmpdir(), 'orca-relay-')),
    copy: async (from, to) => {
      await mkdir(join(to, '..'), { recursive: true })
      await copyFile(from, to)
      await chmod(to, 0o755).catch(() => undefined)
    },
    remove: (p) => rm(p, { recursive: true, force: true }),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  }
}

/** Path functions of the machine's own kind (tests run a Linux machine on any host). */
export function pathsOf(sys: Pick<Sys, 'platform'>): typeof posix {
  return sys.platform === 'win32' ? win32 : posix
}

/** Where orca-relay keeps things on this machine (as `orca-relay paths` prints). */
export function relayPaths(sys: Pick<Sys, 'platform' | 'env' | 'home'>): {
  configDir: string
  dataDir: string
  discoveryDir: string
  binDir: string
} {
  const { platform, env, home } = sys
  const { join } = pathsOf(sys)
  let configDir: string
  let dataDir: string
  let binDir: string
  if (platform === 'win32') {
    const roaming = env.APPDATA ?? join(home, 'AppData', 'Roaming')
    configDir = join(roaming, 'orca-relay', 'config')
    dataDir = join(roaming, 'orca-relay', 'data')
    // The plugin's own program folder, apart from %LOCALAPPDATA%\Programs\orca-relay where the
    // README installs by hand: an install from the panel never replaces a running relay's program.
    binDir = join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'orca-relay', 'bin')
  } else if (platform === 'darwin') {
    configDir = join(home, 'Library', 'Application Support', 'orca-relay')
    dataDir = configDir
    binDir = join(dataDir, 'bin')
  } else {
    configDir = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'orca-relay')
    dataDir = join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'orca-relay')
    binDir = join(dataDir, 'bin')
  }
  const discoveryDir = env.ORCA_RELAY_DISCOVERY_DIR || join(dataDir, 'instances')
  return { configDir, dataDir, discoveryDir, binDir }
}
