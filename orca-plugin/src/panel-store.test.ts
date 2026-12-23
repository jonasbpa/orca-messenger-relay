// The panel's actions against a stand-in worker: what each asks and what the panel then shows.
import { assert, test } from 'orca/testing'
import { relayInfo, telegram } from './fake-relay'
import { shown } from './panel/logic'
import { Store, type State } from './panel/store'
import { refuseNonJson } from './strict-host'
import type { Connector, CustomInfo, Job, Review, Setup, View } from './protocol'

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
      refuseNonJson(input)
      asked.push([name, input])
      const a = answers[name]
      if (!a) throw new Error(`unexpected ${name}`)
      return a(input as never)
    }
  }, () => new Promise((done) => setImmediate(done)))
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

test('adds WhatsApp, then people and groups save by themselves; a wrong number is caught before', async () => {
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
  s.type(c, { personInput: 'not a number' })
  assert.ok(!(await s.addPerson(c)))
  assert.ok(s.draft(c).personError)
  assert.equal(asked.length, 2)
  s.type(c, { personInput: '+1 555 010 0100, +44 7700 900123' })
  // Adding saves at once; what changes while it is on its way goes in one more save.
  const first = s.addPerson(c)
  void s.setGroupMode(c, 'mentions')
  void s.toggleGroup(c, '1203@g.us', true)
  assert.deepEqual(shown(c, s.draft(c)).allowed, ['15550100100', '447700900123'])
  assert.equal(s.state.busy, null, 'the rest of the panel stays usable')
  assert.ok(await first)
  assert.deepEqual(asked.slice(2).filter(([n]) => n === 'relay.saveConnector').map(([, i]) => i), [
    { botId: 'bot-1', id: 'whatsapp', addAllowed: ['15550100100', '447700900123'] },
    { botId: 'bot-1', id: 'whatsapp', groups: 'mentions', addGroups: ['1203@g.us'] }
  ])
  assert.deepEqual([s.state.saves['whatsapp:people'], s.state.saves['whatsapp:groups']], ['saved', 'saved'])
})

test('a refused change goes back to what the relay has', async () => {
  const { s } = store({
    'relay.view': () => linked([wa({ allowed: ['1555010'] })]),
    'relay.saveConnector': () => { throw new Error('The relay refused: no') }
  })
  await s.refresh()
  const c = s.connector('whatsapp')!
  assert.ok(!(await s.removePerson(c, '1555010')))
  assert.deepEqual(shown(c, s.draft(c)).allowed, ['1555010'])
  assert.equal(s.state.saves['whatsapp:people'], 'error')
  assert.equal(s.state.toast?.text, 'The relay refused: no')
})

test('an undo made while the first save is on its way is sent, whatever refreshes overlap', async () => {
  for (const whileSaving of [true, false]) {
    let allowed: string[] = []
    const views: (() => void)[] = []
    const saves: (() => void)[] = []
    const settle = () => new Promise((done) => setTimeout(done, 5))
    const { s, asked } = store({
      // A view holds what the relay had when it was asked for, and is answered when the test says.
      'relay.view': () => {
        const then = linked([wa({ allowed })])
        return new Promise((done) => views.push(() => done(then)))
      },
      'relay.saveConnector': (edit: { addAllowed?: string[]; removeAllowed?: string[] }) => new Promise((done) => saves.push(() => {
        allowed = [...allowed.filter((x) => !edit.removeAllowed?.includes(x)), ...(edit.addAllowed ?? [])]
        done(linked([wa({ allowed })]))
      }))
    })
    const first = s.refresh()
    views.shift()!()
    await first
    const c = s.connector('whatsapp')!
    s.type(c, { personInput: '+1 555 010 0100' })
    const saving = s.addPerson(c)
    // The relay announces a change: one refresh from before the save, answered before or after it.
    s.changed()
    const old = views.shift()!
    void s.removePerson(c, '15550100100')
    if (whileSaving) {
      old()
      await settle()
    }
    saves.shift()!()
    await settle()
    // The refresh that follows the save is overtaken by yet another one, still unanswered.
    s.changed()
    if (!whileSaving) old()
    views.shift()?.()
    await settle()
    saves.shift()?.()
    for (let i = 0; i < 4; i++) {
      for (const answer of views.splice(0)) answer()
      await settle()
    }
    await saving
    const sent = asked.filter(([n]) => n === 'relay.saveConnector').map(([, i]) => i)
    assert.deepEqual(sent, [
      { botId: 'bot-1', id: 'whatsapp', addAllowed: ['15550100100'] },
      { botId: 'bot-1', id: 'whatsapp', removeAllowed: ['15550100100'] }
    ], `refresh answered ${whileSaving ? 'during' : 'after'} the save`)
    assert.deepEqual(allowed, [])
    assert.deepEqual(shown(s.connector('whatsapp')!, s.draft(s.connector('whatsapp')!)).allowed, [])
    assert.deepEqual(s.draft(c).people, {}, 'nothing is left waiting')
    assert.match(s.state.saves['whatsapp:people'], /^(saved|idle)$/)
  }
})

