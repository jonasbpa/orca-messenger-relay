// Removing a bot's relay: every step, each way it can fail, and trying again. Orca, the machine
// and the relay are stand-ins; the settings file is TOML, as the relay writes it.
import { afterEach, assert, mockHost, test } from 'orca/testing'
import { ADMIN, fakeRelay, relayInfo, telegram } from './fake-relay'
import { discover, fakeSys } from './fake-sys'
import { instanceName } from './own-relay'
import { forSelected } from './selected-view'
import { mountStrict } from './strict-host'
import * as main from './worker'
import { Store } from './panel/store'

const BOT = { id: 'bot-1', name: 'Nova' }
const HOME = '/home/u/.orca/bots/nova'
const HOOK = 'wh_A1b2C3d4E5f6G7h8'
const OTHER_HOOK = 'wh_Z9y8X7w6V5u4T3s2'
const INSTANCE = instanceName(BOT)
const CONFIG_DIR = `/home/u/.config/orca-relay/bots/${INSTANCE}`
const CONFIG = `${CONFIG_DIR}/relay.toml`
const DATA = `/home/u/.local/share/orca-relay/bots/${INSTANCE}`
const SHARED = '/home/u/.local/share/orca-relay/bin/orca-relay'
const CLI = '/opt/orca/bin/orca'

type Hook = { hookId: string; botId: string; automationId: string; automationName: string; deletesAutomation: boolean }
type Options = { mode?: 'orca' | 'service'; running?: boolean; hookUrl?: string | null; record?: Record<string, unknown>; botId?: string; others?: Record<string, Record<string, string | number | boolean>> }

const toml = (botId: string, url: string | null) => [
  `orca_bot_id = "${botId}"`, `state_dir = "${DATA}"`, '[api]', 'listen = "127.0.0.1:7790"', '[webhook]',
  url ? `url = "${url}"` : '# url = "<the webhook URL>"',
  // Another URL in the file is not the relay's webhook.
  '[[connectors]]', 'kind = "external"', `url = "https://connector.orca.dev/hooks/${OTHER_HOOK}/key"`
].join('\n')

let stop: (() => Promise<void>) | undefined
afterEach(async () => {
  await stop?.()
  stop = undefined
})

async function scene({ mode = 'service', running = true, hookUrl = `https://connector.orca.dev/hooks/${HOOK}/key`, record, botId = BOT.id, others }: Options = {}) {
  const relay = fakeRelay(relayInfo([telegram()]))
  relay.info.webhook = { ...relay.info.webhook, configured: !!hookUrl, orcaHookId: hookUrl?.includes(HOOK) ? HOOK : null }
  const sys = fakeSys(relay.fetch)
  sys.files.set(`${HOME}/bot.json`, JSON.stringify(BOT))
  sys.files.set(SHARED, 'program')
  sys.files.set(CLI, 'cli')
  sys.env.ORCA_CLI_COMMAND = CLI
  sys.files.set(CONFIG, toml(botId, hookUrl))
  sys.files.set(`${DATA}/relay.db`, 'db')
  sys.files.set(`${DATA}/connectors/baileys/creds.json`, 'session')
  sys.files.set('/c/baileys/orca-connector.json', 'the connector of the owner')
  sys.files.set('/home/u/.local/share/orca-relay/bots/other/relay.db', 'another relay')
  if (running) discover(sys, 7790, ADMIN, botId, CONFIG)
  /** What Orca holds, and what goes wrong. */
  const orca = {
    hooks: [
      { hookId: HOOK, botId: BOT.id, automationId: 'auto-1', automationName: 'Messenger inbox', deletesAutomation: true },
      { hookId: OTHER_HOOK, botId: BOT.id, automationId: 'auto-2', automationName: 'Other inbox', deletesAutomation: true }
    ] as Hook[],
    tools: [{ name: 'orca-relay', detail: `"${SHARED}" mcp --bot ${BOT.id}` }, { name: 'notion', detail: 'npx notion' }],
    listFails: false,
    removeFails: false,
    /** Orca deletes the automation, but its answer is lost. */
    answerLost: false,
    toolFails: false,
    /** What Orca says when it has no connection to its webhook service. */
    offline: false
  }
  const state = { service: mode === 'service', steps: [] as string[], locked: null as { path: string; times: number } | null }
  const fake = sys.run
  const answer = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
  const refuse = { code: 1, stdout: '{"ok":false,"error":{"message":"not now"}}', stderr: '' }
  sys.run = async (program, args, timeout, env) => {
    if (program === CLI) {
      if (args[0] === 'webhooks' && orca.offline) return { code: 1, stdout: '{"ok":false,"error":{"code":"runtime_error","message":"webhooks_unavailable"}}', stderr: '' }
      if (args[1] === 'show') {
        return orca.hooks.some((h) => h.hookId === args[3]) ? answer({ hook: { hookId: args[3], botId: orca.hooks.find((h) => h.hookId === args[3])?.botId } })
          : { code: 1, stdout: '{"ok":false,"error":{"code":"runtime_error","message":"webhook_not_found"}}', stderr: '' }
      }
      if (args[0] === 'webhooks') return orca.listFails ? refuse : answer({ hooks: orca.hooks.filter((h) => h.botId === args[3]) })
      if (args[0] === 'automations' && args[1] === 'list') {
        const row = (name: string, bot: string, source: string) => ({ name, bot: { botId: bot }, on: [{ source, event: 'call' }] })
        return orca.listFails ? refuse : answer({ automations: [...orca.hooks.map((h) => row(h.automationName, h.botId, 'webhook')),
          row('Theirs', 'bot-2', 'webhook'), row('Mornings', BOT.id, 'schedule'), { name: 'Bare', bot: null }] })
      }
      if (args[0] === 'automations') {
        if (orca.removeFails) return refuse
        orca.hooks = orca.hooks.filter((h) => h.automationId !== args[3])
        state.steps.push('webhook')
        return orca.answerLost ? { code: null, stdout: '', stderr: '' } : answer({ removed: true })
      }
      if (args[2] === 'rm') {
        if (orca.toolFails) return refuse
        orca.tools = orca.tools.filter((t) => t.name !== args[3])
        state.steps.push('tool')
        return answer({})
      }
      return answer({ own: orca.tools })
    }
    const fails = !sys.files.has(CONFIG)
    if (args.includes('check')) {
      return fails ? { code: 1, stdout: '', stderr: 'no such file' }
        : { code: 0, stdout: JSON.stringify({ orcaBotId: botId, stateDir: DATA, api: { listen: '127.0.0.1:7790' }, webhook: { url: hookUrl ? '(set)' : null } }), stderr: '' }
    }
    if (args.at(-1) === 'stop') {
      if (fails) return { code: 1, stdout: '', stderr: 'no such file' }
      sys.files.delete('/disc/relay-7790.json')
      state.steps.push('stop')
    }
    if (args.at(-1) === 'uninstall') {
      if (sys.answers.has('service uninstall')) return sys.answers.get('service uninstall')!
      state.service = false
      state.steps.push('service')
    }
    return fake(program, args, timeout, env)
  }
  const remove = sys.remove
  sys.remove = async (path) => {
    if (state.locked?.path === path && state.locked.times-- > 0) {
      throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${path}/orca-relay.exe'`), { code: 'EBUSY', path: `${path}/orca-relay.exe` })
    }
    if (path === DATA) state.steps.push('data')
    if (path === CONFIG_DIR) state.steps.push('settings')
    await remove(path)
  }
  sys.http.set('http://127.0.0.1:7790/v1/shutdown', async () => {
    sys.files.delete('/disc/relay-7790.json')
    return new Response('{"ok":true}')
  })
  main.deps.sys = sys
  main.deps.version = '0.3.0'
  main.deps.localWaitMs = 1000
  main.deps.restartWait = { firstDelayMs: 0, stepMs: 1, totalMs: 200 }
  main.deps.statusEveryMs = 0
  const managed = { [BOT.id]: { instance: INSTANCE, configFile: CONFIG, port: 7790, mode, stopped: !running || mode === 'orca', ...record }, ...others }
  const host = mockHost({
    storage: { managed },
    results: {
      'workspace.readContext': { workspaceId: 'folder:bot', branch: '', displayName: 'x', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'folder:bot', kind: 'folder', name: 'nova', path: HOME, branch: null, hostId: 'local' }], truncated: false },
      'statusBar.update': { ok: true }
    }
  })
  const worker = forSelected(await mountStrict(main, { host }))
  stop = () => worker.deactivate()
  const records = () => host.data().storage.managed as Record<string, Record<string, unknown>>
  const left = () => records()[BOT.id]
  const run = (over: { keepWebhook?: boolean; expectedHookId?: string | null; alsoDelete?: string[] } = {}) => worker.request('relay.removeRelay', { relay: BOT.id, ...over })
  /** Everything of this relay is gone, and nothing else. */
  const gone = () => {
    assert.equal(left(), undefined)
    assert.deepEqual([...sys.files.keys()].filter((f) => f.startsWith(DATA) || f.startsWith(CONFIG_DIR)), [])
    assert.deepEqual(orca.tools.map((t) => t.name), ['notion'])
    assert.ok(!state.service, 'the service is gone')
    assert.ok(orca.hooks.some((h) => h.hookId === OTHER_HOOK), 'another webhook stays')
    assert.ok(sys.files.has('/home/u/.local/share/orca-relay/bots/other/relay.db'))
    assert.ok(sys.files.has('/c/baileys/orca-connector.json'), 'a connector folder of the owner stays')
  }
  const bound = () => orca.hooks.some((h) => h.hookId === HOOK)
  return { relay, sys, orca, state, worker, records, left, run, gone, bound }
}

