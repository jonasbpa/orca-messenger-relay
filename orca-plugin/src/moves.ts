// Moves a relay of one bot into the relay for several, and back. The relay carries the settings, the
// login and the data (`relay-server/src/moves.rs`); here the old relay is stopped before and started
// after going back. Each step is written down first, so a move that Orca was closed in the middle of
// is finished or taken back at the next start. A bot must end up in one of the two relays, running.
import { randomUUID } from 'node:crypto'
import { binaryInfo, comparablePath, findBinary, programThere, relayFolders, stopRunning, unansweringRelay, type Instance, type Managed } from './local'
import type { MoveRow, RelayMove } from './protocol'
import { RelayError } from './relay'
import { portReleased, removeFolder } from './removal'
import { ended } from './shared-update'
import { SHARED } from './shown'
import { pathsOf, type Sys } from './system'

/** What the plugin keeps of a move, by the settings file of the old relay. */
export type Moved = Pick<MoveRow, 'botId' | 'bot' | 'state' | 'port' | 'error'> & {
  /** The old relay as the panel ran it; without it, its owner ran it. */
  managed?: Managed
}

/** What a move needs of the worker. */
export type MoveTools = {
  sys: Sys
  /** How long the relay may take to finish a move whose answer was lost, or to settle one at its start. */
  waitMs: number
  moves(): Promise<Record<string, Moved>>
  save(config: string, entry: Moved | null): Promise<void>
  managed(): Promise<Record<string, Managed>>
  saveManaged(botId: string, m: Managed | null): Promise<void>
  /** Starts the old relay and waits until it answers. */
  start(botId: string, m: Managed): Promise<void>
  stop(botId: string, m: Managed): Promise<void>
  uninstall(m: Managed): Promise<void>
  running(m: Managed): Promise<Instance | undefined>
  /** The moves the relay for several knows of; null: it does not answer. */
  relayMoves(): Promise<RelayMove[] | null>
  bring(config: string, botId: string): Promise<unknown>
  back(id: string): Promise<string[]>
  giveTool(botId: string): void
  changed(): void
}

const text = (err: unknown) => (err instanceof Error ? err.message : String(err)).replace(/^The relay refused: /, '').trim().replace(/[.!]?$/, '.')

/** The move of this settings file in a list of the relay. */
export const moveOf = (sys: Sys, moves: readonly RelayMove[] | null | undefined, config: string) =>
  moves?.find((m) => comparablePath(sys, m.config) === comparablePath(sys, config))

/** How the relay left a move once it is done with it. `away`: it does not answer. */
async function outcome(t: MoveTools, config: string, waitMs: number): Promise<'here' | 'gone' | 'stuck' | 'away'> {
  let seen: 'stuck' | 'away' = 'away'
  for (let waited = 0; ; waited += 1000) {
    const moves = await t.relayMoves().catch(() => null)
    if (moves) {
      const move = moveOf(t.sys, moves, config)
      if (!move) return 'gone'
      if (!move.unfinished) return 'here'
      seen = 'stuck'
    }
    if (waited >= waitMs) return seen
    await t.sys.sleep(1000)
  }
}

/** The relay said no, so it is done; without an answer it may still be at it. */
const waitAfter = (t: MoveTools, err: unknown) => (err instanceof RelayError && err.httpStatus !== undefined ? 0 : t.waitMs)

/**
 * The old relay with a program that can open its databases: the shared relay had them open, and may
 * have given them a newer form. Its program is then copied, so the old relay keeps one of its own.
 */
async function withFittingProgram(t: MoveTools, m: Managed): Promise<Managed> {
  const { sys } = t
  const { join, dirname, basename } = pathsOf(sys)
  const shared = (await t.managed())[SHARED]
  const own = m.binary ?? await findBinary(sys)
  if (!shared?.binary || shared.binary === own || !(await programThere(sys, shared.binary))) return m
  const [mine, theirs] = await Promise.all([own && programThere(sys, own).then((there) => (there ? binaryInfo(sys, own) : null)), binaryInfo(sys, shared.binary)])
  if (!theirs || (mine && mine.databaseVersion !== null && mine.databaseVersion === theirs.databaseVersion)) return m
  const folder = join(relayFolders(sys, m.instance).dataDir, 'programs', `moved-${randomUUID()}`)
  const from = dirname(shared.binary)
  for (const name of await sys.list(from)) {
    if (name === basename(shared.binary) || /^whatsmeow-connector(\.exe)?$/.test(name)) await sys.copy(join(from, name), join(folder, name))
  }
  const { binarySha256: _before, ...rest } = m
  return { ...rest, binary: join(folder, basename(shared.binary)), binaryVersion: theirs.version, ...(shared.binarySha256 ? { binarySha256: shared.binarySha256 } : {}) }
}

