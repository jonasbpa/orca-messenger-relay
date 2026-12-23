// Runs src/worker.ts's activate(orca) over a mock Orca host, a fake machine and a fake relay.
import { afterEach, assert, hostError, mockHost, test } from 'orca/testing'
import { ADMIN, BOT_TOKEN, fakeRelay, relayInfo, telegram } from './fake-relay'
import { discover, fakeSys, type FakeSys } from './fake-sys'
import { forSelected } from './selected-view'
import { mountStrict } from './strict-host'
import { relayOf, SHARED, seenOf } from './shown'
import * as main from './worker'
import { installBinary, instanceName, removePrograms } from './local'

const BOT_HOME = '/home/u/.orca/bots/nova'
const BOT = { id: 'bot-1', name: 'Nova' }
const INSTANCE = instanceName(BOT)
const managedState = (instance: string) => `/home/u/.local/share/orca-relay/bots/${instance}`
const managedConfig = (instance: string, port: number, botId = BOT.id) => JSON.stringify({
  orcaBotId: botId, stateDir: managedState(instance), api: { listen: `127.0.0.1:${port}` }
})

/** A host whose focused workspace is a bot's home folder (or a project). */
function host(focus: 'bot' | 'project' | 'none', extra: Parameters<typeof mockHost>[0] = {}) {
  return mockHost({
    ...extra,
    results: {
      'workspace.readContext':
        focus === 'none'
          ? null
          : { workspaceId: focus === 'bot' ? 'folder:bot' : 'wt:1', branch: '', displayName: 'x', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'folder:bot', kind: 'folder', name: 'nova', path: BOT_HOME, branch: null, hostId: 'local' },
          { id: 'wt:1', kind: 'worktree', name: 'app', path: '/src/app', branch: 'main', hostId: 'local' }
        ],
        truncated: false
      },
      'statusBar.update': { ok: true },
      ...extra.results
    }
  })
}

function setUp(info = relayInfo([telegram()])) {
  const relay = fakeRelay(info)
  const sys = fakeSys(relay.fetch)
  sys.files.set(`${BOT_HOME}/bot.json`, JSON.stringify(BOT))
  main.deps.sys = sys
  main.deps.version = '0.3.0'
  main.deps.restartWait = { firstDelayMs: 0, stepMs: 1, totalMs: 200 }
  main.deps.localWaitMs = 1000
  main.deps.statusEveryMs = 0
  return { relay, sys }
}

/** The relay a started child would be: it writes its discovery file. */
function startsRelays(sys: FakeSys, botId: string) {
  sys.onStart = (child) => {
    const config = child.args[child.args.indexOf('--config') + 1]
    const settings = JSON.parse(sys.files.get(config) ?? '{}')
    const port = Number(settings.api?.listen?.split(':').at(-1) ?? 7781)
    discover(sys, port, ADMIN, botId, config, child.pid)
    // Closing its input stops it, and its discovery file goes away.
    const close = child.closeInput
    child.closeInput = () => {
      sys.files.delete(`/disc/relay-${port}.json`)
      close()
    }
  }
}

let stop: (() => Promise<void>) | undefined
afterEach(async () => {
  await stop?.()
  stop = undefined
})

async function mount(h: ReturnType<typeof host>) {
  const worker = forSelected(await mountStrict(main, { host: h }))
  stop = () => worker.deactivate()
  return worker
}

test('outside a bot there is nothing to show; an unknown focus is not a bot', async () => {
  setUp()
  for (const focus of ['project', 'none'] as const) {
    const worker = forSelected(await mountStrict(main, { host: host(focus) }))
    assert.deepEqual(await worker.request('relay.view'), { focus: 'none' })
    await worker.deactivate()
  }
  const worker = await mount(host('bot', { results: { 'workspace.list': () => Promise.reject(hostError('unavailable')) } }))
  assert.equal((await worker.request('relay.view')).focus, 'unknown')
})

test('a relay on this machine that serves the bot is found by itself, no token typed', async () => {
  const { relay, sys } = setUp()
  discover(sys, 7781, ADMIN, BOT.id)
  const worker = await mount(host('bot'))
  const v = await worker.request('relay.view')
  assert.ok(v.focus === 'bot' && v.link)
  assert.deepEqual(v.link, { url: 'http://127.0.0.1:7781', kind: 'local', mode: null, running: true, canUpgrade: false, upgradeNeeded: true })
  assert.equal(v.relay?.connectors[0].id, 'telegram')
  assert.ok(!JSON.stringify(v).includes(ADMIN))
  assert.ok(relay.calls.some((c) => c.path === '/v1/connectors' && c.auth === `Bearer ${ADMIN}`))
  assert.deepEqual(worker.refusals, [])
})

test('a bot without a relay is offered the running ones and a setup', async () => {
  const { relay, sys } = setUp()
  discover(sys, 7790, ADMIN, null)
  discover(sys, 7791, ADMIN, 'another-bot')
  sys.answers.set('which', { code: 1, stdout: '', stderr: '' })
  // A discovery file left by a crash names a relay that does not answer.
  sys.files.set('/disc/relay-7792.json', JSON.stringify({ url: 'http://127.0.0.1:7792', token: ADMIN }))
  sys.http.set('http://127.0.0.1:7792', async () => {
    throw new TypeError('fetch failed')
  })
  relay.onSettings = (edit) => discover(sys, 7790, ADMIN, edit.orcaBotId as string)
  const worker = await mount(host('bot'))
  const v = await worker.request('relay.view')
  assert.ok(v.focus === 'bot' && v.link === null)
  assert.deepEqual(v.setup, {
    binary: null,
    binaryVersion: null,
    version: '0.3.0',
    updateAvailable: false,
    canInstall: true,
    own: { folder: '/home/u/.local/share/orca-relay/bin', path: '/home/u/.local/bin/orca-relay', installed: false },
    candidates: [{ url: 'http://127.0.0.1:7790', botName: 'Demo', version: '0.3.0' }]
  })

  // One click links it: the relay stores the bot's id and name and restarts.
  const after = await worker.request('relay.pair', { botId: BOT.id, url: 'http://127.0.0.1:7790' })
  const put = relay.calls.find((c) => c.method === 'PUT')
  assert.deepEqual(put?.body, { orcaBotId: BOT.id, botName: BOT.name })
  assert.ok(after.focus === 'bot' && after.link?.kind === 'local')
  await assert.rejects(worker.request('relay.pair', { botId: BOT.id, url: 'http://127.0.0.1:7791' }), /another bot/)
})