for (const mode of ['service', 'orca'] as const) {
  for (const running of [true, false]) {
    for (const keepWebhook of [true, false]) {
      test(`removes a ${running ? 'running' : 'stopped'} relay (${mode}) with the webhook ${keepWebhook ? 'kept' : 'deleted'}`, async () => {
        const s = await scene({ mode, running })
        const view = await s.run({ keepWebhook, ...(running ? { expectedHookId: HOOK } : {}) })
        assert.ok(view.focus === 'bot' && view.link === null)
        assert.equal(view.notice, undefined)
        assert.equal(s.bound(), keepWebhook)
        s.gone()
      })
    }
  }
}

test('a webhook already deleted in Orca counts as deleted', async () => {
  const s = await scene()
  s.orca.hooks = s.orca.hooks.filter((h) => h.hookId !== HOOK)
  await s.run({ expectedHookId: HOOK })
  s.gone()
})

test('a relay without a webhook is removed without asking to keep one', async () => {
  const s = await scene({ hookUrl: null })
  await s.run({ expectedHookId: null })
  s.gone()
})

test('a webhook that is not only this relay’s stays in Orca, and the answer says so', async () => {
  const shared = await scene()
  shared.orca.hooks[0].deletesAutomation = false
  const view = await shared.run({ expectedHookId: HOOK })
  assert.match(view.notice ?? '', /left in Orca/)
  assert.ok(shared.bound())
  shared.gone()
  await stop?.()
  // A URL of another service, or of an Orca the panel cannot see.
  const custom = await scene({ hookUrl: 'https://example.invalid/hook' })
  assert.match((await custom.run()).notice ?? '', /^Could not tell which webhook.*none was deleted in Orca.*“Messenger inbox”, “Other inbox”.*delete the one that was for this relay/)
  assert.ok(custom.bound())
  custom.gone()
  await stop?.()
  // Without Orca's command line nothing can be deleted there: that does not hold the relay back.
  const alone = await scene()
  alone.sys.files.delete(CLI)
  assert.match((await alone.run({ expectedHookId: HOOK })).notice ?? '', /left in Orca/)
  assert.equal(alone.left(), undefined)
})

test('Orca refusing to delete the webhook is named; trying again finishes, kept or deleted', async () => {
  for (const keepWebhook of [false, true]) {
    const s = await scene()
    s.orca.removeFails = true
    await assert.rejects(s.run({ expectedHookId: HOOK }), /webhook automation.*Still there: webhook automation, logon service, relay tool, data and settings/)
    assert.ok(s.sys.files.has(CONFIG) && s.sys.files.has(`${DATA}/relay.db`) && s.state.service)
    s.orca.removeFails = false
    // The relay is stopped now: the panel cannot say which webhook it has.
    await s.run({ keepWebhook })
    assert.equal(s.bound(), keepWebhook)
    s.gone()
    await stop?.()
  }
})

