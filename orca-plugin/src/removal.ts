// Removing a relay the panel set up, in steps that can be run again: what is already gone counts
// as done, and a step that fails says what is left. The bot's record goes last, so a removal that
// stopped halfway can always be tried again.
import { removeRelayTool } from './bot-tools'
import { comparablePath, findBinary, instances, managedRelayOwner, stopRunning, stopService, uninstallService, unansweringRelay, type Managed } from './local'
import { RelayError } from './relay'
import { pathsOf, type Sys } from './system'
import { boundAutomation, removeAutomation, webhookOfConfig } from './webhooks'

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
  /** The webhook the running relay delivers to, or null when it does not answer. */
  runningWebhook(): Promise<{ configured: boolean; orcaHookId?: string | null } | null>
  /** Stops the relay when it runs inside Orca. */
  stopChild(): Promise<void>
  save(managed: Managed): Promise<void>
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).trim().replace(/[.!]?$/, '.')

/** Deletes a folder; a program that is just ending can hold it for a moment (Windows). */
async function removeFolder(sys: Sys, folder: string): Promise<void> {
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
      throw new RelayError(`${name} is in use or protected (${code}). Close what uses it, such as an open chat of this bot, then try again.`, 'conflict')
    }
  }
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
  await managedRelayOwner(sys, bin, botId, m, text)
  const live = (await instances(sys)).find((i) => i.configFile !== null && comparablePath(sys, i.configFile) === comparablePath(sys, m.configFile))
  if (live && live.orcaBotId !== botId) throw new RelayError('This relay is now linked to another bot.', 'conflict')

  let notice: string | null = null
  let automation: string | null = null
  let hookId: string | null = null

  const left = ['webhook automation', 'logon service', 'relay tool', 'data', 'settings'].filter((part) =>
    !(part === 'webhook automation' && r.keepWebhook) && !(part === 'logon service' && m.mode !== 'service'))
  const done = (part: string) => {
    const at = left.indexOf(part)
    if (at >= 0) left.splice(at, 1)
  }
  const failed = (what: string, err: unknown) => {
    const list = left.length > 1 ? `${left.slice(0, -1).join(', ')} and ${left.at(-1)}` : left[0]
    return new RelayError(`Could not ${what}: ${message(err)} Still there: ${list}. Remove relay again to finish.`, 'conflict')
  }

  if (!r.keepWebhook) {
    const hook = (await r.runningWebhook()) ?? webhookOfConfig(text ?? '')
    hookId = hook.orcaHookId ?? null
    if (hook.configured && (r.expectedHookId === null || (r.expectedHookId && hookId && r.expectedHookId !== hookId))) {
      throw new RelayError('The relay’s webhook changed since you opened this confirmation. Nothing was removed. Check it and confirm again.', 'conflict')
    }
    if (hook.configured && !hookId) {
      notice = 'Its webhook is not one of this Orca’s, so it was left alone.'
    } else if (hookId) {
      const found = await boundAutomation(sys, botId, hookId).catch((err) => { throw failed('check the webhook automation in Orca', err) })
      if (found.state === 'found') automation = found.automationId
      if (found.state === 'shared') notice = 'Its webhook’s automation is not only for this webhook, so it was left in Orca. Manage it there.'
      if (found.state === 'unsupported') notice = 'This Orca’s command line cannot delete webhooks, so its webhook automation was left in Orca. Delete it there.'
    }
    if (!automation) done('webhook automation')
  }

  // From here on Orca must not start it again by itself.
  m = { ...m, stopped: true }
  await r.save(m)
  try {
    // On a failure here: whether it still runs is looked at next.
    if (m.mode === 'service') {
      if (bin && text !== null) await stopService(sys, bin, m).catch(() => undefined)
    } else {
      await r.stopChild()
    }
    if (live && !(await stopRunning(sys, live, Number(new URL(live.url).port)))) throw new Error('it is still running')
    const pid = await unansweringRelay(sys, m.configFile)
    if (pid) throw new Error(`it runs without answering (process ${pid}). End that process first`)
  } catch (err) {
    throw failed('stop the relay', err)
  }

  if (automation && hookId) {
    try {
      await removeAutomation(sys, automation)
    } catch (err) {
      // An answer can get lost after Orca deleted it.
      const now = await boundAutomation(sys, botId, hookId).catch(() => null)
      if (now?.state !== 'gone') throw failed('delete the webhook automation', err)
    }
    done('webhook automation')
  }

  if (m.mode === 'service') {
    try {
      if (bin) await uninstallService(sys, bin, m)
      else if (!m.needsServiceInstall) throw new Error('the orca-relay program is missing. Install it again')
      // Start registers it again, should the owner go back to this relay.
      m = { ...m, needsServiceInstall: true }
      await r.save(m)
    } catch (err) {
      throw failed('remove the logon service', err)
    }
    done('logon service')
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