test('sets a relay up inside Orca, then switches it to a logon service with the same configuration', async () => {
  const { relay, sys } = setUp()
  sys.files.set('/home/u/.local/share/orca-relay/bin/orca-relay', 'binary')
  startsRelays(sys, BOT.id)
  const h = host('bot')
  const worker = await mount(h)
  const v = await worker.request('relay.create', { botId: BOT.id, mode: 'orca' })
  const init = sys.runs.find((r) => r.args[0] === 'init')
  assert.ok(init, 'relay.toml written with init')
  const config = init.args[init.args.indexOf('--path') + 1]
  assert.equal(config, `/home/u/.config/orca-relay/bots/${INSTANCE}/relay.toml`)
  assert.deepEqual(init.args.slice(init.args.indexOf('--orca-bot-id'), init.args.indexOf('--orca-bot-id') + 2), ['--orca-bot-id', BOT.id])
  assert.ok(init.args.includes('127.0.0.1:7781'))
  // The bot sends files only from its own outbox folder (and what it received).
  assert.equal(init.args[init.args.indexOf('--send-dir') + 1], `${BOT_HOME}/outbox`)
  const child = sys.children[0]
  assert.deepEqual(child.args.slice(1, 5), ['--config', config, '--no-env-file', 'run'])
  assert.ok(child.args.includes('--exit-with-stdin'))
  assert.ok(v.focus === 'bot' && v.link?.mode === 'orca' && v.link.running)
  assert.equal((h.data().storage.managed as Record<string, { mode: string }>)[BOT.id].mode, 'orca')

  // Switching stops the child (its input closes) and installs the named service on the same file.
  sys.onStart = undefined
  const runService = sys.run
  sys.run = async (program, args, timeout, env) => {
    const result = await runService(program, args, timeout, env)
    if (args.includes('service') && args.at(-1) === 'start') discover(sys, 7781, ADMIN, BOT.id, config)
    return result
  }
  const after = await worker.request('relay.setMode', { relay: BOT.id, mode: 'service' })
  assert.ok(child.inputClosed)
  const service = sys.runs.filter((r) => r.args.includes('service')).map((r) => r.args.slice(r.args.indexOf('service') + 1))
  // One of that name registered before goes first, whatever program it ran.
  assert.deepEqual(service, [
    ['--instance', INSTANCE, 'uninstall'],
    ['--instance', INSTANCE, 'install'],
    ['--instance', INSTANCE, 'start']
  ])
  assert.ok(sys.runs.filter((r) => r.args.includes('service')).every((r) => r.args.includes(config)))
  assert.ok(after.focus === 'bot' && after.link?.mode === 'service')
  // A relay the panel set up is stopped, not unlinked (that would leave it running for no bot).
  await assert.rejects(worker.request('relay.unlink', { relay: BOT.id }), /stop it instead/)

  // Removing it: the service goes, and the relay's own config and data folders, nothing else.
  sys.files.set(`${managedState(INSTANCE)}/relay.db`, 'db')
  sys.files.set('/home/u/.local/share/orca-relay/bots/other-bot2/relay.db', 'another bot')
  sys.http.set('http://127.0.0.1:7781/v1/shutdown', async () => {
    sys.files.delete('/disc/relay-7781.json')
    return new Response('{"ok":true}', { status: 200 })
  })
  const hookId = 'wh_A1b2C3d4E5f6G7h8'
  relay.info.webhook.orcaHookId = hookId
  discover(sys, 7781, ADMIN, BOT.id, config)
  sys.env.ORCA_CLI_COMMAND = '/opt/orca/bin/orca'
  sys.files.set('/opt/orca/bin/orca', '')
  sys.answers.set('webhooks', {
    code: 0,
    stdout: JSON.stringify({ ok: true, result: { hooks: [
      { hookId, botId: BOT.id, automationId: 'bound-automation', deletesAutomation: true }
    ] } }),
    stderr: ''
  })
  const remove = (expectedHookId: string) => worker.request('relay.removeRelay', { relay: BOT.id, expectedHookId })
  await assert.rejects(remove('wh_stale'), /webhook changed/)
  sys.answers.set('automations', { code: 1, stdout: '{"ok":false}', stderr: '' })
  await assert.rejects(remove(hookId), /delete the webhook automation/)
  assert.ok(sys.files.has(config))
  sys.answers.set('automations', { code: 0, stdout: '{"ok":true,"result":{"removed":true}}', stderr: '' })
  sys.answers.set('bot', { code: 0, stdout: JSON.stringify({ ok: true, result: { own: [
    { name: 'orca-relay', detail: `/home/u/.local/share/orca-relay/bin/orca-relay mcp --bot ${BOT.id}` }
  ] } }), stderr: '' })
  await assert.rejects(worker.request('relay.removeProgram', {}), /Remove or stop the relays/)
  const removed = await remove(hookId)
  assert.ok(sys.runs.some((r) => r.args.slice(0, 4).join(' ') === 'bot tools rm orca-relay'))
  assert.deepEqual(sys.runs.filter((r) => r.args[0] === 'automations').at(-1)?.args.slice(0, 4),
    ['automations', 'remove', '--id', 'bound-automation'])
  const last = sys.runs.filter((r) => r.args.includes('service')).map((r) => r.args.slice(r.args.indexOf('service') + 1))
  assert.deepEqual(last.slice(-2), [
    ['--instance', INSTANCE, 'stop'],
    ['--instance', INSTANCE, 'uninstall']
  ])
  assert.ok(!sys.files.has(config))
  assert.ok(!sys.files.has(`${managedState(INSTANCE)}/relay.db`))
  assert.ok(sys.files.has('/home/u/.local/share/orca-relay/bots/other-bot2/relay.db'))
  assert.equal((h.data().storage.managed as Record<string, unknown>)[BOT.id], undefined)
  assert.ok(removed.focus === 'bot' && removed.link === null)
  // With no relay left the downloaded program can go too, and only then.
  const bare = await worker.request('relay.removeProgram', {})
  assert.ok(bare.focus === 'bot' && !bare.setup.own.installed && !sys.files.has('/home/u/.local/share/orca-relay/bin/orca-relay'))
  // Nothing left to remove for this bot.
  await assert.rejects(worker.request('relay.removeRelay', { relay: BOT.id }), /set up can be removed/)
})

test('a relay run inside Orca stops with the worker, and one left by an earlier worker is stopped first', async () => {
  const { relay, sys } = setUp()
  sys.files.set('/home/u/.local/share/orca-relay/bin/orca-relay', 'binary')
  const config = '/home/u/.config/orca-relay/bots/nova-bot1/relay.toml'
  sys.files.set(config, managedConfig('nova-bot1', 7781))
  const paired = `${managedState('nova-bot1')}/connectors/whatsapp/whatsapp.db`
  sys.files.set(paired, 'paired fixture')
  // An orphan from an earlier worker still runs with the same configuration.
  discover(sys, 7781, ADMIN, BOT.id, config)
  relay.calls.length = 0
  sys.http.set('http://127.0.0.1:7781/v1/shutdown', async (url, init) => {
    sys.files.delete('/disc/relay-7781.json')
    return relay.fetch(url, init)
  })
  startsRelays(sys, BOT.id)
  const h = host('bot', { storage: { managed: { [BOT.id]: { instance: 'nova-bot1', configFile: config, port: 7781, mode: 'orca' } } } })
  const worker = forSelected(await mountStrict(main, { host: h }))
  // The worker starts it by itself.
  for (let i = 0; i < 20 && sys.children.length === 0; i++) await new Promise((r) => setTimeout(r, 10))
  assert.equal(sys.children.length, 1)
  assert.ok(relay.calls.some((c) => c.path === '/v1/shutdown'), 'the orphan was asked to stop')
  await worker.deactivate()
  assert.ok(sys.children[0].inputClosed)
  assert.equal(sys.files.get(paired), 'paired fixture')
  assert.equal(sys.files.get(config), managedConfig('nova-bot1', 7781))
})

test('a relay set up again keeps the port of its relay.toml', async () => {
  const { sys } = setUp()
  sys.files.set('/home/u/.local/share/orca-relay/bin/orca-relay', 'binary')
  sys.files.set('/home/u/.config/orca-relay/bots/nova-bot1/relay.toml', managedConfig('nova-bot1', 7799))
  startsRelays(sys, BOT.id)
  const h = host('bot')
  const worker = await mount(h)
  await worker.request('relay.create', { botId: BOT.id, mode: 'orca' })
  assert.ok(!sys.runs.some((r) => r.args[0] === 'init'), 'the existing file is kept')
  assert.equal((h.data().storage.managed as Record<string, { port: number }>)[BOT.id].port, 7799)
})

test('a legacy path collision never adopts or removes the other bot’s state', async () => {
  const { sys } = setUp()
  const config = '/home/u/.config/orca-relay/bots/nova-bot1/relay.toml'
  const state = `${managedState('nova-bot1')}/relay.db`
  sys.files.set('/home/u/.local/share/orca-relay/bin/orca-relay', 'binary')
  sys.files.set(config, managedConfig('nova-bot1', 7799, 'different-bot'))
  sys.files.set(state, 'other relay data')
  const h = host('bot', { storage: { managed: { [BOT.id]: { instance: 'nova-bot1', configFile: config, port: 7799, mode: 'orca', stopped: true } } } })
  const worker = await mount(h)
  await assert.rejects(worker.request('relay.start', { relay: BOT.id }), /belongs to the selected bot/)
  await assert.rejects(worker.request('relay.removeRelay', { relay: BOT.id, keepWebhook: true }), /belongs to the selected bot/)
  assert.equal(sys.files.get(state), 'other relay data')
  assert.equal(sys.children.length, 0)
  assert.ok(instanceName({ ...BOT, id: 'bot-1-a' }) !== instanceName({ ...BOT, id: 'bot-1-b' }))
  assert.equal(instanceName(BOT), instanceName({ ...BOT, name: 'Renamed bot' }))
})