test('when Orca cannot list webhooks nothing changes yet, not even the running relay', async () => {
  const s = await scene()
  s.orca.listFails = true
  await assert.rejects(s.run({ expectedHookId: HOOK }), /webhook automation/)
  assert.ok(s.sys.files.has('/disc/relay-7790.json') && s.sys.files.has(CONFIG) && s.state.service)
  assert.deepEqual(s.state.steps, [])
})

test('a deletion whose answer was lost is checked in Orca, not reported as failed', async () => {
  const s = await scene()
  s.orca.answerLost = true
  await s.run({ expectedHookId: HOOK })
  s.gone()
})

test('another webhook than the one confirmed is not deleted', async () => {
  const s = await scene()
  await assert.rejects(s.run({ expectedHookId: OTHER_HOOK }), /webhook changed/)
  await assert.rejects(s.run({ expectedHookId: null }), /webhook changed/)
  assert.ok(s.bound() && s.sys.files.has(CONFIG))
})

test('files in use are tried again for a moment, then named, and a second attempt finishes', async () => {
  for (const path of [DATA, CONFIG_DIR]) {
    const brief = await scene()
    brief.state.locked = { path, times: 3 }
    await brief.run({ expectedHookId: HOOK })
    brief.gone()
    await stop?.()

    const s = await scene()
    s.state.locked = { path, times: 1000 }
    await assert.rejects(s.run({ expectedHookId: HOOK }),
      path === DATA ? /orca-relay\.exe is in use.*Still there: data and settings\./ : /orca-relay\.exe is in use.*Still there: settings\./)
    assert.ok(s.left()?.stopped, 'Orca does not start it again meanwhile')
    // Windows empties the folder and keeps the folder itself.
    if (path === CONFIG_DIR) s.sys.files.delete(CONFIG)
    s.state.locked = null
    // The first attempt deleted the webhook: nothing to say about it, with or without the file.
    assert.equal((await s.run()).notice, undefined)
    s.gone()
    await stop?.()
  }
})

test('the relay’s own program, deleted with half of its data, is not needed again', async () => {
  const own = `${DATA}/programs/0.3.0-x/orca-relay`
  const s = await scene({ mode: 'orca', record: { binary: own, binaryVersion: '0.3.0' } })
  s.sys.files.set(own, 'program')
  const run = s.sys.run
  s.sys.run = async (program, ...rest) => program === own && !s.sys.files.has(own) ? { code: null, stdout: '', stderr: 'ENOENT' } : run(program, ...rest)
  s.sys.files.delete(own)
  s.sys.files.delete(SHARED)
  await s.run({ expectedHookId: HOOK })
  s.gone()
})

test('a failing relay tool is reported, the rest still goes, and a second attempt takes it', async () => {
  const s = await scene()
  s.orca.toolFails = true
  await assert.rejects(s.run({ expectedHookId: HOOK }), /relay tool.*not now.*Still there: relay tool\./)
  assert.ok(!s.sys.files.has(CONFIG) && !s.sys.files.has(`${DATA}/relay.db`))
  s.orca.toolFails = false
  await s.run()
  s.gone()
})

test('a service that cannot be removed keeps the settings it needs, and a second attempt finishes', async () => {
  const s = await scene()
  s.sys.answers.set('service uninstall', { code: 1, stdout: '', stderr: 'access denied' })
  await assert.rejects(s.run({ expectedHookId: HOOK }), /logon service.*access denied.*Still there: logon service, relay tool, data and settings/)
  assert.ok(s.sys.files.has(CONFIG) && !s.bound())
  s.sys.answers.delete('service uninstall')
  await s.run()
  s.gone()
})

test('a relay that runs without answering is never deleted under itself', async () => {
  for (const mode of ['service', 'orca'] as const) {
    const s = await scene({ mode })
    let ended = false
    s.sys.http.set('http://127.0.0.1:7790', async () => { throw new TypeError('timeout') })
    const run = s.sys.run
    s.sys.run = async (program, args, ...rest) => args.at(-1) === 'stop' && !ended ? { code: 1, stdout: '', stderr: 'could not ask the relay to stop' } : run(program, args, ...rest)
    await assert.rejects(s.run(), /stop the relay.*process 1/)
    assert.ok(s.sys.files.has(CONFIG) && s.sys.files.has(`${DATA}/relay.db`) && s.bound())
    // Ended since: its discovery file is stale and nothing listens for it.
    ended = true
    s.sys.ownsListener = async () => false
    await s.run()
    s.gone()
    await stop?.()
  }
})

test('on macOS settings and data share one folder: a second attempt finishes there too', async () => {
  const s = await scene({ mode: 'orca', running: false })
  const root = '/home/u/Library/Application Support/orca-relay'
  const folder = `${root}/bots/${INSTANCE}`
  s.sys.platform = 'darwin'
  s.sys.files.set(`${root}/bin/orca-relay`, 'program')
  const text = s.sys.files.get(CONFIG)!
  const run = s.sys.run
  s.sys.run = async (program, args, ...rest) => args.includes('check')
    ? { code: 0, stdout: JSON.stringify({ orcaBotId: BOT.id, stateDir: folder, api: { listen: '127.0.0.1:7790' } }), stderr: '' }
    : run(program, args, ...rest)
  const record = s.left()
  record.configFile = `${folder}/relay.toml`
  s.sys.files.set(`${folder}/relay.toml`, text)
  s.sys.files.set(`${folder}/relay.db`, 'db')
  s.state.locked = { path: folder, times: 1000 }
  await assert.rejects(s.run(), /in use.*Still there: data and settings\./)
  s.state.locked = null
  await s.run()
  assert.ok(![...s.sys.files.keys()].some((f) => f.startsWith(folder)))
  assert.ok(s.sys.files.has(`${root}/bin/orca-relay`) && !s.bound() && s.left() === undefined)
})

test('an Orca without webhook or bot tool commands does not hold the removal back', async () => {
  const s = await scene()
  const run = s.sys.run
  s.sys.run = async (program, args, ...rest) => program === CLI
    ? { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'invalid_argument', message: `Unknown command: ${args.slice(0, 2).join(' ')}` } }), stderr: '' }
    : run(program, args, ...rest)
  assert.match((await s.run({ expectedHookId: HOOK })).notice ?? '', /left in Orca/)
  assert.equal(s.left(), undefined)
  assert.ok(!s.sys.files.has(CONFIG))
})

