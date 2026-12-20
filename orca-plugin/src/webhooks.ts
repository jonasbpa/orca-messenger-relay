// The bot's webhooks in Orca, read through Orca's own CLI (the plugin API has no webhooks, and
// nothing gives a webhook's URL or key: the owner copies the URL from Orca). The bot makes its
// webhook itself, from the prompt the owner pastes into its chat (see inbox.ts).
import type { WebhookHook, WebhookInfo } from './protocol'
import { pathsOf, type Sys } from './system'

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

export async function orcaCli(sys: Sys, args: string[], timeoutMs: number, mutation = false): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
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
      return { ok: false, error: out.error?.message ?? 'Orca refused.' }
    } catch {
      // Not Orca's answer: try the next program, and say what this one printed if none works.
      last = failure(r)
      if (mutation) return { ok: false, error: 'Orca did not confirm the change.' }
    }
  }
  return { ok: false, error: last ?? "Orca's command line (orca) was not found." }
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

function deletableAutomation(hook: Record<string, unknown>, botId: string): string | undefined {
  const id = str(hook.automationId)
  return hook.botId === botId && hook.deletesAutomation === true && id && /^[A-Za-z0-9][\w-]*$/.test(id)
    ? id
    : undefined
}

/** Rechecks the exact bot, hook and dedicated automation before using Orca's public CLI. */
export async function deleteWebhook(sys: Sys, botId: string, hookId: string, checkBinding: () => Promise<void>): Promise<void> {
  const { r, hooks } = await hooksForBot(sys, botId)
  if (!r.ok) throw new Error('Could not verify this bot’s Orca webhook. Refresh and try again.')
  const matches = hooks.filter((h) => h.hookId === hookId)
  if (matches.length !== 1) throw new Error('The webhook changed in Orca. Refresh and try again.')
  const automationId = deletableAutomation(matches[0], botId)
  if (!automationId) {
    throw new Error('This webhook’s automation cannot be safely deleted here. Manage it in Orca.')
  }
  await checkBinding()
  const removed = await orcaCli(sys, ['automations', 'remove', '--id', automationId], 20000, true)
  if (!removed.ok) throw new Error('Orca did not confirm deletion. Refresh the webhook status before retrying.')
}
