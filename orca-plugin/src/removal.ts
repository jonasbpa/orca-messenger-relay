// Removing a relay the panel set up, in steps that can be run again: what is already gone counts
// as done, and a step that fails says what is left. The bot's record goes last, so a removal that
// stopped halfway can always be tried again.
import { randomUUID } from 'node:crypto'
import { removeRelayTool } from './bot-tools'
import { clearDiscovery, comparablePath, findBinary, instances, managedRelayOwner, stopRunning, stopService, uninstallService, unansweringRelay, type Instance, type Managed } from './local'
import { RelayError } from './relay'
import { pathsOf, relayPaths, type Sys } from './system'
import { botNameOfConfig, boundAutomation, listWebhooks, mayUseWebhook, namedWebhooks, removeAutomation, webhooksOfConfig, type BoundWebhook, type UsedWebhook } from './webhooks'

export type Removal = {
  sys: Sys
  /** The bot whose relay it is, or `SHARED` for the one of several bots. */
  botId: string
  /** The bots of the relay for several, each with a tool and maybe a webhook of its own. */
  bots?: { id: string; name: string }[]
  managed: Managed
  /** The only two folders that are deleted (one and the same on macOS). */
  configDir: string
  dataDir: string
  keepWebhook: boolean
  /** Orca does not have the bot any more: there is no tool to take from it and no webhook to look
   *  up, and a copy of the bot may live on another computer. Only this computer is cleaned. */
  botGone?: boolean
  /** The webhook the confirmation named; null: it said there is none; undefined: it could not say. */
  expectedHookId?: string | null
  /** The same for the relay for several: every webhook the confirmation named. */
  expectedHookIds?: string[]
  /** Webhooks the owner chose to delete where the relay's saved URL names none. */
  alsoDelete?: string[]
  /** The relay's program, when it can still run. */
  program(): Promise<string | null>
  /** The webhooks a running relay says it delivers to, one per bot, or null when it does not say. */
  webhooksOf(relay: Instance): Promise<UsedWebhook[] | null>
  /** The settings files of the other relays the panel set up. */
  otherConfigs: OtherConfig[]
  /** What to do about a missing orca-relay program. */
  installHint: string
  /** Stops the relay when it runs inside Orca. */
  stopChild(): Promise<void>
  save(managed: Managed): Promise<void>
  /** Refuses while a move needs what is in these folders. */
  nothingMoves(): Promise<void>
  /** The relay for several: the record in its data folder. It goes last, by the caller. */
  record?: string
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).trim().replace(/[.!]?$/, '.')

/**
 * Where a program goes that still runs when its folder is deleted. Windows does not delete a running
 * program, but renames it on the same drive. An open chat of the bot runs orca-relay as its tool, and
 * Orca ends that process only with the chat's agent, which can be much later than the removal.
 * Relays (data folder) and installed programs (program folder) each have theirs next to them.
 */
function asideOf(sys: Sys): { holds: (folder: string) => boolean; aside: string }[] {
  const { join, dirname } = pathsOf(sys)
  const { dataDir, binDir } = relayPaths(sys)
  const same = (a: string, b: string) => comparablePath(sys, a) === comparablePath(sys, b)
  return [
    { holds: (folder) => same(dirname(folder), join(dataDir, 'bots')), aside: join(dataDir, 'removed-programs') },
    { holds: (folder) => same(folder, binDir), aside: join(dirname(binDir), 'removed-programs') }
  ]
}

const ASIDE_NAME = /^orca-relay-[0-9a-f-]{36}\.old$/

/** Moves the orca-relay programs of a folder being deleted out of it (Windows only). Nothing else is
 *  moved: any other file in use means that something still works there. */
async function moveProgramsAside(sys: Sys, folder: string): Promise<void> {
  if (sys.platform !== 'win32') return
  const { join } = pathsOf(sys)
  const place = asideOf(sys).find(({ holds }) => holds(folder))
  if (!place) return
  const folders = [folder]
  for (const kind of ['programs', 'releases']) {
    for (const name of await sys.list(join(folder, kind))) folders.push(join(folder, kind, name))
  }
  for (const dir of folders) {
    if (!(await sys.list(dir)).includes('orca-relay.exe')) continue
    try {
      await sys.makeDir(place.aside)
      await sys.rename(join(dir, 'orca-relay.exe'), join(place.aside, `orca-relay-${randomUUID()}.old`))
    } catch {
      // Deleting the folder says what is in the way.
    }
  }
}

