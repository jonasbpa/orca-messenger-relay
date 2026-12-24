// The bot's webhooks in Orca, read through Orca's own CLI (the plugin API has no webhooks, and
// nothing gives a webhook's URL or key: the owner copies the URL from Orca). The bot makes its
// webhook itself, from the prompt the owner pastes into its chat (see inbox.ts).
import type { WebhookHook, WebhookInfo } from './protocol'
import { pathsOf, type Sys } from './system'
import { isNumber, isTable, parseToml } from './toml'

/**
 * The worker's own runtime variables: a CLI started with them runs as that runtime (Node or Bun)
 * instead of as Orca's CLI, so they are left out.
 */
const RUNTIME_ENV = /^(ELECTRON_RUN_AS_NODE|BUN_BE_BUN|BUN_OPTIONS|NODE_OPTIONS|NODE_PATH|NODE_REPL_EXTERNAL_MODULE)$/i

function cliEnv(sys: Sys): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(sys.env).filter(([k]) => !RUNTIME_ENV.test(k)))
}

/**
 * Orca's CLI as absolute paths, most likely first: the one Orca names (ORCA_CLI_COMMAND), the
 * one next to the Orca running this worker, then `orca` (or `orca-ide`) on the PATH. Never a bare
 * name on Windows: the worker runs in Orca's install folder, where `orca` finds Orca.exe, the app.
 */
async function cliPrograms(sys: Sys): Promise<string[]> {
  const { join, dirname, delimiter } = pathsOf(sys)
  const win = sys.platform === 'win32'
  const names = win ? ['orca.exe'] : sys.platform === 'linux' ? ['orca', 'orca-ide'] : ['orca']
  const found: string[] = []
  const add = async (p: string | undefined) => {
    if (p && !found.includes(p) && (await sys.exists(p))) found.push(p)
  }
  await add(sys.env.ORCA_CLI_COMMAND?.trim())
  const here = dirname(sys.execPath)
  await add(join(here, 'resources', 'bin', names[0]))
  // macOS: Orca.app/Contents/MacOS/Orca with the CLI in Contents/Resources/bin.
  await add(join(here, '..', 'Resources', 'bin', names[0]))
  for (const dir of (sys.env.PATH ?? sys.env.Path ?? '').split(delimiter).filter(Boolean)) {
    if (win && dir.toLowerCase() === here.toLowerCase()) continue
    for (const name of names) await add(join(dir, name))
  }
  return found
}

/** What a failed run said: the last lines of its output, without the crash reporter's noise. */
function failure(r: { code: number | null; stdout: string; stderr: string }): string {
  const lines = `${r.stderr}\n${r.stdout}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/crashpad/i.test(l))
  return lines.slice(-2).join(' ').slice(0, 300) || `Orca's CLI ended with code ${r.code}.`
}

export async function orcaCli(sys: Sys, args: string[], timeoutMs: number, mutation = false): Promise<{ ok: true; result: unknown } | { ok: false; error: string; unsupported?: boolean }> {
  const env = cliEnv(sys)
  let last: string | null = null
  for (const program of await cliPrograms(sys)) {
    const r = await sys.run(program, [...args, '--environment', 'local', '--json'], timeoutMs, env)
    if (r.code === null) {
      if (mutation) return { ok: false, error: 'Orca did not answer.' }
      continue
    }
    try {
      const out = JSON.parse(r.stdout) as { ok?: boolean; result?: unknown; error?: { message?: string } }
      if (out.ok) return { ok: true, result: out.result }
      const said = out.error?.message ?? 'Orca refused.'
      const error = said === 'webhooks_unavailable' ? 'Orca cannot reach its webhook service right now.' : said
      return { ok: false, error, ...(error.startsWith('Unknown command') ? { unsupported: true } : {}) }
    } catch {
      // Not Orca's answer: try the next program, and say what this one printed if none works.
      last = failure(r)
      if (mutation) return { ok: false, error: 'Orca did not confirm the change.' }
    }
  }
  return last ? { ok: false, error: last } : { ok: false, error: "Orca's command line (orca) was not found.", unsupported: true }
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined
}