test('settings of another bot, a shared folder and a redirected one are never deleted', async () => {
  const theirs = await scene({ botId: 'bot-2', running: false })
  await assert.rejects(theirs.run(), /belongs to the selected bot/)
  assert.ok(theirs.sys.files.has(CONFIG) && theirs.bound())
  await stop?.()
  const shared = await scene({ running: false })
  shared.sys.files.delete(CONFIG)
  const linked = shared.sys.realPath
  shared.sys.realPath = async (path) => path === DATA ? '/somewhere/else' : linked(path)
  await assert.rejects(shared.run(), /redirected/)
  assert.ok(shared.sys.files.has(`${DATA}/relay.db`))
})

test('a settings file the relay cannot load is still known to be this bot’s', async () => {
  const s = await scene({ mode: 'orca', running: false })
  const run = s.sys.run
  s.sys.run = async (program, args, ...rest) => args.includes('check') ? { code: 1, stdout: '', stderr: 'connector folder is missing' } : run(program, args, ...rest)
  await s.run()
  s.gone()
})

test('a webhook another relay uses stays, also when the relay being removed is stopped', async () => {
  const url = `https://connector.orca.dev/hooks/${HOOK}/key`
  const base = '/home/u/.config/orca-relay'
  const uses: Record<string, (s: Awaited<ReturnType<typeof scene>>) => void> = {
    'running, says so itself': (s) => {
      discover(s.sys, 7791, ADMIN, null, null)
    },
    'running, only its file says so': (s) => {
      s.sys.http.set('http://127.0.0.1:7791/v1/connectors', async () => new Response('{}', { status: 500 }))
      discover(s.sys, 7791, ADMIN, 'bot-2', '/srv/relay.toml')
      s.sys.files.set('/srv/relay.toml', `webhook = { url = "${url}" }`)
    },
    'running, cannot say': (s) => {
      s.sys.http.set('http://127.0.0.1:7791/v1/connectors', async () => new Response('{}', { status: 500 }))
      discover(s.sys, 7791, ADMIN, 'bot-2', null)
    },
    'stopped, of another bot': (s) => s.sys.files.set(`${base}/bots/other/relay.toml`, toml('bot-2', url)),
    'stopped, set up by hand': (s) => s.sys.files.set(`${base}/relay.toml`, `webhook.url = "${url}"`),
    'stopped, with a file that is not valid': (s) => s.sys.files.set(`${base}/bots/other/relay.toml`, `[webhook\nurl = "${url}"`)
  }
  for (const [name, use] of Object.entries(uses)) {
    for (const running of [true, false]) {
      const s = await scene({ running })
      s.relay.info.webhook.orcaHookId = HOOK
      use(s)
      const view = await s.run(running ? { expectedHookId: HOOK } : {})
      assert.match(view.notice ?? '', /^The relay (of|in the folder|at) \S+ on this computer (uses|may use) the same webhook/, name)
      assert.ok(s.bound(), name)
      s.gone()
      await stop?.()
    }
  }
  // Another relay with its own webhook is no reason to keep this one.
  const s = await scene({ running: false })
  s.sys.files.set(`${base}/bots/other/relay.toml`, toml('bot-2', 'https://example.invalid/hook'))
  assert.equal((await s.run()).notice, undefined)
  assert.ok(!s.bound())
  s.gone()
})

test('a webhook that cannot be identified is never passed over in silence', async () => {
  const missing = await scene({ running: false })
  missing.sys.files.delete(CONFIG)
  assert.match((await missing.run()).notice ?? '', /^Could not tell which webhook/)
  missing.gone()
  await stop?.()
  // The program says one is set; the file does not show which.
  const unread = await scene({ running: false })
  unread.sys.files.set(CONFIG, `orca_bot_id = "${BOT.id}"\n[webhook]\nurl = "https://connector.orca.dev/hooks/${HOOK}/key`)
  assert.match((await unread.run()).notice ?? '', /^Could not tell which webhook/)
  assert.ok(unread.bound())
  unread.gone()
  await stop?.()
  // Kept on purpose: nothing to add.
  const kept = await scene({ running: false })
  kept.sys.files.delete(CONFIG)
  assert.equal((await kept.run({ keepWebhook: true })).notice, undefined)
  await stop?.()
  const theirs = await scene({ running: false })
  theirs.orca.hooks[0].botId = 'bot-2'
  assert.match((await theirs.run()).notice ?? '', /another bot/)
  assert.ok(theirs.bound())
})

test('a webhook of Orca’s is known by its ID, wherever Orca’s service says it is', async () => {
  // Orca’s own rule: the ID stands after `hooks` at the end of the path. The key follows it, or
  // goes in a header. A relay of an earlier version knows one host only, and says there is no ID.
  for (const hookUrl of [`https://hooks.example.invalid/hooks/${HOOK}/orcawh_invented-Key_1`, `https://example.invalid/v1/hooks/${HOOK}/orcawh_invented`, `https://hooks.example.invalid/hooks/${HOOK}`]) {
    for (const running of [true, false]) {
      const s = await scene({ hookUrl, running })
      s.relay.info.webhook.orcaHookId = null
      const { webhooks } = await s.worker.request('relay.removalWebhooks', { relay: BOT.id })
      assert.deepEqual(webhooks, [{ botId: BOT.id, bot: BOT.name, state: 'known', hookId: HOOK, name: 'Messenger inbox' }])
      const view = await s.run({ expectedHookId: HOOK })
      assert.equal(view.notice, undefined)
      assert.ok(!s.bound(), hookUrl)
      s.gone()
      await stop?.()
    }
  }
})

test('the webhook of another relay is seen too when that one cannot name it', async () => {
  const s = await scene()
  const other = '/home/u/.config/orca-relay/bots/other/relay.toml'
  s.sys.files.set(other, toml('bot-2', `https://hooks.example.invalid/hooks/${HOOK}/key`))
  discover(s.sys, 7791, ADMIN, 'bot-2', other)
  const theirs = fakeRelay(relayInfo([]))
  theirs.info.webhook = { ...theirs.info.webhook, configured: true, orcaHookId: null }
  s.sys.http.set('http://127.0.0.1:7791', theirs.fetch)
  assert.match((await s.run()).notice ?? '', /uses the same webhook/)
  assert.ok(s.bound())
})

