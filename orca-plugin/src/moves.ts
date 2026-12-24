// Moves a relay of one bot into the relay for several, and back. The relay carries the settings, the
// login and the data (`relay-server/src/moves.rs`); here the old relay is stopped before and started
// after going back. Each step is written down first, so a move that Orca was closed in the middle of
// is finished or taken back at the next start. A bot must end up in one of the two relays, running.
import { randomUUID } from 'node:crypto'
import { binaryInfo, comparablePath, findBinary, moveRecords, patiently, programThere, relayFolders, sharedFolders, stopRunning, unansweringRelay, type Instance, type Managed } from './local'
import type { MoveRow, RelayMove } from './protocol'
import { RelayError } from './relay'
import { portReleased, removeFolder } from './removal'
import { ended } from './shared-update'
import { SHARED } from './shown'
import { pathsOf, relayPaths, type Sys } from './system'
import { isFalse, isTable, parseToml, type TomlTable } from './toml'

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

/** How the relay left a move once it is done with it. `away`: it does not answer. `unknown`: it does
 *  not list the move, but cannot read all of its notes either. */
async function outcome(t: MoveTools, config: string, waitMs: number): Promise<'here' | 'gone' | 'stuck' | 'away' | 'unknown'> {
  let seen: 'stuck' | 'away' = 'away'
  for (let waited = 0; ; waited += 1000) {
    const moves = await t.relayMoves().catch(() => null)
    if (moves) {
      const move = moveOf(t.sys, moves, config)
      if (!move) return (await moveRecords(t.sys)).unreadable.length ? 'unknown' : 'gone'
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

const UNKNOWN = 'What the shared relay noted about the move cannot be read. Press Set aside on the Relay tab.'
const SAYS = { stuck: STUCK, away: AWAY, unknown: UNKNOWN }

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
        const error = `${text(err)} ${SAYS[now]}`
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
      const error = `${text(err)} ${SAYS[now]}`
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
  const { records, unreadable } = await moveRecords(t.sys)
  if (unreadable.length && !records.some((r) => comparablePath(t.sys, r.config) === comparablePath(t.sys, config))) return failed(UNKNOWN)
  const shared = (await t.managed())[SHARED]
  // Without the relay for several nothing can have moved yet.
  let now = shared ? await outcome(t, config, shared.stopped ? 0 : t.waitMs) : 'gone' as const
  if (now === 'away' || now === 'unknown') return failed(SAYS[now])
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

/** Where what nobody can read goes. The relay lets no bot send from a folder of this name
 *  (`SET_ASIDE` in `relay-server/src/moves.rs`), and no removal looks at it. */
const asideFolder = (sys: Sys) => pathsOf(sys).join(relayPaths(sys).dataDir, 'moves-set-aside')

const tables = (v: TomlTable[string] | undefined) => (Array.isArray(v) ? v.filter(isTable) : [])

/**
 * The way on when the relay's notes of a move cannot be read, nor their copies. Which relay a login
 * belongs to then only shows in the files: a bot that is in the settings of the shared relay with the
 * data of its old one stays there, any other gets its own relay back, and the logins follow. Nothing
 * is deleted: the notes, and logins that no connection has, go to a folder of their own. A folder says
 * only by its name whose login it holds, and a removed connection leaves its own behind: when more
 * than one fits, or more than one move is unfinished, every login stays where it is, the owner is told
 * where, and no relay is started. Every step may have been done already, and the notes go last, so
 * that a step that fails can be tried again.
 */
export async function setAside(t: MoveTools): Promise<string> {
  const { sys } = t
  const { join, dirname, basename } = pathsOf(sys)
  const same = (a: string, b: string) => comparablePath(sys, a) === comparablePath(sys, b)
  const read = (file: string) => patiently(sys, () => sys.readText(file)).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null
    throw new RelayError(`${file} cannot be read now (${err.code ?? 'unknown error'}), so nothing was changed.`, 'conflict')
  })
  const there = async (path: string) => (await sys.exists(path)) || (await sys.list(path)).length > 0
  const shift = async (from: string, to: string) => {
    await sys.makeDir(dirname(to))
    await patiently(sys, () => sys.rename(from, to)).catch((err: NodeJS.ErrnoException) => {
      throw new RelayError(`${from} could not be moved (${err.code ?? 'unknown error'}). Close what uses it, then try again.`, 'conflict')
    })
  }

  const { records, unreadable } = await moveRecords(sys)
  const { configFile, dataDir } = sharedFolders(sys)
  const settings = await read(configFile)
  let doc: TomlTable
  try {
    doc = parseToml(settings ?? '')
  } catch {
    throw new RelayError(`The settings of the shared relay cannot be read, so nothing was changed. Correct ${configFile} first.`, 'conflict')
  }
  const connections = tables(doc.connection).flatMap((c) => (typeof c.id === 'string'
    ? [{ id: c.id.toLowerCase(), on: !isFalse(c.enabled), bots: [c.bot, ...tables(c.group).map((g) => g.bot)] }] : []))
  const known = new Set([...connections.map((c) => c.id), ...records.flatMap((r) => r.connections.map((c) => c.new.toLowerCase()))])
  const logins = join(dataDir, 'connectors')
  const strays = (await sys.list(logins)).filter((name) => !known.has(name.toLowerCase()))

  // One whose record can be read goes on by that.
  const unknown = Object.entries(await t.moves()).filter(([config, { state }]) =>
    (state === 'moving' || state === 'undoing') && !records.some((r) => same(r.config, config)))
  const half: { config: string; entry: Moved; stays: boolean; unsure?: string }[] = []
  for (const [config, entry] of unknown) {
    const kept = `${config}.moved`
    const text = await read(config) ?? await read(kept) ?? ''
    let state: unknown
    try {
      state = parseToml(text).state_dir
    } catch {
      // Then only the panel's own folder is known.
    }
    const folder = entry.managed ? relayFolders(sys, entry.managed.instance).dataDir : typeof state === 'string' ? state : null
    const theirs = folder && join(folder, 'connectors')
    /** The connections of the old relay a name here can stand for: the relay adds a number to one that is taken. */
    const before = (name: string) => [...new Set([name, name.replace(/-\d+$/, '')])].filter((id) => text.includes(`"${id}"`) || text.includes(`'${id}'`) || text.includes(`[${id}]`))
    const ofBot = connections.filter((c) => c.bots.includes(entry.botId))
    const lost = strays.filter((name) => before(name).length)
    const oldLogins = theirs ? await sys.list(theirs) : []
    const stays = tables(doc.bot).some((b) => b.id === entry.botId && typeof b.state_dir === 'string' && folder !== null && same(b.state_dir, folder)) ||
      (unknown.length === 1 && ofBot.some((c) => c.on) && !oldLogins.length && !lost.length)
    const fits: { from: string; to: string }[] = []
    for (const name of theirs ? (stays ? ofBot : [...lost.map((id) => ({ id })), ...ofBot.filter((c) => !c.on)]).map((c) => c.id) : []) {
      for (const old of before(name)) {
        const [here, back] = [join(logins, name), join(theirs!, old)]
        const [from, to] = stays ? [back, here] : [here, back]
        if ((await there(from)) && !(await there(to))) fits.push({ from, to })
      }
    }
    const certain = unknown.length === 1 && [fits.map((f) => f.from), fits.map((f) => f.to)].every((list) => new Set(list).size === list.length)
    if (certain) for (const { from, to } of fits) await shift(from, to)
    // Only the relay that has the bot has settings to start with.
    const [from, to] = stays ? [config, kept] : [kept, config]
    if ((await sys.exists(from)) && !(await sys.exists(to))) await shift(from, to)
    const found = [...new Set(fits.map((f) => f.from))].join(', ')
    half.push({ config, entry, stays, ...(certain ? {} : { unsure: `It is not certain which login is ${entry.bot}’s, so none was moved.${found ? ` It can be in ${found}.` : ''}` }) })
  }

  const folder = join(asideFolder(sys), randomUUID())
  if (!half.some((h) => h.unsure)) for (const name of strays) if (await there(join(logins, name))) await shift(join(logins, name), join(folder, 'connectors', name))
  const notices = [`What could not be read is in ${folder} now. Nothing was deleted.`]
  // Before the notes go: without them, and still under way, its old relay would be started.
  for (const { config, entry, stays, unsure } of half) {
    if (stays) {
      await arrived(t, config, entry)
      notices.push(`${entry.bot} is in the shared relay. Turn on its connections there if they are off.${unsure ? ` ${unsure}` : ''}`)
    } else if (unsure) {
      const why = `${unsure} Its own relay stays stopped: put the login back into its data folder, under connectors, then press Start. Removing the shared relay deletes the logins that are still there.`
      await ownAgain(t, config, entry.managed ? { ...entry, state: 'moving', managed: { ...entry.managed, stopped: true } } : entry, why)
      notices.push(why)
    }
  }
  for (const file of unreadable) {
    if (await sys.exists(`${file}.copy`)) await shift(`${file}.copy`, join(folder, `${basename(file)}.copy`))
    await shift(file, join(folder, basename(file)))
  }
  for (const { config, entry } of half.filter((h) => !h.stays && !h.unsure)) {
    // One that does not start leaves the others theirs.
    notices.push(await wentBack(t, config, entry).then(() => `${entry.bot} has its own relay again, with the settings from before the move.`, text))
  }
  return notices.join(' ')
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
