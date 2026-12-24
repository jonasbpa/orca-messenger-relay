// The relay's admin API as the worker calls it. Pure apart from `fetch`, which tests replace.
import type { ConnectorEdit, Job, NewInvite, Pairing, Problem, RelayInfo, Review, ReviewAnswer, SettingsEdit, TokenCheck } from './protocol'

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>

/** An error the panel may show as is: it never holds the admin token or a bot token. */
export class RelayError extends Error {
  code: 'invalid_params' | 'action_failed' | 'conflict'
  constructor(message: string, code: RelayError['code'] = 'action_failed', readonly httpStatus?: number) {
    super(message)
    this.code = code
  }
}

function loopback(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase()
  return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h)
}

/**
 * The relay's base URL, checked: plain http only to this machine (the admin token must not
 * cross a network in clear text), https anywhere; no path, query or credentials.
 */
export function relayUrl(input: string): string {
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    throw new RelayError('Enter the relay URL, like http://127.0.0.1:7780.', 'invalid_params')
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new RelayError('Enter only the relay address, like http://127.0.0.1:7780.', 'invalid_params')
  }
  if (url.protocol === 'http:' && !loopback(url.hostname)) {
    throw new RelayError('A relay on another machine needs https.', 'invalid_params')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new RelayError('The relay URL must start with http:// or https://.', 'invalid_params')
  }
  return url.origin
}

/** The relay's own admin tokens are 32 characters or more. */
export function checkToken(token: string): string {
  const t = token.trim()
  if (t.length < 32 || /\s/.test(t)) {
    throw new RelayError('The admin token is the relay\'s api.admin_token (32 characters or more).', 'invalid_params')
  }
  return t
}

const TIMEOUT_MS = 5000

async function call(
  fetchImpl: Fetch,
  base: string,
  token: string,
  path: string,
  init: RequestInit = {},
  problems = false,
  timeoutMs = TIMEOUT_MS
): Promise<unknown> {
  let res: Response
  try {
    res = await fetchImpl(`${base}${path}`, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs)
    })
  } catch {
    throw new RelayError(`The relay does not answer at ${base}. Is it running?`)
  }
  let body: { ok?: boolean; error?: string; problem?: unknown } | null = null
  try {
    body = (await res.json()) as { ok?: boolean; error?: string; problem?: unknown }
  } catch {
    body = null
  }
  if (res.status === 403) {
    throw new RelayError('The relay refused the admin token. Use its api.admin_token.', 'invalid_params')
  }
  if (res.status === 404) {
    throw new RelayError('This relay is too old for the panel: update orca-relay.', 'action_failed', 404)
  }
  if (problems && res.ok && body?.problem) return body
  if (!res.ok || !body || body.ok === false) {
    const why = typeof body?.error === 'string' ? body.error : `HTTP ${res.status}`
    throw new RelayError(`The relay refused: ${why}`, res.status === 409 ? 'conflict' : 'action_failed', res.status)
  }
  return body
}

export function connectors(fetchImpl: Fetch, base: string, token: string): Promise<RelayInfo> {
  return call(fetchImpl, base, token, '/v1/connectors') as Promise<RelayInfo>
}

const put = (body: unknown, method = 'PUT'): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body)
})

/** Whether an edit restarted the whole relay: newer ones restart only the connector, if anything. */
const restarting = (body: unknown) => (body as { restarting?: unknown }).restarting !== false

/** Saves a connector; true when the relay restarts because of it. */
export async function saveConnector(
  fetchImpl: Fetch,
  base: string,
  token: string,
  edit: Omit<ConnectorEdit, 'relay' | 'seen'>
): Promise<boolean> {
  const { id, ...body } = edit
  const path = `/v1/connectors/${encodeURIComponent(id)}`
  const { addAllowed, removeAllowed, addGroups, removeGroups, ...whole } = body
  try {
    return restarting(await call(fetchImpl, base, token, path, put(body)))
  } catch (err) {
    const lists = addAllowed || removeAllowed || addGroups || removeGroups
    if (!lists || !(err instanceof RelayError) || !err.message.includes('unknown field')) throw err
  }
  // An older relay only takes whole lists: from what it has now.
  const now = (await connectors(fetchImpl, base, token)).connectors.find((c) => c.id === id)
  const merged = (list: string[], add: string[] = [], remove: string[] = []) => [
    ...list.filter((x) => !remove.includes(x)),
    ...add.filter((x) => !list.includes(x))
  ]
  if (addAllowed || removeAllowed) whole.allowed = merged(now?.allowed ?? [], addAllowed, removeAllowed)
  if (addGroups || removeGroups) whole.allowedGroups = merged(now?.groups.allowed ?? [], addGroups, removeGroups)
  return restarting(await call(fetchImpl, base, token, path, put(whole)))
}