test('two relays set up at the same time get their own ports and both records are kept', async () => {
  const { sys } = setUp()
  sys.files.set('/home/u/.local/share/orca-relay/bin/orca-relay', 'binary')
  const second = { id: 'bot-2', name: 'Orion' }
  sys.files.set('/home/u/.orca/bots/orion/bot.json', JSON.stringify(second))
  let focused = 'folder:bot'
  const h = host('bot', {
    results: {
      'workspace.readContext': () => ({ workspaceId: focused, branch: '', displayName: 'x', terminals: [] }),
      'workspace.list': {
        workspaces: [
          { id: 'folder:bot', kind: 'folder', name: 'nova', path: BOT_HOME, branch: null, hostId: 'local' },
          { id: 'folder:two', kind: 'folder', name: 'orion', path: '/home/u/.orca/bots/orion', branch: null, hostId: 'local' }
        ],
        truncated: false
      }
    }
  })
  sys.onStart = (child) => {
    const config = child.args[child.args.indexOf('--config') + 1]
    const settings = JSON.parse(sys.files.get(config) ?? '{}')
    discover(sys, Number(settings.api.listen.split(':').at(-1)), ADMIN, settings.orcaBotId, config, child.pid)
  }
  // The first setup is held while it writes its relay.toml; the owner moves on to another bot.
  const run = sys.run
  let release = () => undefined as void
  const held = new Promise<void>((resolve) => { release = resolve })
  let writing = () => undefined as void
  const started = new Promise<void>((resolve) => { writing = resolve })
  let first = true
  sys.run = async (program, args, timeout, env) => {
    if (args[0] === 'init' && first) {
      first = false
      writing()
      await held
    }
    return run(program, args, timeout, env)
  }
  const worker = await mount(h)
  const one = worker.request('relay.create', { botId: BOT.id, mode: 'orca' })
  await started
  focused = 'folder:two'
  const two = worker.request('relay.create', { botId: second.id, mode: 'orca' })
  release()
  await Promise.all([one, two])
  const managed = h.data().storage.managed as Record<string, { port: number; stopped: boolean }>
  assert.deepEqual([managed[BOT.id].port, managed[second.id].port], [7781, 7782])
  assert.ok(!managed[BOT.id].stopped && !managed[second.id].stopped)
})

test('an existing logon service keeps its name, files and port, and is never registered again', async () => {
  const { sys } = setUp()
  sys.files.set('/home/u/.local/share/orca-relay/bin/orca-relay', 'binary')
  const config = '/home/u/.config/orca-relay/bots/nova-bot1/relay.toml'
  const paired = `${managedState('nova-bot1')}/connectors/whatsapp/whatsapp.db`
  sys.files.set(config, managedConfig('nova-bot1', 7781))
  sys.files.set(paired, 'paired fixture')
  discover(sys, 7781, ADMIN, BOT.id, config)
  // The record an earlier panel wrote.
  const h = host('bot', { storage: { managed: { [BOT.id]: { instance: 'nova-bot1', configFile: config, port: 7781, mode: 'service' } } } })
  const worker = await mount(h)
  const v = await worker.request('relay.view')
  assert.ok(v.focus === 'bot' && v.link?.mode === 'service' && v.link.running)
  await worker.request('relay.stop', { relay: BOT.id })
  await worker.request('relay.start', { relay: BOT.id })
  const service = sys.runs.filter((r) => r.args.includes('service')).map((r) => r.args.slice(r.args.indexOf('service') + 1))
  assert.deepEqual(service, [['--instance', 'nova-bot1', 'stop'], ['--instance', 'nova-bot1', 'start']])
  assert.ok(!sys.runs.some((r) => r.args[0] === 'init'))
  assert.equal(sys.files.get(config), managedConfig('nova-bot1', 7781))
  assert.equal(sys.files.get(paired), 'paired fixture')
  assert.equal((h.data().storage.managed as Record<string, { instance: string }>)[BOT.id].instance, 'nova-bot1')
})

test('a failed switch to a logon service brings the relay back inside Orca', async () => {
  const { sys } = setUp()
  sys.files.set('/home/u/.local/share/orca-relay/bin/orca-relay', 'binary')
  startsRelays(sys, BOT.id)
  const h = host('bot')
  const worker = await mount(h)
  await worker.request('relay.create', { botId: BOT.id, mode: 'orca' })
  sys.answers.set('service install', { code: 1, stdout: '', stderr: 'no user manager' })
  await assert.rejects(worker.request('relay.setMode', { relay: BOT.id, mode: 'service' }), /no user manager/)
  const record = (h.data().storage.managed as Record<string, { mode: string; stopped: boolean }>)[BOT.id]
  assert.ok(record.mode === 'orca' && !record.stopped)
  assert.equal(sys.children.length, 2)
  assert.ok(!sys.children[1].inputClosed)
})

test('a stale discovery file cannot authenticate a replacement listener', async () => {
  const { sys, relay } = setUp()
  discover(sys, 7781, ADMIN, BOT.id)
  sys.ownsListener = async () => false
  const worker = await mount(host('bot'))
  const view = await worker.request('relay.view')
  assert.ok(view.focus === 'bot' && view.link === null)
  assert.ok(relay.calls.every((call) => call.auth === null))
})

test('rotating a remote link at the same URL cancels the old event subscription', async () => {
  const { relay, sys } = setUp()
  const streams: { auth: string | null; signal: AbortSignal | null | undefined }[] = []
  const url = 'https://relay.example'
  sys.http.set(url, async (address, init) => {
    if (address.endsWith('/v1/events')) {
      const auth = new Headers(init?.headers).get('authorization')
      assert.equal(init?.redirect, 'error')
      streams.push({ auth, signal: init?.signal })
      return new Response(new ReadableStream({ start(controller) {
        init?.signal?.addEventListener('abort', () => controller.close(), { once: true })
      } }))
    }
    return relay.fetch(address, { ...init, headers: { authorization: `Bearer ${ADMIN}` } })
  })
  const h = host('bot', { storage: { links: { [BOT.id]: { url } } }, secrets: { [`admin-token:${BOT.id}`]: ADMIN } })
  const worker = await mount(h)
  await worker.request('relay.view')
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(streams.length, 1)
  const replacement = 'c'.repeat(64)
  await worker.request('relay.linkRemote', { botId: BOT.id, url, token: replacement })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(streams.length, 2)
  assert.equal(streams[0].auth, `Bearer ${ADMIN}`)
  assert.ok(streams[0].signal?.aborted)
  assert.equal(streams[1].auth, `Bearer ${replacement}`)
  assert.equal(h.data().secrets[`admin-token:${BOT.id}`], undefined)
  await worker.request('relay.unlink', { relay: BOT.id })
  assert.ok(streams[1].signal?.aborted)
})

test('uses the first orca-relay new enough, never replacing one installed by hand', async () => {
  const { sys } = setUp()
  // An old relay installed by hand is first on PATH; a current one comes later.
  sys.answers.set('which', { code: 0, stdout: '/usr/local/bin/orca-relay\n/opt/relay/orca-relay\n', stderr: '' })
  const run = sys.run
  sys.run = async (program, args, t) =>
    args[0] === 'paths' && program === '/usr/local/bin/orca-relay'
      ? { code: 2, stdout: '', stderr: 'unrecognized subcommand' }
      : run(program, args, t)
  const worker = await mount(host('bot'))
  const v = await worker.request('relay.view')
  assert.ok(v.focus === 'bot' && v.setup.binary === '/opt/relay/orca-relay' && v.setup.binaryVersion === '0.3.0')
})