/** Deletes the programs moved aside that have ended since; one that still runs waits for the next time. */
export async function clearMovedPrograms(sys: Sys): Promise<void> {
  if (sys.platform !== 'win32') return
  for (const { aside } of asideOf(sys)) {
    const names = await sys.list(aside)
    if (!names.length) continue
    for (const name of names) {
      if (ASIDE_NAME.test(name)) await sys.remove(pathsOf(sys).join(aside, name)).catch(() => undefined)
    }
    if (!(await sys.list(aside)).length) await sys.remove(aside).catch(() => undefined)
  }
}

/** Deletes a folder; a program that is just ending can hold it for a moment (Windows), and one that
 *  runs on is moved out of it (`relay`: the relay's folder, when this is only a part of it). `close` says
 *  what the owner can close when something else stays in use. */
export async function removeFolder(sys: Sys, folder: string, close = 'Close what uses it, such as an open chat of this bot, then try again.', relay = folder): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await sys.remove(folder)
      return
    } catch (err) {
      const { code, path } = err as NodeJS.ErrnoException
      if (!code || !['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(code)) throw err
      if (attempt < 10) {
        await sys.sleep(500)
        if (attempt >= 3) await moveProgramsAside(sys, relay)
        continue
      }
      const name = path && path !== folder ? pathsOf(sys).basename(path) : relay === folder ? 'the folder' : pathsOf(sys).basename(folder)
      throw new RelayError(`${name} is in use or protected (${code}). ${close}`, 'conflict')
    }
  }
}

/** What to say when nothing tells which webhook a relay had: what this bot still has in Orca. */
async function unidentified(sys: Sys, botId: string): Promise<string> {
  const start = 'Could not tell which webhook this relay used, so none was deleted in Orca.'
  const { names, error } = await namedWebhooks(sys, botId)
  if (names.length) {
    const shown = names.slice(0, 5).map((name) => `“${name.slice(0, 60)}”`).join(', ')
    return `${start} This bot still has the webhook automation${names.length > 1 ? 's' : ''} ${shown}${names.length > 5 ? ' and more' : ''} there: ` +
      `delete ${names.length > 1 ? 'the one that was' : 'it if it was'} for this relay.`
  }
  return error === null ? `${start} Orca lists no webhook of this bot.`
    : `${start} Orca could not list this bot’s webhooks either (${message(error).slice(0, -1)}): look there for one, such as “Messenger inbox”.`
}

/** The one webhook a bot has in Orca, when it has one only and that can be deleted. */
export async function onlyWebhook(sys: Sys, botId: string): Promise<{ id: string; name: string } | null> {
  const { hooks: [hook, ...more] } = await listWebhooks(sys, botId)
  return hook?.id && hook.deletable && !more.length ? { id: hook.id, name: hook.automation ?? hook.id } : null
}

/** What happens to the webhook of a relay whose saved URL names none: the bot's only one goes when
 *  the owner chose that in the confirmation, by its name. Anything else is left, and said. */
async function unnamedWebhook(use: WebhookUse, alsoDelete: string[] = []): Promise<{ hookId: string | null; automation: string | null; notice: string | null }> {
  if (alsoDelete.length) {
    const { available, error } = await listWebhooks(use.sys, use.botId)
    if (!available) throw new Error(error ?? 'Orca did not list this bot’s webhooks.')
    const only = await onlyWebhook(use.sys, use.botId)
    if (only && alsoDelete.includes(only.id)) return { hookId: only.id, ...(await webhookToDelete(use, only.id)) }
  }
  return { hookId: null, automation: null, notice: await unidentified(use.sys, use.botId) }
}

/** The settings file of another relay the panel set up, and its bot. */
export type OtherConfig = { file: string; botId: string; bot?: string }

/** What tells which relays use a webhook: the one asked about, and the others on this computer. */
export type WebhookUse = {
  sys: Sys
  botId: string
  /** The settings file of the relay asked about. */
  ownConfig: string | null
  /** The webhooks of the other bots in the same relay. */
  siblings?: UsedWebhook[]
  /** The other relays running now. */
  others: Instance[]
  /** The settings files of the other relays the panel set up. */
  otherConfigs: OtherConfig[]
  /** The webhooks a running relay says it delivers to, one per bot, or null when it does not say. */
  webhooksOf(relay: Instance): Promise<UsedWebhook[] | null>
}

