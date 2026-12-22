// The panel's actions against a stand-in worker: what each asks and what the panel then shows.
import { assert, test } from 'orca/testing'
import { relayInfo, telegram } from './fake-relay'
import { Store } from './panel/store'
import type { Connector, Setup, View } from './protocol'

const bot = { id: 'bot-1', name: 'Nova' }
const setup: Setup = { binary: '/bin/orca-relay', binaryVersion: '0.3.0', version: '0.3.0', canInstall: true, candidates: [], own: { folder: '/data/bin', path: '/home/u/.local/bin/orca-relay', installed: true } }
const wa = (over: Partial<Connector> = {}): Connector => ({ ...telegram({ id: 'whatsapp', channel: 'whatsapp', preset: 'whatsmeow', allowed: [] }), ...over })
const linked = (connectors: Connector[]): View => ({
  focus: 'bot',
  bot,
  link: { url: 'http://127.0.0.1:7781', kind: 'local', mode: 'service', running: true },
  relay: relayInfo(connectors),
  error: null,
  setup
})

/** A store over a worker that answers from `answers` and records what it was asked. */
function store(answers: Record<string, (input: never) => unknown>, bridge: { localExecutableSelection?: boolean } = {}) {
  const asked: [string, unknown][] = []
  const s = new Store({
    ...bridge,
    request: async (name, input) => {
      asked.push([name, input])
      const a = answers[name]
      if (!a) throw new Error(`unexpected ${name}`)
      return a(input as never)
    }
  })
  return { s, asked }
}

test('sets a relay up: install, then create in the chosen mode', async () => {
  let view: View = { focus: 'bot', bot, link: null, setup: { ...setup, binary: null, binaryVersion: null } }
  const { s, asked } = store({
    'relay.view': () => view,
    'relay.install': () => (view = { focus: 'bot', bot, link: null, setup }),
    'relay.create': () => linked([])
  })
  await s.refresh()
  assert.ok(await s.install(false))
  assert.equal(s.state.toast?.text, 'orca-relay installed.')
  s.set({ setupMode: 'orca' })
  assert.ok(await s.create())
  assert.deepEqual(asked.slice(1), [
    ['relay.install', { botId: 'bot-1' }],
    ['relay.create', { botId: 'bot-1', mode: 'orca' }]
  ])
  assert.equal(s.state.busy, null)
})

test('adds WhatsApp, then people and groups in one save; a wrong number is caught before', async () => {
  let view = linked([])
  const { s, asked } = store({
    'relay.view': () => view,
    'relay.saveConnector': () => {
      view = linked([wa({ seenGroups: [{ id: '1203@g.us', name: 'Family', lastSeen: 1 }] })])
      return view
    }
  })
  await s.refresh()
  assert.ok(await s.addWhatsApp())
  assert.deepEqual(asked[1], ['relay.saveConnector', { botId: 'bot-1', id: 'whatsapp', preset: 'whatsmeow', allowed: [], enabled: true, autoLeave: true }])
  const c = s.connector('whatsapp')!
  s.edit(c, { personInput: 'not a number' })
  s.addPerson(c)
  assert.ok(s.draft(c).personError)
  s.edit(c, { personInput: '+1 555 010 0100, +44 7700 900123' })
  s.addPerson(c)
  assert.deepEqual(s.draft(c).allowed, ['15550100100', '447700900123'])
  s.edit(c, { groupMode: 'mentions' })
  s.toggleGroup(c, '1203@g.us', true)
  assert.ok(await s.saveDraft(c))
  assert.deepEqual(asked.at(-1), [
    'relay.saveConnector',
    { botId: 'bot-1', id: 'whatsapp', allowed: ['15550100100', '447700900123'], groups: 'mentions', allowedGroups: ['1203@g.us'] }
  ])
})

const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'

