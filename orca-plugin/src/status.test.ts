// The status bar item's text and tooltip.
import { assert, test } from 'orca/testing'
import { statusItem } from './status'

test('the status bar counts relays and names each bot', () => {
  assert.deepEqual(statusItem([]), { text: 'No relay running', tone: 'neutral', tooltip: 'No relay serves a bot on this computer.' })
  assert.deepEqual(statusItem([{ bot: 'Nova', state: 'healthy' }]), { text: '1 relay running', tone: 'success', tooltip: 'Nova: healthy' })
  const mixed = statusItem([
    { bot: 'Nova', state: 'healthy' },
    { bot: 'Mira', state: 'issues', connectors: ['whatsapp', 'telegram'] },
    { bot: 'Juno', state: 'stopped' },
    { bot: 'Atlas', state: 'not starting' },
    { bot: 'Vela', state: 'issues', connectors: ['whatsapp'] }
  ])
  assert.equal(mixed.text, '3 relays running · 1 not starting · 1 stopped')
  assert.equal(mixed.tone, 'danger')
  assert.equal(
    mixed.tooltip,
    ['Atlas: relay not starting', 'Mira: `whatsapp`, `telegram` have issues', 'Vela: `whatsapp` has issues', 'Juno: stopped', 'Nova: healthy'].join(' · ')
  )
  assert.deepEqual(statusItem([{ bot: 'Juno', state: 'stopped' }]), { text: 'No relay running · 1 stopped', tone: 'warning', tooltip: 'Juno: stopped' })
  assert.deepEqual(statusItem([{ bot: 'Juno', state: 'no bot' }, { bot: 'Mira', state: 'healthy' }]),
    { text: '1 relay running · 1 without a bot', tone: 'warning', tooltip: 'Juno: not in Orca any more, its relay is left · Mira: healthy' })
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
