// The panel's pure rules: which tab a connector is on, input checks, the webhook fields.
import { assert, test } from 'orca/testing'
import { telegram } from './fake-relay'
import { problemText, secretProblem, takeSecret, webhookUrl, changes, checkChannel, checkGroup, checkPerson, checklist, commandText, emptyDraft, health, missingSetting, newId, settingValue, shown, splitCommand, tabOf, titleOf, unwatched, without } from './panel/logic'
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

test('the review says what can change without asking, louder when no file is known', () => {
  const known = unwatched({ watched: { files: ['orca-connector.json', 'src/main.js'], entry: true } })
  assert.equal(known.tone, 'info')
  const unknown = unwatched({ watched: { files: ['orca-connector.json'], entry: false } })
  assert.equal(unknown.tone, 'warn')
  assert.match(unknown.text, /does not say which file it starts/)
  // A relay from before the watched files says nothing about them.
  assert.equal(unwatched({}).tone, 'warn')
  for (const { text } of [known, unknown]) assert.match(text, /code in the folder and installed packages can change without a new review/i)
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

test('the webhook URL and its signing secret are checked each on its own', () => {
  assert.equal(webhookUrl(' https://hooks.orca.example/abc?k=1 '), 'https://hooks.orca.example/abc?k=1')
  for (const bad of ['hello', 'ftp://x', '  ', 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw']) assert.equal(webhookUrl(bad), null)
  assert.equal(secretProblem(' whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw '), null)
  assert.equal(secretProblem(''), null)
  assert.match(secretProblem('whsec_short')!, /cut short/)
  assert.match(secretProblem('https://hooks.orca.example/abc')!, /starts with whsec_/)
  assert.deepEqual(takeSecret('https://hooks.orca.example/abc\nwhsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw\n'),
    { rest: 'https://hooks.orca.example/abc', secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw' })
  assert.deepEqual(takeSecret('whsec_one whsec_two'), { rest: '', secret: 'whsec_one' })
  assert.deepEqual(takeSecret(' https://hooks.orca.example/abc '), { rest: 'https://hooks.orca.example/abc', secret: '' })
})

test('splits a command line, keeping quoted words whole', () => {
  assert.deepEqual(splitCommand('node "C:\\\\My bridges\\\\main.js" --flag'), ['node', 'C:\\\\My bridges\\\\main.js', '--flag'])
  assert.deepEqual(splitCommand("  python3 -m 'my bridge'  "), ['python3', '-m', 'my bridge'])
  assert.deepEqual(splitCommand('a ""'), ['a', ''])
  assert.deepEqual(splitCommand(''), [])
  assert.equal(commandText(['C:\\My tools\\node.exe', 'src/main.js', 'a"b', '']), '"C:\\My tools\\node.exe" src/main.js "a\\"b" ""')
})

test('ids, drafts and what a save sends', () => {
  assert.equal(newId('whatsapp', [{ id: 'whatsapp' }, { id: 'whatsapp-2' }]), 'whatsapp-3')
  assert.match(checkChannel('Sig nal', [])!, /Lowercase/)
  assert.equal(checkChannel('signal', [{ channel: 'signal' }]), 'Another connector uses this channel.')
  assert.equal(checkChannel('signal', []), null)
  const c = wa({ seenGroups: [], allowed: ['1', '2'] })
  const d = emptyDraft()
  assert.deepEqual(changes(c, d), {})
  const edited = { ...d, people: { '1': false, '15550100100': true }, groupMode: 'mentions' as const, groups: { '1203@g.us': true } }
  assert.deepEqual(changes(c, edited), { addAllowed: ['15550100100'], removeAllowed: ['1'], groups: 'mentions', addGroups: ['1203@g.us'] })
  assert.deepEqual(shown(c, edited), { allowed: ['2', '15550100100'], groups: ['1203@g.us'], groupMode: 'mentions', anyone: false })
  // What was sent goes; what changed again since stays for the next save.
  const since = { ...edited, people: { ...edited.people, '1': true }, groupMode: 'all' as const }
  assert.deepEqual(without(since, edited), { ...d, people: { '1': true }, groupMode: 'all', anyone: undefined })
  // A connector that cannot take part in groups sends no group fields.
  const plain = wa({ preset: 'whatsapp-rust', groupsSupported: false })
  assert.deepEqual(changes(plain, { ...emptyDraft(), groupMode: 'all' }), {})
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

test("a connector's own names, IDs and settings follow its manifest", () => {
  const c = wa({ id: 'planes-2', channel: 'planes', preset: null, name: 'Paper Planes' })
  assert.equal(titleOf(c), 'Paper Planes')
  assert.equal(titleOf(wa()), 'WhatsApp')
  const digits = { label: 'Number', format: 'digits' as const }
  assert.deepEqual(checkPerson('planes', '+1 (555) 010', digits), { value: '1555010' })
  assert.ok('error' in checkPerson('planes', 'ana', digits))
  // What the relay would refuse: no digit at all, or too many.
  assert.ok('error' in checkPerson('planes', '+', digits))
  assert.ok('error' in checkPerson('planes', '1'.repeat(41), digits))
  assert.deepEqual(checkPerson('planes', 'ana', { label: 'Pilot' }), { value: 'ana' })
  const number = { key: 'n', label: 'N', type: 'number' as const, required: true }
  assert.deepEqual(settingValue(number, ' 4 '), { value: 4 })
  assert.deepEqual(settingValue(number, 'four'), { error: 'A number.' })
  assert.deepEqual(settingValue(number, ''), { value: null })
  assert.ok(missingSetting(number))
  assert.ok(!missingSetting({ ...number, default: 3 }))
  assert.ok(missingSetting({ ...number, type: 'secret', set: false }))
  // What is wrong comes in the relay's words, before a bare state.
  const changed = { ...c, problem: { code: 'needsReview', message: 'It changed.' }, state: 'error' }
  assert.equal(problemText(changed), 'It changed.')
  assert.equal(health(changed).label, 'Needs review')
})
