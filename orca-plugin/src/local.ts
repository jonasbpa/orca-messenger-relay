// Relays on this machine: the ones running (their discovery files), the orca-relay program
// (found, or downloaded from the project's releases and checked), and the relays the plugin
// set up itself, run either as a logon service or inside Orca by the worker.
import { createHash, randomUUID } from 'node:crypto'
import type { RelayMode } from './protocol'
import { olderVersion, RelayError } from './relay'
import { removeFolder } from './removal'
import { SHARED } from './shown'
import { webhooksOfConfig } from './webhooks'
import { numericLoopback, pathsOf, relayPaths, type Child, type Sys } from './system'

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
  /** The bots of a relay that serves several; it then has no bot of its own. */
  bots?: { id: string; name: string }[]
}

/** The discovery file of the relay for several bots (the others are `relay-<port>.json`). */
const SHARED_FILE = 'shared.json'
const DISCOVERY = /^(relay-\d+|shared)\.json$/

/** The bots a discovery file for several names. Their keys stay in the file. */
function botsOf(value: unknown): { id: string; name: string }[] {
  return (Array.isArray(value) ? value as ({ id?: unknown; name?: unknown } | null)[] : []).flatMap((b) =>
    typeof b?.id === 'string' && b.id ? [{ id: b.id, name: typeof b.name === 'string' && b.name ? b.name : b.id }] : [])
}

/** The program of a relay the plugin set up. */
export type Program = Pick<Managed, 'binary' | 'binarySha256' | 'binaryVersion'>

/** A relay the plugin set up: for one bot, or the one for several. */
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
  /** What a removal that stopped halfway already settled (`deleted`: also when there was no webhook). */
  removal?: {
    serviceRemoved?: boolean
    webhook?: { deleted: true } | { notice: string }
    /** The relay for several: the bots it had, for when its settings are gone already. */
    bots?: { id: string; name: string }[]
  }
  /** Run inside Orca, with a logon service that a failed switch may have left registered. */
  serviceLeft?: boolean
  /** Its bot was deleted in Orca, and removing the relay for that did not finish: why. */
  cleanupError?: string
  /** The logon service is not registered, or with a program that is gone: Start registers it. */
  needsServiceInstall?: boolean
  /** The relay for several: just written, and not running yet. Setting a bot up goes on with it. */
  fresh?: boolean
  /** The relay for several: bots deleted in Orca whose removal did not finish, and why. */
  cleanup?: Record<string, string>
  /** The relay for several: an update that is under way, or that Orca was closed in the middle of.
   *  `backup`: the folder with the databases as they were, when the update changes them. */
  updating?: { from: Program; to: Program; backup?: string }
  /** The relay for several: how its last update failed. */
  updateError?: string
  /** How its last move into the relay for several failed. */
  moveError?: string
}

const exe = (sys: Pick<Sys, 'platform'>, name: string) => (sys.platform === 'win32' ? `${name}.exe` : name)

/** The running relays: discovery files whose relay answers. */
export async function instances(sys: Sys): Promise<Instance[]> {
  const { join } = pathsOf(sys)
  const dir = relayPaths(sys).discoveryDir
  const found: Instance[] = []
  for (const name of await sys.list(dir)) {
    if (!DISCOVERY.test(name)) continue
    let v: Record<string, unknown>
    try {
      v = JSON.parse(await sys.readDiscovery(join(dir, name))) as Record<string, unknown>
    } catch {
      continue
    }
    if (typeof v?.url !== 'string' || typeof v.token !== 'string' || !/^[a-f0-9]{64}$/i.test(v.token) ||
        typeof v.pid !== 'number' || !Number.isSafeInteger(v.pid) || v.pid < 1) continue
    // The old address of a bot that moved into the relay for several, which has its own file.
    if (v.movedTo !== undefined) continue
    // A file left by a crash names a relay that no longer answers.
    try {
      const url = new URL(v.url)
      if (!numericLoopback(url.hostname) || !['http:', 'https:'].includes(url.protocol) ||
          url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
          (name !== SHARED_FILE && name !== `relay-${url.port || (url.protocol === 'https:' ? 443 : 80)}.json`)) continue
      const res = await sys.fetch(`${url.origin}/healthz`, { redirect: 'error', signal: AbortSignal.timeout(1500) })
      if (!res.ok) continue
      const health = await res.json() as { ok?: boolean; bootId?: unknown }
      if (health?.ok !== true) continue
      if (v.bootId === undefined) {
        if (health.bootId !== undefined || !(await sys.ownsListener(url, v.pid))) continue
      } else if (typeof v.bootId !== 'string' || !/^[a-f0-9]{64}$/i.test(v.bootId) || v.bootId !== health.bootId) {
        continue
      }
      v.url = url.origin
    } catch {
      continue
    }
    found.push({
      url: v.url as string,
      token: v.token,
      pid: v.pid,
      version: typeof v.version === 'string' ? v.version : '',
      botName: typeof v.botName === 'string' ? v.botName : '',
      orcaBotId: name !== SHARED_FILE && typeof v.orcaBotId === 'string' ? v.orcaBotId : null,
      configFile: typeof v.configFile === 'string' ? v.configFile : null,
      ...(name === SHARED_FILE ? { bots: botsOf(v.bots) } : {})
    })
  }
  return found
}