/** Another relay on this computer that delivers to the webhook, or (not `sure`) may: it cannot say. */
async function usedElsewhere(use: WebhookUse, hookId: string): Promise<{ relay: string; sure: boolean } | null> {
  const { sys } = use
  const { join, basename, dirname } = pathsOf(sys)
  // "The bot" is what a relay calls a bot nobody named.
  const relayOf = (bot?: string | null) => bot && bot !== 'The bot' ? `The relay of ${bot.slice(0, 60)}` : null
  const named = async (file: string, bot?: string): Promise<{ relay: string; sure: boolean } | null> => {
    const relay = (toml?: string) => relayOf(bot) ?? relayOf(toml && botNameOfConfig(toml)) ?? `The relay in the folder ${basename(dirname(file))}`
    let text: string
    try {
      text = await sys.readText(file)
    } catch (err) {
      // ENOTDIR: a stray file where a relay's folder would be, such as Finder's .DS_Store.
      return ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '') ? null : { relay: relay(), sure: false }
    }
    const hooks = webhooksOfConfig(text)
    const used = hooks?.find((h) => h.orcaHookId === hookId)
    return used || (hooks ? text.includes(hookId) : mayUseWebhook(text, hookId)) ? { relay: relayOf(used?.bot) ?? relay(text), sure: !!used } : null
  }
  const sibling = use.siblings?.find((h) => h.orcaHookId === hookId)
  if (sibling) return { relay: `${sibling.bot?.slice(0, 60) ?? 'Another bot'}, in the same relay`, sure: true }
  let maybe: { relay: string; sure: boolean } | null = null
  for (const other of use.others) {
    const hooks = await use.webhooksOf(other)
    const used = hooks?.find((h) => h.orcaHookId === hookId)
    const relay = relayOf(used?.bot ?? other.botName) ?? `The relay at ${other.url}`
    const found = hooks ? (used ? { relay, sure: true } : null)
      : other.configFile ? await named(other.configFile, other.botName) : { relay, sure: false }
    if (found?.sure) return found
    maybe ??= found
  }
  // Those not running now: the panel's, and any other in the places a relay's settings are kept.
  const { configDir } = relayPaths(sys)
  const bots = join(configDir, 'bots')
  const files: { file: string; bot?: string }[] = [...use.otherConfigs,
    ...[join(configDir, 'relay.toml'), ...(await sys.list(bots)).map((name) => join(bots, name, 'relay.toml'))].map((file) => ({ file }))]
  for (const { file, bot } of files) {
    if (use.ownConfig && comparablePath(sys, file) === comparablePath(sys, use.ownConfig)) continue
    const found = await named(file, bot)
    if (found?.sure) return found
    maybe ??= found
  }
  return maybe
}

/** The automation that may be deleted with a relay's webhook, or null, with the reason it stays in
 *  Orca (no reason: Orca has no such webhook any more). */
export async function webhookToDelete(use: WebhookUse, hookId: string): Promise<{ automation: string | null; notice: string | null }> {
  const found = await boundAutomation(use.sys, use.botId, hookId)
  const kept = (notice: string | null) => ({ automation: null, notice })
  switch (found.state) {
    case 'found': {
      const other = await usedElsewhere(use, hookId)
      return other
        ? kept(`${other.relay} on this computer ${other.sure ? 'uses' : 'may use'} the same webhook, so the webhook automation was left in Orca.`)
        : { automation: found.automationId, notice: null }
    }
    case 'foreign': {
      const bot = found.botId && (use.otherConfigs.find((o) => o.botId === found.botId)?.bot ?? use.others.find((o) => o.orcaBotId === found.botId)?.botName)
      return kept(`The webhook belongs to ${bot ? `the bot ${bot.slice(0, 60)}` : 'another bot'}, so it was left in Orca.`)
    }
    case 'unconfirmed':
      return kept(await unidentified(use.sys, use.botId))
    case 'shared':
      return kept('The webhook’s automation is not only for this webhook, so it was left in Orca. Manage it there.')
    case 'unsupported':
      return kept('This Orca’s command line cannot delete webhooks, so the webhook automation was left in Orca. Delete it there.')
    default:
      return kept(null)
  }
}

/** Deletes the automation of a webhook; an answer that got lost after Orca deleted it is no failure. */
export async function deleteAutomation(sys: Sys, botId: string, hookId: string, automation: string): Promise<void> {
  try {
    await removeAutomation(sys, automation)
  } catch (err) {
    const now = await boundAutomation(sys, botId, hookId).catch(() => null)
    if (now?.state !== 'gone') throw err
  }
}

