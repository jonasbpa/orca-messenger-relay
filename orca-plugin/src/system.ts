// What the worker needs from the machine, behind one object so tests replace it: files,
// programs, child processes and HTTP. The real one uses Node's modules.
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, open, realpath, readdir, readFile, rm, copyFile, chmod, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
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
  /** Hash a regular local executable, optionally writing the same bytes to a new private file. */
  relayFile(path: string, to?: string): Promise<{ path: string; sha256: string }>
  remove(path: string): Promise<void>
  sleep(ms: number): Promise<void>
  /**
   * Shows the system's own open-file dialog on this computer and returns the chosen path (null
   * when cancelled). Orca's panel API has no open dialog, and a file input never reveals the
   * path, so the worker asks the OS. `undefined` when this system has no dialog program.
   */
  pickFile(kind: PickKind, signal?: AbortSignal): Promise<string | null | undefined>
}

export type PickKind = 'ffmpeg' | 'whisper' | 'model' | 'relay' | 'folder'

const PICK_TITLES: Record<PickKind, string> = {
  ffmpeg: 'Choose ffmpeg',
  whisper: 'Choose whisper-cli (Whisper.cpp)',
  model: 'Choose a Whisper model (ggml-*.bin)',
  relay: 'Choose an orca-relay build',
  folder: 'Choose the folder for Whisper models'
}

const WINDOWS_FILTERS: Record<PickKind, string> = {
  ffmpeg: 'ffmpeg.exe|ffmpeg.exe|Programs (*.exe)|*.exe|All files (*.*)|*.*',
  whisper: 'whisper-cli.exe|whisper-cli.exe|Programs (*.exe)|*.exe|All files (*.*)|*.*',
  model: 'Whisper models (ggml-*.bin)|ggml-*.bin|All files (*.*)|*.*',
  relay: 'orca-relay.exe|orca-relay.exe|Programs (*.exe)|*.exe|All files (*.*)|*.*',
  folder: ''
}

/** C# for Windows' common item dialog in folder mode (vtable order of IFileDialog / IFileOpenDialog). */
export const FOLDER_PICKER = [
  'using System;',
  'using System.Runtime.InteropServices;',
  'namespace OrcaRelay {',
  '  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] class FileOpenDialogCoClass {}',
  '  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '  interface IShellItem {',
  '    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);',
  '    void GetParent(out IShellItem item);',
  '    void GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name);',
  '    void GetAttributes(uint mask, out uint attributes);',
  '    void Compare(IShellItem other, uint hint, out int order);',
  '  }',
  '  [ComImport, Guid("d57c7288-d4ad-4768-be02-9d969532d960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
  '  interface IFileOpenDialog {',
  '    [PreserveSig] int Show(IntPtr parent);',
  '    void SetFileTypes(uint count, IntPtr specs);',
  '    void SetFileTypeIndex(uint index);',
  '    void GetFileTypeIndex(out uint index);',
  '    void Advise(IntPtr events, out uint cookie);',
  '    void Unadvise(uint cookie);',
  '    void SetOptions(uint options);',
  '    void GetOptions(out uint options);',
  '    void SetDefaultFolder(IShellItem item);',
  '    void SetFolder(IShellItem item);',
  '    void GetFolder(out IShellItem item);',
  '    void GetCurrentSelection(out IShellItem item);',
  '    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);',
  '    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);',
  '    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);',
  '    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);',
  '    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);',
  '    void GetResult(out IShellItem item);',
  '    void AddPlace(IShellItem item, int where);',
  '    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string extension);',
  '    void Close(int result);',
  '    void SetClientGuid(ref Guid guid);',
  '    void ClearClientData();',
  '    void SetFilter(IntPtr filter);',
  '    void GetResults(out IntPtr items);',
  '    void GetSelectedItems(out IntPtr items);',
  '  }',
  '  public static class FolderPicker {',
  '    public static string Pick(string title, IntPtr owner) {',
  '      IFileOpenDialog dialog = (IFileOpenDialog)new FileOpenDialogCoClass();',
  '      uint options;',
  '      dialog.GetOptions(out options);',
  '      dialog.SetOptions(options | 0x20 | 0x40);', // FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM
  '      dialog.SetTitle(title);',
  '      if (dialog.Show(owner) != 0) return null;',
  '      IShellItem item;',
  '      dialog.GetResult(out item);',
  '      string path;',
  '      item.GetDisplayName(0x80058000, out path);', // SIGDN_FILESYSPATH
  '      return path;',
  '    }',
  '  }',
  '}'
].join('\n')

/** The dialog program and its arguments for this OS (fixed strings only: nothing typed by a person). */
export function pickCommand(platform: NodeJS.Platform, kind: PickKind, env: Record<string, string | undefined>,
  has: (name: string) => boolean): { program: string; args: string[] } | undefined {
  const title = PICK_TITLES[kind]
  if (platform === 'win32') {
    const script = [
      '$ErrorActionPreference = "Stop"',
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
      'Add-Type -AssemblyName System.Windows.Forms',
      '$owner = New-Object System.Windows.Forms.Form',
      '$owner.TopMost = $true',
      '$owner.ShowInTaskbar = $false',
      ...(kind === 'folder'
        ? [
            // The same modern Explorer dialog as the file pickers, in folder mode (IFileOpenDialog
            // with FOS_PICKFOLDERS), not the old folder tree.
            `Add-Type -TypeDefinition @'\n${FOLDER_PICKER}\n'@`,
            '$owner.CreateControl()',
            `$path = [OrcaRelay.FolderPicker]::Pick('${title}', $owner.Handle)`,
            'if ($path) { [Console]::Out.Write($path) }'
          ]
        : [
            '$dialog = New-Object System.Windows.Forms.OpenFileDialog',
            `$dialog.Title = '${title}'`,
            `$dialog.Filter = '${WINDOWS_FILTERS[kind]}'`,
            '$dialog.CheckFileExists = $true',
            'if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dialog.FileName) }'
          ])
    ].join('\n')
    const root = env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows'
    return {
      program: win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      args: ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]
    }
  }
  if (platform === 'darwin') {
    return { program: '/usr/bin/osascript', args: ['-e', `POSIX path of (choose ${kind === 'folder' ? 'folder' : 'file'} with prompt "${title}")`] }
  }
  if (has('zenity')) return { program: 'zenity', args: ['--file-selection', ...(kind === 'folder' ? ['--directory'] : []), `--title=${title}`] }
  if (has('kdialog')) return { program: 'kdialog', args: [kind === 'folder' ? '--getexistingdirectory' : '--getopenfilename', env.HOME ?? '.', '--title', title] }
  return undefined
}