test('a new webhook waits for signing mode and saves it in the same edit', async () => {
  const { s, asked } = store({ 'relay.view': () => linked([]), 'relay.saveSettings': () => linked([]) })
  await s.refresh()
  assert.ok(!(await s.pasteWebhookUrl('just text')))
  assert.match(s.state.urlNote ?? '', /starts with https/)
  assert.equal(s.state.secretNote, null)
  assert.ok(await s.pasteWebhookUrl('https://hooks.example/abc'))
  assert.equal(asked.length, 1)
  assert.equal(await s.sendTest(), false)
  assert.ok(!(await s.pasteSecret('whsec_short')))
  assert.match(s.state.secretNote ?? '', /cut short/)
  assert.equal(s.state.urlNote, null)
  assert.ok(await s.pasteSecret(SECRET))
  assert.deepEqual(asked.slice(1), [
    ['relay.saveSettings', { botId: 'bot-1', webhookUrl: 'https://hooks.example/abc', webhookSigningKey: SECRET }]
  ])
  assert.equal(s.state.secretPaste, '')
  assert.equal(s.state.pendingWebhookUrl, null)
  assert.equal(s.state.hooks.status, 'idle')
  assert.ok(await s.pasteWebhookUrl('https://hooks.example/replacement'))
  assert.ok(await s.activateWebhook(''))
  assert.deepEqual(asked.at(-1), ['relay.saveSettings', { botId: 'bot-1', webhookUrl: 'https://hooks.example/replacement', webhookSigningKey: '' }])
})

test('a secret pasted as the URL moves to its own field and waits there for the URL', async () => {
  const { s, asked } = store({ 'relay.view': () => linked([]), 'relay.saveSettings': () => linked([]) })
  await s.refresh()
  s.closeWebhookFields({ replaceUrl: true })
  assert.ok(!(await s.pasteWebhookUrl(SECRET)))
  assert.deepEqual([s.state.urlPaste, s.state.urlNote, s.state.secretPaste], ['', null, SECRET])
  assert.ok(await s.pasteSecret(SECRET))
  assert.equal(asked.length, 1)
  s.closeWebhookFields()
  assert.deepEqual([s.state.secretPaste, s.state.replaceUrl], ['', false])
  s.closeWebhookFields({ replaceUrl: true })
  assert.ok(await s.pasteWebhookUrl(`https://hooks.example/abc\n${SECRET}`))
  assert.deepEqual(asked.slice(1), [
    ['relay.saveSettings', { botId: 'bot-1', webhookUrl: 'https://hooks.example/abc', webhookSigningKey: SECRET }]
  ])
  assert.deepEqual([s.state.urlPaste, s.state.secretPaste, s.state.replaceUrl], ['', '', false])
})

test('a connector of your own: checked, then sent with its command line split', async () => {
  const { s, asked } = store({ 'relay.view': () => linked([]), 'relay.saveConnector': () => linked([]) })
  await s.refresh()
  s.set({ custom: { open: true, id: 'signal', channel: 'Signal', command: '', allowed: '', error: null } })
  assert.ok(!(await s.addCustom()))
  assert.match(s.state.custom.error ?? '', /Command/)
  s.set({ custom: { ...s.state.custom, command: 'node "C:\\\\my bridge\\\\main.js"', allowed: '+15550100' } })
  assert.ok(await s.addCustom())
  assert.deepEqual(asked.at(-1), [
    'relay.saveConnector',
    { botId: 'bot-1', id: 'signal', custom: { channel: 'signal', command: ['node', 'C:\\\\my bridge\\\\main.js'] }, allowed: ['+15550100'], enabled: true }
  ])
  assert.equal(s.state.custom.open, false)
})

test('an error stays on screen; another bot starts clean', async () => {
  let view = linked([wa()])
  const { s } = store({
    'relay.view': () => view,
    'relay.removeConnector': () => {
      throw new Error('The relay refused: busy')
    }
  })
  await s.refresh()
  s.set({ tab: 'whatsapp' })
  s.edit(s.connector('whatsapp')!, { personInput: '1555' })
  assert.ok(!(await s.remove(s.connector('whatsapp')!)))
  assert.deepEqual([s.state.toast?.tone, s.state.toast?.text], ['danger', 'The relay refused: busy'])
  view = { ...linked([]), bot: { id: 'bot-2', name: 'Other' } } as View
  await s.refresh()
  assert.equal(s.state.tab, 'home')
  assert.deepEqual(s.state.drafts, {})
  assert.equal(s.state.toast, null)
})

test('a queued transcription edit retains the bot that selected it', async () => {
  let view = linked([])
  const { s, asked } = store({ 'relay.view': () => view })
  await s.refresh()
  const botId = s.bot?.id
  view = { ...linked([]), bot: { id: 'bot-2', name: 'Other' } } as View
  await s.refresh()
  assert.equal(await s.saveSettings('transcription', { transcription: { language: 'pt' } }, '', botId), false)
  assert.ok(asked.every(([name]) => name === 'relay.view'))
})

