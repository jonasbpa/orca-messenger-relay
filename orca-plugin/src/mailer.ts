// Agent mail to bots, while Orca is open. Orca sends agent mail only from one of its own
// terminals, so the plugin keeps one terminal of its own per bot, titled "Messenger Relay mail",
// in the bot's home folder (opened in the background, never focused), and types each
// `orca orchestration send` into it. The mail's text goes through a private file, and the
// command's answer comes back through another, so nothing depends on the terminal's shell.
//
// While a local relay keeps batches in its outbox (the bot has no webhook), the mailer hands
// each one to the bot and marks it done. It remembers the ids it delivered, so a relay that
// restarts and puts a batch back never makes it deliver twice.
import type { OrcaWorkerApi } from 'orca/worker'
import { instances } from './local'
import { batchMail } from './mailtext'
import { RelayError, type Fetch } from './relay'
import { pathsOf, relayPaths, type Sys } from './system'

export const MAIL_TERMINAL = 'Messenger Relay mail'
/** Storage: the mail terminal of each bot's workspace, `{ [workspaceId]: terminalId }` (its
 *  shell renames the tab, so it is found by id, not by title). */
const TERMINALS = 'mail-terminals'
/** Storage: ids of outbox batches delivered (newest last), so none goes twice. */
const DELIVERED = 'mailed'
const KEEP = 500

type Waiting = { id: string; channel: string; chatId: string; payload: unknown }

/** Reads what a command wrote: Windows PowerShell 5.1 writes UTF-16, the rest UTF-8. */
export function decodeAnswer(raw: string): unknown {
  const text = raw.replace(/^\uFEFF/, '').replace(/\u0000/g, '').replace(/\uFFFD/g, '')
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end < start) return null
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
}

/** A bot id or name as it may go on a command line. */
function safeBot(bot: string): string {
  if (!/^[\p{L}\p{N}._ -]{1,128}$/u.test(bot)) throw new RelayError('This bot cannot be named on a command line.', 'conflict')
  return bot
}

export class Mailer {
  private queue: Promise<unknown> = Promise.resolve()
  private draining = false
  private stopped = false
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(
    private orca: OrcaWorkerApi,
    private sys: Sys,
    private fetchImpl: Fetch,
    /** How long to wait for a command's answer, in steps of 250 ms. */
    private waitSteps = 120
  ) {}

  /** The bot's home folder workspace: the folder whose bot.json has this id. */
  async workspaceOf(botId: string): Promise<string | null> {
    const { join } = pathsOf(this.sys)
    const rows = (await this.orca.host.call('workspace.list')).workspaces.filter((r) => r.kind === 'folder')
    for (const r of rows) {
      try {
        const bot = JSON.parse(await this.sys.readText(join(r.path, 'bot.json'))) as { id?: unknown }
        if (typeof bot.id === 'string' && bot.id.trim() === botId) return r.id
      } catch {
        // Not a bot's folder.
      }
    }
    return null
  }

  /** The plugin's mail terminal in that workspace, opened in the background when missing. */
  async terminal(workspaceId: string): Promise<string> {
    const stored = await this.orca.storage.get(TERMINALS)
    const known = stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, string>) : {}
    const listed = (await this.orca.host.call('terminal.list', { workspaceId })).terminals
    if (known[workspaceId] && listed.some((t) => t.id === known[workspaceId])) return known[workspaceId]
    const id = (await this.orca.host.call('terminal.create', { workspaceId, title: MAIL_TERMINAL })).terminalId
    await this.orca.storage.set(TERMINALS, { ...known, [workspaceId]: id })
    await this.sys.sleep(1500) // Its shell starts.
    return id
  }

  /** Mails a bot (`--type handoff`: it takes it over). One mail at a time. */
  send(botId: string, subject: string, body: string): Promise<void> {
    const run = this.queue.then(() => this.sendNow(botId, subject, body))
    this.queue = run.catch(() => undefined)
    return run
  }

  private async sendNow(botId: string, subject: string, body: string): Promise<void> {
    const workspaceId = await this.workspaceOf(botId)
    if (!workspaceId) throw new RelayError("Orca does not list this bot's folder: it cannot be mailed.", 'conflict')
    const { join } = pathsOf(this.sys)
    const dir = join(relayPaths(this.sys).dataDir, 'mail')
    await this.sys.makeDir(dir)
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const bodyFile = join(dir, `${stamp}.txt`)
    const answerFile = join(dir, `${stamp}.json`)
    await this.sys.writeText(bodyFile, body)
    const cleanSubject = subject.replace(/["`$%!^&|<>\r\n]/g, '').slice(0, 120) || 'Messenger Relay'
    const line =
      `orca orchestration send --to "bot:${safeBot(botId)}" --type handoff --subject "${cleanSubject}" ` +
      `--body-file "${bodyFile}" --json > "${answerFile}"`
    try {
      const terminalId = await this.terminal(workspaceId)
      const typed = await this.orca.host.call('terminal.sendText', { terminalId, text: line, enter: true })
      if (!typed.accepted) throw new RelayError('The mail terminal did not take the command.')
      for (let i = 0; i < this.waitSteps; i++) {
        await this.sys.sleep(250)
        let raw: string
        try {
          raw = await this.sys.readText(answerFile)
        } catch {
          continue
        }
        const answer = decodeAnswer(raw) as { ok?: boolean; error?: { message?: string } } | null
        if (!answer) continue
        if (answer.ok) return
        throw new RelayError(`Orca did not send the mail: ${answer.error?.message ?? 'refused'}`)
      }
      throw new RelayError('Orca did not answer the mail command in time.')
    } finally {
      await this.sys.remove(bodyFile)
      await this.sys.remove(answerFile)
    }
  }

  private async delivered(): Promise<string[]> {
    const v = await this.orca.storage.get(DELIVERED)
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  }

  private async markDelivered(id: string): Promise<void> {
    const list = [...(await this.delivered()).filter((x) => x !== id), id].slice(-KEEP)
    await this.orca.storage.set(DELIVERED, list)
  }

  private async call(base: string, token: string, path: string, method = 'GET'): Promise<Response> {
    return this.fetchImpl(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(5000)
    })
  }

  /** Hands every waiting batch of every local relay that serves a bot to its bot. */
  async drain(): Promise<number> {
    if (this.draining || this.stopped) return 0
    this.draining = true
    let sent = 0
    try {
      for (const inst of await instances(this.sys)) {
        if (!inst.orcaBotId) continue
        let items: Waiting[]
        try {
          const res = await this.call(inst.url, inst.token, '/v1/outbox')
          if (!res.ok) continue
          items = ((await res.json()) as { items?: Waiting[] }).items ?? []
        } catch {
          continue
        }
        for (const item of items) {
          if (this.stopped) return sent
          if (!(await this.delivered()).includes(item.id)) {
            const { subject, body } = batchMail(item.payload)
            try {
              await this.send(inst.orcaBotId, subject, body)
            } catch (err) {
              this.orca.log(`could not mail bot ${inst.orcaBotId}: ${err instanceof Error ? err.message : String(err)}`)
              break
            }
            await this.markDelivered(item.id)
            sent++
          }
          await this.call(inst.url, inst.token, `/v1/outbox/${encodeURIComponent(item.id)}/done`, 'POST').catch(() => null)
        }
      }
    } finally {
      this.draining = false
    }
    return sent
  }

  /** Drains every few seconds while the worker runs (that is, while Orca is open). */
  start(everyMs = 5000): void {
    this.timer = setInterval(() => void this.drain(), everyMs)
    void this.drain()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}