/** The bot's webhooks as `orca webhooks list` gives them. */
async function hooksForBot(sys: Sys, botId: string) {
  const r = await orcaCli(sys, ['webhooks', 'list', '--bot', botId], 20000)
  const raw = r.ok ? (r.result as { hooks?: unknown } | null)?.hooks : null
  const hooks = Array.isArray(raw) ? (raw as Record<string, unknown>[]) : []
  return { r, hooks }
}

export async function listWebhooks(sys: Sys, botId: string): Promise<WebhookInfo> {
  const { r, hooks } = await hooksForBot(sys, botId)
  if (!r.ok) return { available: false, hooks: [], error: r.error }
  const shown: WebhookHook[] = hooks.map((h) => {
    const automation = h.automation as Record<string, unknown> | undefined
    return {
      id: str(h.hookId) ?? str(h.id) ?? '',
      automation: str(h.automationName) ?? str(automation?.name) ?? str(h.name) ?? null,
      state: str(h.state) ?? null,
      deletable: !!deletableAutomation(h, botId)
    }
  })
  return { available: true, hooks: shown, error: null }
}

/**
 * The names of this bot's webhook automations. Without Orca's webhook service (such as signed out of
 * Orca Cloud) its list of automations still has them; `error` is set when neither could say.
 */
export async function namedWebhooks(sys: Sys, botId: string): Promise<{ names: string[]; error: string | null }> {
  const listed = await listWebhooks(sys, botId)
  if (listed.available) return { names: listed.hooks.map((h) => h.automation ?? h.id).filter(Boolean), error: null }
  const r = await orcaCli(sys, ['automations', 'list'], 20000)
  const all = r.ok ? (r.result as { automations?: unknown } | null)?.automations : null
  const names = (Array.isArray(all) ? all as Record<string, unknown>[] : []).flatMap((a) => {
    const mine = (a?.bot as { botId?: unknown } | null | undefined)?.botId === botId
    const hook = Array.isArray(a?.on) && (a.on as { source?: unknown }[]).some((on) => on?.source === 'webhook')
    return mine && hook ? [str(a.name) ?? 'without a name'] : []
  })
  return { names, error: names.length ? null : listed.error }
}

function deletableAutomation(hook: Record<string, unknown>, botId: string): string | undefined {
  const id = str(hook.automationId)
  return hook.botId === botId && hook.deletesAutomation === true && id && /^[A-Za-z0-9][\w-]*$/.test(id)
    ? id
    : undefined
}

/**
 * The public ID in the URL of an Orca webhook, as Orca itself reads it: the part after `hooks` at the
 * end of the path, with the private key behind it, or without when the key goes in a header. Its
 * service gives the address, so the host is not for us to know. The relay has the same rule
 * (`manage.rs`), and an ID counts only once Orca says that it is a webhook of this bot.
 */
export function orcaHookId(address: string): string | null {
  try {
    const parts = new URL(address.trim()).pathname.split('/').filter(Boolean)
    const id = parts.at(-3) === 'hooks' ? parts.at(-2) : parts.at(-2) === 'hooks' ? parts.at(-1) : undefined
    return id && /^wh_[A-Za-z0-9]{16}$/.test(id) ? id : null
  } catch {
    return null
  }
}

/** The bot name a relay.toml gives, if it can be read. */
export function botNameOfConfig(toml: string): string | null {
  try {
    const name = parseToml(toml).bot_name
    return typeof name === 'string' && name.trim() ? name.trim() : null
  } catch {
    return null
  }
}

export type BoundWebhook = { configured: boolean; orcaHookId?: string | null }
/** One webhook a relay delivers to; `bot` names whose it is in a relay for several. */
export type UsedWebhook = BoundWebhook & { bot?: string; id?: string }

/** Whether this is a settings file of another format than `relay.toml` has today, such as one for
 *  several bots: where that keeps a webhook is not known here. */
