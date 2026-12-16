// The relay's admin API as the worker calls it. Pure apart from `fetch`, which tests replace.
import type { ConnectorEdit, RelayInfo, SettingsEdit } from './protocol'

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>

/** An error the panel may show as is: it never holds the admin token or a bot token. */
export class RelayError extends Error {
  code: 'invalid_params' | 'action_failed' | 'conflict'
  constructor(message: string, code: RelayError['code'] = 'action_failed') {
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
    throw new RelayError('This relay is too old for the panel: update orca-relay.')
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
  const { id, ...body } = edit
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
