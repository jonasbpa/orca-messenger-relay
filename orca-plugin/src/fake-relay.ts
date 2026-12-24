// A stand-in for orca-relay's admin API, for the tests: it answers `fetch` like the relay does.
import type { Connector, RelayInfo } from './protocol'
import type { Fetch } from './relay'

export const ADMIN = 'a'.repeat(64)
export const BOT_TOKEN = '123456:ABCdefGHIjklMNOpqrSTUvwxYZ012345'

export function relayInfo(connectors: Connector[] = []): RelayInfo {
  return {
    version: '0.2.1',
    botName: 'Nova',
    editable: true,
    readOnly: null,
    connectors,
    settings: { echo: true, quietMs: 8000, envManaged: [], webhookUrl: true, webhookSigned: false },
    webhook: { configured: true, lastAttempt: null, lastDelivered: null },
    pending: { buffered: 0 }
  }
}

export function telegram(over: Partial<Connector> = {}): Connector {
  return {
    id: 'telegram',
    kind: 'telegram',
    channel: 'telegram',
    preset: 'telegram',
    enabled: true,
    allowed: ['42'],
    secrets: { token: true },
    envManaged: false,
    groups: { mode: 'off', allowed: [], senders: 'allowed' },
    groupsSupported: true,
    seenGroups: [],
    started: true,
    state: 'connected',
    detail: null,
    pairing: false,
    lastInbound: null,
    ...over
  }
}

export type FakeRelay = {
  fetch: Fetch
  info: RelayInfo
  /** Every request: method, path, authorization header and JSON body. */
  calls: { method: string; path: string; auth: string | null; body: unknown; bot?: string }[]
  down: boolean
  /** Behaves like a relay that only takes whole lists. */
  old?: boolean
  /** Batches waiting for the plugin (`GET /v1/outbox`). */
  outbox: { id: string; channel: string; chatId: string; payload: unknown }[]
  /** Called with each `PUT /v1/settings` body (the fake system rewrites the discovery file). */
  onSettings?: (edit: Record<string, unknown>) => void
}

