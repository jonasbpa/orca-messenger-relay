// A stand-in machine for the worker tests: files in memory, recorded program runs and child
// processes, and HTTP answered by a fake relay or by handlers per URL prefix.
import { createHash } from 'node:crypto'
import type { Fetch } from './relay'
import type { Child, RunResult, Sys } from './system'

export type FakeChild = Child & { args: string[]; inputClosed: boolean; killed: boolean; exit(code: number | null): void }

export type FakeSys = Sys & {
  files: Map<string, string>
  runs: { program: string; args: string[]; env?: Record<string, string | undefined> }[]
  children: FakeChild[]
  /** Answers for `run`, by the first argument (`init`, `service`, `tar`, `which`...). */
  answers: Map<string, RunResult>
  /** HTTP handlers by URL prefix, tried before `relayFetch`. */
  http: Map<string, Fetch>
  /** What `download` returns. */
  downloaded: { dir: string; path: string; sha256: string }
  /** What `pickFile` returns (`undefined`: no dialog program on this system). */
  picked: string | null | undefined
  onStart?: (child: FakeChild) => void
}

const norm = (p: string) => p.replace(/\\/g, '/')

export function fakeSys(relayFetch: Fetch): FakeSys {
  const sys: FakeSys = {
    platform: 'linux',
    arch: 'x64',
    env: { ORCA_RELAY_DISCOVERY_DIR: '/disc' },
    home: '/home/u',
    execPath: '/opt/Orca/orca',
    files: new Map(),
    runs: [],
    children: [],
    answers: new Map(),
    http: new Map(),
    downloaded: { dir: '/tmp/download', path: '/tmp/download/archive', sha256: 'ab'.repeat(32) },
    picked: null,
    fetch: async (url, init) => {
      for (const [prefix, handler] of sys.http) if (url.startsWith(prefix)) return handler(url, init)
      return relayFetch(url, init)
    },
    readText: async (p) => {
      const v = sys.files.get(norm(p))
      if (v === undefined) {
        const code = [...sys.files.keys()].some((file) => norm(p).startsWith(`${file}/`)) ? 'ENOTDIR' : 'ENOENT'
        throw Object.assign(new Error(`${code} ${p}`), { code })
      }
      return v
    },
    readDiscovery: (p) => sys.readText(p),
    realPath: async (p) => norm(p),
    writeText: async (p, text) => {
      sys.files.set(norm(p), text)
    },
    makeDir: async () => undefined,
    list: async (dir) => {
      const d = `${norm(dir)}/`
      return [...new Set([...sys.files.keys()].filter((k) => k.startsWith(d)).map((k) => k.slice(d.length).split('/')[0]))]
    },
    exists: async (p) => sys.files.has(norm(p)),
    run: async (program, args, _timeout, env) => {
      sys.runs.push({ program, args, ...(env ? { env } : {}) })
      const key = args.includes('service') ? `service ${args[args.indexOf('--instance') + 2]}` : (args[0] ?? program)
      const arg = (name: string) => args[args.indexOf(name) + 1]
      if (args[0] === 'init' && !sys.answers.has('init')) {
        const file = arg('--path')
        const about = args.includes('--shared') ? { bots: [], problems: [] } : { orcaBotId: arg('--orca-bot-id') }
        sys.files.set(norm(file), JSON.stringify({ ...about, stateDir: arg('--state-dir'), api: { listen: arg('--listen') } }))
      }
      const packaged = /\/(\d+\.\d+\.\d+)-[^/]+\/whatsmeow-connector/.exec(norm(program))
      const fallback = packaged && args[0] === '--version' ? `whatsmeow-connector ${packaged[1]}`
        : args[0] === 'paths' ? JSON.stringify({ version: '0.3.0', features: { transcriptionSetup: true, severalBots: true } })
        : args.includes('check') ? sys.files.get(norm(arg('--config'))) ?? '' : ''
      return sys.answers.get(key) ?? sys.answers.get(program) ?? { code: 0, stdout: fallback, stderr: '' }
    },
    start: (program, args) => {
      const exits: ((code: number | null) => void)[] = []
      const child: FakeChild = {
        pid: 4242,
        args: [program, ...args],
        inputClosed: false,
        killed: false,
        closeInput: () => {
          child.inputClosed = true
          child.exit(0)
        },
        kill: () => {
          child.killed = true
          child.exit(null)
        },
        killTree: async () => child.kill(),
        onExit: (h) => exits.push(h),
        exit: (code) => {
          for (const h of exits.splice(0)) h(code)
        }
      }
      sys.children.push(child)
      sys.onStart?.(child)
      return child
    },
    portFree: async () => true,
    alive: () => false,
    ownsListener: async () => true,
    download: async () => sys.downloaded,
    tempDir: async () => '/tmp/x',
    copy: async (from, to) => {
      sys.files.set(norm(to), `copy of ${from}`)
    },
    rename: async (from, to) => {
      const file = sys.files.get(norm(from))
      if (file !== undefined) {
        sys.files.set(norm(to), file)
        sys.files.delete(norm(from))
      }
      const prefix = `${norm(from)}/`
      for (const [path, contents] of [...sys.files]) {
        if (path.startsWith(prefix)) {
          sys.files.set(`${norm(to)}/${path.slice(prefix.length)}`, contents)
          sys.files.delete(path)
        }
      }
    },
    relayFile: async (path, to) => {
      const file = sys.files.get(norm(path))
      if (!file) throw new Error('Could not read the fixture executable.')
      if (to) sys.files.set(norm(to), file)
      return { path, sha256: createHash('sha256').update(file).digest('hex') }
    },
    pickFile: async () => sys.picked,
    remove: async (p) => {
      const n = norm(p)
      for (const k of [...sys.files.keys()]) if (k === n || k.startsWith(`${n}/`)) sys.files.delete(k)
    },
    // Yields to timers, so loops that pause (event streams, waits) never spin.
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 2)))
  }
  return sys
}

/** Writes the discovery file a running relay would write. */
export function discover(sys: FakeSys, port: number, token: string, orcaBotId: string | null, configFile: string | null = null, pid = 1): void {
  sys.files.set(
    `/disc/relay-${port}.json`,
    JSON.stringify({ url: `http://127.0.0.1:${port}`, token, pid, version: '0.3.0', botName: 'Demo', orcaBotId, configFile })
  )
}