/** The process of a relay with this relay.toml that holds its port without answering, or null. */
export async function unansweringRelay(sys: Sys, configFile: string): Promise<number | null> {
  const dir = relayPaths(sys).discoveryDir
  for (const name of await sys.list(dir)) {
    if (!DISCOVERY.test(name)) continue
    try {
      const v = JSON.parse(await sys.readDiscovery(pathsOf(sys).join(dir, name))) as Record<string, unknown>
      if (typeof v.configFile !== 'string' || comparablePath(sys, v.configFile) !== comparablePath(sys, configFile)) continue
      // A file left by a crash names a process that no longer listens.
      if (typeof v.pid === 'number' && v.pid > 0 && (await sys.ownsListener(new URL(String(v.url)), v.pid))) return v.pid
    } catch {
      // Not a discovery file.
    }
  }
  return null
}

/** Deletes what a relay that was ended without its normal stop leaves for others to find it by. */
export async function clearDiscovery(sys: Sys, configFile: string): Promise<void> {
  const dir = relayPaths(sys).discoveryDir
  for (const name of await sys.list(dir)) {
    if (!DISCOVERY.test(name)) continue
    const file = pathsOf(sys).join(dir, name)
    let v: Record<string, unknown>
    try {
      v = JSON.parse(await sys.readDiscovery(file)) as Record<string, unknown>
      if (typeof v.configFile !== 'string' || comparablePath(sys, v.configFile) !== comparablePath(sys, configFile)) continue
      if (typeof v.pid === 'number' && v.pid > 0 && (await sys.ownsListener(new URL(String(v.url)), v.pid))) continue
    } catch {
      continue
    }
    await sys.remove(file)
  }
}

/**
 * The orca-relay version a program reports (`orca-relay paths`), or null for one too old to
 * have it: the plugin needs the discovery file, named services and `init --orca-bot-id`.
 */
export async function binaryVersion(sys: Sys, bin: string): Promise<string | null> {
  return (await binaryInfo(sys, bin))?.version ?? null
}

