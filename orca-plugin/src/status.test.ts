// The status bar item's text and tooltip.
import { assert, test } from 'orca/testing'
import { statusItem } from './status'

test('the status bar counts relays and names each bot', () => {
  assert.deepEqual(statusItem([]), { text: 'No relay running', tone: 'neutral', tooltip: 'No relay serves a bot on this computer.' })
  assert.deepEqual(statusItem([{ bot: 'Nemo', state: 'healthy' }]), { text: '1 relay running', tone: 'success', tooltip: 'Nemo: healthy' })
  const mixed = statusItem([
    { bot: 'Nemo', state: 'healthy' },
    { bot: 'Charles', state: 'issues', connectors: ['whatsapp', 'telegram'] },
    { bot: 'Lume', state: 'stopped' },
    { bot: 'Orion', state: 'not starting' },
    { bot: 'Siano', state: 'issues', connectors: ['whatsapp'] }
  ])
  assert.equal(mixed.text, '3 relays running · 1 not starting · 1 stopped')
  assert.equal(mixed.tone, 'danger')
  assert.equal(
    mixed.tooltip,
    ['Orion: relay not starting', 'Charles: `whatsapp`, `telegram` have issues', 'Siano: `whatsapp` has issues', 'Lume: stopped', 'Nemo: healthy'].join(' · ')
  )
  assert.deepEqual(statusItem([{ bot: 'Lume', state: 'stopped' }]), { text: 'No relay running · 1 stopped', tone: 'warning', tooltip: 'Lume: stopped' })
  assert.deepEqual(statusItem([{ bot: 'Lume', state: 'no bot' }, { bot: 'Mira', state: 'healthy' }]),
    { text: '1 relay running · 1 without a bot', tone: 'warning', tooltip: 'Lume: not in Orca any more, its relay is left · Mira: healthy' })
  assert.equal(statusItem([{ bot: 'A', state: 'not answering' }]).tooltip, 'A: relay not answering')
})

test('a running relay without a connected channel or a webhook is setup still to do', async () => {
  const status = await import('./status')
  const { shownRelay } = await import('./shown')
  const relayHealth = (info: Parameters<typeof shownRelay>[0]) => status.relayHealth(shownRelay(info, 'bot-1'))[0]
  const { relayInfo, telegram } = await import('./fake-relay')
  const none = relayInfo([])
  none.webhook.configured = false
  none.pending.buffered = 3
  assert.deepEqual(relayHealth(none), { bot: 'Nova', state: 'setup', missing: ['no channel', 'no webhook (3 waiting)'] })
  const off = relayInfo([telegram({ enabled: false })])
  assert.deepEqual(relayHealth(off), { bot: 'Nova', state: 'setup', missing: ['no channel'] })
  assert.deepEqual(relayHealth(relayInfo([telegram()])), { bot: 'Nova', state: 'healthy' })
  assert.deepEqual(relayHealth(relayInfo([telegram({ state: 'starting' })])), { bot: 'Nova', state: 'starting' })
  assert.equal(statusItem([{ bot: 'Nova', state: 'starting' }]).tooltip, 'Nova: starting channels')
  assert.deepEqual(relayHealth(relayInfo([telegram({ state: 'error' })])), { bot: 'Nova', state: 'issues', connectors: ['telegram'] })
  const item = statusItem([relayHealth(none)])
  assert.equal(item.tone, 'warning')
  assert.equal(item.tooltip, 'Nova: no channel, no webhook (3 waiting)')
  assert.equal(item.text, '1 relay running')
})
