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
    ['Charles: `whatsapp`, `telegram` have issues', 'Lume: stopped', 'Nemo: healthy', 'Orion: relay not starting', 'Siano: `whatsapp` has issues'].join('\n')
  )
  assert.deepEqual(statusItem([{ bot: 'Lume', state: 'stopped' }]), { text: 'No relay running · 1 stopped', tone: 'warning', tooltip: 'Lume: stopped' })
  assert.equal(statusItem([{ bot: 'A', state: 'not answering' }]).tooltip, 'A: relay not answering')
})