test('an orca-relay too old for the panel is offered an update, never driven', async () => {
  const { sys } = setUp()
  sys.files.set('/home/u/.local/share/orca-relay/bin/orca-relay', 'binary')
  sys.answers.set('paths', { code: 2, stdout: '', stderr: "error: unrecognized subcommand 'paths'" })
  const worker = await mount(host('bot'))
  const v = await worker.request('relay.view')
  assert.ok(v.focus === 'bot' && v.setup.binary && v.setup.binaryVersion === null)
  await assert.rejects(worker.request('relay.create', { botId: BOT.id, mode: 'orca' }), /too old/)
  assert.ok(!sys.runs.some((r) => r.args[0] === 'init'))
})

test('installs orca-relay only when the download matches its SHA-256', async () => {
  const { sys } = setUp()
  sys.answers.set('which', { code: 1, stdout: '', stderr: '' })
  const asset = {
    name: 'orca-relay-0.3.0-x86_64-unknown-linux-gnu.tar.gz',
    browser_download_url: 'https://github.com/jonasbpa/orca-messenger-relay/releases/download/v0.3.0/orca-relay-0.3.0-x86_64-unknown-linux-gnu.tar.gz',
    digest: `sha256:${'cd'.repeat(32)}`
  }
  sys.http.set('https://api.github.com/', async () => new Response(JSON.stringify({ assets: [asset] })))
  const worker = await mount(host('bot'))
  await assert.rejects(worker.request('relay.install', { relay: BOT.id }), /does not match its SHA-256/)
  assert.ok(!sys.runs.some((r) => r.program === 'tar'))
  assert.ok(!sys.files.has('/home/u/.local/share/orca-relay/bin/orca-relay'))

  sys.downloaded.sha256 = 'cd'.repeat(32)
  const v = await worker.request('relay.install', { relay: BOT.id })
  assert.ok(sys.runs.some((r) => r.program === 'tar'))
  const dir = '/home/u/.local/share/orca-relay/bin/releases/0.3.0'
  assert.ok(sys.files.has(`${dir}/orca-relay`) && sys.files.has(`${dir}/whatsmeow-connector`))
  assert.ok(v.focus === 'bot' && v.setup.binary === `${dir}/orca-relay`)
  const link = () => sys.runs.filter((r) => r.program === 'ln').at(-1)?.args
  assert.deepEqual(link(), ['-sfn', `${dir}/orca-relay`, '/home/u/.local/bin/orca-relay'])
})

test('a newer install takes the place of an older one on PATH, never of a program that is not ours', async () => {
  const { sys } = setUp()
  const linked = '/home/u/.local/bin/orca-relay'
  const program = '/home/u/.local/share/orca-relay/bin/releases/0.3.0/orca-relay'
  sys.files.set(program, 'binary')
  sys.files.set(program.replace(/orca-relay$/, 'whatsmeow-connector'), 'connector')
  sys.files.set(linked, 'link')
  const asset = {
    name: 'orca-relay-0.3.0-x86_64-unknown-linux-gnu.tar.gz',
    browser_download_url: 'https://github.com/jonasbpa/orca-messenger-relay/releases/download/v0.3.0/orca-relay-0.3.0-x86_64-unknown-linux-gnu.tar.gz',
    digest: `sha256:${'cd'.repeat(32)}`
  }
  sys.http.set('https://api.github.com/', async () => new Response(JSON.stringify({ assets: [asset] })))
  const targets: Record<string, string> = { [linked]: '/opt/relay/orca-relay' }
  sys.realPath = async (p) => targets[p] ?? p
  const links = () => sys.runs.filter((r) => r.program === 'ln').length
  await installBinary(sys, '0.3.0')
  assert.equal(links(), 0)
  targets[linked] = '/home/u/.local/share/orca-relay/bin/orca-relay'
  await installBinary(sys, '0.3.0')
  assert.equal(links(), 1)

  // Removing takes the link only while it is ours.
  targets[linked] = '/opt/relay/orca-relay'
  await removePrograms(sys)
  assert.ok(sys.files.has(linked) && !sys.files.has(program))
  targets[linked] = program
  await removePrograms(sys)
  assert.ok(!sys.files.has(linked))
})

test('a release that is missing, still uploading or unable to run here says so and installs nothing', async () => {
  const { sys } = setUp()
  const api = (body: unknown, status = 200) => sys.http.set('https://api.github.com/', async () => new Response(JSON.stringify(body), { status }))
  api({}, 404)
  await assert.rejects(installBinary(sys, '0.3.0'), /not published yet/)
  api({ assets: [] })
  await assert.rejects(installBinary(sys, '0.3.0'), /no checked download.*try again later/)
  const name = 'orca-relay-0.3.0-x86_64-unknown-linux-gnu.tar.gz'
  api({ assets: [{ name, digest: `sha256:${'ab'.repeat(32)}`, browser_download_url: `https://github.com/jonasbpa/orca-messenger-relay/releases/download/v0.3.0/${name}` }] })
  sys.answers.set('paths', { code: 1, stdout: '', stderr: 'GLIBC_2.35 not found' })
  await assert.rejects(installBinary(sys, '0.3.0'), /does not start on this computer.*glibc 2\.35/)
  assert.deepEqual(await sys.list('/home/u/.local/share/orca-relay/bin'), [])
})

test('upgrades only this supervised relay after verifying the published build and reconnect', async () => {
  const { relay, sys } = setUp()
  const shared = '/home/u/.local/share/orca-relay/bin/orca-relay'
  sys.files.set(shared, 'legacy program')
  const version = '0.3.1'
  const name = `orca-relay-${version}-x86_64-unknown-linux-gnu.tar.gz`
  const latest = {
    tag_name: `v${version}`,
    assets: [{ name, digest: `sha256:${'cd'.repeat(32)}`,
      browser_download_url: `https://github.com/jonasbpa/orca-messenger-relay/releases/download/v${version}/${name}` }]
  }
  let published = false
  sys.http.set('https://api.github.com/', async () => new Response(JSON.stringify(published ? latest : { tag_name: 'v0.2.1' })))
  const fixture = { enabled: null, ready: false, ffmpegFound: false, whisperFound: false, modelFound: false, language: 'auto', cpuThreads: 4 }
  const run = sys.run
  sys.run = async (bin, args, timeout, env) =>
    bin.includes('/programs/') && args[0] === 'paths'
      ? { code: 0, stdout: JSON.stringify({ version, features: { transcriptionSetup: true } }), stderr: '' }
      : run(bin, args, timeout, env)
  const fetch = sys.fetch
  sys.fetch = (url, init) =>
    fetch(url, new Headers(init?.headers).get('authorization')?.startsWith('Bearer b')
      ? { ...init, headers: { authorization: `Bearer ${ADMIN}` } }
      : init)
  startsRelays(sys, BOT.id)
  const firstStart = sys.onStart!
  let compatible = false
  let starts = 0
  sys.onStart = (child) => {
    firstStart(child)
    const config = child.args[child.args.indexOf('--config') + 1]
    if (++starts > 1) discover(sys, 7781, starts.toString(16).padStart(64, 'b'), BOT.id, config, child.pid)
    if (!child.args[0].includes('/programs/')) {
      relay.info.version = '0.2.1'
      delete relay.info.transcription
      return
    }
    relay.info.version = version
    if (compatible) relay.info.transcription = fixture
  }
  const worker = await mount(host('bot'))
  const old = await worker.request('relay.create', { botId: BOT.id, mode: 'orca' })
  assert.ok(old.focus === 'bot' && old.link?.canUpgrade && old.link.upgradeNeeded)
  assert.equal(await worker.request('relay.checkUpgrade', { relay: BOT.id }), null)
  assert.equal(sys.children.length, 1)
  published = true
  assert.deepEqual(await worker.request('relay.checkUpgrade', { relay: BOT.id }), { version, running: '0.2.1' })
  const update = () => worker.request('relay.upgrade', { relay: BOT.id, version, running: '0.2.1' })
  await assert.rejects(update(), /does not match its SHA-256/)
  assert.equal(sys.children[0].inputClosed, false)

  sys.downloaded.sha256 = 'cd'.repeat(32)
  await assert.rejects(update(), /previous relay is running again/)
  assert.equal(sys.children.at(-1)?.args[0], shared)
  compatible = true
  const updated = await update()
  assert.ok(updated.focus === 'bot' && updated.link && updated.relay?.version === version)
  assert.equal(updated.link.upgradeNeeded, false)
  assert.ok(sys.children.at(-1)?.args[0].includes(`/bots/${INSTANCE}/programs/`))
  assert.equal(sys.files.get(shared), 'legacy program')
})

