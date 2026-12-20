// Relays on this machine: the ones running (their discovery files), the orca-relay program
// (found, or downloaded from the project's releases and checked), and the relays the plugin
// set up itself, run either as a logon service or inside Orca by the worker.
import { randomUUID } from 'node:crypto'
import type { Bot, RelayMode } from './protocol'
import { olderVersion, RelayError } from './relay'
import { pathsOf, relayPaths, type Child, type Sys } from './system'

const REPO = 'jonasbpa/orca-messenger-relay'

/** A relay that is running on this machine, from its discovery file. */
export type Instance = {
  url: string
  token: string
  pid: number
  version: string
  botName: string
  orcaBotId: string | null
  configFile: string | null
}

/** A relay the plugin set up for a bot. */
export type Managed = {
  instance: string
  configFile: string
  port: number
  mode: RelayMode
  /** The verified program installed specifically for this relay. */
  binary?: string
  binarySha256?: string
  binaryVersion?: string
  /** The bot's name, for the status bar while the relay is not running. */
  botName?: string
  /** Stopped by the owner (not running is then expected, not a failure). */
  stopped?: boolean
}

const exe = (sys: Pick<Sys, 'platform'>, name: string) => (sys.platform === 'win32' ? `${name}.exe` : name)

/** The running relays: discovery files whose relay answers. */
export async function instances(sys: Sys): Promise<Instance[]> {
  const { join } = pathsOf(sys)
  const dir = relayPaths(sys).discoveryDir
  const found: Instance[] = []
  for (const name of await sys.list(dir)) {
    if (!/^relay-\d+\.json$/.test(name)) continue
    let v: Record<string, unknown>
    try {
      v = JSON.parse(await sys.readText(join(dir, name))) as Record<string, unknown>
    } catch {
      continue
    }
    if (typeof v.url !== 'string' || typeof v.token !== 'string') continue
    // A file left by a crash names a relay that no longer answers.
    try {
      const res = await sys.fetch(`${v.url}/healthz`, { signal: AbortSignal.timeout(1500) })
      if (!res.ok) continue
    } catch {
      continue
    }
    found.push({
      url: v.url,
      token: v.token,
      pid: typeof v.pid === 'number' ? v.pid : 0,
      version: typeof v.version === 'string' ? v.version : '',
      botName: typeof v.botName === 'string' ? v.botName : '',
      orcaBotId: typeof v.orcaBotId === 'string' ? v.orcaBotId : null,
      configFile: typeof v.configFile === 'string' ? v.configFile : null
    })
  }
  return found
}

/**
 * The orca-relay version a program reports (`orca-relay paths`), or null for one too old to
 * have it: the plugin needs the discovery file, named services and `init --orca-bot-id`.
 */
export async function binaryVersion(sys: Sys, bin: string): Promise<string | null> {
  return (await binaryInfo(sys, bin))?.version ?? null
}

export async function binaryInfo(sys: Sys, bin: string): Promise<{ version: string; transcriptionSetup: boolean; transcriptionCli: boolean; mcpBot: boolean } | null> {
  const r = await sys.run(bin, ['paths'], 10000)
  if (r.code !== 0) return null
  try {
    const v = JSON.parse(r.stdout) as { version?: unknown; features?: { transcriptionSetup?: unknown; transcriptionCli?: unknown; mcpBot?: unknown } }
    return typeof v.version === 'string'
      ? { version: v.version, transcriptionSetup: v.features?.transcriptionSetup === true, transcriptionCli: v.features?.transcriptionCli === true, mcpBot: v.features?.mcpBot === true }
      : null
  } catch {
    return null
  }
}

/**
 * The orca-relay program: the plugin's own one, else one on PATH. The first new enough for the
 * plugin wins; with none, the first found (the panel then offers to update it).
 */