/** The old relay is the bot's again. One the owner ran waits for the owner. */
async function ownAgain(t: MoveTools, config: string, entry: Moved, why?: string): Promise<void> {
  const { botId, managed: m, state } = entry
  if (!m) {
    await t.save(config, state === 'undoing' ? null : { ...entry, state: 'waiting', ...(why ? { error: why } : {}) })
    return
  }
  const live = await t.running(m)
  const { moveError: _before, ...rest } = live ? m : await withFittingProgram(t, m)
  const stays = !!m.stopped && state === 'moving'
  const next: Managed = { ...rest, stopped: stays, ...(!live && m.mode === 'service' ? { needsServiceInstall: true } : {}), ...(why ? { moveError: why } : {}) }
  // Known as a relay again before anything of the move is forgotten.
  await t.saveManaged(botId, next)
  await t.save(config, null)
  if (!live && !stays) {
    // The relay for several just let go of this port.
    await portReleased(t.sys, m.port)
    await t.start(botId, next)
    await t.saveManaged(botId, { ...next, needsServiceInstall: false })
  }
  t.giveTool(botId)
}

/** Stops the old relay for good: nothing may start it again while the login is on its way. */
async function halt(t: MoveTools, config: string, entry: Moved, m: Managed): Promise<void> {
  const { sys } = t
  const live = await t.running(m)
  if (live) await t.stop(entry.botId, m)
  if (m.mode === 'service' || m.serviceLeft) {
    await t.uninstall(m)
    const { serviceLeft: _gone, ...rest } = m
    entry.managed = { ...rest, needsServiceInstall: m.mode === 'service' }
    await t.save(config, entry)
  }
  const still = await t.running(m)
  if (still && !(await stopRunning(sys, still, m.port))) throw new RelayError('The relay did not stop.')
  await ended(sys, live?.pid)
  const pid = await unansweringRelay(sys, m.configFile)
  if (pid) throw new RelayError(`The relay runs without answering (process ${pid}). End that process first.`)
  if (!(await portReleased(sys, m.port))) throw new RelayError(`Port ${m.port} of the relay is still in use.`)
}

async function arrived(t: MoveTools, config: string, entry: Moved): Promise<void> {
  const { error: _over, ...rest } = entry
  await t.save(config, { ...rest, state: 'moved' })
  if (entry.managed && (await t.managed())[entry.botId]?.configFile === entry.managed.configFile) await t.saveManaged(entry.botId, null)
  t.giveTool(entry.botId)
}

const STUCK = 'The move did not finish. Press Go back to try again to undo it.'
const AWAY = 'The move did not finish, and the shared relay does not answer. Start the shared relay, then press Go back.'

/** Moves a relay whose move was checked. When it throws, the old relay runs again, unless the
 *  message says otherwise. */
export async function moveIn(t: MoveTools, config: string, before: Moved): Promise<void> {
  const { error: _last, ...rest } = before
  const entry: Moved = { ...rest, state: 'moving' }
  const name = `${entry.bot}’s relay`
  await t.save(config, entry)
  if (entry.managed) await t.saveManaged(entry.botId, null)
  t.changed()
  let asked = false
  try {
    if (entry.managed) await halt(t, config, entry, entry.managed)
    asked = true
    await t.bring(config, entry.botId)
  } catch (err) {
    const now = asked ? await outcome(t, config, waitAfter(t, err)) : 'gone'
    if (now !== 'here') {
      if (now !== 'gone') {
        const error = `${text(err)} ${now === 'stuck' ? STUCK : AWAY}`
        await t.save(config, { ...entry, error })
        throw new RelayError(error, 'conflict')
      }
      const why = `${name} was not moved. ${text(err)}`
      await ownAgain(t, config, entry, why).catch((again) => {
        throw new RelayError(`${why} It could not be started again: ${text(again)} Press Start to try again.`, 'conflict')
      })
      throw new RelayError(entry.managed && !entry.managed.stopped ? `${why} It runs again as before.` : why, 'conflict')
    }
  }
  await arrived(t, config, entry)
}