test('runs a reviewed local build only for this bot, keeps it selected, and refuses a changed file', async () => {
  const { relay, sys } = setUp()
  const shared = '/home/u/.local/share/orca-relay/bin/orca-relay'
  const local = '/home/u/builds/orca-relay'
  sys.files.set(shared, 'legacy program')
  sys.files.set(local, 'local build')
  const version = '0.3.1'
  const fixture = { enabled: null, ready: false, ffmpegFound: false, whisperFound: false, modelFound: false, language: 'auto', cpuThreads: 4 }
  const run = sys.run
  sys.run = async (bin, args, timeout, env) =>
    bin.includes('/programs/local-') && args[0] === 'paths'
      ? { code: 0, stdout: JSON.stringify({ version, features: { transcriptionSetup: true } }), stderr: '' }
      : run(bin, args, timeout, env)
  const fetch = sys.fetch
  sys.fetch = (url, init) =>
    fetch(url, new Headers(init?.headers).get('authorization')?.startsWith('Bearer b')
      ? { ...init, headers: { authorization: `Bearer ${ADMIN}` } }
      : init)
  startsRelays(sys, BOT.id)
  const firstStart = sys.onStart!
  let starts = 0
  sys.onStart = (child) => {
    firstStart(child)
    const config = child.args[child.args.indexOf('--config') + 1]
    if (++starts > 1) discover(sys, 7781, starts.toString(16).padStart(64, 'b'), BOT.id, config, child.pid)
    if (child.args[0].includes('/programs/local-')) {
      relay.info.version = version
      relay.info.transcription = fixture
    } else {
      relay.info.version = '0.2.1'
      delete relay.info.transcription
    }
  }
  const h = host('bot')
  const worker = await mount(h)
  await worker.request('relay.create', { botId: BOT.id, mode: 'orca' })
  const panel = { panel: 'relay' }

  await assert.rejects(worker.request('relay.reviewLocalBuild', { relay: BOT.id, path: 'builds/orca-relay' }, panel), /absolute path/)
  await assert.rejects(worker.request('relay.reviewLocalBuild', { relay: BOT.id, path: '/home/u/builds/other' }, panel), /absolute path/)
  await assert.rejects(worker.request('relay.reviewLocalBuild', { relay: BOT.id, path: local }, { panel: 'elsewhere' }),
    /in Messenger Relay/)

  const offer = await worker.request('relay.reviewLocalBuild', { relay: BOT.id, path: local }, panel)
  assert.equal(offer.path, local)
  assert.match(offer.sha256, /^[0-9a-f]{64}$/)
  await assert.rejects(worker.request('relay.useLocalBuild', { relay: BOT.id, reviewId: offer.reviewId, trusted: false }, panel),
    /confirm that you trust it/)
  await assert.rejects(worker.request('relay.useLocalBuild', { relay: BOT.id, reviewId: 'other', trusted: true }, panel),
    /confirm that you trust it/)

  sys.picked = '/home/u/builds/orca-relay'
  assert.deepEqual(await worker.request('relay.pickLocalBuild', { relay: BOT.id }, panel), { path: local, supported: true })
  await assert.rejects(worker.request('relay.pickLocalBuild', { relay: BOT.id }, { panel: 'elsewhere' }), /in Messenger Relay/)

  // A file changed after its review is never copied or run.
  const changed = await worker.request('relay.reviewLocalBuild', { relay: BOT.id, path: local }, panel)
  sys.files.set(local, 'swapped build')
  await assert.rejects(worker.request('relay.useLocalBuild', { relay: BOT.id, reviewId: changed.reviewId, trusted: true }, panel),
    /changed/)
  assert.equal(sys.children.length, 1)
  assert.ok(![...sys.files.keys()].some((k) => k.includes('/programs/local-')))

  const again = await worker.request('relay.reviewLocalBuild', { relay: BOT.id, path: local }, panel)
  const updated = await worker.request('relay.useLocalBuild', { relay: BOT.id, reviewId: again.reviewId, trusted: true }, panel)
  assert.ok(updated.focus === 'bot' && updated.link && updated.relay?.version === version && updated.relay.transcription)
  const running = sys.children.at(-1)!.args[0]
  assert.ok(running.includes(`/bots/${INSTANCE}/programs/local-`))
  assert.equal(sys.files.get(running), 'swapped build')
  assert.equal(sys.files.get(shared), 'legacy program')
  // The selection is kept for later starts, with the digest that was approved.
  const kept = JSON.stringify(h.data())
  assert.ok(kept.includes(running))
  assert.ok(kept.includes(again.sha256))
  // A review is used once.
  await assert.rejects(worker.request('relay.useLocalBuild', { relay: BOT.id, reviewId: again.reviewId, trusted: true }, panel),
    /confirm that you trust it/)
  // The agent prompt never runs an approved build that no longer matches its digest.
  sys.files.set(running, 'tampered build')
  const runs = sys.runs.length
  const inspected = await worker.request('relay.transcriptionHost', { relay: BOT.id })
  assert.equal(inspected.agent?.program, running)
  assert.equal(inspected.agent?.cli, false)
  assert.equal(sys.runs.slice(runs).some((r) => r.program === running), false)
})

test('the transcription host names this bot\'s relay program and whether it can set transcription up', async () => {
  const { relay, sys } = setUp()
  relay.info.transcription = { enabled: null, ready: false, ffmpegFound: false, whisperFound: false, modelFound: false, language: 'auto', cpuThreads: 4 }
  const shared = '/home/u/.local/share/orca-relay/bin/orca-relay'
  sys.files.set(shared, 'program')
  startsRelays(sys, BOT.id)
  const worker = await mount(host('bot'))
  await worker.request('relay.create', { botId: BOT.id, mode: 'orca' })
  const before = await worker.request('relay.transcriptionHost', { relay: BOT.id })
  assert.deepEqual(before.agent && { ...before.agent, configFile: null }, { program: shared, cli: false, platform: 'linux', configFile: null })
  assert.ok(before.agent?.configFile?.endsWith('relay.toml'))
  sys.answers.set('paths', { code: 0, stdout: JSON.stringify({ version: '0.3.0', features: { transcriptionSetup: true, transcriptionCli: true } }), stderr: '' })
  const after = await worker.request('relay.transcriptionHost', { relay: BOT.id })
  assert.equal(after.agent?.cli, true)
  assert.equal(JSON.stringify(after).includes(ADMIN), false)
})

test('paths are checked and picked only for this bot\'s local relay; the dialog answer reaches the panel', async () => {
  const { relay, sys } = setUp()
  relay.info.transcription = { enabled: null, ready: false, ffmpegFound: false, whisperFound: false, modelFound: false, language: 'auto', cpuThreads: 4 }
  discover(sys, 7781, ADMIN, BOT.id)
  const worker = await mount(host('bot'))
  sys.picked = '/opt/whisper/whisper-cli'
  assert.deepEqual(await worker.request('relay.pickTranscriptionPath', { relay: BOT.id, kind: 'whisper' }), { path: '/opt/whisper/whisper-cli', supported: true })
  sys.picked = null
  assert.deepEqual(await worker.request('relay.pickTranscriptionPath', { relay: BOT.id, kind: 'model' }), { path: null, supported: true })
  sys.picked = undefined
  assert.deepEqual(await worker.request('relay.pickTranscriptionPath', { relay: BOT.id, kind: 'ffmpeg' }), { path: null, supported: false })
  await assert.rejects(worker.request('relay.pickTranscriptionPath', { relay: BOT.id, kind: 'shell' as never }), /Unknown path kind/)
  const missing = await worker.request('relay.checkTranscriptionPath', { relay: BOT.id, kind: 'whisper', path: '"/definitely/missing/whisper-cli"' })
  assert.deepEqual(missing, { ok: false, message: 'Configured path /definitely/missing/whisper-cli: not found.' })
  await assert.rejects(worker.request('relay.checkTranscriptionPath', { relay: 'bot-2', kind: 'whisper', path: '/x' }), /./)
})