export async function findBinary(sys: Sys): Promise<string | null> {
  const { join } = pathsOf(sys)
  const candidates: string[] = []
  const own = join(relayPaths(sys).binDir, exe(sys, 'orca-relay'))
  if (await sys.exists(own)) candidates.push(own)
  const r = await sys.run(sys.platform === 'win32' ? 'where' : 'which', sys.platform === 'win32' ? ['orca-relay'] : ['-a', 'orca-relay'], 5000)
  if (r.code === 0) {
    for (const line of r.stdout.split(/\r?\n/).map((l) => l.trim())) {
      if (line && !candidates.includes(line)) candidates.push(line)
    }
  }
  for (const c of candidates) {
    if (await binaryVersion(sys, c)) return c
  }
  return candidates[0] ?? null
}

/** The release archive's target for this machine, or null when there is none. */
export function releaseTarget(platform: string, arch: string): { target: string; ext: string } | null {
  const a = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : null
  if (!a) return null
  if (platform === 'win32') return { target: `${a}-pc-windows-msvc`, ext: 'zip' }
  if (platform === 'darwin') return { target: `${a}-apple-darwin`, ext: 'tar.gz' }
  if (platform === 'linux') return { target: `${a}-unknown-linux-gnu`, ext: 'tar.gz' }
  return null
}

type ReleaseAsset = { name: string; browser_download_url: string; digest?: string | null }
type Release = { tag_name?: string; draft?: boolean; prerelease?: boolean; assets?: ReleaseAsset[] }
type Archive = { version: string; name: string; url: string; digest: string }

/** The last release before the panel's compatibility API was 0.2.1. */
export function supportsPanelRelease(version: string): boolean {
  return /^\d+\.\d+\.\d+$/.test(version) && olderVersion('0.2.1', version)
}

function checkedArchive(sys: Sys, version: string, release: Release): Archive | null {
  const target = releaseTarget(sys.platform, sys.arch)
  if (!target) return null
  const name = `orca-relay-${version}-${target.target}.${target.ext}`
  const asset = release.assets?.find((candidate) => candidate.name === name)
  const url = `https://github.com/${REPO}/releases/download/v${version}/${name}`
  if (!asset?.digest || asset.browser_download_url !== url || !/^sha256:[0-9a-f]{64}$/i.test(asset.digest)) return null
  return { version, name, url, digest: asset.digest.slice(7).toLowerCase() }
}

/**
 * The newest verified release this panel can move a relay to: newer than the running one, or,
 * for a local build, the same version too (going back to the official program).
 */
export async function relayUpgradeRelease(sys: Sys, running: string, plugin: string, localBuild = false): Promise<Archive | null> {
  if (!releaseTarget(sys.platform, sys.arch)) return null
  const res = await sys.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(5000)
  })
  if (res.status === 404) return null
  if (!res.ok) throw new RelayError(`Could not check published relay releases (HTTP ${res.status}).`)
  const release = (await res.json()) as Release
  const version = /^v(\d+\.\d+\.\d+)$/.exec(release.tag_name ?? '')?.[1]
  if (!version || release.draft || release.prerelease || !supportsPanelRelease(version) ||
      (localBuild ? olderVersion(version, running) : !olderVersion(running, version)) || olderVersion(version, plugin)) return null
  return checkedArchive(sys, version, release)
}

/**
 * Downloads orca-relay and the whatsmeow connector from the project's release `v<version>`,
 * checks the archive against the SHA-256 GitHub records for it, and puts both programs in the
 * plugin's program folder (on Windows also added to the user's PATH, so Orca's agents find
 * `orca-relay mcp` after Orca restarts).
 */
export async function installBinary(sys: Sys, version: string): Promise<string> {
  const t = releaseTarget(sys.platform, sys.arch)
  if (!t) throw new RelayError(`No orca-relay build for ${sys.platform} ${sys.arch}.`)
  const tag = `v${version}`
  const res = await sys.fetch(`https://api.github.com/repos/${REPO}/releases/tags/${tag}`, {
    headers: { accept: 'application/vnd.github+json' }
  })
  if (!res.ok) throw new RelayError(`Could not read the release ${tag} (HTTP ${res.status}).`)
  const release = (await res.json()) as Release
  const archive = checkedArchive(sys, version, release)
  if (!archive || release.draft || release.prerelease) {
    throw new RelayError(`The release ${tag} has no verified production archive for this computer.`)
  }
  const bin = relayPaths(sys).binDir
  const program = await unpackBinary(sys, archive, bin)
  if (sys.platform === 'win32') await addToUserPath(sys, bin)
  else await linkIntoLocalBin(sys, program)
  return program
}

