/** @jsxImportSource preact */
// The Messenger Relay panel, an HTML panel drawn with Preact: every connection, bot
// and relay of this computer in three tabs, starting from the bot selected in Orca. Styled only from
// Orca's `--orca-*` theme variables, so it follows Orca's light and dark themes. `pnpm build`
// bundles it into panel/panel.js, the file the manifest's panel loads.
/*! Bundles Preact, MIT License, Copyright (c) 2015-present Jason Miller: https://github.com/preactjs/preact/blob/main/LICENSE */
import '../protocol'
import { render } from 'preact'
import { keyOf } from './logic'
import { Store, type Bridge } from './store'
import { STYLES } from './styles'
import { App } from './tabs'
import { StoreContext } from './ui'

const bridge: Bridge = {
  localExecutableSelection: !!orca.shell,
  prefs: { get: (key) => orca.storage.get(key), set: (key, value) => orca.storage.set(key, value) },
  request: (name, input, options) => orca.plugin.request(name as never, input as never, options as never) as Promise<unknown>,
  openExternal: (url) => orca.shell?.openExternal(url) ?? Promise.resolve(null),
  copy: async (text) => {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // The frame may not have clipboard access: copy through a selected, hidden field.
      const field = document.createElement('textarea')
      field.value = text
      field.style.position = 'fixed'
      field.style.opacity = '0'
      document.body.appendChild(field)
      field.select()
      const ok = document.execCommand('copy')
      field.remove()
      return ok
    }
  }
}

const store = new Store(bridge)

const style = document.createElement('style')
style.textContent = STYLES
document.head.appendChild(style)
const root = document.getElementById('root') ?? document.body.appendChild(document.createElement('div'))

let queued = false
function draw(): void {
  if (queued) return
  queued = true
  queueMicrotask(() => {
    queued = false
    render(
      <StoreContext.Provider value={store}>
        <App />
      </StoreContext.Provider>,
      root
    )
  })
}
store.subscribe(draw)
draw()

// Feedback that is good news goes away by itself; an error, or one that asks for something, stays
// until dismissed.
let toastTimer: ReturnType<typeof setTimeout> | null = null
let timedToast = 0
store.subscribe(() => {
  const t = store.state.toast
  if (!t || t.tone === 'danger' || t.stays || t.at === timedToast) return
  if (toastTimer) clearTimeout(toastTimer)
  timedToast = t.at
  toastTimer = setTimeout(() => {
    toastTimer = null
    if (store.state.toast?.at === t.at) store.set({ toast: null })
  }, 4000)
})

// "5 min ago" stays true.
setInterval(() => store.set({ now: Date.now() }), 30000)

/** The connection on screen, while it waits to be linked. */
const waiting = () => {
  const { tab, open } = store.state
  return tab === 'connections' && open ? store.connections.filter((c) => keyOf(c) === open && c.enabled && c.state === 'pairing') : []
}

/** While the panel shows a connection waiting to be linked, its QR code or code is fetched every few
 *  seconds (it is renewed). */
let polling = false
async function pollPairing(): Promise<void> {
  if (polling || document.visibilityState !== 'visible') return
  polling = true
  try {
    for (const c of waiting()) await store.loadPairing(c)
  } finally {
    polling = false
  }
}
setInterval(() => void pollPairing(), 3000)
store.subscribe(() => {
  if (waiting().some((c) => !store.state.pairing[keyOf(c)])) void pollPairing()
})

// The Bots tab asks Orca for the bot's webhooks the first time it shows.
store.subscribe(() => {
  if (store.state.tab === 'bots' && store.shown?.link && store.state.hooks.status === 'idle') void store.loadWebhooks()
})

orca.on('workspace.changed', () => void store.refresh())
orca.plugin.on('relay.changed', () => store.changed())
void store.refresh()