test('the bot\'s picture: an Orca mascot from Orca\'s own files, an emoji, or nothing for an upload', async () => {
  const { sys } = setUp()
  const assets = `${sys.execPath.replace(/[\\/][^\\/]*$/, '')}/resources/app.asar.unpacked/out/renderer/assets`
  sys.files.set(`${assets}/N1-abc123.svg`, '<svg xmlns="http://www.w3.org/2000/svg"></svg>')
  const nemo = await main.botAvatar('mascot:N1')
  assert.ok(nemo?.kind === 'image' && nemo.src.startsWith('data:image/svg+xml;base64,'))
  assert.equal(await main.botAvatar('mascot:Z9'), null)
  assert.deepEqual(await main.botAvatar('🦊'), { kind: 'emoji', text: '🦊' })
  assert.equal(await main.botAvatar('upload:3'), null)
  assert.equal(await main.botAvatar('not an emoji'), null)
  sys.files.set(`${BOT_HOME}/bot.json`, JSON.stringify({ ...BOT, avatar: '🦊' }))
  const worker = await mount(host('bot'))
  const v = await worker.request('relay.view')
  assert.ok(v.focus === 'bot' && v.bot.avatar?.kind === 'emoji')
})

test('links a relay on another machine; a wrong token or plain http off this machine is refused', async () => {
  const { relay } = setUp()
  // The same bot may also be on that machine, paired with this Orca.
  const row = { id: 'folder:bot', kind: 'folder' as const, name: 'nova', path: BOT_HOME, branch: null }
  const h = host('bot', {
    results: { 'workspace.list': { workspaces: [{ ...row, id: 'folder:there', hostId: 'runtime:other' }, { ...row, hostId: 'local' }], truncated: false } }
  })
  const worker = await mount(h)
  await assert.rejects(
    worker.request('relay.linkRemote', { botId: BOT.id, url: 'http://127.0.0.1:7780', token: 'b'.repeat(40) }),
    /refused the admin token/
  )
  await assert.rejects(
    worker.request('relay.linkRemote', { botId: BOT.id, url: 'http://192.168.1.5:7780', token: ADMIN }),
    /needs https/
  )
  assert.deepEqual(h.data().secrets, {})
  const v = await worker.request('relay.linkRemote', { botId: BOT.id, url: 'http://127.0.0.1:7780/', token: ADMIN })
  assert.ok(v.focus === 'bot' && v.link?.kind === 'remote' && v.link.url === 'http://127.0.0.1:7780')
  const link = (h.data().storage.links as Record<string, { id: string }>)[BOT.id]
  assert.equal(h.data().secrets[`admin-link:${link.id}`], ADMIN)
  assert.ok(!JSON.stringify(v).includes(ADMIN))
  assert.ok(relay.calls.length > 0)
  const gone = await worker.request('relay.unlink', { relay: BOT.id })
  assert.ok(gone.focus === 'bot' && gone.link === null)
  assert.deepEqual(h.data().secrets, {})
})

test('saves channel edits and relay-wide behavior on the bot relay', async () => {
  const { relay, sys } = setUp()
  discover(sys, 7781, ADMIN, BOT.id)
  const worker = await mount(host('bot'))
  const after = await worker.request('relay.saveConnector', {
    relay: BOT.id,
    id: 'telegram',
    allowed: ['42', '7'],
    token: BOT_TOKEN
  })
  const put = relay.calls.find((c) => c.method === 'PUT')
  assert.deepEqual(put?.body, { allowed: ['42', '7'], token: BOT_TOKEN })
  assert.ok(after.focus === 'bot' && after.link && after.relay)
  assert.deepEqual(after.relay?.connectors[0].allowed, ['42', '7'])
  assert.ok(!JSON.stringify(after).includes(BOT_TOKEN))
  await worker.request('relay.saveSettings', { botId: BOT.id, echo: false, quietMs: 3000 })
  assert.deepEqual(relay.calls.filter((c) => c.path === '/v1/settings').at(-1)?.body, { echo: false, quietMs: 3000 })
  await assert.rejects(
    worker.request('relay.saveConnector', { relay: BOT.id, id: 'telegram', allowed: ['@x'] }),
    /digits only/
  )
})

test('a request names its relay and its connection as shown, whichever bot is selected', async () => {
  const { relay, sys } = setUp()
  discover(sys, 7781, ADMIN, BOT.id)
  const worker = await mount(host('project'))
  const row = (await worker.whole.request('relay.view')).relays[0]
  assert.deepEqual([row.key, row.shared, row.bots], [BOT.id, false, [BOT.id]])
  const seen = seenOf(row.relay!.connectors[0])
  // Somebody let in meanwhile does not get in the way, another connector under the same ID does.
  relay.info.connectors[0].allowed.push('43')
  await worker.request('relay.saveConnector', { relay: BOT.id, id: 'telegram', seen, enabled: false })
  relay.info.connectors[0].channel = 'telegram-2'
  for (const request of ['relay.saveConnector', 'relay.removeConnector'] as const) {
    await assert.rejects(worker.request(request, { relay: BOT.id, id: 'telegram', seen, enabled: true } as never), /changed somewhere else meanwhile, so nothing was saved/)
  }
  assert.equal(relay.calls.filter((c) => c.method !== 'GET').length, 1)
  await assert.rejects(worker.request('relay.saveConnector', { relay: 'bot-9', id: 'telegram', enabled: false }), /no running relay/)
})

/** What a relay for several bots answers, and its discovery file. */
function sharedRelay(sys: FakeSys, relay: ReturnType<typeof fakeRelay>, port = 7780) {
  const { botName: _one, settings, webhook, pending, ...info } = relayInfo([telegram({ bot: BOT.id, routes: [{ id: '-100', bot: 'bot-2', read: 'all', senders: 'allowed' }] })])
  const part = (id: string, name: string, hook: string) => ({
    id, name, running: true, problem: null, held: false, channels: { telegram: 'telegram' }, settings, pending,
    webhook: { ...webhook, configured: true, orcaHookId: hook }
  })
  relay.info = {
    ...info, problems: [{ section: 'connection', id: 'telegram', message: 'group -200: unknown field', off: false }],
    bots: [part(BOT.id, BOT.name, 'wh_A1b2C3d4E5f6G7h8'), part('bot-2', 'Atlas', 'wh_B1b2C3d4E5f6G7h8'), { id: 'bot-3', name: 'Lume', running: false, problem: 'its database is damaged' }]
  } as never
  sys.files.set('/disc/shared.json', JSON.stringify({
    url: `http://127.0.0.1:${port}`, token: ADMIN, pid: 1, version: '0.5.0', configFile: '/shared/relay.toml',
    bots: [{ id: BOT.id, name: BOT.name, token: 'k1' }, { id: 'bot-2', name: 'Atlas', token: 'k2' }, { id: 'bot-3', name: 'Lume', token: 'k3' }]
  }))
}

test('the relay for several bots is one row, next to the relay of one bot', async () => {
  const { sys } = setUp()
  const shared = fakeRelay()
  sharedRelay(sys, shared)
  sys.http.set('http://127.0.0.1:7780', shared.fetch)
  discover(sys, 7781, ADMIN, 'bot-4')
  const worker = await mount(host('project'))
  const view = await worker.whole.request('relay.view')
  assert.equal(view.selected, null)
  assert.deepEqual(view.relays.map((r) => [r.key, r.shared, r.bots, r.link.mode]), [
    [SHARED, true, [BOT.id, 'bot-2', 'bot-3'], null], ['bot-4', false, ['bot-4'], null]
  ])
  assert.deepEqual(view.relays[0].relay?.problems.map((p) => p.id), ['telegram'])
  assert.deepEqual(view.bots.map((b) => b.name), ['Atlas', 'Lume', 'Nova', 'Nova'])
  assert.deepEqual(view.setup.candidates, [], 'it is never offered to one bot')
  assert.ok(!/k1|k2|k3/.test(JSON.stringify(view)) && !JSON.stringify(view).includes(ADMIN))
  // A bot of it sees its own part, one that does not run has none.
  assert.deepEqual(relayOf(view.relays[0], 'bot-2')?.webhook.orcaHookId, 'wh_B1b2C3d4E5f6G7h8')
  assert.equal(relayOf(view.relays[0], 'bot-3'), null)
})