async function unpackBinary(sys: Sys, archive: Archive, bin: string): Promise<string> {
  const { join } = pathsOf(sys)
  const { url, digest, name } = archive
  const file = await sys.download(url)
  try {
    if (file.sha256.toLowerCase() !== digest) {
      throw new RelayError('The downloaded archive does not match its SHA-256: nothing was installed.')
    }
    const out = await sys.tempDir()
    try {
      // tar reads .zip too on Windows 10 and later.
      const x = await sys.run('tar', ['-xf', file.path, '-C', out], 120000)
      if (x.code !== 0) throw new RelayError(`Could not unpack ${name}: ${x.stderr.trim()}`)
      const folder = name.replace(/\.(zip|tar\.gz)$/, '')
      for (const program of ['orca-relay', 'whatsmeow-connector']) {
        await sys.copy(join(out, folder, exe(sys, program)), join(bin, exe(sys, program)))
      }
      return join(bin, exe(sys, 'orca-relay'))
    } finally {
      await sys.remove(out)
    }
  } finally {
    await sys.remove(file.path)
  }
}

/** A verified release in this relay's own data folder, with the shared program left alone. */
export async function stageRelayUpgrade(sys: Sys, archive: Archive, dataDir: string): Promise<string> {
  const folder = pathsOf(sys).join(dataDir, 'programs', `${archive.version}-${randomUUID()}`)
  try {
    const binary = await unpackBinary(sys, archive, folder)
    const info = await binaryInfo(sys, binary)
    if (info?.version !== archive.version || !info.transcriptionSetup) {
      throw new RelayError('The published archive does not provide the required relay compatibility API.')
    }
    return binary
  } catch (err) {
    await sys.remove(folder).catch(() => undefined)
    throw err
  }
}

export async function inspectLocalRelay(sys: Sys, path: string) {
  const { basename, isAbsolute, normalize } = pathsOf(sys)
  const source = normalize(path.trim())
  if (!isAbsolute(source) || /[\u0000-\u001f]/.test(source) || basename(source) !== exe(sys, 'orca-relay') ||
      (sys.platform === 'win32' && !/^[A-Za-z]:\\/.test(source))) {
    throw new RelayError('Enter the absolute path to an orca-relay executable on this computer.', 'invalid_params')
  }
  return sys.relayFile(source)
}

/** Copy only the approved bytes. Preserve the current bundled connector, if any. */
export async function stageLocalRelay(
  sys: Sys, approved: { path: string; sha256: string }, dataDir: string, previous: string, beforeExecute: () => Promise<void>
): Promise<{ binary: string; version: string; sha256: string }> {
  const { join, dirname } = pathsOf(sys)
  const folder = join(dataDir, 'programs', `local-${randomUUID()}`)
  const binary = join(folder, exe(sys, 'orca-relay'))
  try {
    const copied = await sys.relayFile(approved.path, binary)
    if (copied.path !== approved.path || copied.sha256 !== approved.sha256) {
      throw new RelayError('The selected executable changed. Review the file again.', 'conflict')
    }
    await beforeExecute()
    await verifyLocalBinary(sys, binary, approved.sha256)
    const info = await binaryInfo(sys, binary)
    if (!info?.transcriptionSetup) {
      throw new RelayError('This build does not report transcription setup support.')
    }
    const connector = exe(sys, 'whatsmeow-connector')
    const bundled = join(dirname(previous), connector)
    if (await sys.exists(bundled)) await sys.copy(bundled, join(folder, connector))
    return { binary, version: info.version, sha256: approved.sha256 }
  } catch (err) {
    await sys.remove(folder).catch(() => undefined)
    throw err
  }
}

export async function verifyLocalBinary(sys: Sys, binary: string, sha256?: string): Promise<void> {
  if (!sha256) return
  const file = await sys.relayFile(binary).catch(() => null)
  if (file?.sha256 !== sha256) {
    throw new RelayError('The approved local relay executable changed. Review and select it again.', 'conflict')
  }
}