test('an undo that can no longer be sent is not shown as saved', async () => {
  let answer = () => {}
  const { s } = store({
    'relay.view': () => linked([wa()]),
    'relay.saveConnector': () => new Promise((done) => { answer = () => done({ ...linked([]), relay: null, error: 'gone' }) })
  })
  await s.refresh()
  const c = s.connector('whatsapp')!
  s.type(c, { personInput: '+1 555 010 0100' })
  const saving = s.addPerson(c)
  void s.removePerson(c, '15550100100')
  answer()
  assert.ok(!(await saving))
  assert.equal(s.state.saves['whatsapp:people'], 'error')
  assert.match(s.state.toast?.text ?? '', /last change was not saved/)
})

test('a change belongs to the bot it was made for', async () => {
  let view = linked([wa()])
  let answer = () => {}
  const { s, asked } = store({
    'relay.view': () => view,
    'relay.saveConnector': () => new Promise((done) => { answer = () => done(linked([wa()])) })
  })
  await s.refresh()
  const c = s.connector('whatsapp')!
  const saving = s.setGroupMode(c, 'all')
  void s.setAnyone(c, true)
  view = { ...linked([wa()]), bot: { id: 'bot-2', name: 'Other' } } as View
  await s.refresh()
  assert.match(s.state.toast?.text ?? '', /last change for Nova was not saved/)
  answer()
  await saving
  // Nothing of the first bot shows on, or is sent to, the second.
  assert.equal(s.bot?.id, 'bot-2')
  assert.deepEqual(s.state.saves, {})
  assert.equal(asked.filter(([n]) => n === 'relay.saveConnector').length, 1)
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

const review: Review = {
  digest: 'd1', watched: { files: ['orca-connector.json', 'src/main.js'], entry: true }, folder: '/c/planes', dir: '/c/planes', manifest: { name: 'Paper Planes' },
  command: ['/usr/bin/node', 'src/main.js'], needs: [{ name: 'Node.js', path: '/usr/bin/node' }],
  install: { command: ['/usr/bin/npx', 'pnpm', 'install'], found: true, done: false }
}
const job = (over: Partial<Job>): Job => ({ id: 'job-1', kind: 'check', review: 'd1', state: 'running', output: [], failed: [], checks: 0, ...over })

test('a connector of your own: reviewed, trusted, installed, checked, then connected', async () => {
  let checks = 0
  const { s, asked } = store({
    'relay.view': () => linked([]),
    'relay.pickConnectorPath': () => ({ path: '/c/planes', supported: true }),
    'relay.reviewConnector': () => ({ review, suggest: { id: 'planes', channel: 'planes' }, returning: false }),
    'relay.startConnectorJob': ({ kind }: { kind: Job['kind'] }) => job({ kind }),
    'relay.connectorJob': () => (++checks === 2 ? job({ state: 'failed', problem: { code: 'crashed', message: 'It stopped.' } }) : job({ state: 'done' })),
    'relay.saveConnector': () => linked([])
  })
  await s.refresh()
  await s.chooseConnector('folder')
  assert.deepEqual(asked.at(-1), ['relay.reviewConnector', { botId: 'bot-1', path: '/c/planes', args: [] }])
  assert.equal(s.state.adding.channel, 'planes')
  // Nothing runs before the owner trusts it.
  assert.ok(!(await s.runJob('install')))
  assert.ok(!(await s.connect()))
  assert.ok(!asked.some(([n]) => n === 'relay.startConnectorJob'))
  s.adding({ trusted: true })
  assert.ok(await s.runJob('install'))
  assert.equal(s.state.adding.review?.install?.done, true)
  assert.ok(!(await s.connect()), 'a failed check connects nothing')
  assert.equal(s.state.adding.problem?.message, 'It stopped.')
  assert.ok(!asked.some(([n]) => n === 'relay.saveConnector'))
  assert.ok(await s.connect())
  assert.deepEqual(asked.at(-1), ['relay.saveConnector', { botId: 'bot-1', id: 'planes', review: 'd1', channel: 'planes', allowed: [], enabled: true, autoLeave: true }])
  assert.equal(s.state.adding.review, null)
})

test('closing the review stops what it started', async () => {
  const { s, asked } = store({
    'relay.view': () => linked([]),
    'relay.reviewConnector': () => ({ review, suggest: { id: 'planes', channel: 'planes' }, returning: false }),
    'relay.startConnectorJob': () => job({}),
    'relay.connectorJob': () => job({}),
    'relay.cancelConnectorJob': () => job({ state: 'cancelled' })
  })
  await s.refresh()
  await s.review('/c/planes')
  s.adding({ trusted: true })
  const running = s.runJob('check')
  await new Promise((done) => setTimeout(done, 5))
  s.stopAdding()
  assert.ok(!(await running))
  assert.ok(asked.some(([n]) => n === 'relay.cancelConnectorJob'))
  assert.equal(s.state.adding.review, null)
})

test('a folder that cannot be used says why; a changed connector is approved again', async () => {
  let answer: unknown = { problem: { code: 'manifest', message: 'orca-connector.json: name: is empty' } }
  const c = telegram({ id: 'planes', channel: 'planes', preset: null, custom: { command: ['/bin/x', 'a b'], folder: null } as unknown as CustomInfo })
  const { s, asked } = store({
    'relay.view': () => linked([c]),
    'relay.reviewConnector': () => answer,
    'relay.startConnectorJob': () => job({ state: 'done' }),
    'relay.saveConnector': () => linked([c])
  })
  await s.refresh()
  assert.ok(!(await s.review('/c/planes')))
  assert.match(s.state.adding.problem?.message ?? '', /name: is empty/)
  answer = { review: { ...review, install: null }, suggest: { id: 'planes-2', channel: 'planes-2' }, returning: true }
  assert.ok(await s.reviewAgain(c))
  assert.deepEqual(asked.at(-1), ['relay.reviewConnector', { botId: 'bot-1', path: '/bin/x', args: ['a b'] }])
  s.adding({ trusted: true })
  assert.ok(await s.connect())
  assert.deepEqual(asked.at(-1), ['relay.saveConnector', { botId: 'bot-1', id: 'planes', review: 'd1' }])
})

test("a connector's own setting saves by itself, checked first", async () => {
  const c = telegram({ id: 'planes', channel: 'planes', preset: null })
  const { s, asked } = store({ 'relay.view': () => linked([c]), 'relay.saveConnector': () => linked([c]) })
  await s.refresh()
  assert.equal(await s.saveSetting(c, { key: 'n', label: 'N', type: 'number' }, 'x'), 'A number.')
  assert.equal(asked.length, 1)
  assert.equal(await s.saveSetting(c, { key: 'n', label: 'N', type: 'number' }, '7'), null)
  assert.deepEqual(asked.at(-1), ['relay.saveConnector', { botId: 'bot-1', id: 'planes', settings: { n: 7 } }])
  assert.equal(s.state.saves['planes:settings'], 'saved')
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
  s.type(s.connector('whatsapp')!, { personInput: '1555' })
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
      refuseNonJson(input)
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
  assert.deepEqual(asked.at(-1), ['relay.saveConnector', { botId: 'bot-1', id: 'telegram', addAllowed: ['7'] }])
  assert.ok(await s.allowRequest(c, req('group', '-100')))
  assert.deepEqual(asked.at(-1), ['relay.saveConnector', { botId: 'bot-1', id: 'telegram', addGroups: ['-100'], groups: 'mentions' }])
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

test('removes a stopped relay with its webhook, without having to keep it first', async () => {
  const stopped = { ...linked([]), link: { url: 'http://127.0.0.1:7781', kind: 'local', mode: 'service', running: false }, relay: null } as View
  const { s, asked } = store({ 'relay.view': () => stopped, 'relay.removeRelay': () => ({ focus: 'bot', bot, link: null, setup }) })
  await s.refresh()
  s.askRemove()
  assert.equal(s.state.keepWebhook, false)
  assert.ok(await s.removeRelay())
  assert.deepEqual(asked.at(-1), ['relay.removeRelay', { botId: 'bot-1', keepWebhook: false }])
  assert.ok(!s.state.confirmRemove)
  assert.equal(s.state.toast?.text, 'The relay was removed from Nova.')
})

test('a removal that stops halfway keeps the confirmation open with the reason, and the next press goes on', async () => {
  const running = linked([]) as Extract<View, { relay: unknown }>
  running.relay!.webhook.orcaHookId = 'wh_A1b2C3d4E5f6G7h8'
  let view: View = running
  let fail = true
  const { s, asked } = store({
    'relay.view': () => view,
    'relay.removeRelay': () => {
      if (!fail) return { focus: 'bot', bot, link: null, setup, notice: 'Its webhook was left.' }
      // It stopped before the step that failed: what the panel knew of the webhook is out of date.
      view = { ...running, link: { ...running.link, running: false }, relay: null }
      throw new Error('Could not delete the relay’s data: in use. Still there: data and settings.')
    }
  })
  await s.refresh()
  s.askRemove()
  assert.ok(!(await s.removeRelay()))
  assert.ok(s.state.confirmRemove)
  assert.match(s.state.removeError ?? '', /Still there: data and settings/)
  assert.equal(s.state.toast, null)
  fail = false
  assert.ok(await s.removeRelay())
  assert.deepEqual(asked.filter(([n]) => n === 'relay.removeRelay').map(([, i]) => (i as { expectedHookId?: string }).expectedHookId), ['wh_A1b2C3d4E5f6G7h8', undefined])
  // Why the webhook stayed is not a passing remark.
  const toast = s.state.toast as State['toast']
  assert.ok(toast?.stays && /left/.test(toast.text))
})

test('an error of Orca’s own in passing a message on is said in plain words', async () => {
  for (const [said, shown] of [
    ['input: Invalid input', /refused this request .* before it ran, so nothing was changed.*relay\.removeRelay, input: Invalid input/],
    ['relay.removeRelay answered with a non-JSON value', /may have worked: check what the panel shows now/],
    ['internal: malformed plugin.request result', /may have worked: check what the panel shows now/],
    ['The relay did not answer.', /^The relay did not answer\.$/]
  ] as const) {
    const { s } = store({ 'relay.view': () => linked([]), 'relay.removeRelay': () => { throw new Error(said) } })
    await s.refresh()
    s.askRemove()
    assert.ok(!(await s.removeRelay()))
    assert.match(s.state.removeError ?? '', shown)
  }
})

test('a relay without a bot is removed with no bot selected; a failure keeps the confirmation', async () => {
  let view: View = { focus: 'none', left: [{ botId: 'bot-9', bot: 'Lyra', why: 'unlisted', mode: 'orca' }] }
  let fail = true
  const { s, asked } = store({
    'relay.view': () => view,
    'relay.removeLeft': () => {
      if (fail) {
        view = { focus: 'none', left: [{ botId: 'bot-9', bot: 'Lyra', why: 'failed', error: 'Still there: data.', mode: 'orca' }] }
        throw new Error('Still there: data.')
      }
      return (view = { focus: 'none' })
    }
  })
  await s.refresh()
  s.askRemoveLeft('bot-9')
  assert.equal(s.leftToRemove?.bot, 'Lyra')
  assert.ok(!(await s.removeLeft()))
  assert.equal(s.leftToRemove?.why, 'failed')
  assert.equal(s.state.removeError, 'Still there: data.')
  fail = false
  assert.ok(await s.removeLeft())
  assert.deepEqual(asked.filter(([n]) => n === 'relay.removeLeft').at(-1), ['relay.removeLeft', { botId: 'bot-9' }])
  assert.equal(s.leftToRemove, undefined)
  assert.equal(s.state.toast?.text, 'The relay of Lyra was removed.')
})

test('clearing a webhook says what happened to its automation, and a reason to keep it stays on screen', async () => {
  const why = 'Its webhook belongs to another bot, so it was left in Orca.'
  for (const [answer, text, stays] of [
    [{ deleted: true }, 'Webhook automation deleted.', undefined],
    [{ deleted: false }, 'The webhook was already gone in Orca. The saved URL was cleared.', undefined],
    [{ deleted: false, notice: why }, `The saved webhook URL was cleared. ${why}`, true]
  ] as const) {
    const { s, asked } = store({
      'relay.view': () => linked([]),
      'relay.webhooks': () => ({ available: true, hooks: [] }),
      'relay.deleteWebhook': () => ({ ...linked([]), ...answer })
    })
    await s.refresh()
    s.set({ confirmWebhookId: 'wh_A1b2C3d4E5f6G7h8' })
    await s.deleteWebhook()
    assert.equal(s.state.toast?.text, text)
    assert.equal(s.state.toast?.stays, stays)
    assert.ok(asked.some(([name]) => name === 'relay.deleteWebhook'))
    assert.equal(s.state.confirmWebhookId, null)
  }
})

test('a logon service left by a failed switch can be removed on its own', async () => {
  const { s, asked } = store({ 'relay.view': () => linked([]), 'relay.setMode': () => linked([]) })
  await s.refresh()
  assert.ok(await s.removeLeftService())
  assert.deepEqual(asked.at(-1), ['relay.setMode', { botId: 'bot-1', mode: 'orca' }])
})

test('a relay that would not start at logon can be set up to', async () => {
  const { s, asked } = store({ 'relay.view': () => linked([]), 'relay.setMode': () => linked([]) })
  await s.refresh()
  assert.ok(await s.registerService())
  assert.deepEqual(asked.at(-1), ['relay.setMode', { botId: 'bot-1', mode: 'service' }])
})