export async function binaryInfo(sys: Sys, bin: string): Promise<{ version: string; transcriptionSetup: boolean; transcriptionCli: boolean; mcpExactBot: boolean; severalBots: boolean; databaseVersion: number | null } | null> {
  const r = await sys.run(bin, ['paths'], 10000, managedEnv(sys))
  if (r.code !== 0) return null
  try {
    const v = JSON.parse(r.stdout) as { version?: unknown; databaseVersion?: unknown; features?: { transcriptionSetup?: unknown; transcriptionCli?: unknown; mcpExactBot?: unknown; severalBots?: unknown } }
    return typeof v.version === 'string'
      ? { version: v.version, transcriptionSetup: v.features?.transcriptionSetup === true, transcriptionCli: v.features?.transcriptionCli === true, mcpExactBot: v.features?.mcpExactBot === true,
          severalBots: v.features?.severalBots === true, databaseVersion: typeof v.databaseVersion === 'number' ? v.databaseVersion : null }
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
  const bin = relayPaths(sys).binDir
  const releases = join(bin, 'releases')
  for (const version of (await sys.list(releases)).filter((name) => /^\d+\.\d+\.\d+$/.test(name))
    .sort((a, b) => olderVersion(a, b) ? 1 : olderVersion(b, a) ? -1 : 0)) {
    const folder = join(releases, version)
    if (await findRelease(sys, folder)) {
      candidates.push(join(folder, exe(sys, 'orca-relay')))
    }
  }
  const own = join(bin, exe(sys, 'orca-relay'))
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

/** Whether the program a relay is pinned to is still on disk (its folder is listed: nothing is read). */
export async function programThere(sys: Sys, program: string): Promise<boolean> {
  const { basename, dirname } = pathsOf(sys)
  return (await sys.list(dirname(program))).includes(basename(program))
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

async function releaseMetadata(response: Response): Promise<Release> {
  const reader = response.body?.getReader()
  if (!reader) throw new RelayError('The release response was empty.')
  const decoder = new TextDecoder()
  let size = 0
  let body = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return JSON.parse(body + decoder.decode()) as Release
      size += value.length
      if (size > 1024 ** 2) throw new RelayError('The release metadata exceeds 1 MiB.')
      body += decoder.decode(value, { stream: true })
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}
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
  const release = await releaseMetadata(res)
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
    headers: { accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(5000)
  })
  if (res.status === 404) throw new RelayError(`Release ${tag}, the one this plugin version needs, is not published yet. Try again later.`)
  if (!res.ok) throw new RelayError(`Could not read the release ${tag} from GitHub (HTTP ${res.status}). Try again later.`)
  const release = await releaseMetadata(res)
  const archive = checkedArchive(sys, version, release)
  if (!archive || release.draft || release.prerelease) {
    throw new RelayError(`Release ${tag} has no checked download for this computer (${t.target}) yet. ` +
      'Its files appear some minutes after the release: try again later.')
  }
  const { join } = pathsOf(sys)
  const parent = join(relayPaths(sys).binDir, 'releases')
  const bin = join(parent, version)
  const program = join(bin, exe(sys, 'orca-relay'))
  if (!(await findRelease(sys, bin))) {
    const staged = await stageRelease(sys, archive, parent)
    const folder = pathsOf(sys).dirname(staged)
    try {
      const there = await sys.list(bin)
      if (there.length === 0) {
        await sys.rename(folder, bin)
      } else {
        // Some of it is still there, perhaps running: only what is missing is put next to it.
        for (const name of ['whatsmeow-connector', 'orca-relay'].map((n) => exe(sys, n))) {
          if (!there.includes(name)) await sys.rename(join(folder, name), join(bin, name))
        }
      }
    } finally {
      await sys.remove(folder)
    }
  }
  if (sys.platform === 'win32') await editUserPath(sys, bin)
  else await linkIntoLocalBin(sys, program)
  return program
}

/** Whether a release folder holds both programs. */
async function findRelease(sys: Sys, folder: string): Promise<boolean> {
  const files = await sys.list(folder)
  return ['whatsmeow-connector', 'orca-relay'].every((name) => files.includes(exe(sys, name)))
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
      const folder = name.replace(/\.(zip|tar\.gz)$/, '')
      const members = ['orca-relay', 'whatsmeow-connector'].map((program) => `${folder}/${exe(sys, program)}`)
      const x = await sys.run('tar', ['-xf', file.path, '-C', out, ...members], 120000)
      if (x.code !== 0) throw new RelayError(`Could not unpack ${name}: ${x.stderr.trim()}`)
      for (const program of ['orca-relay', 'whatsmeow-connector']) {
        await sys.copy(join(out, folder, exe(sys, program)), join(bin, exe(sys, program)))
      }
      return join(bin, exe(sys, 'orca-relay'))
    } finally {
      await sys.remove(out)
    }
  } finally {
    await sys.remove(file.dir)
  }
}

/** A verified release in this relay's own data folder, with the shared program left alone. */
export function stageRelayUpgrade(sys: Sys, archive: Archive, dataDir: string): Promise<string> {
  return stageRelease(sys, archive, pathsOf(sys).join(dataDir, 'programs'))
}