/** Makes `orca-relay` reachable as ~/.local/bin/orca-relay, unless one is there already. */
async function linkIntoLocalBin(sys: Sys, program: string): Promise<void> {
  const { join } = pathsOf(sys)
  const link = join(sys.home, '.local', 'bin', 'orca-relay')
  if (await sys.exists(link)) return
  await sys.makeDir(join(sys.home, '.local', 'bin'))
  await sys.run('ln', ['-s', program, link], 10000)
}

/** Adds a folder to the Windows user PATH (the registry value; new processes see it). */
async function addToUserPath(sys: Sys, dir: string): Promise<void> {
  const script =
    `$d = '${dir.replace(/'/g, "''")}'; $p = [Environment]::GetEnvironmentVariable('Path', 'User'); ` +
    `if (-not (($p -split ';') -contains $d)) { [Environment]::SetEnvironmentVariable('Path', (@($p, $d) | Where-Object { $_ }) -join ';', 'User') }`
  await sys.run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], 30000)
}

/** A service instance name for a bot: lowercase letters, digits and -. */
export function instanceName(bot: Bot): string {
  const base = bot.name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return `${base || 'bot'}-${bot.id.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 6) || 'x'}`
}

/** The first free port from 7781 that no running relay uses. */
export async function freePort(sys: Sys, taken: number[]): Promise<number> {
  for (let port = 7781; port < 7881; port++) {
    if (!taken.includes(port) && (await sys.portFree(port))) return port
  }
  throw new RelayError('No free port between 7781 and 7880.')
}

async function relay(sys: Sys, bin: string, args: string[], what: string): Promise<void> {
  const r = await sys.run(bin, args, 120000)
  if (r.code !== 0) {
    const why = (r.stderr || r.stdout).trim().split(/\r?\n/).slice(-1)[0] || `exit ${r.code}`
    throw new RelayError(`${what} failed: ${why}`)
  }
}

const withConfig = (m: Managed) => ['--config', m.configFile, '--no-env-file']

/** Writes a new relay.toml for a bot (its own port, state folder and tokens). */
export async function createRelay(sys: Sys, bin: string, bot: Bot, mode: RelayMode, taken: number[]): Promise<Managed> {
  const { join } = pathsOf(sys)
  const paths = relayPaths(sys)
  const instance = instanceName(bot)
  const configFile = join(paths.configDir, 'bots', instance, 'relay.toml')
  const stateDir = join(paths.dataDir, 'bots', instance)
  if (await sys.exists(configFile)) {
    // Set up before (and forgotten since): keep its file, and the port written in it.
    const listen = /^\s*listen\s*=\s*"[^"]*:(\d+)"/m.exec(await sys.readText(configFile))
    if (listen) return { instance, configFile, port: Number(listen[1]), mode }
  }
  const port = await freePort(sys, taken)
  if (!(await sys.exists(configFile))) {
    await sys.makeDir(join(configFile, '..'))
    await relay(
      sys,
      bin,
      ['init', '--path', configFile, '--state-dir', stateDir, '--bot-name', bot.name, '--orca-bot-id', bot.id, '--listen', `127.0.0.1:${port}`],
      'Writing relay.toml'
    )
  }
  return { instance, configFile, port, mode }
}

export async function installService(sys: Sys, bin: string, m: Managed): Promise<void> {
  await relay(sys, bin, [...withConfig(m), 'service', '--instance', m.instance, 'install'], 'Installing the service')
  await relay(sys, bin, [...withConfig(m), 'service', '--instance', m.instance, 'start'], 'Starting the service')
}

export async function stopService(sys: Sys, bin: string, m: Managed): Promise<void> {
  await relay(sys, bin, [...withConfig(m), 'service', '--instance', m.instance, 'stop'], 'Stopping the service')
}

export async function startService(sys: Sys, bin: string, m: Managed): Promise<void> {
  await relay(sys, bin, [...withConfig(m), 'service', '--instance', m.instance, 'start'], 'Starting the service')
}