/** Waits a moment for a port the relay is just letting go of. */
export async function portReleased(sys: Sys, port: number): Promise<boolean> {
  for (let waited = 0; waited < 5000; waited += 250) {
    if (await sys.portFree(port)) return true
    await sys.sleep(250)
  }
  return false
}

/** Removes the relay; answers what the owner should know about a webhook that was not deleted. */
export async function removeManagedRelay(r: Removal): Promise<string | null> {
  const { sys, botId, configDir, dataDir } = r
  const keepWebhook = r.keepWebhook || !!r.botGone
  let m = r.managed
  const oneFolder = configDir === dataDir

  // First everything that can refuse, while nothing has changed yet.
  const text = await sys.readText(m.configFile).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null
    throw new RelayError(`Could not read the relay’s settings: ${message(err)} Nothing was removed.`)
  })
  const bin = await r.program()
  const config = await managedRelayOwner(sys, bin, botId, m, text)
  const running = await instances(sys)
  const live = running.find((i) => i.configFile !== null && comparablePath(sys, i.configFile) === comparablePath(sys, m.configFile))
  const { bots } = r
  if (live && (bots ? !live.bots : live.orcaBotId !== botId)) throw new RelayError('This relay is now linked to another bot.', 'conflict')
  // A switch of how it runs that failed can leave a service with a relay run inside Orca.
  const service = m.mode === 'service' || !!m.serviceLeft
  if (service && !bin && !m.removal?.serviceRemoved) {
    throw new RelayError('The orca-relay program is missing, and removing the logon service needs it. ' +
      `${r.installHint} Then remove the relay again. Nothing was removed.`, 'conflict')
  }

  await r.nothingMoves()

  let notice: string | null = null
  const automations: { bot: string; hookId: string; automation: string }[] = []

  const left = [bots ? 'webhook automations' : 'webhook automation', 'logon service', bots ? 'relay tools' : 'relay tool', 'data', 'settings'].filter((part) =>
    !(part.startsWith('webhook') && keepWebhook) && !(part === 'logon service' && !service) && !(part.startsWith('relay tool') && r.botGone))
  const done = (part: string) => {
    const at = left.findIndex((name) => name.startsWith(part))
    if (at >= 0) left.splice(at, 1)
  }
  const failed = (what: string, err: unknown) => {
    const list = left.length > 1 ? `${left.slice(0, -1).join(', ')} and ${left.at(-1)}` : left[0]
    return new RelayError(`Could not ${what}: ${message(err)} Still there: ${list}. Remove relay again to finish.${notice ? ` ${notice}` : ''}`, 'conflict')
  }

  const settledBefore = m.removal?.webhook
  if (!keepWebhook && bots && text === null && settledBefore) {
    // An earlier attempt settled them all, before the settings went.
    notice = 'notice' in settledBefore ? settledBefore.notice : null
    done('webhook automation')
  } else if (!keepWebhook) {
    const said = live && await r.webhooksOf(live)
    const written = text === null ? null : webhooksOfConfig(text)
    const notices: string[] = []
    for (const bot of bots ?? [{ id: botId, name: '' }]) {
      const mine = (hooks: UsedWebhook[] | null | undefined) => (bots ? hooks?.find((h) => h.id === bot.id) : hooks?.[0]) ?? null
      let hook: BoundWebhook | null = mine(said) ?? mine(written)
      // The program reads the same file: it must not know of a webhook this did not find.
      if (hook && !hook.configured && !bots && config?.webhook?.url) hook = null
      const hookId = hook?.orcaHookId ?? null
      const expected = bots ? !r.expectedHookIds || !hookId || r.expectedHookIds.includes(hookId)
        : r.expectedHookId !== null && (!r.expectedHookId || !hookId || r.expectedHookId === hookId)
      if (hook?.configured && !expected) {
        throw new RelayError('The relay’s webhook changed since you opened this confirmation. Nothing was removed. Check it and confirm again.', 'conflict')
      }
      let kept: string | null = null
      // An earlier attempt may have settled it, before the settings went.
      const settled = hook ? undefined : m.removal?.webhook
      if (settled && ('deleted' in settled || !r.alsoDelete?.length)) kept = 'notice' in settled ? settled.notice : null
      else if (!hook || hook.configured) {
        const use = { sys, botId: bot.id, ownConfig: m.configFile, others: running.filter((i) => i !== live), otherConfigs: r.otherConfigs, webhooksOf: r.webhooksOf }
        // One set in no form Orca gives does not say whose it is.
        const found = await (hookId ? webhookToDelete(use, hookId).then((f) => ({ hookId, ...f })) : unnamedWebhook(use, r.alsoDelete)).catch((err) => {
          throw failed('check the webhook automation in Orca', `${message(err)} To remove the relay without it, select Keep webhook${bots ? 's' : ''}, and delete the webhook${bots ? 's' : ''} in Orca later`)
        })
        if (found.automation && found.hookId) automations.push({ bot: bot.id, hookId: found.hookId, automation: found.automation })
        kept = found.notice
      }
      if (kept) notices.push(bots ? `${bot.name}: ${kept}` : kept)
    }
    notice = notices.join(' ') || null
    if (!automations.length) done('webhook automation')
  }

  // From here on Orca must not start it again by itself.
  m = { ...m, stopped: true, removal: { ...m.removal, ...(bots ? { bots } : {}) } }
  // Settled already: nothing to delete, or a reason not to.
  if (!keepWebhook && !automations.length) m.removal = { ...m.removal, webhook: notice ? { notice } : { deleted: true } }
  await r.save(m)
  try {
    let refused: { err: unknown } | null = null
    if (m.mode === 'service') {
      // With settings the program cannot load it cannot stop the relay either: the checks below do.
      if (bin && config) await stopService(sys, bin, m).catch((err) => { refused = { err } })
    } else {
      await r.stopChild()
    }
    if (!refused && live && !(await stopRunning(sys, live, Number(new URL(live.url).port)))) throw new Error('it is still running')
    const pid = await unansweringRelay(sys, m.configFile)
    if (pid) throw new Error(`it runs without answering (process ${pid}). End that process first`)
    if (refused) throw (refused as { err: unknown }).err
    // A relay that left no discovery file still holds its port.
    const ports = new Set([m.port, Number(/:(\d+)$/.exec(config?.api?.listen ?? '')?.[1] ?? m.port)])
    for (const port of ports) {
      if (!(await portReleased(sys, port))) {
        throw new Error(`its port ${port} is still in use, so it may still run. End orca-relay, or the program that uses the port`)
      }
    }
    if (r.botGone) await clearDiscovery(sys, m.configFile)
  } catch (err) {
    throw failed('stop the relay', err)
  }

  // While it stopped, another Orca profile or the command line may have begun a move.
  await r.nothingMoves()

  if (automations.length) {
    for (const { bot, hookId, automation } of automations) {
      await deleteAutomation(sys, bot, hookId, automation).catch((err) => { throw failed('delete the webhook automation', err) })
    }
    done('webhook automation')
    m = { ...m, removal: { ...m.removal, webhook: notice ? { notice } : { deleted: true } } }
    await r.save(m)
  }

  if (service) {
    try {
      // Without the program an earlier attempt removed it (checked above).
      if (bin) await uninstallService(sys, bin, m)
      // Start registers it again, should the owner go back to this relay.
      const { serviceLeft: _gone, ...rest } = m
      m = { ...rest, needsServiceInstall: m.mode === 'service', removal: { ...m.removal, serviceRemoved: true } }
      await r.save(m)
    } catch (err) {
      throw failed('remove the logon service', err)
    }
    done('logon service')
  } else if (bin) {
    // An earlier version of the panel did not record a service a failed switch left behind. Nothing
    // says that there is one, so a system that cannot look for it does not hold the removal back.
    await uninstallService(sys, bin, m).catch((err) => {
      // Linux without a systemd user manager has no logon services at all.
      if (sys.platform !== 'linux') notice = `${notice ? `${notice} ` : ''}Could not check whether it left a logon service named ${m.instance}: ${message(err)}`
    })
  }

  // Before the data: a chat that opens now must not start a program from that folder again. The
  // bot works without its relay's tool gone, so the rest does not wait for it.
  let toolError: unknown = null
  if (!r.botGone) {
    try {
      for (const { id } of bots ?? [{ id: botId }]) await removeRelayTool(sys, id)
      done('relay tool')
    } catch (err) {
      toolError = err
    }
  }
  const deleteSettings = async () => {
    try {
      // The file first: whatever else stays, its bots cannot come back.
      await removeFolder(sys, m.configFile)
      if (!oneFolder) await removeFolder(sys, configDir)
      done('settings')
    } catch (err) {
      throw failed('delete the relay’s settings', err)
    }
  }
  const deleteData = async () => {
    try {
      if (r.record) {
        const { join, basename } = pathsOf(sys)
        for (const name of await sys.list(dataDir)) {
          if (name !== basename(r.record)) await removeFolder(sys, join(dataDir, name), undefined, dataDir)
        }
      } else {
        await removeFolder(sys, dataDir)
        if (oneFolder) done('settings')
      }
      done('data')
    } catch (err) {
      throw failed('delete the relay’s data', err)
    }
  }
  if (r.record) {
    await deleteSettings()
    await deleteData()
  } else {
    await deleteData()
    if (!oneFolder) await deleteSettings()
  }
  if (toolError) {
    if (bots) return `${notice ? `${notice} ` : ''}Could not take the relay tool from every bot: ${message(toolError)} Remove the tool orca-relay in Orca from the bots that still have it.`
    throw failed('take the relay tool from the bot', toolError)
  }
  return notice
}