/** Takes a move back. Answers what the owner has to know. */
export async function moveOut(t: MoveTools, config: string, before: Moved): Promise<string[]> {
  const move = moveOf(t.sys, await t.relayMoves(), config)
  if (!move) throw new RelayError('This move cannot be undone any more, or the shared relay does not run.', 'conflict')
  if (move.undoBlocked) throw new RelayError(move.undoBlocked, 'conflict')
  if (before.managed && (await t.managed())[before.botId]) throw new RelayError(`${before.bot} has another relay of its own now.`, 'conflict')
  const { error: _last, ...rest } = before
  const entry: Moved = { ...rest, state: 'undoing' }
  await t.save(config, entry)
  t.changed()
  let notes: string[] = []
  try {
    notes = await t.back(move.id)
  } catch (err) {
    const now = await outcome(t, config, waitAfter(t, err))
    if (now === 'here') {
      const error = `The move was not undone. ${text(err)}`
      await t.save(config, { ...entry, state: 'moved', error })
      throw new RelayError(error, 'conflict')
    }
    if (now !== 'gone') {
      const error = `${text(err)} ${now === 'stuck' ? STUCK : AWAY}`
      await t.save(config, { ...entry, error })
      throw new RelayError(error, 'conflict')
    }
  }
  await wentBack(t, config, entry)
  return entry.managed ? notes : [...notes, `Now start ${entry.bot}’s relay the way you did before, with this version of orca-relay or a newer one. Its settings file is ${config}.`]
}

async function wentBack(t: MoveTools, config: string, entry: Moved): Promise<void> {
  await ownAgain(t, config, entry).catch((err) => {
    throw new RelayError(`${entry.bot} has its own relay again, but it did not start: ${text(err)} Press Start to try again.`, 'conflict')
  })
}

/** Finishes a move that stopped halfway, or takes it back. */
export async function settleMove(t: MoveTools, config: string, entry: Moved): Promise<void> {
  const failed = async (error: string) => {
    await t.save(config, { ...entry, error })
    throw new RelayError(error, 'conflict')
  }
  const shared = (await t.managed())[SHARED]
  // Without the relay for several nothing can have moved yet.
  let now = shared ? await outcome(t, config, shared.stopped ? 0 : t.waitMs) : 'gone' as const
  if (now === 'away') return failed(AWAY)
  if (now === 'stuck') {
    const move = moveOf(t.sys, await t.relayMoves(), config)
    try {
      if (move) await t.back(move.id)
    } catch (err) {
      return failed(`${text(err)} ${STUCK}`)
    }
    now = 'gone'
  }
  if (now === 'here') return arrived(t, config, entry)
  if (entry.state === 'undoing') return wentBack(t, config, entry)
  await ownAgain(t, config, entry, `The move of ${entry.bot}’s relay did not finish, so it was taken back.`)
}

/**
 * Deletes what is left of old relays whose bot left the relay for several for good: the settings
 * kept for an undo hold its tokens. Answers what the owner has to delete.
 */
export async function dropMoved(t: Pick<MoveTools, 'sys' | 'moves' | 'save'>, botId?: string): Promise<string[]> {
  const notices: string[] = []
  for (const [config, entry] of Object.entries(await t.moves())) {
    if (entry.state !== 'moved' || (botId !== undefined && entry.botId !== botId)) continue
    // Taken back somewhere else: the relay in these folders is the bot's own again.
    if (await t.sys.exists(config)) {
      await t.save(config, null)
      continue
    }
    if (entry.managed) {
      const { configDir, dataDir } = relayFolders(t.sys, entry.managed.instance)
      for (const dir of new Set([configDir, dataDir])) {
        await removeFolder(t.sys, dir).catch((err) => notices.push(`Could not delete ${dir}: ${text(err)}`))
      }
    } else {
      notices.push(`The settings of ${entry.bot}’s old relay are still in ${config}.moved, with its tokens. Delete that file if you do not need it.`)
    }
    await t.save(config, null)
  }
  return notices
}