test('a Telegram token is checked before it can be saved', async () => {
  const { s, asked } = store({
    'relay.view': () => linked([]),
    'relay.checkTelegram': ({ token }: { token: string }) => (token.startsWith('1') ? { ok: true, username: 'nova_bot', name: 'Nova' } : { ok: false, reason: 'no' }),
    'relay.saveConnector': () => linked([telegram()])
  })
  await s.refresh()
  s.set({ tgToken: '123456:abc' })
  assert.ok(await s.checkTelegram('123456:abc', 'new'))
  assert.deepEqual(s.state.tgCheck, { status: 'ok', text: '@nova_bot (Nova)', for: 'new' })
  assert.ok(await s.addTelegram())
  assert.deepEqual(asked.at(-1), ['relay.saveConnector', { botId: 'bot-1', id: 'telegram', preset: 'telegram', token: '123456:abc', allowed: [], enabled: true, autoLeave: true }])
  assert.equal(s.state.tgToken, '')
})

test('delivery: a test message, the webhook prompt, and the signing secret Orca makes', async () => {
  const copied: string[] = []
  const asked: [string, unknown][] = []
  const s = new Store({
    request: async (name, input) => {
      asked.push([name, input])
      if (name === 'relay.view' || name === 'relay.saveSettings') return linked([])
      if (name === 'relay.test') return { via: 'outbox' }
      throw new Error(`unexpected ${name}`)
    },
    copy: async (text) => {
      copied.push(text)
      return true
    }
  })
  await s.refresh()
  assert.ok(await s.sendTest())
  assert.equal(s.state.toast?.text, 'Test kept for Nova: it arrives once the webhook is set.')
  await s.copyPrompt()
  assert.ok(s.state.asked)
  assert.match(copied[0], /^Nova, this is me, your owner\./)
  assert.match(copied[0], /orca automations create --bot "Nova" --name "Messenger inbox"/)
  // One run per webhook call: taps on one message share its messageId, never an eventId.
  assert.match(copied[0], /--on "webhook\.call subject-from=body\.eventId"/)
  assert.match(copied[0], /do not make a second one/)
  // The secret comes from Orca's card: the prompt says where, and the panel never makes one.
  assert.match(copied[0], /Key and signing secret/)
  assert.match(copied[0], /Orca makes one/)
  assert.equal(copied[0].includes('Make a signing secret'), false)
  assert.equal('makeSecret' in s, false)
  s.set({ replaceSecret: true })
  assert.ok(await s.pasteSecret(SECRET))
  assert.equal(s.state.replaceSecret, false)
  assert.ok(await s.removeSecret())
  assert.deepEqual(asked.at(-1), ['relay.saveSettings', { botId: 'bot-1', webhookSigningKey: '' }])
  assert.match(s.state.toast?.text ?? '', /Remove it from the webhook in Orca too/)
})

test('requests: allow a person or a group, ignore; an invite shows once', async () => {
  const req = (kind: 'person' | 'group', id: string) => ({ kind, id, name: 'Ana', firstSeen: 1, lastSeen: 2, count: 1, ignored: false, left: false })
  const c = telegram({ requests: [req('person', '7'), req('group', '-100')] })
  const { s, asked } = store({
    'relay.view': () => linked([c]),
    'relay.saveConnector': () => linked([c]),
    'relay.markRequest': () => linked([c]),
    'relay.invite': () => ({ code: 'Abc123Def456', link: 'https://t.me/nova_bot?start=Abc123Def456', expires: 'x' })
  })
  await s.refresh()
  assert.ok(await s.allowRequest(c, req('person', '7')))
  assert.deepEqual(asked.at(-1), ['relay.saveConnector', { botId: 'bot-1', id: 'telegram', allowed: ['42', '7'] }])
  assert.ok(await s.allowRequest(c, req('group', '-100')))
  assert.deepEqual(asked.at(-1), ['relay.saveConnector', { botId: 'bot-1', id: 'telegram', allowedGroups: ['-100'], groups: 'mentions' }])
  assert.ok(await s.markRequest(c, req('person', '7'), 'ignore'))
  assert.deepEqual(asked.at(-1), ['relay.markRequest', { botId: 'bot-1', id: 'telegram', kind: 'person', request: '7', action: 'ignore' }])
  assert.ok(await s.makeInvite(c))
  assert.equal(s.state.invites.telegram.link, 'https://t.me/nova_bot?start=Abc123Def456')
})