/** What a connector folder or program would run. A folder that cannot be used is an answer, not an error. */
export async function reviewConnector(fetchImpl: Fetch, base: string, token: string, path: string, args: string[]): Promise<ReviewAnswer> {
  const body = (await call(fetchImpl, base, token, '/v1/custom/review', put({ path, args }, 'POST'), true)) as {
    problem?: Problem
    review?: Review
    suggest?: { id: string; channel: string }
    returning?: boolean
  }
  if (body.problem) return { problem: body.problem }
  if (!body.review || !body.suggest) throw new RelayError('The relay could not read the connector.')
  return { review: body.review, suggest: body.suggest, returning: body.returning === true }
}

const jobOf = (body: unknown): Job => (body as { job: Job }).job

export async function startJob(fetchImpl: Fetch, base: string, token: string, kind: Job['kind'], review: string): Promise<Job> {
  return jobOf(await call(fetchImpl, base, token, '/v1/custom/jobs', put({ kind, review }, 'POST')))
}

export async function connectorJob(fetchImpl: Fetch, base: string, token: string, id: string, cancel = false): Promise<Job> {
  return jobOf(await call(fetchImpl, base, token, `/v1/custom/jobs/${encodeURIComponent(id)}`, { method: cancel ? 'DELETE' : 'GET' }))
}

export async function saveSettings(
  fetchImpl: Fetch,
  base: string,
  token: string,
  edit: Omit<SettingsEdit, 'botId'>
): Promise<boolean> {
  return restarting(await call(fetchImpl, base, token, '/v1/settings', put(edit)))
}

/** Saves the settings of one bot of a relay for several. Only that bot starts again. */
export async function saveBot(fetchImpl: Fetch, base: string, token: string, botId: string, edit: Omit<SettingsEdit, 'botId'>): Promise<boolean> {
  return restarting(await call(fetchImpl, base, token, `/v1/bots/${encodeURIComponent(botId)}`, put(edit)))
}

/** Puts a bot into a relay for several. Nothing else there starts again. */
export async function addBot(fetchImpl: Fetch, base: string, token: string, bot: { id: string; name: string; sendDirs: string[] }): Promise<void> {
  await call(fetchImpl, base, token, '/v1/bots', { ...put(bot), method: 'POST' })
}

/**
 * Takes a bot out of a relay for several, with its data and the messages that wait. Answers the
 * data folder when the relay did not make it: whoever did deletes it.
 */
export async function removeBot(fetchImpl: Fetch, base: string, token: string, botId: string): Promise<string | null> {
  try {
    const { folder } = await call(fetchImpl, base, token, `/v1/bots/${encodeURIComponent(botId)}`, { method: 'DELETE' }) as { folder?: unknown }
    return typeof folder === 'string' ? folder : null
  } catch (err) {
    // An earlier attempt whose answer was lost.
    if (err instanceof RelayError && err.httpStatus === 404) return null
    throw err
  }
}

/** Long enough for every connection of a relay to come back, or to go back. */
const MOVE_MS = 280000

/** Moves the relay with this settings file into the one for several. `check`: only tells whether it can. */
export async function moveHere(fetchImpl: Fetch, base: string, token: string,
  ask: { config: string; bot: { id: string; name: string; sendDirs: string[] }; check?: true }): Promise<string[]> {
  const { notes } = await call(fetchImpl, base, token, '/v1/moves', put(ask, 'POST'), false, ask.check ? 20000 : MOVE_MS) as { notes?: string[] }
  return notes ?? []
}

export async function moveBack(fetchImpl: Fetch, base: string, token: string, id: string): Promise<string[]> {
  const { notes } = await call(fetchImpl, base, token, `/v1/moves/${encodeURIComponent(id)}`, { method: 'DELETE' }, false, MOVE_MS) as { notes?: string[] }
  return notes ?? []
}

export async function closeOldAddress(fetchImpl: Fetch, base: string, token: string, id: string): Promise<void> {
  await call(fetchImpl, base, token, `/v1/moves/${encodeURIComponent(id)}/old-address`, { method: 'DELETE' })
}

/** Turns on a bot or a connection that waits after repeated crashes. */
export async function turnOn(fetchImpl: Fetch, base: string, token: string, kind: 'bots' | 'connectors', id: string): Promise<boolean> {
  return restarting(await call(fetchImpl, base, token, `/v1/held/${kind}/${encodeURIComponent(id)}`, { method: 'DELETE' }))
}

/** A test message through the path messages take now (`webhook` or `outbox`). */
export async function sendTest(fetchImpl: Fetch, base: string, token: string, botId?: string): Promise<{ via: string }> {
  const headers: Record<string, string> = botId === undefined ? {} : { 'x-relay-bot': botId }
  const body = (await call(fetchImpl, base, token, '/v1/test', { method: 'POST', headers })) as { via?: unknown }
  return { via: typeof body.via === 'string' ? body.via : 'unknown' }
}