function unknownFormat(toml: string): boolean {
  try {
    const settings = parseToml(toml)
    return ['version', 'bot', 'connection'].some((key) => key in settings)
  } catch {
    // Not readable as TOML at all: maybe only by this small parser.
    return /^\s*(version\s*=|\[\[?\s*(bot|connection)\b)/m.test(toml)
  }
}

/** Whether a settings file that does not name this webhook may still use it. */
export function mayUseWebhook(toml: string, hookId: string): boolean {
  return toml.includes(hookId) || unknownFormat(toml)
}

/** The webhook a relay.toml names, for a relay that is not running to say; null: it cannot be read. */
export function webhookOfConfig(toml: string): BoundWebhook | null {
  if (unknownFormat(toml)) return null
  try {
    const { webhook } = parseToml(toml)
    if (webhook !== undefined && !isTable(webhook)) return null
    const url = webhook?.url
    if (url === undefined) return { configured: false, orcaHookId: null }
    return typeof url === 'string' ? { configured: true, orcaHookId: orcaHookId(url) } : null
  } catch {
    return null
  }
}

/** Every webhook a settings file names, one for each bot of a file for several; null: it cannot be
 *  read, or something in it is not as it should be. */
export function webhooksOfConfig(toml: string): UsedWebhook[] | null {
  if (!unknownFormat(toml)) {
    const hook = webhookOfConfig(toml)
    return hook && [hook]
  }
  try {
    const { version, bot = [] } = parseToml(toml)
    if (!isNumber(version, 2) || !Array.isArray(bot)) return null
    const hooks = bot.map((b): UsedWebhook | null => {
      if (!isTable(b)) return null
      const { webhook } = b
      const url = isTable(webhook) ? webhook.url : undefined
      if ((webhook !== undefined && !isTable(webhook)) || (url !== undefined && typeof url !== 'string')) return null
      const name = typeof b.name === 'string' ? b.name : typeof b.id === 'string' ? b.id : undefined
      return { configured: url !== undefined, orcaHookId: url === undefined ? null : orcaHookId(url), ...(name ? { bot: name } : {}), ...(typeof b.id === 'string' ? { id: b.id } : {}) }
    })
    return hooks.every((h) => h !== null) ? hooks as UsedWebhook[] : null
  } catch {
    return null
  }
}

/**
 * The automation Orca deletes along with this bot's webhook. `gone`: Orca has no such webhook;
 * `foreign`: it is another bot's; `shared`: the automation is not only for this webhook;
 * `unsupported`: this Orca has no CLI for it; `unconfirmed`: not this bot's, and Orca did not say
 * whether it still has it.
 */
export async function boundAutomation(sys: Sys, botId: string, hookId: string): Promise<
  { state: 'found'; automationId: string } | { state: 'foreign'; botId?: string } | { state: 'gone' | 'shared' | 'unsupported' | 'unconfirmed' }
> {
  const r = await orcaCli(sys, ['webhooks', 'list', '--bot', botId], 20000)
  if (!r.ok) {
    if (r.unsupported) return { state: 'unsupported' }
    throw new Error(r.error)
  }
  const hooks = (r.result as { hooks?: unknown } | null)?.hooks
  if (!Array.isArray(hooks)) throw new Error('Orca did not list this bot’s webhooks.')
  const hook = (hooks as Record<string, unknown>[]).find((h) => h.hookId === hookId)
  if (!hook) {
    // The list is this bot's only: Orca is asked for the webhook itself too.
    const shown = await orcaCli(sys, ['webhooks', 'show', '--hook', hookId], 20000)
    if (!shown.ok) return { state: shown.error === 'webhook_not_found' ? 'gone' : 'unconfirmed' }
    if (!JSON.stringify(shown.result ?? null).includes(hookId)) return { state: 'unconfirmed' }
    const answer = shown.result as { botId?: unknown; hook?: { botId?: unknown } }
    return { state: 'foreign', botId: str(answer.hook?.botId) ?? str(answer.botId) }
  }
  const automationId = deletableAutomation(hook, botId)
  return automationId ? { state: 'found', automationId } : { state: 'shared' }
}

export async function removeAutomation(sys: Sys, automationId: string): Promise<void> {
  const removed = await orcaCli(sys, ['automations', 'remove', '--id', automationId], 20000, true)
  if (!removed.ok) throw new Error(removed.error)
}
