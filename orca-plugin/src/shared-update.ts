// Another program for the relay of several bots, with a way back. It serves every bot, so an update
// that goes wrong must not silence them: the new program first shows that it can use the settings,
// then has to bring back every bot and connection that worked. Otherwise the old one runs again.
import { comparablePath, readConfig, sharedFolders, binaryInfo, verifyLocalBinary, type CheckedConfig, type Instance, type Managed, type Program } from './local'
import type { RelayInfo } from './protocol'
import { RelayError } from './relay'
import { pathsOf, type Sys } from './system'

/** What an update does with the relay; the worker knows how. */
export type UpdateTools = {
  sys: Sys
  /** How long the new program has to bring everything back. */
  waitMs: number
  save(m: Managed): Promise<void>
  start(m: Managed): Promise<void>
  stop(m: Managed): Promise<void>
  running(m: Managed): Promise<Instance | undefined>
  info(relay: Instance): Promise<RelayInfo>
}

/** While this file is there the relay takes no message (`trial.rs`). */
const markerOf = (sys: Sys) => pathsOf(sys).join(sharedFolders(sys).dataDir, 'checking-update')

const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).trim().replace(/[.!]?$/, '.')

/** The bots that run and the connections that are connected. */
function working(info: RelayInfo): Set<string> {
  return new Set([
    ...(info.bots ?? []).filter((b) => b.running).map((b) => `bot ${b.name}`),
    ...info.connectors.filter((c) => c.enabled && c.state === 'connected').map((c) => `connection ${c.id}`)
  ])
}

/** Every database of the relay: one for the connections, and one for each bot. */
const databases = (config: CheckedConfig) =>
  [config.database, ...(config.bots ?? []).map((b) => b.database)].filter((file) => typeof file === 'string')

const PARTS = ['', '-wal', '-shm']

async function copyThere(sys: Sys, from: string, to: string): Promise<void> {
  const { dirname, basename } = pathsOf(sys)
  const there = await sys.list(dirname(from))
  for (const part of PARTS) {
    if (there.includes(`${basename(from)}${part}`)) await sys.copy(`${from}${part}`, `${to}${part}`)
  }
}

/** Waits until the process is gone: only then are its databases whole, and its program free. */
export async function ended(sys: Sys, pid: number | undefined): Promise<void> {
  if (!pid) return
  for (let waited = 0; waited < 60000; waited += 250) {
    if (!sys.alive(pid)) return
    await sys.sleep(250)
  }
  throw new RelayError(`The relay (process ${pid}) did not end.`, 'conflict')
}

async function stopped(t: UpdateTools, m: Managed): Promise<void> {
  const pid = (await t.running(m))?.pid
  await t.stop(m)
  await ended(t.sys, pid)
}

/** This relay with that program. A logon service names its program, so it is registered again. */
function withProgram(m: Managed, program: Program): Managed {
  const { binary: _b, binaryVersion: _v, binarySha256: _s, ...rest } = m
  return { ...rest, ...program, ...(m.mode === 'service' ? { needsServiceInstall: true } : {}) }
}

/** The record once an update is over, either way. */
function settled(m: Managed, program: Program): Managed {
  const { updating: _over, updateError: _before, needsServiceInstall: _done, ...rest } = withProgram(m, program)
  return { ...rest, stopped: false }
}

/** Puts the copies back. They only fit while no bot took a message since: the marker says so. */
async function restore(sys: Sys, config: CheckedConfig, backup: string): Promise<void> {
  const { join } = pathsOf(sys)
  for (const [i, file] of databases(config).entries()) {
    for (const part of PARTS) await sys.remove(`${file}${part}`)
    await copyThere(sys, join(backup, `${i}.db`), file)
  }
}

/** Back to the program from before. Throws when that does not run either. */
async function goBack(t: UpdateTools, m: Managed): Promise<void> {
  const { sys } = t
  const { from, to, backup } = m.updating!
  await stopped(t, withProgram(m, to)).catch(async (err) => {
    // A service that was never registered cannot be stopped; what still runs can only be this relay.
    if (await t.running(m)) throw err
  })
  if (backup) {
    const config = await readConfig(sys, from.binary!, m.configFile)
    if (!config) throw new RelayError('The previous program cannot read the settings any more.')
    await restore(sys, config, backup)
  }
  // Settled before the marker goes: should the start fail, Start tries the previous one again.
  const { updating: _over, ...previous } = withProgram(m, from)
  await t.save(previous)
  await sys.remove(markerOf(sys))
  await t.start(previous)
  if (!(await comesBack(t, previous, null))) throw new RelayError('The previous program did not answer.')
  await t.save(settled(m, from))
  if (backup) await sys.remove(backup).catch(() => undefined)
}