async function stageRelease(sys: Sys, archive: Archive, parent: string): Promise<string> {
  const { join } = pathsOf(sys)
  const folder = join(parent, `${archive.version}-${randomUUID()}`)
  try {
    const binary = await unpackBinary(sys, archive, folder)
    const info = await binaryInfo(sys, binary)
    if (!info) {
      throw new RelayError('The downloaded orca-relay does not start on this computer, so nothing was installed.' +
        (sys.platform === 'linux' ? ' It needs glibc 2.35 or newer (Ubuntu 22.04, Debian 12).' : ''))
    }
    if (info.version !== archive.version || !info.transcriptionSetup) {
      throw new RelayError('The published archive does not provide the required relay compatibility API.')
    }
    const connector = await sys.run(join(folder, exe(sys, 'whatsmeow-connector')), ['--version'], 10000, managedEnv(sys))
    if (connector.code !== 0 || connector.stdout.trim() !== `whatsmeow-connector ${archive.version}`) {
      throw new RelayError('The published archive does not contain the expected WhatsApp connector.')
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

/** Where Install puts orca-relay, what it changes on the PATH, and whether something is there. */
export async function ownPrograms(sys: Sys): Promise<{ folder: string; path: string; installed: boolean }> {
  const folder = relayPaths(sys).binDir
  return {
    folder,
    path: sys.platform === 'win32' ? 'your user PATH' : localLink(sys),
    installed: (await sys.list(folder)).length > 0
  }
}

/**
 * Undoes Install: the program folder first, then the PATH entry or link, when it is ours. Until the
 * programs are gone nothing else changes, and doing it again goes on from there.
 */
export async function removePrograms(sys: Sys): Promise<void> {
  const { folder } = await ownPrograms(sys)
  const linked = sys.platform !== 'win32' && (await linkIsOurs(sys))
  try {
    await removeFolder(sys, folder,
      'Close the open chats of your bots, which run orca-relay as their tool, and any relay you started yourself.')
  } catch (err) {
    throw new RelayError(`Could not remove orca-relay: ${err instanceof Error ? err.message : String(err)} ` +
      `Then press Remove orca-relay again to finish. ${sys.platform === 'win32' ? 'Your PATH' : 'The link to it'} was not changed yet.`, 'conflict')
  }
  try {
    if (sys.platform === 'win32') await editUserPath(sys, null)
    else if (linked) await sys.remove(localLink(sys))
  } catch {
    throw new RelayError(`The programs are gone, but ${sys.platform === 'win32' ? 'their entry in your user PATH' : `the link ${localLink(sys)}`} ` +
      'could not be removed. Press Remove orca-relay again to finish.', 'conflict')
  }
}

const localLink = (sys: Sys) => pathsOf(sys).join(sys.home, '.local', 'bin', 'orca-relay')

async function linkIsOurs(sys: Sys): Promise<boolean> {
  // A link to a program that is gone has no real path, but still says where it led.
  const target = await sys.realPath(localLink(sys)).catch(async () => (await sys.run('readlink', [localLink(sys)], 5000)).stdout.trim())
  const bin = await sys.realPath(relayPaths(sys).binDir).catch(() => relayPaths(sys).binDir)
  return target.startsWith(pathsOf(sys).join(bin, '/'))
}

/** Makes `orca-relay` reachable as ~/.local/bin/orca-relay, unless one that is not ours is there. */
async function linkIntoLocalBin(sys: Sys, program: string): Promise<void> {
  const { join } = pathsOf(sys)
  const link = localLink(sys)
  if ((await sys.exists(link)) && !(await linkIsOurs(sys))) return
  await sys.makeDir(join(sys.home, '.local', 'bin'))
  await sys.run('ln', ['-sfn', program, link], 10000)
}

/**
 * Puts a release folder on the Windows user PATH (the registry value; new processes see it), in
 * place of the folders of earlier installs, so an older program is never found first. `null` only
 * takes those folders out.
 */
async function editUserPath(sys: Sys, dir: string | null): Promise<void> {
  const literal = (s: string) => `'${s.replace(/['\u2018-\u201b]/g, (quote) => quote.repeat(2))}'`
  const root = relayPaths(sys).binDir
  const read = `$root = ${literal(root)}; $p = [Environment]::GetEnvironmentVariable('Path', 'User'); `
  const keep =
    `$keep = @($p -split ';' | Where-Object { $_ -and $_.TrimEnd('\\') -ne $root -and -not $_.StartsWith($root + '\\releases\\', 'OrdinalIgnoreCase') }); `
  const write = (entries: string) => `[Environment]::SetEnvironmentVariable('Path', (${entries} -join ';'), 'User')`
  const script = dir === null
    ? `${read}if ($p) { ${keep}${write('$keep')} }`
    : `${read}$d = ${literal(dir)}; if (-not (($p -split ';') -contains $d)) { ${keep}${write('($keep + $d)')} }`
  const r = await sys.run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], 30000)
  if (r.code !== 0 && dir === null) throw new RelayError('Could not change the user PATH.')
}

/** Managed relays use only their own configuration. */
function managedEnv(sys: Sys) {
  return Object.fromEntries(Object.entries(sys.env).filter(([key]) => !/^RELAY_/i.test(key)))
}

/** The first free port from 7781 that no running relay uses. */
export async function freePort(sys: Sys, taken: number[]): Promise<number> {
  for (let port = 7781; port < 7881; port++) {
    if (!taken.includes(port) && (await sys.portFree(port))) return port
  }
  throw new RelayError('No free port between 7781 and 7880.')
}

async function relay(sys: Sys, bin: string, args: string[], what: string): Promise<void> {
  const r = await sys.run(bin, args, 120000, managedEnv(sys))
  if (r.code !== 0) {
    const why = (r.stderr || r.stdout).trim().split(/\r?\n/).slice(-1)[0] || `exit ${r.code}`
    throw new RelayError(`${what} failed: ${why}`)
  }
}

const withConfig = (m: Managed) => ['--config', m.configFile, '--no-env-file']

/** What a program says of a settings file (`orca-relay config check`), without starting it. */
export type CheckedConfig = {
  orcaBotId?: string
  stateDir?: string
  database?: string
  api?: { listen?: string }
  webhook?: { url?: string | null }
  /** A file for several bots. */
  bots?: { id: string; database?: string }[]
  problems?: { section: string; id: string; message: string; off: boolean }[]
}

/** Null: the program cannot use the file. */
export async function readConfig(sys: Sys, bin: string, configFile: string): Promise<CheckedConfig | null> {
  const r = await sys.run(bin, ['--config', configFile, '--no-env-file', 'config', 'check'], 10000, managedEnv(sys))
  if (r.code !== 0) return null
  try {
    return JSON.parse(r.stdout) as CheckedConfig
  } catch {
    return null
  }
}

export const comparablePath = (sys: Sys, path: string) => {
  const plain = pathsOf(sys).normalize(path).replace(/^\\\\\?\\/, '')
  return sys.platform === 'win32' ? plain.toLowerCase() : plain
}

/** Where a relay the panel made has its settings and its data (one folder on macOS). */
export function relayFolders(sys: Sys, instance: string): { configDir: string; dataDir: string } {
  if (!/^[a-z0-9-]{1,40}$/.test(instance)) throw new RelayError('This relay is not in the folder the panel made for it.', 'conflict')
  const { join } = pathsOf(sys)
  const { configDir, dataDir } = relayPaths(sys)
  return { configDir: join(configDir, 'bots', instance), dataDir: join(dataDir, 'bots', instance) }
}

/** The two folders of a relay the panel made, where they belong and not redirected elsewhere. */
async function managedFolders(sys: Sys, m: Managed, hasConfig = true): Promise<{ state: string }> {
  const { join } = pathsOf(sys)
  const { configDir, dataDir } = relayPaths(sys)
  const expectedConfig = join(configDir, 'bots', m.instance, 'relay.toml')
  const expectedState = join(dataDir, 'bots', m.instance)
  if (!/^[a-z0-9-]{1,40}$/.test(m.instance) || comparablePath(sys, m.configFile) !== comparablePath(sys, expectedConfig)) {
    throw new RelayError('This relay is not in its managed configuration folder.', 'conflict')
  }
  const resolvedConfig = await sys.realPath(expectedConfig).catch(() => '')
  const resolvedState = await sys.realPath(expectedState).catch(() => null)
  const configRoot = await sys.realPath(configDir).catch(() => configDir)
  const stateRoot = await sys.realPath(dataDir).catch(() => dataDir)
  // Without its relay.toml (a removal that stopped halfway) the folder itself is checked.
  const found = hasConfig ? resolvedConfig
    : join(await sys.realPath(join(configDir, 'bots', m.instance)).catch(() => join(configRoot, 'bots', m.instance)), 'relay.toml')
  if (comparablePath(sys, found) !== comparablePath(sys, join(configRoot, 'bots', m.instance, 'relay.toml')) ||
      (resolvedState && comparablePath(sys, resolvedState) !== comparablePath(sys, join(stateRoot, 'bots', m.instance)))) {
    throw new RelayError('The managed relay folders have been redirected.', 'conflict')
  }
  return { state: expectedState }
}

/**
 * That a relay about to be removed is this bot's, or the one for several. Its relay.toml says so (`text`; null: it is
 * gone, and then no relay can be using the folder), also when the program is gone or cannot load
 * the file. Answers what the program says of the file, or null when it cannot say.
 */
export async function managedRelayOwner(sys: Sys, bin: string | null, botId: string, m: Managed, text: string | null): Promise<CheckedConfig | null> {
  const { state } = await managedFolders(sys, m, text !== null)
  if (text === null) return null
  const loaded = bin ? await readConfig(sys, bin, m.configFile) : null
  const config: CheckedConfig = loaded ?? {
    ...(webhooksOfConfig(text)?.every((h) => h.id) && /^\s*version\s*=\s*2\s*$/m.test(text) ? { bots: [] } : {}),
    orcaBotId: /^\s*orca_bot_id\s*=\s*["']([^"'\\]+)["']/m.exec(text.split(/^\s*\[/m)[0])?.[1], stateDir: state
  }
  if (!belongs(config, botId) || typeof config.stateDir !== 'string' ||
      comparablePath(sys, config.stateDir) !== comparablePath(sys, state)) {
    throw new RelayError(notOurs(botId), 'conflict')
  }
  return loaded
}

const notOurs = (key: string) => key === SHARED ? 'The settings file of the shared relay cannot be used as it is: see its log, or correct it.'
  : 'Could not verify that this managed relay belongs to the selected bot.'

/** Whether these are the settings of this bot's relay, or of the one for several (`SHARED`). */
const belongs = (config: CheckedConfig, key: string) => (key === SHARED ? Array.isArray(config.bots) : config.orcaBotId === key)

/** Legacy records keep their original config, state, port, and service registration. */
export async function verifyManagedRelay(sys: Sys, bin: string, botId: string, m: Managed): Promise<void> {
  const { state: expectedState } = await managedFolders(sys, m)
  const config = await readConfig(sys, bin, m.configFile)
  if (!config || !belongs(config, botId) || typeof config.stateDir !== 'string' ||
      comparablePath(sys, config.stateDir) !== comparablePath(sys, expectedState) ||
      config.api?.listen !== `127.0.0.1:${m.port}`) {
    throw new RelayError(notOurs(botId), 'conflict')
  }
}

/** The one folder, besides received files, that a bot sends files from (in its home folder). */
export const outboxOf = (sys: Sys, botHome: string) => pathsOf(sys).join(botHome, 'outbox')

/** The service name, and the folder, of the relay for several bots. */
const SHARED_INSTANCE = 'shared'

/** Where the relay for several bots has its settings and its data. */
export function sharedFolders(sys: Sys): { configFile: string; dataDir: string } {
  const { join } = pathsOf(sys)
  const paths = relayPaths(sys)
  return { configFile: join(paths.configDir, 'bots', SHARED_INSTANCE, 'relay.toml'), dataDir: join(paths.dataDir, 'bots', SHARED_INSTANCE) }
}

/**
 * What the plugin knows of the relay for several bots. It is next to that relay's data, not in the
 * plugin's storage: every Orca profile of this user has the same one.
 */
export const recordFile = (sys: Sys) => pathsOf(sys).join(sharedFolders(sys).dataDir, 'panel.json')

/** Tries again for a moment: on Windows a file cannot be replaced while something reads it, nor read
 *  while it is being replaced. */
export async function patiently<T>(sys: Sys, work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work()
    } catch (err) {
      if (attempt >= 40 || !['EPERM', 'EBUSY', 'EACCES'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err
      await sys.sleep(50)
    }
  }
}

/** Null: there is none. One that is there and cannot be read is an error: taken for none, its relay
 *  would be set up a second time. */
export async function readShared(sys: Sys): Promise<Managed | null> {
  const file = recordFile(sys)
  const unreadable = (why: string) => new RelayError(`What this panel noted about the shared relay cannot be read, so the relay was left as it is (${why}). ` +
    `The file is ${file}. If it stays like this, move that file away; the relay then runs on, but this panel does not look after it.`, 'conflict')
  let text: string
  try {
    text = await patiently(sys, () => sys.readText(file))
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw unreadable(code ?? 'unknown error')
  }
  let m: Partial<Managed> | null = null
  try {
    m = JSON.parse(text) as Partial<Managed> | null
  } catch {
    // Said below.
  }
  if (!m || (m.mode !== 'orca' && m.mode !== 'service') || !Number.isInteger(m.port)) throw unreadable('it is damaged')
  // Where it is was never a choice, so the file does not get to say it.
  return { ...m, instance: SHARED_INSTANCE, configFile: sharedFolders(sys).configFile } as Managed
}

async function replaceShared(sys: Sys, m: Managed | null): Promise<void> {
  const file = recordFile(sys)
  if (!m) return patiently(sys, () => sys.remove(file))
  const { instance: _always, configFile: _the, ...record } = m
  await sys.makeDir(pathsOf(sys).dirname(file))
  // A name of its own: another Orca profile may save at the same time.
  const next = `${file}.${randomUUID()}.new`
  try {
    await sys.writeText(next, JSON.stringify(record))
    await patiently(sys, () => sys.rename(next, file))
  } catch (err) {
    await sys.remove(next).catch(() => undefined)
    throw err
  }
}

/** Saves of the record, one after the other. */
let sharedSaves: Promise<unknown> = Promise.resolve()

function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const mine = sharedSaves.then(work)
  sharedSaves = mine.catch(() => undefined)
  return mine
}

export const writeShared = (sys: Sys, m: Managed | null): Promise<void> => inTurn(() => replaceShared(sys, m))

/** Changes what the record says now, whoever saved it last. Without one there is nothing to change. */
export const changeShared = (sys: Sys, change: (m: Managed) => Managed): Promise<void> => inTurn(async () => {
  const m = await readShared(sys)
  if (m) await replaceShared(sys, change(m))
})

/** What the plugin reads of a move in the notes of the relay for several. */
export type MoveRecord = { id: string; stage: 'going' | 'here' | 'back'; bot: { id: string; name: string }; config: string; connections: { old: string; new: string }[] }

/** A record of a move, when the text is one. The relay decides the same way (`parse` in
 *  `relay-server/src/moves.rs`; both are tested with its `tests/move-records.json`). */
export function moveRecord(text: string, id: string): MoveRecord | null {
  type Fields = Record<string, unknown>
  const isText = (v: unknown): v is string => typeof v === 'string'
  const orNone = (v: unknown, is: (v: unknown) => boolean) => v === undefined || v === null || is(v)
  const fields = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v)
  const address = (v: unknown) => {
    const port = isText(v) ? /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:.]+\]):(\d{1,5})$/i.exec(v)?.[1] : undefined
    return port !== undefined && Number(port) <= 65535
  }
  let r: unknown
  try {
    r = JSON.parse(text)
  } catch {
    return null
  }
  const whole = fields(r) && r.id === id && ['going', 'here', 'back'].includes(r.stage as string) &&
    fields(r.bot) && isText(r.bot.id) && isText(r.bot.name) && typeof r.bot.comes === 'boolean' &&
    (r.bot.send_dirs === undefined || (Array.isArray(r.bot.send_dirs) && r.bot.send_dirs.every(isText))) &&
    isText(r.config) && typeof r.copied === 'boolean' &&
    Array.isArray(r.connections) && r.connections.every((c) => fields(c) && isText(c.old) && isText(c.new) && orNone(c.account, isText)) &&
    orNone(r.door, (d) => fields(d) && address(d.address) && orNone(d.token, isText)) && orNone(r.settings, isText) && orNone(r.original, isText)
  return whole ? r as MoveRecord : null
}