test('in a relay for several bots each request goes to the part it is about', async () => {
  const { relay, sys } = setUp()
  sharedRelay(sys, relay)
  const worker = await mount(host('project'))
  await worker.request('relay.saveSettings', { botId: 'bot-2', quietMs: 3000 })
  await worker.request('relay.savePrograms', { relay: SHARED, transcription: { model: '/m.bin' } })
  await worker.request('relay.turnOn', { relay: SHARED, kind: 'bots', id: 'bot-3' })
  await worker.request('relay.test', { botId: 'bot-2' })
  await worker.request('relay.saveConnector', { relay: SHARED, id: 'telegram', bot: 'bot-2', routes: [{ id: '-100', bot: '' }] })
  const sent = relay.calls.filter((c) => c.method !== 'GET')
  assert.deepEqual(sent.map((c) => `${c.method} ${c.path}`), [
    'PUT /v1/bots/bot-2', 'PUT /v1/settings', 'DELETE /v1/held/bots/bot-3', 'POST /v1/test', 'PUT /v1/connectors/telegram'
  ])
  assert.deepEqual(sent[3].bot, 'bot-2')
  assert.deepEqual(sent[4].body, { bot: 'bot-2', routes: [{ id: '-100', bot: '' }] })
  // Its bots cannot be given a second relay here.
  await assert.rejects(worker.request('relay.create', { botId: BOT.id, mode: 'orca' }), /already has a relay/)
})

test('a relay on another computer that is away is not waited for at every look', async () => {
  const { sys } = setUp()
  const remote = fakeRelay()
  sys.http.set('https://relay.example.com', remote.fetch)
  const worker = await mount(host('bot'))
  await worker.request('relay.linkRemote', { botId: BOT.id, url: 'https://relay.example.com', token: ADMIN })
  let asked = 0
  sys.http.set('https://relay.example.com', async (url) => {
    if (url.endsWith('/v1/connectors')) asked++
    throw new TypeError('fetch failed')
  })
  for (let i = 0; i < 3; i++) {
    const v = await worker.request('relay.view')
    assert.ok(v.focus === 'bot' && v.link && v.relay === null && v.error)
  }
  assert.equal(asked, 1)
})

test('removes a channel, shows the pairing QR code and checks a Telegram token with Telegram', async () => {
  const { relay, sys } = setUp(relayInfo([telegram(), { ...telegram({ id: 'whatsapp', channel: 'whatsapp', preset: 'whatsmeow' }), state: 'pairing' }]))
  discover(sys, 7781, ADMIN, BOT.id)
  const asked: string[] = []
  sys.http.set('https://api.telegram.org/', async (url) => {
    asked.push(url)
    return url.includes(BOT_TOKEN)
      ? new Response(JSON.stringify({ ok: true, result: { username: 'nova_bot', first_name: 'Nova' } }), { status: 200 })
      : new Response(JSON.stringify({ ok: false }), { status: 401 })
  })
  const worker = await mount(host('bot'))

  const p = await worker.request('relay.pairing', { relay: BOT.id, id: 'whatsapp' })
  assert.deepEqual(p, { state: 'pairing', kind: 'qr', qr: { size: 21, path: 'M0 0h7v1h-7z' } })

  assert.deepEqual(await worker.request('relay.checkTelegram', { token: BOT_TOKEN }), { ok: true, username: 'nova_bot', name: 'Nova' })
  const wrong = await worker.request('relay.checkTelegram', { token: '123456:' + 'x'.repeat(30) })
  assert.equal(wrong.ok, false)
  // A text that is not a token never reaches Telegram, and no answer repeats a token.
  const junk = await worker.request('relay.checkTelegram', { token: 'hello' })
  assert.equal(junk.ok, false)
  assert.equal(asked.length, 2)
  assert.ok(!JSON.stringify([wrong, junk]).includes('x'.repeat(30)))

  const after = await worker.request('relay.removeConnector', { relay: BOT.id, id: 'whatsapp' })
  assert.ok(relay.calls.some((c) => c.method === 'DELETE' && c.path === '/v1/connectors/whatsapp'))
  assert.ok(after.focus === 'bot' && after.link && after.relay?.connectors.every((c) => c.id !== 'whatsapp'))
})