test('a local relay build is reviewed, then used only after the owner trusts it', async () => {
  const offer = { path: 'C:\\builds\\orca-relay.exe', sha256: 'ab'.repeat(32), reviewId: 'review-1' }
  const answers = {
    'relay.view': () => linked([]),
    'relay.reviewLocalBuild': () => offer,
    'relay.useLocalBuild': () => linked([])
  }
  const hidden = store(answers)
  await hidden.s.refresh()
  hidden.s.set({ localBuildPath: offer.path })
  await hidden.s.reviewLocalBuild()
  assert.equal(hidden.s.canSelectLocalBuild, false)
  assert.equal(hidden.asked.length, 1)

  const { s, asked } = store(answers, { localExecutableSelection: true })
  await s.refresh()
  await s.reviewLocalBuild()
  assert.equal(asked.length, 1, 'an empty path is not reviewed')
  s.set({ localBuildPath: offer.path })
  await s.reviewLocalBuild()
  assert.deepEqual(asked.at(-1), ['relay.reviewLocalBuild', { botId: 'bot-1', path: offer.path }])
  assert.deepEqual(s.state.localBuild, offer)
  await s.useLocalBuild()
  assert.equal(asked.length, 2, 'nothing runs before the owner trusts the build')
  s.set({ trustLocalBuild: true })
  await s.useLocalBuild()
  assert.deepEqual(asked.at(-1), ['relay.useLocalBuild', { botId: 'bot-1', reviewId: 'review-1', trusted: true }])
  assert.equal(s.state.localBuild, null)
  assert.equal(s.state.trustLocalBuild, false)
  assert.equal(s.state.toast?.text, 'Nova’s relay is running on the selected build.')
})

test('the transcription prompt for an agent is copied, or the panel says it could not be', async () => {
  const copied: string[] = []
  let allow = true
  const s = new Store({
    request: async () => linked([]),
    copy: async (text) => {
      if (!allow) return false
      copied.push(text)
      return true
    }
  })
  await s.refresh()
  assert.ok(await s.copyAgentPrompt('set it up'))
  assert.deepEqual(copied, ['set it up'])
  assert.equal(s.state.toast?.text, 'Prompt copied: paste it into Nova’s chat or another agent.')
  allow = false
  assert.equal(await s.copyAgentPrompt('again'), false)
  assert.equal(s.state.toast?.tone, 'danger')
})

test('Choose opens the system dialog for a local build, then shows the same review', async () => {
  const offer = { path: '/home/u/build/orca-relay', sha256: 'ab'.repeat(32), reviewId: 'r1' }
  let picked: { path: string | null; supported: boolean } = { path: offer.path, supported: true }
  const { s, asked } = store({
    'relay.view': () => linked([]),
    'relay.pickLocalBuild': () => picked,
    'relay.reviewLocalBuild': () => offer
  }, { localExecutableSelection: true })
  await s.refresh()
  await s.chooseLocalBuild()
  assert.deepEqual(asked.slice(1), [['relay.pickLocalBuild', { botId: 'bot-1' }], ['relay.reviewLocalBuild', { botId: 'bot-1', path: offer.path }]])
  assert.equal(s.state.localBuildPath, offer.path)
  assert.deepEqual(s.state.localBuild, offer)
  s.set({ localBuild: null })
  picked = { path: null, supported: true }
  await s.chooseLocalBuild()
  assert.equal(asked.length, 4, 'a cancelled dialog reviews nothing')
  picked = { path: null, supported: false }
  await s.chooseLocalBuild()
  assert.match(s.state.toast?.text ?? '', /no file dialog/)
})

test('panel preferences are kept per bot in the plugin storage', async () => {
  const kept = new Map<string, unknown>()
  const s = new Store({
    request: async () => linked([]),
    prefs: { get: async (k) => kept.get(k) ?? null, set: async (k, v) => { kept.set(k, v) } }
  })
  await s.refresh()
  assert.equal(await s.pref('transcription-goal', 'bot-1'), null)
  await s.setPref('transcription-goal', 'bot-1', 'quality')
  assert.deepEqual([...kept], [['panel:transcription-goal:bot-1', 'quality']])
  assert.equal(await s.pref('transcription-goal', 'bot-1'), 'quality')
  assert.equal(await s.pref('transcription-goal', 'bot-2'), null)
  // Without storage (or when it fails) nothing breaks.
  const bare = new Store({ request: async () => linked([]) })
  assert.equal(await bare.pref('model-folder', 'bot-1'), null)
  await bare.setPref('model-folder', 'bot-1', '/x')
})