/**
 * The moves by the relay's own notes, which are there also while it does not run. Each has a copy
 * for when one file is damaged; `unreadable`: the files where neither says what became of the move.
 */
export async function moveRecords(sys: Sys): Promise<{ records: MoveRecord[]; unreadable: string[] }> {
  const { join } = pathsOf(sys)
  const folder = join(sharedFolders(sys).dataDir, 'moves')
  const records: MoveRecord[] = []
  const unreadable: string[] = []
  for (const name of (await sys.list(folder)).sort()) {
    if (!name.endsWith('.json')) continue
    const file = join(folder, name)
    const read = async (path: string) => moveRecord(await patiently(sys, () => sys.readText(path)), name.slice(0, -'.json'.length))
    try {
      const r = await read(file).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') throw err
        return null
      }) ?? await read(`${file}.copy`).catch(() => null)
      if (r) records.push(r)
      // Forgotten since the folder was read: the relay deletes the copy first.
      else if (await sys.exists(file)) unreadable.push(file)
    } catch {
      // Forgotten too.
    }
  }
  return { records, unreadable }
}

/** The bots in the settings of the relay for several, for while it does not run. */
export async function sharedBots(sys: Sys): Promise<{ id: string; name: string }[]> {
  const hooks = webhooksOfConfig(await sys.readText(sharedFolders(sys).configFile).catch(() => '')) ?? []
  return hooks.flatMap(({ id, bot }) => (id ? [{ id, name: bot ?? id }] : []))
}