test('a connector of your own goes only to a relay on this machine', async () => {
  const { relay, sys } = setUp()
  discover(sys, 7781, ADMIN, BOT.id)
  const worker = await mount(host('bot'))
  const found = await worker.request('relay.reviewConnector', { relay: BOT.id, path: '/c/planes' })
  assert.ok('review' in found && found.review.digest === 'digest-1')
  assert.deepEqual(await worker.request('relay.reviewConnector', { relay: BOT.id, path: '/c/none' }),
    { problem: { code: 'manifest', message: 'there is nothing at that path' } })
  sys.picked = '/c/planes'
  assert.deepEqual(await worker.request('relay.pickConnectorPath', { relay: BOT.id, kind: 'folder' }), { path: '/c/planes', supported: true })
  const job = await worker.request('relay.startConnectorJob', { relay: BOT.id, kind: 'check', review: 'digest-1' })
  assert.equal((await worker.request('relay.connectorJob', { relay: BOT.id, id: job.id })).state, 'done')
  assert.equal((await worker.request('relay.cancelConnectorJob', { relay: BOT.id, id: job.id })).state, 'cancelled')
  await worker.request('relay.saveConnector', { relay: BOT.id, id: 'planes', review: 'digest-1', channel: 'planes', allowed: [], enabled: true })
  const put = relay.calls.find((c) => c.method === 'PUT' && c.path === '/v1/connectors/planes')
  assert.deepEqual(put?.body, { review: 'digest-1', channel: 'planes', allowed: [], enabled: true })

  // The same bot with a relay on another machine: refused before anything is sent.
  sys.files.delete('/disc/relay-7781.json')
  const remote = fakeRelay()
  sys.http.set('https://relay.example.com', remote.fetch)
  await worker.request('relay.linkRemote', { botId: BOT.id, url: 'https://relay.example.com', token: ADMIN })
  const refused = [
    worker.request('relay.saveConnector', { relay: BOT.id, id: 'x', review: 'digest-1', channel: 'x' }),
    worker.request('relay.saveConnector', { relay: BOT.id, id: 'x', settings: { a: 'b' } }),
    worker.request('relay.reviewConnector', { relay: BOT.id, path: '/c/planes' }),
    worker.request('relay.startConnectorJob', { relay: BOT.id, kind: 'install', review: 'digest-1' }),
    worker.request('relay.pickConnectorPath', { relay: BOT.id, kind: 'folder' })
  ]
  for (const r of refused) await assert.rejects(r, /on the relay's computer/)
  assert.ok(!remote.calls.some((c) => c.path.startsWith('/v1/custom')))
  assert.ok(!remote.calls.some((c) => c.method === 'PUT'))
})

test("the bot's webhooks are read with Orca's CLI", async () => {
  const { sys } = setUp()
  discover(sys, 7781, ADMIN, BOT.id)
  sys.env.ORCA_CLI_COMMAND = '/opt/orca/bin/orca'
  sys.env.ELECTRON_RUN_AS_NODE = '1'
  sys.files.set('/opt/orca/bin/orca', '')
  const worker = await mount(host('bot'))
  sys.answers.set('webhooks', {
    code: 0,
    stdout: JSON.stringify({ ok: true, result: { hooks: [{ hookId: 'h1', automationName: 'Messenger inbox', state: 'live' }] } }),
    stderr: ''
  })
  const info = await worker.request('relay.webhooks', { botId: BOT.id })
  assert.deepEqual(info.hooks, [{ id: 'h1', automation: 'Messenger inbox', state: 'live', deletable: false }])
  const run = sys.runs.find((r) => r.args[0] === 'webhooks')
  assert.equal(run?.program, '/opt/orca/bin/orca')
  assert.equal(run?.env?.ELECTRON_RUN_AS_NODE, undefined)
  // Orca's CLI missing: the panel is told, nothing breaks.
  sys.files.delete('/opt/orca/bin/orca')
  assert.equal((await worker.request('relay.webhooks', { botId: BOT.id })).available, false)
})

test('deletes only this bot’s currently bound dedicated webhook and clears the same relay URL', async () => {
  const { relay, sys } = setUp()
  const hookId = 'wh_A1b2C3d4E5f6G7h8'
  relay.info.webhook.orcaHookId = hookId
  discover(sys, 7781, ADMIN, BOT.id)
  sys.env.ORCA_CLI_COMMAND = '/opt/orca/bin/orca'
  sys.files.set('/opt/orca/bin/orca', '')
  const worker = await mount(host('bot'))
  const answer = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
  const hook = { hookId, automationId: 'automation-1', automationName: 'Messenger inbox', deletesAutomation: true }
  const remove = () => worker.request('relay.deleteWebhook', { botId: BOT.id, hookId })
  sys.answers.set('webhooks', answer({ hooks: [{ ...hook, botId: BOT.id }] }))
  relay.info.webhook.orcaHookId = 'wh_other'
  await assert.rejects(remove(), /webhook changed/)
  assert.ok(!sys.runs.some((r) => r.args[0] === 'automations'))
  relay.info.webhook.orcaHookId = hookId
  sys.answers.set('automations', { code: 1, stdout: '{"ok":false}', stderr: '' })
  await assert.rejects(remove(), /Could not delete the webhook automation in Orca.*saved URL was kept/)
  assert.ok(!relay.calls.some((r) => r.method === 'PUT'))
  sys.answers.set('automations', answer({ removed: true }))
  const view = await remove()
  assert.ok(view.focus === 'bot')
  assert.deepEqual(sys.runs.filter((r) => r.args[0] === 'automations').at(-1)?.args,
    ['automations', 'remove', '--id', 'automation-1', '--environment', 'local', '--json'])
  assert.deepEqual(relay.calls.find((r) => r.method === 'PUT')?.body, { clearOrcaHook: hookId })
})

test("Orca's CLI is found by absolute path, never as a bare name next to Orca.exe", async () => {
  const { sys } = setUp()
  discover(sys, 7781, ADMIN, BOT.id)
  sys.platform = 'win32'
  sys.execPath = 'C:\\Orca\\Orca.exe'
  sys.env.PATH = 'C:\\Orca;C:\\Tools'
  sys.files.set('C:/Orca/orca.exe', '')
  sys.files.set('C:/Orca/resources/bin/orca.exe', '')
  sys.files.set('C:/Tools/orca.exe', '')
  sys.answers.set('webhooks', { code: 0, stdout: JSON.stringify({ ok: true, result: { hooks: [] } }), stderr: '' })
  const worker = await mount(host('bot'))
  await worker.request('relay.webhooks', { botId: BOT.id })
  const run = sys.runs.find((r) => r.args[0] === 'webhooks')
  assert.equal(run?.program, 'C:\\Orca\\resources\\bin\\orca.exe')
})

test('invites and requests go to the bot relay', async () => {
  const { relay, sys } = setUp()
  discover(sys, 7781, ADMIN, BOT.id)
  const worker = await mount(host('bot'))
  const invite = await worker.request('relay.invite', { relay: BOT.id, id: 'telegram' })
  assert.deepEqual(invite, { code: 'Abc123Def456', link: 'https://t.me/nova_bot?start=Abc123Def456', expires: '2026-12-18T00:00:00Z', qr: { size: 21, path: 'M0 0h7v1h-7z' } })
  await worker.request('relay.markRequest', { relay: BOT.id, id: 'telegram', kind: 'person', request: '7', action: 'ignore' })
  await worker.request('relay.markRequest', { relay: BOT.id, id: 'telegram', kind: 'group', request: '-100', action: 'forget' })
  const puts = relay.calls.filter((c) => c.method === 'PUT' && c.path === '/v1/connectors/telegram/requests').map((c) => c.body)
  assert.deepEqual(puts, [
    { kind: 'person', id: '7', ignored: true },
    { kind: 'group', id: '-100', forget: true }
  ])
})

const BIN = '/home/u/.local/share/orca-relay/bin'

/** The program folder is in use: what holds it lets go when `held.by` is cleared. */
function hold(sys: FakeSys, file: string) {
  const held = { by: file as string | null, tries: 0 }
  const remove = sys.remove
  sys.remove = async (path) => {
    if (held.by?.startsWith(path)) {
      held.tries++
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY', path: held.by })
    }
    await remove(path)
  }
  return held
}

test('a program in use stays reachable: nothing else changes, the message says what to close, and again finishes', async () => {
  const { sys } = setUp()
  const link = '/home/u/.local/bin/orca-relay'
  sys.files.set(`${BIN}/orca-relay`, 'binary')
  sys.files.set(link, 'link')
  sys.realPath = async (p) => p === link ? `${BIN}/orca-relay` : p
  const held = hold(sys, `${BIN}/orca-relay`)
  const worker = await mount(host('bot'))
  const remove = () => worker.request('relay.removeProgram', {})
  await assert.rejects(remove(), /orca-relay is in use.*Close the open chats of your bots.*Remove orca-relay again/)
  assert.ok(held.tries > 1 && sys.files.has(link))
  // Even with only a part of it left, the panel offers to finish.
  sys.files.delete(`${BIN}/orca-relay`)
  const half = await worker.request('relay.view')
  assert.ok(half.focus === 'bot' && half.setup.own.installed)
  held.by = null
  const done = await remove()
  assert.ok(done.focus === 'bot' && !done.setup.own.installed && !sys.files.has(link))
})

test('a link whose program is already gone is still ours to remove, and no other is', async () => {
  for (const [target, ours] of [[`${BIN}/orca-relay`, true], ['/opt/relay/orca-relay', false]] as const) {
    const { sys } = setUp()
    const link = '/home/u/.local/bin/orca-relay'
    sys.files.set(link, 'link')
    sys.realPath = async (p) => {
      if (p === link || p === BIN) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return p
    }
    sys.answers.set('readlink', { code: 0, stdout: `${target}\n`, stderr: '' })
    await removePrograms(sys)
    assert.equal(sys.files.has(link), !ours)
  }
})

test('on Windows the user PATH changes only once the program is gone, and a failure there can be tried again', async () => {
  const { sys } = setUp()
  sys.platform = 'win32'
  sys.home = 'C:\\Users\\u'
  sys.env.LOCALAPPDATA = 'C:\\Users\\u\\AppData\\Local'
  sys.env.APPDATA = 'C:\\Users\\u\\AppData\\Roaming'
  const program = 'C:/Users/u/AppData/Local/orca-relay/bin/orca-relay.exe'
  sys.files.set(program, 'binary')
  const remove = sys.remove
  let busy = true
  sys.remove = async (path) => {
    if (busy) throw Object.assign(new Error('EPERM'), { code: 'EPERM', path: program })
    await remove(path)
  }
  // Every program run here is recorded, none is started.
  const path = { fails: true, runs: 0 }
  const run = sys.run
  sys.run = async (name, ...rest) => {
    if (name !== 'powershell') return run(name, ...rest)
    assert.ok(!sys.files.has(program), 'PATH is changed before the program is gone')
    path.runs++
    return { code: path.fails ? 1 : 0, stdout: '', stderr: '' }
  }
  const worker = await mount(host('bot'))
  const again = () => worker.request('relay.removeProgram', {})
  await assert.rejects(again(), /orca-relay\.exe is in use.*Your PATH was not changed yet/)
  assert.equal(path.runs, 0)
  busy = false
  await assert.rejects(again(), /programs are gone.*user PATH.*Remove orca-relay again/)
  const left = await worker.request('relay.view')
  assert.ok(left.focus === 'bot' && left.setup.own.installed && !left.setup.binary)
  path.fails = false
  const done = await again()
  assert.ok(done.focus === 'bot' && !done.setup.own.installed)
  assert.equal(path.runs, 2)
})