/** Waits for the relay to answer, with this version, and with all that worked before. Null: any
 *  answer will do. Answers what is missing, for the message, or true. */
async function comesBack(t: UpdateTools, m: Managed, expected: { version: string; working: Set<string> } | null): Promise<true | string | false> {
  let missing: string | false = false
  for (let waited = 0; waited <= t.waitMs; waited += 500) {
    const live = await t.running(m)
    const info = live && await t.info(live).catch(() => null)
    if (info) {
      if (!expected) return true
      const now = working(info)
      const lost = [...expected.working].filter((part) => !now.has(part))
      if (info.version !== expected.version) missing = `it runs version ${info.version}`
      else if (!lost.length) return true
      else missing = `${lost.join(', ')} did not come back`
    }
    await t.sys.sleep(500)
  }
  return missing
}

/** What the new program would switch off that the old one uses. */
function refusals(before: CheckedConfig | null, after: CheckedConfig): string[] {
  const known = new Set((before?.problems ?? []).filter((p) => p.off).map((p) => `${p.section} ${p.id}`))
  return (after.problems ?? []).filter((p) => p.off && !known.has(`${p.section} ${p.id}`)).map((p) => `${p.section} ${p.id}: ${p.message}`)
}

/** Replaces the program of the running relay. When it throws, the previous one runs again, unless
 *  the message says otherwise. */
export async function updateShared(t: UpdateTools, m: Managed, from: Program, to: Program): Promise<void> {
  const { sys } = t
  const { join } = pathsOf(sys)
  const live = await t.running(m)
  if (!live) throw new RelayError('The relay is not running, so an update could not be checked. Start it first.', 'conflict')
  const [before, after, oldInfo, newInfo] = await Promise.all([
    readConfig(sys, from.binary!, m.configFile), readConfig(sys, to.binary!, m.configFile),
    binaryInfo(sys, from.binary!), binaryInfo(sys, to.binary!)
  ])
  const same = after?.stateDir && comparablePath(sys, after.stateDir) === comparablePath(sys, sharedFolders(sys).dataDir)
  if (!after?.bots || !same || !newInfo?.severalBots) throw new RelayError('The new program cannot use the settings of this relay, so nothing was changed.')
  const refused = refusals(before, after)
  if (refused.length) throw new RelayError(`The new program would switch off parts of this relay, so nothing was changed: ${refused.join('; ')}`)
  const worked = working(await t.info(live))
  // Two programs that do not say, or do not agree, how their databases look: better one copy too many.
  const changes = !oldInfo?.databaseVersion || oldInfo.databaseVersion !== newInfo.databaseVersion
  const backup = changes ? join(sharedFolders(sys).dataDir, 'before-update') : undefined
  let updating: Managed = { ...m, updating: { from, to } }
  let changed = false
  try {
    await t.save(updating)
    changed = true
    await stopped(t, m)
    if (backup) {
      await sys.remove(backup)
      for (const [i, file] of databases(after).entries()) await copyThere(sys, file, join(backup, `${i}.db`))
      await sys.writeText(markerOf(sys), '')
      // Only now: a copy that is not whole must never be put back.
      updating = { ...m, updating: { from, to, backup } }
      await t.save(updating)
    }
    await verifyLocalBinary(sys, to.binary!, to.binarySha256)
    const next = withProgram(m, to)
    await t.start(next)
    const back = await comesBack(t, next, { version: to.binaryVersion!, working: worked })
    if (back !== true) throw new RelayError(back ? `With the new program ${back}.` : 'The new program did not answer.')
  } catch (err) {
    if (!changed) throw err
    await goBack(t, updating).catch((again) => {
      throw new RelayError(`The update failed: ${message(err)} The previous program could not be started again either: ${message(again)} Press Start to try again.`)
    })
    throw new RelayError(`The update was taken back, and the previous version runs again. ${message(err)}`)
  }
  await t.save(settled(m, to))
  await sys.remove(markerOf(sys))
  if (backup) await sys.remove(backup).catch(() => undefined)
}

/** After Orca was closed in the middle of an update. Answers what was done, for the log, and
 *  whether that was going back. */
export async function recoverUpdate(t: UpdateTools, m: Managed): Promise<{ note: string; back: boolean }> {
  const { to, backup } = m.updating!
  if (backup && !(await t.sys.exists(markerOf(t.sys)))) {
    // The new program was never stopped, and its bots took messages since: the copies lack them.
    await t.save(settled(m, to))
    const live = await t.running(m)
    if (!live) await t.start(withProgram(m, to))
    await t.sys.remove(backup).catch(() => undefined)
    return { note: 'the update of the shared relay had gone through before Orca was closed', back: false }
  }
  await goBack(t, m)
  return { note: 'an update of the shared relay had not finished, so the previous version runs again', back: true }
}