function onPath(name: string, env: Record<string, string | undefined>): boolean {
  const dirs = (env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean)
  return dirs.some((dir) => {
    try {
      accessSync(join(dir, name), constants.X_OK)
      return true
    } catch {
      return false
    }
  })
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
    relayFile: async (path, to) => {
      const limit = 256 * 1024 ** 2
      const resolved = await realpath(path)
      const native = process.platform === 'win32' ? win32 : posix
      const name = process.platform === 'win32' ? 'orca-relay.exe' : 'orca-relay'
      if (native.basename(resolved) !== name || (process.platform === 'win32' && !/^[A-Za-z]:\\/.test(resolved))) {
        throw new Error('Choose an orca-relay executable on this computer.')
      }
      const file = await open(resolved, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
      try {
        const stat = await file.stat()
        if (!stat.isFile() || stat.size === 0 || stat.size > limit) {
          throw new Error('Choose a regular relay executable no larger than 256 MiB.')
        }
        const hash = createHash('sha256')
        let size = 0
        const read = file.createReadStream({ autoClose: false })
        const record = (chunk: Buffer) => {
          size += chunk.length
          if (size > limit) throw new Error('The executable grew during verification.')
          hash.update(chunk)
        }
        if (to) {
          await mkdir(join(to, '..'), { recursive: true, mode: 0o700 })
          await pipeline(read, new Transform({
            transform(chunk: Buffer, _encoding, done) {
              try {
                record(chunk)
                done(null, chunk)
              } catch (err) {
                done(err as Error)
              }
            }
          }), createWriteStream(to, { flags: 'wx', mode: 0o500 }))
        } else {
          for await (const chunk of read) record(chunk)
        }
        if (size !== stat.size) throw new Error('The executable changed during verification.')
        return { path: resolved, sha256: hash.digest('hex') }
      } finally {
        await file.close()
      }
    },
    remove: (p) => rm(p, { recursive: true, force: true }),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    pickFile: (kind, signal) => {
      const command = pickCommand(process.platform, kind, process.env, (name) => onPath(name, process.env))
      if (!command) return Promise.resolve(undefined)
      return new Promise((resolve) => {
        // Asynchronous: the dialog can stay open for minutes without blocking the worker.
        execFile(command.program, command.args, { timeout: 10 * 60_000, maxBuffer: 64 * 1024, encoding: 'utf8', ...(signal ? { signal } : {}) }, (err, stdout) => {
          const path = (stdout ?? '').replace(/\r?\n$/, '').trim()
          resolve(err || !path ? null : path)
        })
      })
    }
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
