// Removing a relay the panel set up, in steps that can be run again: what is already gone counts
// as done, and a step that fails says what is left. The bot's record goes last, so a removal that
// stopped halfway can always be tried again.
import { removeRelayTool } from './bot-tools'
import { comparablePath, findBinary, instances, managedRelayOwner, stopRunning, stopService, uninstallService, unansweringRelay, type Instance, type Managed } from './local'
import { RelayError } from './relay'
import { pathsOf, relayPaths, type Sys } from './system'
import { boundAutomation, removeAutomation, webhookOfConfig, type BoundWebhook } from './webhooks'

export type Removal = {
  sys: Sys
  botId: string
  managed: Managed
  /** The only two folders that are deleted (one and the same on macOS). */
  configDir: string
  dataDir: string
  keepWebhook: boolean
  /** The webhook the confirmation named; null: it said there is none; undefined: it could not say. */
  expectedHookId?: string | null
  /** The relay's program, when it can still run. */
  program(): Promise<string | null>
  /** The webhook a running relay says it delivers to, or null when it does not say. */
  webhookOf(relay: Instance): Promise<BoundWebhook | null>
  /** The settings files of the other relays the panel set up. */
  otherConfigs: string[]
  /** What to do about a missing orca-relay program. */
  installHint: string
  /** Stops the relay when it runs inside Orca. */
  stopChild(): Promise<void>
  save(managed: Managed): Promise<void>
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).trim().replace(/[.!]?$/, '.')

/** Deletes a folder; a program that is just ending can hold it for a moment (Windows). `close` says
 *  what the owner can close when it stays in use. */
export async function removeFolder(sys: Sys, folder: string, close = 'Close what uses it, such as an open chat of this bot, then try again.'): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await sys.remove(folder)
      return
    } catch (err) {
      const { code, path } = err as NodeJS.ErrnoException
      if (!code || !['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(code)) throw err
      if (attempt < 10) {
        await sys.sleep(500)
        continue
      }
      const name = path && path !== folder ? pathsOf(sys).basename(path) : 'the folder'
      throw new RelayError(`${name} is in use or protected (${code}). ${close}`, 'conflict')
    }
  }
}

const UNIDENTIFIED = 'Its webhook could not be identified, so if it had one, that is still in Orca. Check this bot’s webhooks there.'

/** What tells which relays use a webhook: the one asked about, and the others on this computer. */
export type WebhookUse = {
  sys: Sys
  botId: string
  /** The settings file of the relay asked about. */
  ownConfig: string | null
  /** The other relays running now. */
  others: Instance[]
  /** The settings files of the other relays the panel set up. */
  otherConfigs: string[]
  /** The webhook a running relay says it delivers to, or null when it does not say. */
  webhookOf(relay: Instance): Promise<BoundWebhook | null>
}

/** Whether another relay on this computer delivers to the webhook, or may: one that cannot say. */
async function usedElsewhere(use: WebhookUse, hookId: string): Promise<boolean> {
  const { sys } = use
  const { join } = pathsOf(sys)
  const named = async (file: string): Promise<boolean> => {
    let text: string
    try {
      text = await sys.readText(file)
    } catch (err) {
      // ENOTDIR: a stray file where a relay's folder would be, such as Finder's .DS_Store.
      return !['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')
    }
    const hook = webhookOfConfig(text)
    return hook ? hook.orcaHookId === hookId : text.includes(hookId)
  }
  for (const other of use.others) {
    const hook = await use.webhookOf(other)
    if (hook ? hook.orcaHookId === hookId : !other.configFile || (await named(other.configFile))) return true
  }
  // Those not running now: the panel's, and any other in the places a relay's settings are kept.
  const { configDir } = relayPaths(sys)
  const bots = join(configDir, 'bots')
  const files = [...use.otherConfigs, join(configDir, 'relay.toml'), ...(await sys.list(bots)).map((name) => join(bots, name, 'relay.toml'))]
  for (const file of files) {
    if ((!use.ownConfig || comparablePath(sys, file) !== comparablePath(sys, use.ownConfig)) && (await named(file))) return true
  }
  return false
}

/** The automation that may be deleted with a relay's webhook, or null, with the reason it stays in
 *  Orca (no reason: Orca has no such webhook any more). */
