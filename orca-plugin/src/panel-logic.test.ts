// The panel's pure rules: which tab a connector is on, input checks, the webhook paste box.
import { assert, test } from 'orca/testing'
import { telegram } from './fake-relay'
import { problemText, changes, checkGroup, checkId, checkPerson, checklist, classifyPaste, dirty, draftOf, health, newId, splitCommand, tabOf } from './panel/logic'
import type { Connector } from './protocol'

const wa = (over: Partial<Connector> = {}): Connector => ({ ...telegram({ id: 'whatsapp', channel: 'whatsapp', preset: 'whatsmeow', allowed: [] }), ...over })

test('connectors land on their tab: the presets by channel, the rest under Custom', () => {
  assert.equal(tabOf(telegram()), 'telegram')
  assert.equal(tabOf(wa()), 'whatsapp')
  assert.equal(tabOf(wa({ preset: 'whatsapp-rust' })), 'whatsapp')
  assert.equal(tabOf(wa({ id: 'baileys', preset: null })), 'custom')
  assert.deepEqual(health(wa({ enabled: false })), { tone: 'off', label: 'Off' })
  assert.equal(health(wa({ state: 'pairing' })).tone, 'warn')
  assert.equal(health(wa({ state: 'loggedOut' })).tone, 'bad')
})

test('checks people and groups the way the relay does', () => {
  assert.deepEqual(checkPerson('telegram', ' 42 '), { value: '42' })
  assert.ok('error' in checkPerson('telegram', '@me'))
  assert.deepEqual(checkPerson('whatsapp', '+1 (555) 010-0100'), { value: '15550100100' })
  assert.ok('error' in checkPerson('whatsapp', '12345'))
  assert.ok('error' in checkPerson('whatsapp', 'call me'))
  assert.deepEqual(checkPerson('signal', '+15550100'), { value: '+15550100' })
  assert.deepEqual(checkGroup('telegram', '-100123'), { value: '-100123' })
  assert.ok('error' in checkGroup('telegram', '100123'))
  assert.deepEqual(checkGroup('whatsapp', '120363011112222@g.us'), { value: '120363011112222@g.us' })
  assert.ok('error' in checkGroup('whatsapp', 'family'))
})

test('the paste box tells a webhook URL from a signing secret', () => {
  assert.deepEqual(classifyPaste(' https://hooks.orca.example/abc?k=1 '), { kind: 'url', value: 'https://hooks.orca.example/abc?k=1' })
  assert.deepEqual(classifyPaste('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'), { kind: 'secret', value: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw' })
  assert.equal(classifyPaste('whsec_short').kind, 'unknown')
  assert.equal(classifyPaste('hello').kind, 'unknown')
  assert.equal(classifyPaste('ftp://x').kind, 'unknown')
  assert.deepEqual(classifyPaste('  '), { kind: 'unknown', reason: '' })
})

test('splits a command line, keeping quoted words whole', () => {
  assert.deepEqual(splitCommand('node "C:\\\\My bridges\\\\main.js" --flag'), ['node', 'C:\\\\My bridges\\\\main.js', '--flag'])
  assert.deepEqual(splitCommand("  python3 -m 'my bridge'  "), ['python3', '-m', 'my bridge'])
  assert.deepEqual(splitCommand('a ""'), ['a', ''])
  assert.deepEqual(splitCommand(''), [])
})

test('ids, drafts and what a save sends', () => {
  assert.equal(newId('whatsapp', [{ id: 'whatsapp' }, { id: 'whatsapp-2' }]), 'whatsapp-3')
  assert.equal(checkId('sig nal', []), 'Letters, digits, - or _ (up to 64).')
  assert.equal(checkId('Signal', [{ id: 'signal' }]), 'Another channel has this ID.')
  assert.equal(checkId('signal', []), null)
  const c = wa({ seenGroups: [] })
  const d = draftOf(c)
  assert.ok(!dirty(c, d))
  const edited = { ...d, allowed: ['15550100100'], groupMode: 'mentions' as const, groups: ['1203@g.us'] }
  assert.deepEqual(changes(c, edited), { allowed: ['15550100100'], groups: 'mentions', allowedGroups: ['1203@g.us'] })
  // A connector that cannot take part in groups sends no group fields.
  const plain = wa({ preset: 'whatsapp-rust', groupsSupported: false })
  assert.deepEqual(changes(plain, { ...draftOf(plain), groupMode: 'all' }), {})
})

test('the setup checklist follows the relay', () => {
  const view = (relay: unknown) =>
    ({ focus: 'bot', bot: { id: 'b', name: 'N' }, link: { url: 'u', kind: 'local', mode: 'service', running: true }, relay, error: null, setup: {} }) as never
  assert.deepEqual(
    checklist(view(null)).map((x) => x.done),
    [false, false, false, false]
  )
  const relay = { connectors: [wa({ state: 'connected', allowed: ['1555'] })], webhook: { configured: true } }
  assert.deepEqual(
    checklist(view(relay)).map((x) => [x.done, x.tab]),
    [
      [true, 'service'],
      [true, 'settings'],
      [true, 'whatsapp'],
      [true, 'whatsapp']
    ]
  )
})

test('a connector problem is told without repeating its id', () => {
  assert.equal(problemText(wa({ state: 'error', detail: 'connector whatsapp: handshake failed: connector exited' })), 'handshake failed: connector exited')
  assert.equal(problemText(wa({ state: 'error', detail: 'bad token' })), 'bad token')
  assert.equal(problemText(wa({ state: 'error', detail: null })), 'Error')
})

test('a saved webhook URL shows only its public hook ID; languages offer the current code too', async () => {
  const { maskedWebhookUrl, languageOptions } = await import('./panel/logic')
  assert.equal(maskedWebhookUrl('hk_123'), 'https://connector.orca.dev/hooks/hk_123/••••••••')
  assert.equal(maskedWebhookUrl(null), '••••••••••••••••')
  const options = languageOptions('pt')
  assert.deepEqual(options[0], { value: 'auto', label: 'Detect automatically', detail: undefined })
  assert.ok(options.some((o) => o.value === 'pt' && o.label === 'Portuguese'))
  assert.equal(options.filter((o) => o.value === 'pt').length, 1)
  assert.ok(languageOptions('eu').some((o) => o.value === 'eu'))
})