export function fakeRelay(info: RelayInfo = relayInfo([telegram()])): FakeRelay {
  const relay: FakeRelay = {
    info,
    calls: [],
    outbox: [],
    down: false,
    fetch: async (url, init = {}) => {
      if (relay.down) throw new TypeError('fetch failed')
      const u = new URL(url)
      const method = init.method ?? 'GET'
      const headers = (init.headers ?? {}) as Record<string, string>
      const auth = headers.authorization ?? null
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
      relay.calls.push({ method, path: u.pathname, auth, body, ...(headers['x-relay-bot'] ? { bot: headers['x-relay-bot'] } : {}) })
      const json = (status: number, value: unknown) =>
        new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
      if (u.pathname === '/healthz') return json(200, { ok: true })
      if (auth !== `Bearer ${ADMIN}`) return json(403, { ok: false, error: 'Forbidden resource' })
      if (method === 'GET' && u.pathname === '/v1/connectors') return json(200, { ok: true, ...relay.info })
      if (method === 'GET' && u.pathname === '/v1/outbox') return json(200, { ok: true, items: relay.outbox })
      const done = /^\/v1\/outbox\/([^/]+)\/done$/.exec(u.pathname)
      if (method === 'POST' && done) {
        const id = decodeURIComponent(done[1])
        if (!relay.outbox.some((b) => b.id === id)) return json(404, { ok: false, error: `no batch ${id}` })
        relay.outbox = relay.outbox.filter((b) => b.id !== id)
        return json(200, { ok: true })
      }
      const inv = /^\/v1\/connectors\/([^/]+)\/invites$/.exec(u.pathname)
      if (method === 'POST' && inv) {
        return json(200, { ok: true, code: 'Abc123Def456', link: 'https://t.me/nova_bot?start=Abc123Def456', invite: { expires: '2026-12-18T00:00:00Z' }, qr: { size: 21, path: 'M0 0h7v1h-7z' } })
      }
      const req = /^\/v1\/connectors\/([^/]+)\/requests$/.exec(u.pathname)
      if (method === 'PUT' && req) return json(200, { ok: true })
      if (method === 'PUT' && /^\/v1\/bots\/[^/]+$/.test(u.pathname)) return json(200, { ok: true, restarting: false })
      if (method === 'DELETE' && u.pathname.startsWith('/v1/held/')) return json(200, { ok: true, restarting: false })
      if (method === 'POST' && u.pathname === '/v1/test') {
        if (relay.info.bots) return json(200, { ok: true, via: 'webhook' })
        if (relay.info.webhook.configured) return json(200, { ok: true, via: 'webhook' })
        relay.outbox.push({ id: `test-${relay.outbox.length}`, channel: 'relay-test', chatId: 'relay-test', payload: { channel: 'relay-test' } })
        return json(200, { ok: true, via: 'outbox' })
      }
      if (method === 'POST' && u.pathname === '/v1/custom/review') {
        const problem = { code: 'manifest', message: 'there is nothing at that path' }
        if ((body as { path: string }).path !== '/c/planes') return json(200, { ok: false, error: problem.message, problem })
        return json(200, { ok: true, review: { digest: 'digest-1', command: ['node', 'main.js'] }, suggest: { id: 'planes', channel: 'planes' }, returning: false })
      }
      if (u.pathname.startsWith('/v1/custom/jobs')) {
        const state = method === 'POST' ? 'running' : method === 'DELETE' ? 'cancelled' : 'done'
        return json(200, { ok: true, job: { id: 'job-1', kind: 'check', review: 'digest-1', state, output: [], failed: [], checks: 0 } })
      }
      const m = /^\/v1\/connectors\/([^/]+)$/.exec(u.pathname)
      if (method === 'PUT' && m) {
        const id = decodeURIComponent(m[1])
        const edit = body as { preset?: string; enabled?: boolean; allowed?: string[]; addAllowed?: string[]; token?: string }
        if (relay.old && edit.addAllowed) return json(400, { ok: false, error: 'unknown field `addAllowed`' })
        if (edit.allowed?.some((a) => !/^\d+$/.test(a))) {
          return json(400, { ok: false, error: 'allowed: Telegram user ids are digits only' })
        }
        const existing = relay.info.connectors.find((c) => c.id === id)
        const next = existing ?? telegram({ id, allowed: [], secrets: { token: false } })
        if (edit.enabled !== undefined) next.enabled = edit.enabled
        if (edit.allowed) next.allowed = edit.allowed
        if (edit.addAllowed) next.allowed = [...next.allowed, ...edit.addAllowed]
        if (edit.token) next.secrets = { token: true }
        if (!existing) relay.info.connectors.push(next)
        // Only the connector restarts, not the relay.
        return json(200, { ok: true, restarting: false })
      }
      if (method === 'DELETE' && m) {
        const id = decodeURIComponent(m[1])
        if (!relay.info.connectors.some((c) => c.id === id)) return json(409, { ok: false, error: `unknown connector ${id}` })
        relay.info.connectors = relay.info.connectors.filter((c) => c.id !== id)
        return json(200, { ok: true, restarting: true })
      }
      const p = /^\/v1\/connectors\/([^/]+)\/pairing$/.exec(u.pathname)
      if (method === 'GET' && p) {
        return json(200, { ok: true, state: 'pairing', pairing: { kind: 'qr', value: '2@abc' }, qr: { size: 21, path: 'M0 0h7v1h-7z' } })
      }
      if (method === 'PUT' && u.pathname === '/v1/settings') {
        const edit = body as { echo?: boolean; quietMs?: number }
        if (edit.echo !== undefined) relay.info.settings.echo = edit.echo
        if (edit.quietMs !== undefined) relay.info.settings.quietMs = edit.quietMs
        relay.onSettings?.(body as Record<string, unknown>)
        return json(200, { ok: true, restarting: true })
      }
      return json(404, { ok: false, error: 'not found' })
    }
  }
  return relay
}
