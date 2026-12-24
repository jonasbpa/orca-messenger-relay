/** @jsxImportSource preact */
// The panel's frame: the header, the three tabs (Connections, Bots, Relay) and the confirmations.
import { BotsTab, ConfirmRemoveBot, ConfirmWebhookDelete } from './bots'
import { ConfirmOneBot, pending } from './channel'
import { ConnectionsTab } from './connections'
import { health, localBuild, TABS, type TabId } from './logic'
import { ConfirmLocalRelayBuild, ConfirmMove, ConfirmProgram, ConfirmRelayUpgrade, ConfirmRemove, ConfirmRemoveLeft, ConfirmSetAside, ConfirmStop, ConfirmUndoMove, RelayTab, relayTone } from './relay'
import { Dot, ErrorState, Icon, IconButton, Loading, Pill, useStore, type Tone } from './ui'

const WORST: Tone[] = ['bad', 'warn', 'ok', 'off']
const worst = (tones: Tone[]) => WORST.find((t) => tones.includes(t)) ?? null

function Header() {
  const s = useStore()
  const rows = s.relays
  if (!s.state.view?.setup) return null
  const running = rows.filter((r) => r.relay)
  const only = rows.length === 1 ? rows[0] : null
  const built = only && localBuild(only.relay)
  const tone = worst(rows.map((r) => relayTone(r).tone)) ?? 'off'
  return (
    <header class="top">
      <div class="top-text">
        <div class="top-name">Messenger Relay</div>
        <div class="top-sub">
          <Pill tone={tone}>{only ? `Relay ${relayTone(only).text}` : rows.length ? `${running.length} of ${rows.length} relays running` : 'Relay not set up'}</Pill>
          {only?.relay ? <span class="muted small">v{only.relay.version}</span> : null}
          {built ? <span title={built.title} aria-label={built.title}><Pill tone="warn">Local build</Pill></span> : null}
        </div>
      </div>
      <IconButton icon="refresh" label="Refresh" onClick={() => s.refresh()} />
    </header>
  )
}

const ICONS: Record<TabId, string> = { connections: 'link', bots: 'bot', relay: 'relay' }

/** What asks for a look on a tab. */
function flagOf(s: ReturnType<typeof useStore>, id: TabId): Tone | null {
  const parts = s.relays.flatMap((r) => r.relay?.bots ?? [])
  if (id === 'connections') {
    const tones = s.connections.map((c) => (c.routes?.some((r) => r.closed) ? 'warn' : health(c).tone))
    return worst([...tones, ...(s.offConnections.length ? ['bad' as const] : [])])
  }
  if (id === 'bots') {
    if (parts.some((b) => !b.running || b.webhook?.lastDelivered === false)) return 'bad'
    return parts.some((b) => !b.webhook?.configured) ? 'warn' : null
  }
  const down = worst(s.relays.map((r) => relayTone(r).tone))
  if (down && down !== 'ok') return down
  return s.state.view?.left?.length || s.state.view?.moves?.some((m) => m.state === 'waiting' || m.error) || s.relays.some((r) => r.relay?.problems.length) ? 'warn' : null
}

/** The tab bar: a dot when something on a tab needs a look, a number for requests that wait. */
function TabBar() {
  const s = useStore()
  const move = (e: KeyboardEvent, from: TabId) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
    if (!step) return
    e.preventDefault()
    const i = TABS.findIndex((t) => t.id === from)
    const next = TABS[(i + step + TABS.length) % TABS.length].id
    s.setTab(next)
    queueMicrotask(() => document.getElementById(`tab-${next}`)?.focus())
  }
  return (
    <nav class="tabs" role="tablist" aria-label="Relay sections">
      {TABS.map((t) => {
        const on = s.state.tab === t.id
        const flag = flagOf(s, t.id)
        const waiting = t.id === 'connections' ? s.connections.reduce((n, c) => n + pending(c).length, 0) : 0
        return (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={`tab-${t.id}`}
            aria-selected={on ? 'true' : 'false'}
            aria-controls="tabpanel"
            tabIndex={on ? 0 : -1}
            class={`tab${on ? ' is-on' : ''}`}
            title={t.label}
            onClick={() => s.setTab(t.id)}
            onKeyDown={(e) => move(e, t.id)}
          >
            <span class="tab-icon">
              <Icon name={ICONS[t.id]} size={18} />
              {waiting > 0 ? <span class="tab-count">{waiting > 9 ? '9+' : waiting}</span> : flag ? <Dot tone={flag} /> : null}
            </span>
            <span class="tab-label">{t.label}</span>
          </button>
        )
      })}
    </nav>
  )
}

function Toast() {
  const s = useStore()
  const t = s.state.toast
  if (!t) return null
  return (
    <div class={`toast toast-${t.tone}`} role={t.tone === 'danger' ? 'alert' : 'status'}>
      <Icon name={t.tone === 'success' ? 'check' : t.tone === 'danger' ? 'alert' : 'info'} />
      <span class="grow">{t.text}</span>
      <button type="button" class="icon-btn" aria-label="Dismiss" onClick={() => s.set({ toast: null })}>
        <Icon name="x" size={14} />
      </button>
    </div>
  )
}

function Body() {
  const s = useStore()
  const { view: v, tab } = s.state
  if (v === null) return <Loading />
  if (!v.setup) return <ErrorState title="Orca did not answer" text={v.reason ?? ''} onRetry={() => s.refresh()} />
  return (
    <>
      <TabBar />
      <div id="tabpanel" role="tabpanel" aria-labelledby={`tab-${tab}`} class="body">
        {tab === 'connections' ? <ConnectionsTab /> : tab === 'bots' ? <BotsTab /> : <RelayTab />}
      </div>
    </>
  )
}

export function App() {
  return (
    <div class="app">
      <Toast />
      <div class="panel-scroll">
        <Header />
        <Body />
      </div>
      <ConfirmOneBot />
      <ConfirmRemove />
      <ConfirmRemoveLeft />
      <ConfirmRemoveBot />
      <ConfirmStop />
      <ConfirmMove />
      <ConfirmUndoMove />
      <ConfirmSetAside />
      <ConfirmProgram />
      <ConfirmWebhookDelete />
      <ConfirmRelayUpgrade />
      <ConfirmLocalRelayBuild />
    </div>
  )
}