/**
 * Takes a bot out of the relay for several, by the same rules: everything that can refuse first,
 * then steps that can be repeated. The relay, its connections and its other bots stay as they are.
 * Answers what the owner should know about what was left.
 */
export async function removeSharedBot(r: WebhookUse & {
  /** The bot's webhook as the relay says; null: the relay cannot say. */
  hook: BoundWebhook | null
  keepWebhook: boolean
  expectedHookId?: string | null
  alsoDelete?: string[]
  /** Orca does not have the bot any more: see `Removal`. */
  botGone: boolean
  /** Drops the bot in the relay: the folder of its data when the relay left it. */
  drop(): Promise<string | null>
}): Promise<string | null> {
  const { sys, botId, hook } = r
  const notices: string[] = []
  let automation: string | null = null
  let hookId = hook?.orcaHookId ?? null
  if (!r.botGone && !r.keepWebhook) {
    if (hook?.configured && (r.expectedHookId === null || (r.expectedHookId && hookId && r.expectedHookId !== hookId))) {
      throw new RelayError('The bot’s webhook changed since you opened this confirmation. Nothing was removed. Check it and confirm again.', 'conflict')
    }
    if (!hook || hook.configured) {
      const found = await (hookId ? webhookToDelete(r, hookId).then((f) => ({ hookId, ...f })) : unnamedWebhook(r, r.alsoDelete)).catch((err) => {
        throw new RelayError(`Could not check the webhook automation in Orca: ${message(err)} Nothing was removed. To go on without it, select Keep webhook, and delete the webhook in Orca later.`, 'conflict')
      })
      ;({ automation, hookId } = found)
      if (found.notice) notices.push(found.notice)
    }
  }
  if (automation && hookId) {
    await deleteAutomation(sys, botId, hookId, automation).catch((err) => {
      throw new RelayError(`Could not delete the webhook automation: ${message(err)} The bot is still in the relay. Remove it again to finish.`, 'conflict')
    })
  }
  if (!r.botGone) {
    // The bot works without its tool gone, so the rest does not wait for it.
    await removeRelayTool(sys, botId).catch((err) =>
      notices.push(`Could not take the relay tool from the bot: ${message(err)} Remove its tool orca-relay in Orca.`))
  }
  const folder = await r.drop().catch((err) => {
    throw new RelayError(`Could not take the bot out of the relay: ${message(err)}${automation ? ' Its webhook automation is already deleted.' : ''} Remove it again to finish.`, 'conflict')
  })
  if (folder) {
    const { join, dirname, basename } = pathsOf(sys)
    const ours = comparablePath(sys, dirname(folder)) === comparablePath(sys, join(relayPaths(sys).dataDir, 'bots')) && /^[a-z0-9-]{1,40}$/.test(basename(folder))
    if (!ours) notices.push(`Its data folder is not one the panel made, so it was left: ${folder}`)
    else await removeFolder(sys, folder).catch((err) => notices.push(`Its data could not be deleted: ${message(err)} It is in ${folder}.`))
  }
  return notices.join(' ') || null
}

/** The relay's own program, else the shared one: the first may be gone with half of the data. */
export async function removalProgram(sys: Sys, own: () => Promise<string>, usable: (bin: string) => Promise<boolean>): Promise<string | null> {
  try {
    return await own()
  } catch {
    const shared = await findBinary(sys)
    return shared && (await usable(shared)) ? shared : null
  }
}