export async function webhookToDelete(use: WebhookUse, hookId: string): Promise<{ automation: string | null; notice: string | null }> {
  const found = await boundAutomation(use.sys, use.botId, hookId)
  const kept = (notice: string | null) => ({ automation: null, notice })
  switch (found.state) {
    case 'found':
      return (await usedElsewhere(use, hookId))
        ? kept('Another relay on this computer uses its webhook, or may use it, so the webhook automation was left in Orca.')
        : { automation: found.automationId, notice: null }
    case 'foreign':
      return kept('Its webhook belongs to another bot, so it was left in Orca.')
    case 'unconfirmed':
      return kept(UNIDENTIFIED)
    case 'shared':
      return kept('Its webhook’s automation is not only for this webhook, so it was left in Orca. Manage it there.')
    case 'unsupported':
      return kept('This Orca’s command line cannot delete webhooks, so its webhook automation was left in Orca. Delete it there.')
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
async function portReleased(sys: Sys, port: number): Promise<boolean> {
  for (let waited = 0; waited < 5000; waited += 250) {
    if (await sys.portFree(port)) return true
    await sys.sleep(250)
  }
  return false
}

/** Removes the relay; answers what the owner should know about a webhook that was not deleted. */
export async function removeManagedRelay(r: Removal): Promise<string | null> {
  const { sys, botId, configDir, dataDir } = r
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
  if (live && live.orcaBotId !== botId) throw new RelayError('This relay is now linked to another bot.', 'conflict')
  // A switch of how it runs that failed can leave a service with a relay run inside Orca.
  const service = m.mode === 'service' || !!m.serviceLeft
  if (service && !bin && !m.removal?.serviceRemoved) {
    throw new RelayError('The orca-relay program is missing, and removing the logon service needs it. ' +
      `${r.installHint} Then remove the relay again. Nothing was removed.`, 'conflict')
  }

  let notice: string | null = null
  let automation: string | null = null
  let hookId: string | null = null

  const left = ['webhook automation', 'logon service', 'relay tool', 'data', 'settings'].filter((part) =>
    !(part === 'webhook automation' && r.keepWebhook) && !(part === 'logon service' && !service))
  const done = (part: string) => {
    const at = left.indexOf(part)
    if (at >= 0) left.splice(at, 1)
  }
  const failed = (what: string, err: unknown) => {
    const list = left.length > 1 ? `${left.slice(0, -1).join(', ')} and ${left.at(-1)}` : left[0]
    return new RelayError(`Could not ${what}: ${message(err)} Still there: ${list}. Remove relay again to finish.${notice ? ` ${notice}` : ''}`, 'conflict')
  }

  if (!r.keepWebhook) {
    let hook = (live && (await r.webhookOf(live))) || (text === null ? null : webhookOfConfig(text))
    // The program reads the same file: it must not know of a webhook this did not find.
    if (hook && !hook.configured && config?.webhook?.url) hook = null
    hookId = hook?.orcaHookId ?? null
    if (hook?.configured && (r.expectedHookId === null || (r.expectedHookId && hookId && r.expectedHookId !== hookId))) {
      throw new RelayError('The relay’s webhook changed since you opened this confirmation. Nothing was removed. Check it and confirm again.', 'conflict')
    }
    if (!hook) {
      // An earlier attempt may have settled it, before the settings went.
      const settled = m.removal?.webhook
      notice = !settled ? UNIDENTIFIED : 'notice' in settled ? settled.notice : null
    } else if (hook.configured && !hookId) {
      notice = 'Its webhook is not one of this Orca’s, so it was left alone.'
    } else if (hookId) {
      const use = { sys, botId, ownConfig: m.configFile, others: running.filter((i) => i !== live), otherConfigs: r.otherConfigs, webhookOf: r.webhookOf }
      ;({ automation, notice } = await webhookToDelete(use, hookId).catch((err) => { throw failed('check the webhook automation in Orca', err) }))
    }
    if (!automation) done('webhook automation')
  }

  // From here on Orca must not start it again by itself.
  m = { ...m, stopped: true }
  // Settled already: nothing to delete, or a reason not to.
  if (!r.keepWebhook && !automation) m.removal = { ...m.removal, webhook: notice ? { notice } : { deleted: true } }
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
  } catch (err) {
    throw failed('stop the relay', err)
  }

  if (automation && hookId) {
    await deleteAutomation(sys, botId, hookId, automation).catch((err) => { throw failed('delete the webhook automation', err) })
    done('webhook automation')
    m = { ...m, removal: { ...m.removal, webhook: { deleted: true } } }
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
  try {
    await removeRelayTool(sys, botId)
    done('relay tool')
  } catch (err) {
    toolError = err
  }
  try {
    await removeFolder(sys, dataDir)
    done('data')
    if (oneFolder) done('settings')
  } catch (err) {
    throw failed('delete the relay’s data', err)
  }
  if (!oneFolder) {
    try {
      await removeFolder(sys, configDir)
      done('settings')
    } catch (err) {
      throw failed('delete the relay’s settings', err)
    }
  }
  if (toolError) throw failed('take the relay tool from the bot', toolError)
  return notice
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