/**
 * Writes the relay.toml of the relay for several bots, still without any. One that is there without
 * a record is only used while it is empty: its bots would be back without anybody asking for them.
 */
export async function createShared(sys: Sys, bin: string, mode: RelayMode, taken: number[]): Promise<Managed> {
  const { configFile, dataDir } = sharedFolders(sys)
  const m = { instance: SHARED_INSTANCE, configFile, mode }
  if (await sys.exists(configFile)) {
    const text = await sys.readText(configFile)
    const bots = webhooksOfConfig(text)
    if (!bots || bots.length || /^\s*\[\[\s*connection\s*\]\]/m.test(text)) {
      const names = (bots ?? []).flatMap(({ id, bot }) => bot ?? id ?? []).join(', ')
      throw new RelayError(`Settings of an earlier shared relay${names ? ` with ${names}` : ''} are still in ${configFile}, so nothing was set up. ` +
        `To begin anew, move that file and the folder ${dataDir} away. To keep that relay, start it yourself with orca-relay.`, 'conflict')
    }
    const port = Number(/^127\.0\.0\.1:(\d+)$/.exec((await readConfig(sys, bin, configFile))?.api?.listen ?? '')?.[1])
    if (taken.includes(port)) throw new RelayError(`Another relay uses port ${port} of the shared relay.`, 'conflict')
    const saved = { ...m, port }
    await verifyManagedRelay(sys, bin, SHARED, saved)
    return saved
  }
  const port = await freePort(sys, taken)
  await sys.makeDir(pathsOf(sys).dirname(configFile))
  await relay(sys, bin, ['init', '--shared', '--path', configFile, '--state-dir', dataDir, '--listen', `127.0.0.1:${port}`], 'Writing relay.toml')
  const made = { ...m, port }
  await verifyManagedRelay(sys, bin, SHARED, made)
  return made
}

export async function installService(sys: Sys, bin: string, m: Managed): Promise<void> {
  // One registered before goes first: launchd refuses to load a service that it still has.
  await uninstallService(sys, bin, m).catch(() => undefined)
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
      redirect: 'error',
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
    const child = this.sys.start(bin, [...withConfig(m), 'run', '--exit-with-stdin', '--log-file', logFile], undefined, managedEnv(this.sys))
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

  /** Ends one relay at once: nothing it still holds is sent anywhere. */
  async end(botId: string): Promise<void> {
    this.retrying.delete(botId)
    const entry = this.children.get(botId)
    if (!entry) return
    entry.stopping = true
    const exited = new Promise<void>((resolve) => entry.child.onExit(() => resolve()))
    await entry.child.killTree()
    await Promise.race([exited, this.sys.sleep(5000)])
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