export async function createInvite(fetchImpl: Fetch, base: string, token: string, id: string): Promise<NewInvite> {
  const body = (await call(fetchImpl, base, token, `/v1/connectors/${encodeURIComponent(id)}/invites`, { method: 'POST' })) as {
    code?: unknown
    link?: unknown
    qr?: { size?: unknown; path?: unknown } | null
    invite?: { expires?: unknown }
  }
  if (typeof body.code !== 'string') throw new RelayError('The relay made no invite.')
  const out: NewInvite = {
    code: body.code,
    link: typeof body.link === 'string' ? body.link : null,
    expires: typeof body.invite?.expires === 'string' ? body.invite.expires : ''
  }
  if (typeof body.qr?.size === 'number' && typeof body.qr.path === 'string') out.qr = { size: body.qr.size, path: body.qr.path }
  return out
}

export async function revokeInvite(fetchImpl: Fetch, base: string, token: string, id: string, invite: string): Promise<void> {
  await call(fetchImpl, base, token, `/v1/connectors/${encodeURIComponent(id)}/invites/${encodeURIComponent(invite)}`, { method: 'DELETE' })
}

export async function markRequest(
  fetchImpl: Fetch,
  base: string,
  token: string,
  id: string,
  body: { kind: string; id: string; ignored?: boolean; forget?: boolean }
): Promise<void> {
  await call(fetchImpl, base, token, `/v1/connectors/${encodeURIComponent(id)}/requests`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
}

export async function removeConnector(fetchImpl: Fetch, base: string, token: string, id: string): Promise<boolean> {
  return restarting(await call(fetchImpl, base, token, `/v1/connectors/${encodeURIComponent(id)}`, { method: 'DELETE' }))
}

export async function pairing(fetchImpl: Fetch, base: string, token: string, id: string): Promise<Pairing> {
  const body = (await call(fetchImpl, base, token, `/v1/connectors/${encodeURIComponent(id)}/pairing`)) as {
    state?: unknown
    pairing?: { kind?: unknown; value?: unknown } | null
    qr?: { size?: unknown; path?: unknown } | null
  }
  const kind = body.pairing?.kind === 'qr' || body.pairing?.kind === 'code' ? body.pairing.kind : null
  const out: Pairing = { state: typeof body.state === 'string' ? body.state : 'starting', kind }
  if (kind === 'code' && typeof body.pairing?.value === 'string') out.value = body.pairing.value
  if (kind === 'qr' && typeof body.qr?.size === 'number' && typeof body.qr.path === 'string') {
    out.qr = { size: body.qr.size, path: body.qr.path }
  }
  return out
}

/** The shape of a token @BotFather gives, as the relay checks it: digits, a colon, then 20 to 100 letters, digits, - or _. */
export const TELEGRAM_TOKEN = /^\d{3,20}:[A-Za-z0-9_-]{20,100}$/

/** Asks Telegram (getMe) whether a bot token works. The token never appears in a message. */
export async function checkTelegramToken(fetchImpl: Fetch, input: string): Promise<TokenCheck> {
  const token = input.trim()
  if (!TELEGRAM_TOKEN.test(token)) {
    return { ok: false, reason: 'That is not a bot token. It looks like 123456789:AA... and comes from @BotFather.' }
  }
  let res: Response
  try {
    res = await fetchImpl(`https://api.telegram.org/bot${token}/getMe`, {
      redirect: 'error',
      signal: AbortSignal.timeout(8000)
    })
  } catch {
    return { ok: false, reason: 'Telegram could not be reached. Check the connection and try again.' }
  }
  if (res.status === 401 || res.status === 404) {
    return { ok: false, reason: 'Telegram does not know this token. Copy it again from @BotFather.' }
  }
  type GetMe = { ok?: boolean; result?: { username?: unknown; first_name?: unknown } }
  let body: GetMe | null = null
  try {
    body = (await res.json()) as GetMe
  } catch {
    body = null
  }
  const username = body?.result?.username
  if (!res.ok || !body?.ok || typeof username !== 'string') {
    return { ok: false, reason: `Telegram did not accept the token (HTTP ${res.status}).` }
  }
  const name = typeof body.result?.first_name === 'string' ? body.result.first_name : username
  return { ok: true, username, name }
}

/** Whether release `a` is older than `b` (x.y.z, pre-release tags ignored). */
export function olderVersion(a: string, b: string): boolean {
  const parts = (v: string) => v.replace(/^v/, '').split(/[-+]/)[0].split('.').map((n) => Number(n) || 0)
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0)
  }
  return false
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** After an edit the relay restarts: waits until it answers again (or gives up). */
export async function waitForRestart(
  fetchImpl: Fetch,
  base: string,
  token: string,
  { firstDelayMs = 750, stepMs = 500, totalMs = 20000 } = {}
): Promise<RelayInfo | null> {
  await sleep(firstDelayMs)
  const until = Date.now() + totalMs
  while (Date.now() < until) {
    try {
      return await connectors(fetchImpl, base, token)
    } catch {
      await sleep(stepMs)
    }
  }
  return null
}

/** One entry per line or comma: what the panel's text box holds. */
export function splitList(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean)
}