test('the only webhook of a bot is offered by name when the saved address names none, and goes only when chosen', async () => {
  const hookUrl = 'https://example.invalid/forwarded'
  const ask = async (s: Awaited<ReturnType<typeof scene>>) => (await s.worker.request('relay.removalWebhooks', { relay: BOT.id })).webhooks
  const two = await scene({ hookUrl })
  assert.deepEqual(await ask(two), [{ botId: BOT.id, bot: BOT.name, state: 'unknown' }])
  assert.match((await two.run({ alsoDelete: [HOOK] })).notice ?? '', /“Messenger inbox”, “Other inbox”/)
  assert.ok(two.bound(), 'with two, neither is guessed')
  await stop?.()
  for (const chosen of [false, true]) {
    const s = await scene({ hookUrl })
    s.orca.hooks = s.orca.hooks.slice(0, 1)
    assert.deepEqual(await ask(s), [{ botId: BOT.id, bot: BOT.name, state: 'only', hookId: HOOK, name: 'Messenger inbox' }])
    const { notice } = await s.run(chosen ? { alsoDelete: [HOOK] } : {})
    assert.equal(s.bound(), !chosen)
    if (chosen) assert.equal(notice, undefined)
    else assert.match(notice ?? '', /“Messenger inbox”/)
    await stop?.()
  }
  // The choice was made, so Orca being away is not passed over.
  const away = await scene({ hookUrl })
  away.orca.offline = true
  await assert.rejects(away.run({ alsoDelete: [HOOK] }), /Could not check the webhook automation/)
  assert.ok(away.left())
})

test('an unknown webhook with Orca’s webhook service away still names what may be left', async () => {
  const hookUrl = 'https://example.invalid/hook'
  const away = await scene({ hookUrl })
  away.orca.offline = true
  const notice = (await away.run()).notice ?? ''
  assert.match(notice, /^Could not tell which webhook.*“Messenger inbox”, “Other inbox”/)
  assert.ok(!/Theirs|Mornings|Bare/.test(notice))
  away.gone()
  await stop?.()
  const silent = await scene({ hookUrl })
  silent.orca.offline = silent.orca.listFails = true
  assert.match((await silent.run()).notice ?? '', /could not list this bot’s webhooks either \(Orca cannot reach its webhook service right now\): look there for one, such as “Messenger inbox”/)
  silent.gone()
  await stop?.()
  const none = await scene({ hookUrl })
  none.orca.hooks = []
  assert.match((await none.run()).notice ?? '', /Orca lists no webhook of this bot\.$/)
})

test('why a webhook stayed is in the error, and still in the answer of a second attempt', async () => {
  const s = await scene()
  s.orca.hooks[0].deletesAutomation = false
  s.state.locked = { path: CONFIG_DIR, times: 1000 }
  await assert.rejects(s.run({ expectedHookId: HOOK }), /Still there: settings\..*left in Orca/)
  s.sys.files.delete(CONFIG)
  s.state.locked = null
  assert.match((await s.run()).notice ?? '', /not only for this webhook/)
  s.gone()
})

test('nothing is deleted while the relay may still run, also without a discovery file', async () => {
  for (const mode of ['service', 'orca'] as const) {
    for (const stopFails of mode === 'service' ? [true, false] : [false]) {
      const s = await scene({ mode, running: false })
      let taken = true
      s.sys.portFree = async () => !taken
      const run = s.sys.run
      s.sys.run = async (program, args, ...rest) => args.at(-1) === 'stop' && taken && stopFails
        ? { code: 1, stdout: '', stderr: 'the relay refused to stop' } : run(program, args, ...rest)
      await assert.rejects(s.run(), stopFails ? /stop the relay.*refused to stop/ : /stop the relay.*port 7790 is still in use/)
      assert.ok(s.bound() && s.sys.files.has(CONFIG) && s.sys.files.has(`${DATA}/relay.db`))
      assert.deepEqual(s.state.steps.filter((x) => x !== 'stop'), [])
      taken = false
      await s.run()
      s.gone()
      await stop?.()
    }
  }
})

test('a failed service stop is a failed step, even with the port free', async () => {
  const s = await scene({ running: false })
  const run = s.sys.run
  let fails = true
  s.sys.run = async (program, args, ...rest) => args.at(-1) === 'stop' && fails ? { code: 1, stdout: '', stderr: 'no user manager' } : run(program, args, ...rest)
  await assert.rejects(s.run(), /stop the relay.*no user manager/)
  assert.ok(s.bound() && s.state.service && s.sys.files.has(CONFIG))
  fails = false
  await s.run()
  s.gone()
})

test('a service relay whose settings the program cannot load is stopped and removed without it', async () => {
  const s = await scene()
  const run = s.sys.run
  s.sys.run = async (program, args, ...rest) => args.includes('check') || args.at(-1) === 'stop' ? { code: 1, stdout: '', stderr: 'not valid' } : run(program, args, ...rest)
  await s.run({ expectedHookId: HOOK })
  s.gone()
})

test('a missing program is found before anything is removed, with where to put it', async () => {
  for (const record of [{}, { needsServiceInstall: true }]) {
    const s = await scene({ record })
    s.sys.files.delete(SHARED)
    const before = JSON.stringify(s.left())
    await assert.rejects(s.run({ expectedHookId: HOOK }), /program is missing.*Press Install orca-relay in the Relay tab.*Nothing was removed/)
    assert.ok(s.bound() && s.state.service && s.sys.files.has(CONFIG) && s.sys.files.has('/disc/relay-7790.json'))
    assert.equal(JSON.stringify(s.left()), before)
    s.sys.files.set(SHARED, 'program')
    await s.run({ expectedHookId: HOOK })
    s.gone()
    await stop?.()
  }
})

test('a program that went with the data is not missed once the service is gone', async () => {
  const own = `${DATA}/programs/0.3.0-x/orca-relay`
  const s = await scene({ record: { binary: own, binaryVersion: '0.3.0' } })
  s.sys.files.set(own, 'program')
  s.sys.files.delete(SHARED)
  const run = s.sys.run
  s.sys.run = async (program, ...rest) => program === own && !s.sys.files.has(own) ? { code: null, stdout: '', stderr: 'ENOENT' } : run(program, ...rest)
  s.state.locked = { path: DATA, times: 1000 }
  await assert.rejects(s.run({ expectedHookId: HOOK }), /Still there: data and settings/)
  s.sys.files.delete(own)
  s.state.locked = null
  await s.run()
  s.gone()
})