export async function uninstallService(sys: Sys, bin: string, m: Managed): Promise<void> {
  await relay(sys, bin, [...withConfig(m), 'service', '--instance', m.instance, 'uninstall'], 'Removing the service')
}

/** Asks a running relay to stop (open batches go out first) and waits for its port. */
export async function stopRunning(sys: Sys, inst: Instance, port: number, waitMs = 10000): Promise<boolean> {
  try {
    await sys.fetch(`${inst.url}/v1/shutdown`, {
      method: 'POST',
      headers: { authorization: `Bearer ${inst.token}` },
      signal: AbortSignal.timeout(3000)
    })
  } catch {
    // Already gone, or it stops anyway.
  }
  for (let waited = 0; waited < waitMs; waited += 250) {
    if (await sys.portFree(port)) return true
    await sys.sleep(250)
  }
  return false
}

/**
 * Relays run inside Orca: started by the worker with `--exit-with-stdin`, so they stop when
 * the worker closes the pipe or dies; started again (a few times) when they exit on their own.
 */
export class Supervisor {
  private children = new Map<string, { child: Child; stopping: boolean; binary: string }>()
  private retrying = new Map<string, object>()
  /** When each bot's relay was started again after exiting on its own. */
  private restarts = new Map<string, number[]>()
  /** Set when the worker stops: no relay starts after that. */
  private closed = false

  constructor(
    private sys: Sys,
    private onChange: () => void,
    private log: (line: string) => void
  ) {}

  running(botId: string): boolean {
    return this.children.has(botId)
  }

  binaryFor(botId: string, pid: number): string | null {
    const entry = this.children.get(botId)
    return entry && pid > 0 && entry.child.pid === pid && !entry.stopping ? entry.binary : null
  }

  start(botId: string, bin: string, m: Managed): void {
    if (this.closed || this.children.has(botId)) return
    this.retrying.delete(botId)
    const logFile = pathsOf(this.sys).join(relayPaths(this.sys).dataDir, 'bots', m.instance, 'logs', 'relay.log')
    const child = this.sys.start(bin, [...withConfig(m), 'run', '--exit-with-stdin', '--log-file', logFile])
    const entry = { child, stopping: false, binary: bin }
    this.children.set(botId, entry)
    child.onExit((code) => {
      if (this.children.get(botId) !== entry) return
      this.children.delete(botId)
      this.onChange()
      if (entry.stopping) return
      // Not asked to stop: start it again, at most 5 times in 10 minutes.
      const now = Date.now()
      const recent = (this.restarts.get(botId) ?? []).filter((t) => now - t < 600000)
      if (recent.length >= 5) {
        this.log(`relay of bot ${botId} keeps exiting (code ${code}); not starting it again`)
        return
      }
      this.restarts.set(botId, [...recent, now])
      this.log(`relay of bot ${botId} exited (code ${code}); starting it again`)
      this.retrying.set(botId, entry)
      void this.sys.sleep(2000).then(async () => {
        if (this.retrying.get(botId) !== entry) return
        try {
          await verifyLocalBinary(this.sys, bin, m.binarySha256)
          if (this.retrying.get(botId) === entry) this.start(botId, bin, m)
        } catch {
          this.log(`Approved build for relay ${botId} failed verification. Re-select the build before restarting.`)
        }
      })
    })
    this.onChange()
  }

  /** Stops one relay: closes its input (it then stops as on Ctrl+C) and kills it if it lingers. */
  async stop(botId: string, graceMs = 1500): Promise<void> {
    this.retrying.delete(botId)
    const entry = this.children.get(botId)
    if (!entry) return
    entry.stopping = true
    const exited = new Promise<boolean>((resolve) => entry.child.onExit(() => resolve(true)))
    entry.child.closeInput()
    const done = await Promise.race([exited, this.sys.sleep(graceMs).then(() => false)])
    if (!done) entry.child.kill()
    if (this.children.get(botId) === entry) this.children.delete(botId)
    this.onChange()
  }

  /** Every relay, within Orca's 2 s for a stopping worker. */
  async stopAll(): Promise<void> {
    this.closed = true
    this.retrying.clear()
    await Promise.all([...this.children.keys()].map((id) => this.stop(id, 1500)))
  }
}
