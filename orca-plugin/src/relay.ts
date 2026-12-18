// The relay's admin API as the worker calls it. Pure apart from `fetch`, which tests replace.
import type { ConnectorEdit, NewInvite, Pairing, RelayInfo, SettingsEdit, TokenCheck } from './protocol'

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
  init: RequestInit = {}
): Promise<unknown> {
  let res: Response
  try {
    res = await fetchImpl(`${base}${path}`, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS)
    })
  } catch {
    throw new RelayError(`The relay does not answer at ${base}. Is it running?`)
  }
  let body: { ok?: boolean; error?: string } | null = null
  try {
    body = (await res.json()) as { ok?: boolean; error?: string }
  } catch {
    body = null
  }
  if (res.status === 403) {
    throw new RelayError('The relay refused the admin token. Use its api.admin_token.', 'invalid_params')
  }
  if (res.status === 404) {
    throw new RelayError('This relay is too old for the panel: update orca-relay.', 'action_failed', 404)
  }
  if (!res.ok || !body || body.ok === false) {
    const why = typeof body?.error === 'string' ? body.error : `HTTP ${res.status}`
    throw new RelayError(`The relay refused: ${why}`, res.status === 409 ? 'conflict' : 'action_failed')
  }
  return body
}

export function connectors(fetchImpl: Fetch, base: string, token: string): Promise<RelayInfo> {
  return call(fetchImpl, base, token, '/v1/connectors') as Promise<RelayInfo>
}

export async function saveConnector(
  fetchImpl: Fetch,
  base: string,
  token: string,
  edit: Omit<ConnectorEdit, 'botId'>
): Promise<void> {
  const { id, custom, ...rest } = edit
  // A connector of your own goes to the relay as its channel and command line.
  const body = custom ? { ...rest, channel: custom.channel, command: custom.command } : rest
  await call(fetchImpl, base, token, `/v1/connectors/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
}

export async function saveSettings(
  fetchImpl: Fetch,
  base: string,
  token: string,
  edit: Omit<SettingsEdit, 'botId'>
): Promise<void> {
  await call(fetchImpl, base, token, '/v1/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(edit)
  })
}

/** A test message through the path messages take now (`webhook` or `outbox`). */
export async function sendTest(fetchImpl: Fetch, base: string, token: string): Promise<{ via: string }> {
  const body = (await call(fetchImpl, base, token, '/v1/test', { method: 'POST' })) as { via?: unknown }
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

export async function removeConnector(fetchImpl: Fetch, base: string, token: string, id: string): Promise<void> {
  await call(fetchImpl, base, token, `/v1/connectors/${encodeURIComponent(id)}`, { method: 'DELETE' })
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