test('a relay that had no webhook, or one already gone, is not said to have an unknown one later', async () => {
  for (const hookUrl of [null, undefined]) {
    const s = await scene({ hookUrl })
    if (hookUrl === undefined) s.orca.hooks = s.orca.hooks.filter((h) => h.hookId !== HOOK)
    s.state.locked = { path: CONFIG_DIR, times: 1000 }
    await assert.rejects(s.run({ expectedHookId: hookUrl === null ? null : HOOK }), /Still there: settings\./)
    s.sys.files.delete(CONFIG)
    s.state.locked = null
    assert.equal((await s.run()).notice, undefined)
    s.gone()
    await stop?.()
  }
})

test('a stray file in the bots folder is not another relay', async () => {
  const s = await scene()
  s.sys.files.set('/home/u/.config/orca-relay/bots/.DS_Store', 'finder')
  assert.equal((await s.run({ expectedHookId: HOOK })).notice, undefined)
  assert.ok(!s.bound())
  s.gone()
})

// --- Settings: Delete webhook automation ---

type Scene = Awaited<ReturnType<typeof scene>>
const clearHook = (s: Scene) => s.worker.request('relay.deleteWebhook', { botId: BOT.id, hookId: HOOK })
const cleared = (s: Scene) => s.relay.calls.filter((c) => c.method === 'PUT').map((c) => c.body)

test('a settings file of a format not known here may use the webhook, so it stays', async () => {
  for (const shared of ['version = 3\n', `version = 2\n# ${HOOK}\n`, '[[bot]]\nid = "other-bot"\n', '[[connection]]\nchannel = "telegram"\n']) {
    const s = await scene()
    s.sys.files.set('/home/u/.config/orca-relay/bots/shared/relay.toml', shared)
    assert.match((await s.run({ expectedHookId: HOOK })).notice ?? '', /^The relay in the folder shared on this computer may use the same webhook/)
    assert.ok(s.bound())
    assert.equal(s.left(), undefined)
    await stop?.()
  }
})

test('the saved webhook can be cleared when Orca has it no more', async () => {
  const s = await scene()
  s.orca.hooks = s.orca.hooks.filter((h) => h.hookId !== HOOK)
  const v = await clearHook(s)
  assert.ok(!v.deleted && v.notice === undefined)
  assert.deepEqual(cleared(s), [{ clearOrcaHook: HOOK }])
  assert.deepEqual(s.state.steps, [])
})

test('a webhook that is not only this relay’s is cleared here and left in Orca, and the panel says why', async () => {
  const other = '/home/u/.config/orca-relay/bots/other/relay.toml'
  const cases: [(s: Scene) => void, RegExp][] = [
    [(s) => void s.sys.files.set(other, `bot_name = "Ada"\n${toml('other-bot', `https://connector.orca.dev/hooks/${HOOK}/key`)}`), /^The relay of Ada on this computer uses the same webhook/],
    [(s) => void s.sys.files.set(other, `bot_name = "Ada"\n[webhook\nurl = "https://connector.orca.dev/hooks/${HOOK}/key"`), /^The relay in the folder other on this computer may use the same webhook/],
    [(s) => void (s.orca.hooks[0].botId = 'other-bot'), /^The webhook belongs to the bot Ada,/],
    [(s) => void (s.orca.hooks[0].deletesAutomation = false), /not only for this webhook/]
  ]
  for (const [change, why] of cases) {
    const s = await scene({ others: { 'other-bot': { instance: 'ada', configFile: '/home/u/.config/orca-relay/bots/ada/relay.toml', port: 7795, mode: 'orca', stopped: true, botName: 'Ada' } } })
    change(s)
    const v = await clearHook(s)
    assert.ok(!v.deleted)
    assert.match(v.notice ?? '', why)
    assert.ok(s.bound() && !s.state.steps.includes('webhook'))
    assert.deepEqual(cleared(s), [{ clearOrcaHook: HOOK }])
    await stop?.()
  }
})

test('a webhook deletion Orca refuses keeps the saved URL; one whose answer got lost counts', async () => {
  const s = await scene()
  s.orca.listFails = true
  await assert.rejects(clearHook(s), /saved URL was kept/)
  s.orca.listFails = false
  s.orca.removeFails = true
  await assert.rejects(clearHook(s), /saved URL was kept/)
  assert.deepEqual(cleared(s), [])
  s.orca.removeFails = false
  s.orca.answerLost = true
  assert.ok((await clearHook(s)).deleted)
  assert.ok(!s.bound())
  assert.deepEqual(cleared(s), [{ clearOrcaHook: HOOK }])
})

// --- Service: How it runs ---

/** A relay run inside Orca, whose child starts unless `fails.child`; the service commands as `fails` says. */
async function switching(mode: 'orca' | 'service') {
  const s = await scene({ mode, running: mode === 'service' })
  const fails = { child: false, install: false, start: false, uninstall: false }
  /** What the record said when the service was registered. */
  let atInstall: Record<string, unknown> | undefined
  s.sys.onStart = (child) => {
    if (fails.child) return
    discover(s.sys, 7790, ADMIN, BOT.id, CONFIG, child.pid)
    const close = child.closeInput
    child.closeInput = () => {
      s.sys.files.delete('/disc/relay-7790.json')
      close()
    }
  }
  const run = s.sys.run
  const no = (why: string) => ({ code: 1, stdout: '', stderr: why })
  s.sys.run = async (program, args, ...rest) => {
    const service = args.includes('service') ? args.at(-1) : undefined
    if (args.includes('install') && args.includes('service')) {
      atInstall = s.left()
      s.state.service = true
      if (fails.install) return no('the task did not start')
      discover(s.sys, 7790, ADMIN, BOT.id, CONFIG, 99)
    }
    if (service === 'start') {
      if (fails.start) return no('the task is disabled')
      discover(s.sys, 7790, ADMIN, BOT.id, CONFIG, 99)
    }
    if (service === 'uninstall' && fails.uninstall) return no('access is denied')
    return run(program, args, ...rest)
  }
  if (mode === 'orca') await s.worker.request('relay.start', { relay: BOT.id })
  const to = (next: 'orca' | 'service') => s.worker.request('relay.setMode', { relay: BOT.id, mode: next })
  const link = async () => {
    const v = await s.worker.request('relay.view')
    return v.focus === 'bot' ? v.link : null
  }
  return { ...s, fails, to, link, atInstall: () => atInstall }
}

for (const then of ['remove', 'clean up', 'switch again'] as const) {
  test(`a switch to a logon service that fails, as going back does, says what is there; then: ${then}`, async () => {
    const s = await switching('orca')
    Object.assign(s.fails, { install: true, uninstall: true, child: true })
    await assert.rejects(s.to('service'), /It is stopped now: Start runs it inside Orca again\. Its logon service may still be registered.*did not start/)
    assert.ok(s.atInstall()?.serviceLeft, 'known before it is registered')
    // The panel hears of it once the record says how things are.
    const heard = s.worker.posts.length
    await new Promise((resolve) => setTimeout(resolve, 350))
    assert.ok(s.worker.posts.slice(heard).some((post) => post.event === 'relay.changed'))
    const now = await s.link()
    assert.ok(now?.mode === 'orca' && !now.running && now.serviceLeft && s.state.service)
    Object.assign(s.fails, { install: false, uninstall: false, child: false })
    if (then === 'clean up') {
      await s.to('orca')
      assert.ok(!s.state.service && !(await s.link())?.serviceLeft)
    }
    if (then === 'switch again') {
      await s.to('service')
      const at = await s.link()
      assert.ok(at?.mode === 'service' && at.running && !at.serviceLeft && s.state.service)
    }
    await s.run()
    s.gone()
  })
}

test('a relay the left service still runs is shown as run at logon', async () => {
  const s = await switching('orca')
  Object.assign(s.fails, { uninstall: true })
  // It answers late, after the switch gave up, and it does not stop.
  s.sys.portFree = async () => !s.sys.files.has('/disc/relay-7790.json')
  const run = s.sys.run
  s.sys.run = async (program, args, ...rest) => {
    if (args.includes('install') && args.includes('service')) {
      await run(program, args, ...rest)
      return { code: 1, stdout: '', stderr: 'no answer in time' }
    }
    return args.at(-1) === 'stop' ? { code: 1, stdout: '', stderr: 'no' } : run(program, args, ...rest)
  }
  s.sys.http.set('http://127.0.0.1:7790/v1/shutdown', async () => new Response('{}', { status: 500 }))
  await assert.rejects(s.to('service'), /It runs at logon now.*no answer in time/)
  const now = await s.link()
  assert.ok(now?.mode === 'service' && now.running && !now.serviceLeft)
})

test('a relay that runs on after its logon service was removed is not shown as set up at logon, and can be', async () => {
  for (const then of ['set up again', 'start', 'inside Orca'] as const) {
    const s = await switching('orca')
    // The service answers too late; its registration goes, but its process does not stop.
    let stuck = true
    s.sys.portFree = async () => !s.sys.files.has('/disc/relay-7790.json')
    const run = s.sys.run
    s.sys.run = async (program, args, ...rest) => {
      if (stuck && args.includes('install') && args.includes('service')) {
        await run(program, args, ...rest)
        return { code: 1, stdout: '', stderr: 'no answer in time' }
      }
      if (args.at(-1) === 'start' && !s.state.service) return { code: 1, stdout: '', stderr: 'no such task' }
      return stuck && args.at(-1) === 'stop' ? { code: 1, stdout: '', stderr: 'no' } : run(program, args, ...rest)
    }
    const shutdown = s.sys.http.get('http://127.0.0.1:7790/v1/shutdown')!
    s.sys.http.set('http://127.0.0.1:7790/v1/shutdown', async (...a) => stuck ? new Response('{}', { status: 500 }) : shutdown(...a))
    await assert.rejects(s.to('service'), /still runs, but it is not set up to start at logon/)
    assert.ok(!s.state.service)
    const now = await s.link()
    assert.ok(now?.running && now.serviceMissing && s.left().needsServiceInstall)
    stuck = false
    if (then === 'start') {
      // The computer restarted: nothing runs it.
      s.sys.files.delete('/disc/relay-7790.json')
      await s.worker.request('relay.start', { relay: BOT.id })
    } else {
      await s.to(then === 'inside Orca' ? 'orca' : 'service')
    }
    const at = await s.link()
    assert.ok(at?.running && !at.serviceMissing)
    assert.equal(at.mode, then === 'inside Orca' ? 'orca' : 'service')
    assert.equal(s.state.service, then !== 'inside Orca')
    await stop?.()
  }
})

test('a switch into Orca that fails, as going back does, says it is stopped and Start works again', async () => {
  const s = await switching('service')
  Object.assign(s.fails, { child: true, start: true })
  await assert.rejects(s.to('orca'), /It is stopped now: Start runs it at logon again/)
  const now = await s.link()
  assert.ok(now?.mode === 'service' && !now.running && now.stopped)
  Object.assign(s.fails, { child: false, start: false })
  await s.worker.request('relay.start', { relay: BOT.id })
  assert.ok((await s.link())?.running)
})

test('a logon service an earlier version left behind without a record goes with the relay', async () => {
  const s = await scene({ mode: 'orca' })
  s.state.service = true
  await s.run({ expectedHookId: HOOK })
  s.gone()
})

// --- Service: Install orca-relay with a relay set up ---

const RELEASE = '/home/u/.local/share/orca-relay/bin/releases/0.3.0'

/** The release on GitHub, and another bot's relay that runs meanwhile. */
function release(s: Scene) {
  const name = 'orca-relay-0.3.0-x86_64-unknown-linux-gnu.tar.gz'
  const digest = 'ab'.repeat(32)
  s.sys.http.set('https://api.github.com/', async () => new Response(JSON.stringify({ assets: [{
    name, digest: `sha256:${digest}`, browser_download_url: `https://github.com/jonasbpa/orca-messenger-relay/releases/download/v0.3.0/${name}`
  }] })))
  discover(s.sys, 7999, ADMIN, 'other-bot', '/home/u/.config/orca-relay/bots/other/relay.toml', 77)
  return () => s.worker.request('relay.install', { relay: BOT.id })
}

test('a relay whose program is missing gets it back with Install, and works or can be removed', async () => {
  for (const then of ['start', 'remove'] as const) {
    const s = await scene({ running: false })
    s.sys.files.delete(SHARED)
    const install = release(s)
    const before = await s.worker.request('relay.view')
    assert.ok(before.focus === 'bot' && before.link?.programMissing)
    await assert.rejects(s.run(), /Press Install orca-relay/)
    const v = await install()
    assert.ok(v.focus === 'bot' && v.setup.binary === `${RELEASE}/orca-relay` && !v.link?.programMissing)
    assert.ok(s.sys.files.has('/disc/relay-7999.json') && !s.state.steps.includes('stop'), 'the running relay stays')
    if (then === 'start') {
      const run = s.sys.run
      s.sys.run = async (program, args, ...rest) => {
        if (args.at(-1) === 'start') discover(s.sys, 7790, ADMIN, BOT.id, CONFIG)
        return run(program, args, ...rest)
      }
      const started = await s.worker.request('relay.start', { relay: BOT.id })
      assert.ok(started.focus === 'bot' && started.link?.running)
    } else {
      s.sys.files.delete('/disc/relay-7999.json')
      await s.run()
      s.gone()
    }
    await stop?.()
  }
})

test('a relay pinned to a program that is gone runs the installed one from then on', async () => {
  const s = await scene({ running: false, record: { binary: `${DATA}/programs/0.3.0-x/orca-relay`, binaryVersion: '0.3.0', binarySha256: 'cd'.repeat(32) } })
  const before = await s.worker.request('relay.view')
  assert.ok(before.focus === 'bot' && before.link?.programMissing && before.setup.binary === null)
  await assert.rejects(s.worker.request('relay.start', { relay: BOT.id }), /press Install orca-relay/)
  const v = await release(s)()
  assert.ok(v.focus === 'bot' && v.setup.binary === SHARED)
  assert.ok(!('binary' in s.left()) && !('binarySha256' in s.left()))
  assert.equal(s.sys.files.get(SHARED), 'program', 'nothing was downloaded over it')
})

test('Install never replaces a program that is there', async () => {
  const s = await scene({ running: false })
  const install = release(s)
  await assert.rejects(install(), /Use Update relay/)
  // Half of a release is left, and the other half may be running.
  s.sys.files.delete(SHARED)
  s.sys.files.set(`${RELEASE}/whatsmeow-connector`, 'running')
  await install()
  assert.equal(s.sys.files.get(`${RELEASE}/whatsmeow-connector`), 'running')
  assert.ok(s.sys.files.has(`${RELEASE}/orca-relay`))
})

test('a logon service of a program that was missing is registered again with the installed one', async () => {
  const ada = { instance: 'ada', configFile: '/home/u/.config/orca-relay/bots/ada/relay.toml', port: 7795, mode: 'service', stopped: false, botName: 'Ada' }
  const own = `${DATA}/programs/0.2.0-x/orca-relay`
  for (const old of [SHARED, own]) {
    const s = await scene({ running: false, record: old === own ? { binary: own, binaryVersion: '0.2.0' } : {}, others: { 'bot-2': ada } })
    s.sys.files.delete(SHARED)
    // The service runs the program it was registered with, and is loaded until it is removed.
    let registered: string | null = old
    const run = s.sys.run
    s.sys.run = async (program, args, ...rest) => {
      const no = (stderr: string) => ({ code: 1, stdout: '', stderr })
      if (args.includes('service')) {
        if (args.at(-1) === 'uninstall') registered = null
        if (args.at(-1) === 'install') {
          if (registered) return no('service already loaded')
          registered = program
        }
        if (args.at(-1) === 'start') {
          if (!registered || !s.sys.files.has(registered)) return no('the program was not found')
          discover(s.sys, 7790, ADMIN, BOT.id, CONFIG)
        }
      }
      return run(program, args, ...rest)
    }
    await release(s)()
    const v = await s.worker.request('relay.start', { relay: BOT.id })
    assert.ok(v.focus === 'bot' && v.link?.running && !v.link.serviceMissing)
    assert.equal(registered, `${RELEASE}/orca-relay`)
    assert.ok(!s.left().needsServiceInstall)
    // Another relay that ran the same missing program needs it too, on its own next Start.
    assert.ok(s.records()['bot-2'].needsServiceInstall)
    await stop?.()
  }
})

/** The panel's own state over this worker, with Orca's checks between the two. */
async function panelOf(s: Awaited<ReturnType<typeof scene>>): Promise<Store> {
  const request = s.worker.whole.request.bind(s.worker.whole) as (name: string, input?: unknown) => Promise<unknown>
  const panel = new Store({ request: (name, input) => request(name, input) })
  await panel.refresh()
  return panel
}

test('the panel removes a relay through Orca’s checks: running or stopped, with or without channels, whatever its webhook', async () => {
  const elsewhere = 'https://hooks.example.invalid/x'
  for (const mode of ['orca', 'service'] as const) {
    for (const running of [true, false]) {
      for (const channels of [true, false]) {
        for (const hookUrl of [undefined, elsewhere, null]) {
          for (const keep of [false, true]) {
            const s = await scene({ mode, running, ...(hookUrl === undefined ? {} : { hookUrl }) })
            if (!channels) s.relay.info.connectors = []
            const panel = await panelOf(s)
            panel.askRemove(panel.relay!)
            panel.set({ keepWebhook: keep })
            const what = JSON.stringify({ mode, running, channels, hookUrl, keep })
            assert.ok(await panel.removeRelay(), `${what}: ${panel.state.removeError}`)
            s.gone()
            assert.equal(s.bound(), keep || hookUrl !== undefined, what)
            await stop?.()
          }
        }
      }
    }
  }
})

test('with Orca’s webhook service out of reach the panel says so, changes nothing, and Keep webhook goes on', async () => {
  const s = await scene()
  s.orca.offline = true
  const before = JSON.stringify([s.left(), [...s.sys.files]])
  const panel = await panelOf(s)
  panel.askRemove(panel.relay!)
  assert.ok(!(await panel.removeRelay()))
  assert.match(panel.state.removeError ?? '', /Orca cannot reach its webhook service right now\. .*select Keep webhook/)
  assert.ok(!/webhooks_unavailable/.test(panel.state.removeError ?? ''))
  assert.equal(JSON.stringify([s.left(), [...s.sys.files]]), before)
  assert.deepEqual(s.state.steps, [])
  panel.set({ keepWebhook: true })
  assert.ok(await panel.removeRelay(), panel.state.removeError ?? '')
  s.gone()
  assert.ok(s.bound())
})
