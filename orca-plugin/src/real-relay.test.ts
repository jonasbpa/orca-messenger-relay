// The worker against a real orca-relay: sets a relay up "inside Orca" in a temporary home, edits
// it through the API, and stops it with the worker. Nothing outside the temporary folder is
// touched: no service is installed, Orca's CLI is a stand-in, and the ports are not the ones the
// plugin gives real relays. Opt-in: without RELAY_PLUGIN_E2E_BIN=<path to orca-relay> the test is
// reported as skipped, not as passed (CI's plugin job sets it).
import { spawn } from 'node:child_process'
import { cp, mkdtemp, mkdir, copyFile, readdir, readFile, writeFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, test } from 'orca/testing'
import type { Connector, RelayInfo, View } from './protocol'
import { forSelected, selectedView } from './selected-view'
import { SHARED, shownAs } from './shown'
import type { Managed } from './local'
import { mountStrict } from './strict-host'
import { realSys, relayPaths, type Sys } from './system'
import { ownRelay, storageOf } from './own-relay'
import * as main from './worker'
import { Store } from './panel/store'

const bin = process.env.RELAY_PLUGIN_E2E_BIN

/** Real relays get 7781 to 7880, so the test takes only the end of that range. */
const FIRST_PORT = 7860

/** Orca's CLI as this test sees it: a bot with no tools of its own. Records what it was asked. */
function standInCli(sys: Sys, program: string, bots: () => unknown = () => undefined): string[][] {
  const calls: string[][] = []
  const { run, exists } = sys
  sys.env = { ...sys.env, ORCA_CLI_COMMAND: program }
  sys.execPath = join(program, '..', 'no-orca-here')
  sys.exists = async (path) => path === program || exists(path)
  sys.run = async (name, args, timeoutMs, env) => {
    // A removal looks for a logon service: never in this computer's own Task Scheduler or systemd.
    if (args.includes('service')) return { code: 0, stdout: 'the service is not registered', stderr: '' }
    if (name !== program) return run(name, args, timeoutMs, env)
    calls.push(args)
    if (args[1] === 'show') return { code: 1, stdout: '{"ok":false,"error":{"message":"webhook_not_found"}}', stderr: '' }
    return { code: 0, stdout: JSON.stringify({ ok: true, result: { own: [], hooks: [], bots: bots(), unreachable: [] } }), stderr: '' }
  }
  return calls
}

/** `test` is Node's own, which takes options; Orca's typings only declare the short form. */
const optIn = test as unknown as (name: string, options: { skip: string | false }, fn: () => unknown) => Promise<void>

const skip = bin ? false as const : 'RELAY_PLUGIN_E2E_BIN is not set'

/** The worker in a temporary home with one bot, Nova. */
async function scene(bots?: () => unknown) {
  const root = await mkdtemp(join(tmpdir(), 'relay-plugin-e2e-'))
  const sys = realSys()
  const env = {
    ...process.env,
    APPDATA: join(root, 'roaming'),
    LOCALAPPDATA: join(root, 'local'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
    ORCA_RELAY_DISCOVERY_DIR: join(root, 'instances')
  }
  sys.env = env
  sys.home = root
  const cli = standInCli(sys, join(root, 'orca-cli'), bots)
  const portFree = sys.portFree
  sys.portFree = async (port) => port >= FIRST_PORT && portFree(port)
  // The relay the worker starts reads the same discovery folder.
  process.env.ORCA_RELAY_DISCOVERY_DIR = env.ORCA_RELAY_DISCOVERY_DIR
  const exe = process.platform === 'win32' ? 'orca-relay.exe' : 'orca-relay'
  // The plugin's own program folder, which it prefers to any orca-relay on the PATH.
  const binDir = relayPaths(sys).binDir
  await mkdir(binDir, { recursive: true })
  await copyFile(bin as string, join(binDir, exe))
  const botHome = join(root, 'bots', 'nova')
  await mkdir(botHome, { recursive: true })
  await writeFile(join(botHome, 'bot.json'), JSON.stringify({ id: 'e2e-bot', name: 'Nova' }))
  main.deps.sys = sys
  main.deps.version = '0.3.0'
  main.deps.restartWait = undefined
  main.deps.localWaitMs = 30000
  const rows = [{ id: 'folder:bot', kind: 'folder', name: 'nova', path: botHome, branch: null, hostId: 'local' }]
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'folder:bot', branch: '', displayName: 'nova', terminals: [] },
      'workspace.list': () => ({ workspaces: rows, truncated: false }),
      'statusBar.update': { ok: true }
    }
  } as Parameters<typeof mockHost>[0])
  const worker = forSelected(await mountStrict(main, { host }))
  /** The relay of one bot, as earlier panels made it. */
  const make = () => ownRelay(worker, sys, join(binDir, exe), { id: 'e2e-bot', name: 'Nova' }, botHome, 'orca', FIRST_PORT)
  return { root, sys, env, cli, botHome, rows, host, worker, make }
}

optIn('sets up, edits and stops a real relay inside Orca', { skip }, async () => {
  const { root, sys, env, cli, worker, make } = await scene()
  try {
    const v = await make()
    assert.ok(v.focus === 'bot' && v.link?.kind === 'local' && v.link.mode === 'orca' && 'relay' in v, JSON.stringify(v))
    assert.equal(v.relay?.botName, 'Nova')
    assert.ok(Number(new URL(v.link.url).port) >= FIRST_PORT, v.link.url)
    assert.ok(cli.every((args) => args[0] === 'bot' && ['tools', 'list'].includes(args[1])), JSON.stringify(cli))
    const edited = await worker.request('relay.saveSettings', { botId: 'e2e-bot', echo: false, quietMs: 3000 })
    assert.ok(edited.focus === 'bot' && 'relay' in edited && edited.relay?.settings.quietMs === 3000)
    assert.equal(edited.relay?.settings.echo, false)
    assert.ok((await readdir(env.ORCA_RELAY_DISCOVERY_DIR)).some((f) => f.startsWith('relay-')))
    // A connector of your own (the template): reviewed, checked, connected, set up, removed. The
    // relay stays up all along.
    const template = join(import.meta.dirname, '..', '..', 'connectors', 'template')
    const bot = { botId: 'e2e-bot' }
    const own = { relay: 'e2e-bot' }
    const found = await worker.request('relay.reviewConnector', { ...own, path: template })
    assert.ok('review' in found, JSON.stringify(found))
    assert.deepEqual(found.review.watched, { files: ['orca-connector.json', 'package.json', 'src/main.js'], entry: true })
    let job = await worker.request('relay.startConnectorJob', { ...own, kind: 'check', review: found.review.digest })
    while (job.state === 'running') {
      await new Promise((r) => setTimeout(r, 200))
      job = await worker.request('relay.connectorJob', { ...own, id: job.id })
    }
    assert.equal(job.state, 'done', JSON.stringify(job))
    const id = found.suggest.id
    const planes = (view: unknown) => (view as { relay?: { connectors: Connector[] } }).relay?.connectors.find((c) => c.id === id)
    const added = planes(await worker.request('relay.saveConnector', { ...own, id, review: found.review.digest, channel: found.suggest.channel, enabled: true }))
    assert.equal(added?.name, 'Paper Planes')
    assert.deepEqual(added?.custom?.settings.map((x) => x.key), ['passphrase', 'folder', 'paper'])
    await worker.request('relay.saveConnector', { ...own, id, settings: { passphrase: 'invented' }, addAllowed: ['amelia'] })
    let now = planes(await worker.request('relay.view'))
    for (let i = 0; i < 40 && now?.state !== 'connected'; i++) {
      await new Promise((r) => setTimeout(r, 250))
      now = planes(await worker.request('relay.view'))
    }
    assert.equal(now?.state, 'connected', JSON.stringify(now))
    assert.deepEqual(now?.allowed, ['amelia'])
    assert.ok(!JSON.stringify(now).includes('invented'))
    assert.equal(planes(await worker.request('relay.removeConnector', { ...own, id })), undefined)
    // Removing the relay from the bot, stopped and with a webhook Orca no longer has (invented;
    // nothing is sent to it): the relay's own settings file names it. A program still working in
    // the settings folder holds it for a moment, as a connector that is just ending does.
    await worker.request('relay.saveSettings', { ...bot, webhookUrl: 'https://connector.orca.dev/hooks/wh_A1b2C3d4E5f6G7h8/invented' })
    await worker.request('relay.stop', own)
    const instance = join(relayPaths(sys).configDir, 'bots')
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2500)'], { cwd: join(instance, (await readdir(instance))[0]), stdio: 'ignore' })
    await new Promise((r) => holder.once('spawn', r))
    const gone = await worker.request('relay.removeRelay', own, { timeoutMs: 60000 } as never)
    assert.ok(gone.focus === 'bot' && gone.link === null && gone.notice === undefined, JSON.stringify(gone))
    assert.ok(cli.some((args) => args[0] === 'webhooks') && !cli.some((args) => args[0] === 'automations'), JSON.stringify(cli))
    assert.deepEqual(await readdir(instance), [])
  } finally {
    await worker.deactivate()
  }
  // The relay stopped with the worker and removed its discovery file.
  for (let i = 0; i < 40 && (await readdir(env.ORCA_RELAY_DISCOVERY_DIR)).some((f) => f.startsWith('relay-')); i++) {
    await new Promise((r) => setTimeout(r, 250))
  }
  assert.deepEqual((await readdir(env.ORCA_RELAY_DISCOVERY_DIR)).filter((f) => f.startsWith('relay-')), [])
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
})

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

optIn('the running relay of a deleted bot goes with its connector and files, and sends nothing', { skip }, async () => {
  let bots = [{ id: 'e2e-bot' }, { id: 'e2e-other' }]
  const { root, sys, env, cli, botHome, rows, host, worker, make } = await scene(() => bots)
  let calls = 0
  const webhook = createServer((_req, res) => {
    calls++
    res.end('{}')
  })
  await new Promise<void>((r) => webhook.listen(0, '127.0.0.1', r))
  let clock = 0
  const { now } = main.deps
  main.deps.now = () => clock
  main.deps.botsEveryMs = 0
  let stray = 0
  try {
    const bot = { botId: 'e2e-bot' }
    const own = { relay: 'e2e-bot' }
    await make()
    await worker.request('relay.saveSettings', { ...bot, quietMs: 30000, webhookUrl: `http://127.0.0.1:${(webhook.address() as { port: number }).port}/invented` })
    // The template connector, changed to outlive the relay that started it.
    const folder = join(root, 'connector')
    const hangar = join(root, 'hangar')
    await cp(join(import.meta.dirname, '..', '..', 'connectors', 'template'), folder, { recursive: true })
    await mkdir(hangar)
    const entry = join(folder, 'src', 'main.js')
    const pidFile = JSON.stringify(join(root, 'connector.pid'))
    await writeFile(entry, (await readFile(entry, 'utf8')).replace(/process\.exit\(0\);\s*$/, 'setInterval(() => {}, 1000);') +
      `\n(await import('node:fs')).writeFileSync(${pidFile}, 'x');`)
    await writeFile(entry, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${pidFile}, String(process.pid));\n${await readFile(entry, 'utf8')}`)
    const found = await worker.request('relay.reviewConnector', { ...own, path: folder })
    assert.ok('review' in found, JSON.stringify(found))
    const { id, channel } = found.suggest
    await worker.request('relay.saveConnector', { ...own, id, review: found.review.digest, channel, enabled: true })
    await worker.request('relay.saveConnector', { ...own, id, settings: { passphrase: 'invented', folder: hangar }, addAllowed: ['amelia'] })
    const relay = async () => (await worker.request('relay.view') as { relay?: RelayInfo }).relay
    const until = async (what: string, ok: () => Promise<boolean>) => {
      for (let i = 0; i < 60; i++) {
        if (await ok()) return
        await new Promise((r) => setTimeout(r, 250))
      }
      assert.fail(what)
    }
    await until('connected', async () => (await relay())?.connectors.find((c) => c.id === id)?.state === 'connected')
    await writeFile(join(hangar, 'to-bot', 'amelia--1.txt'), 'hello')
    await until('a message waits', async () => (await relay())?.pending.buffered === 1)
    stray = Number(await readFile(join(root, 'connector.pid'), 'utf8'))
    assert.ok(alive(stray))

    // The bot is deleted, with its folder; another one stays.
    await main.checkBots()
    await rm(botHome, { recursive: true })
    const other = join(root, 'bots', 'other')
    await mkdir(other)
    await writeFile(join(other, 'bot.json'), JSON.stringify({ id: 'e2e-other', name: 'Lyra' }))
    rows.splice(0, 1, { ...rows[0], id: 'folder:other', path: other })
    bots = [{ id: 'e2e-other' }]
    cli.length = 0
    clock = 300000
    await main.checkBots()
    assert.ok(alive(stray), 'one look is not enough')
    clock = 600000
    await main.checkBots()
    assert.deepEqual(host.data().storage.managed, {}, worker.logs.join('\n'))
    await until('the connector ended', async () => !alive(stray))
    assert.equal(calls, 0, 'nothing went to the webhook')
    assert.deepEqual((await readdir(env.ORCA_RELAY_DISCOVERY_DIR)).filter((f) => /^relay-\d+\.json$/.test(f)), [])
    const { configDir, dataDir } = relayPaths(sys)
    for (const dir of [configDir, dataDir]) assert.deepEqual(await readdir(join(dir, 'bots')), [])
    assert.ok(cli.every((args) => args[0] === 'bot' && args[1] === 'list'), JSON.stringify(cli))
  } finally {
    main.deps.now = now
    await worker.deactivate()
    webhook.close()
    if (stray && alive(stray)) process.kill(stray, 'SIGKILL')
  }
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
})

optIn('the panel removes a running relay with no channel left, through Orca’s own checks', { skip }, async () => {
  const { root, sys, host, worker, make } = await scene()
  try {
    const request = worker.whole.request as (name: string, input?: unknown) => Promise<unknown>
    const panel = new Store({ request: (name, input) => request(name, input) })
    // Both invented, and nothing is sent to them. The second is not a webhook of Orca's.
    for (const webhookUrl of ['https://connector.orca.dev/hooks/wh_A1b2C3d4E5f6G7h8/invented', 'https://hooks.example.invalid/x']) {
      await make()
      await request('relay.saveSettings', { botId: 'e2e-bot', webhookUrl })
      await panel.refresh()
      const v = panel.state.view && selectedView(panel.state.view)
      assert.ok(v?.focus === 'bot' && v.link?.running && 'relay' in v && v.relay?.webhook.configured && v.relay.connectors.length === 0, JSON.stringify(v))
      panel.askRemove(panel.relay!)
      assert.ok(await panel.removeRelay(), panel.state.removeError ?? '')
      assert.deepEqual(host.data().storage.managed, {})
      const { configDir, dataDir } = relayPaths(sys)
      for (const dir of [configDir, dataDir]) assert.deepEqual(await readdir(join(dir, 'bots')), [])
    }
  } finally {
    await worker.deactivate()
  }
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
})

optIn('a running relay goes while an open chat runs its own program as the tool', { skip }, async () => {
  const { root, sys, host, worker, make } = await scene()
  const { configDir, dataDir } = relayPaths(sys)
  let tool: ReturnType<typeof spawn> | undefined
  try {
    const bot = { botId: 'e2e-bot' }
    const own = { relay: 'e2e-bot' }
    await make()
    // As an update leaves it: the relay's own program in its data folder, run by the chat's agent.
    const exe = process.platform === 'win32' ? 'orca-relay.exe' : 'orca-relay'
    const folder = join(dataDir, 'bots', (await readdir(join(dataDir, 'bots')))[0], 'programs', '0.0.0-invented')
    await mkdir(folder, { recursive: true })
    await copyFile(bin as string, join(folder, exe))
    const started = spawn(join(folder, exe), ['mcp', '--bot', 'e2e-bot'], { cwd: root, env: sys.env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    tool = started
    const answered = new Promise((r) => started.stdout.once('data', r))
    started.stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"0"}}}\n')
    await answered
    const gone = await worker.request('relay.removeRelay', own, { timeoutMs: 60000 } as never)
    assert.ok(gone.focus === 'bot' && gone.link === null && gone.notice === undefined, JSON.stringify(gone))
    assert.deepEqual(host.data().storage.managed, {})
    for (const dir of [configDir, dataDir]) assert.deepEqual(await readdir(join(dir, 'bots')), [])
    assert.equal(started.exitCode, null, 'the chat’s tool was not ended')
    const ended = new Promise((r) => started.once('exit', r))
    started.stdin.end()
    await ended
  } finally {
    tool?.kill()
    await worker.deactivate()
  }
  // The next start of the plugin deletes what was moved aside.
  const aside = async () => (await readdir(dataDir)).includes('removed-programs')
  assert.equal(await aside(), process.platform === 'win32')
  const next = forSelected(await mountStrict(main, { host }))
  try {
    for (let i = 0; i < 40 && await aside(); i++) await new Promise((r) => setTimeout(r, 100))
    assert.ok(!(await aside()))
  } finally {
    await next.deactivate()
  }
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
})

optIn('two bots join one real relay, an update of it goes through or back, and they leave it one by one', { skip }, async () => {
  const listed = [{ id: 'e2e-bot', name: 'Nova' }, { id: 'e2e-other', name: 'Lyra' }]
  const { root, sys, env, rows, worker } = await scene(() => listed)
  const { configDir, dataDir } = relayPaths(sys)
  const wait = main.deps.updateWaitMs
  main.deps.updateWaitMs = 8000
  try {
    const other = join(root, 'bots', 'lyra')
    await mkdir(other)
    await writeFile(join(other, 'bot.json'), JSON.stringify(listed[1]))
    rows.push({ ...rows[0], id: 'folder:other', path: other })
    const ask = worker.whole.request as (name: string, input?: unknown, caller?: unknown) => Promise<View & { notice?: string }>
    const shared = (view: View) => view.relays.find((r) => r.shared)!
    const pid = async () => JSON.parse(await readFile(join(env.ORCA_RELAY_DISCOVERY_DIR, 'shared.json'), 'utf8')).pid as number
    await ask('relay.create', { botId: 'e2e-bot', mode: 'orca' })
    const first = await pid()
    const both = shared(await ask('relay.create', { botId: 'e2e-other', mode: 'orca' }))
    assert.deepEqual([both.bots, both.relay?.bots.map((b) => b.running), both.relay?.problems], [['e2e-bot', 'e2e-other'], [true, true], []])
    assert.equal(await pid(), first, 'the relay was not started again')
    // Each has its own webhook, in the one form and in the other; both are invented.
    const hooks = ['wh_A1b2C3d4E5f6G7h8', 'wh_B1b2C3d4E5f6G7h8']
    await ask('relay.saveSettings', { botId: 'e2e-bot', webhookUrl: `https://hooks.example.invalid/hooks/${hooks[0]}/invented` })
    const set = shared(await ask('relay.saveSettings', { botId: 'e2e-other', webhookUrl: `https://hooks.example.invalid/v1/hooks/${hooks[1]}` }))
    assert.deepEqual(set.relay?.bots.map((b) => b.webhook?.orcaHookId), hooks)

    // Another program: one that does not start, then one that does.
    const panel = { panel: 'relay' }
    const use = async (path: string) => {
      const offer = await ask('relay.reviewLocalBuild', { relay: SHARED, path }, panel) as unknown as { reviewId: string }
      return ask('relay.useLocalBuild', { relay: SHARED, reviewId: offer.reviewId, trusted: true }, panel)
    }
    // A stand-in that hands over to the real one: a debug build is larger than the panel accepts.
    const program = async (name: string, first = '') => {
      const path = join(root, name, 'orca-relay')
      await mkdir(join(root, name))
      await writeFile(path, `#!/bin/sh\n${first}\nexec "${bin}" "$@"\n`, { mode: 0o755 })
      return path
    }
    if (process.platform !== 'win32') {
      await assert.rejects(use(await program('broken', 'case " $* " in *" run "*) exit 3;; esac')), /previous version runs again/)
      const after = shared(await ask('relay.view'))
      assert.match(after.link.updateError ?? '', /previous version runs again/)
      assert.deepEqual([after.relay?.bots.map((b) => b.running), after.relay?.bots.map((b) => b.webhook?.orcaHookId)], [[true, true], hooks])
    }
    const before = await pid()
    const updated = shared(await use(process.platform === 'win32' ? bin as string : await program('next')))
    assert.deepEqual([updated.relay?.bots.map((b) => b.running), updated.link.updateError, updated.link.updating], [[true, true], undefined, undefined])
    assert.notEqual(await pid(), before)
    const state = await readdir(join(dataDir, 'bots', 'shared'))
    assert.ok(!state.includes('checking-update') && !state.includes('before-update'), state.join())

    const now = await pid()
    const one = await ask('relay.removeBot', { botId: 'e2e-bot', keepWebhook: true })
    assert.deepEqual([shared(one).bots, one.notice], [['e2e-other'], undefined])
    assert.equal(await pid(), now)
    const gone = await ask('relay.removeRelay', { relay: SHARED, keepWebhook: true, seen: shownAs(shared(one)) })
    assert.deepEqual([gone.relays, gone.notice], [[], undefined])
    for (const dir of [configDir, dataDir]) assert.deepEqual(await readdir(join(dir, 'bots')), [])
  } finally {
    main.deps.updateWaitMs = wait
    await worker.deactivate()
  }
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
})

optIn('a real relay moves into the shared one with its connection, and back with what changed; one started by hand too', { skip }, async () => {
  const listed = [{ id: 'e2e-bot', name: 'Nova' }, { id: 'e2e-other', name: 'Juno' }]
  const { root, sys, env, rows, host, worker, make } = await scene(() => listed)
  const { configDir, dataDir, binDir } = relayPaths(sys)
  let byHand: ReturnType<typeof spawn> | undefined
  try {
    const ask = worker.whole.request as (name: string, input?: unknown) => Promise<View & { notice?: string }>
    const of = (view: View, key: string) => view.relays.find((r) => r.key === key)
    const connected = async (key: string, id: string) => {
      for (let i = 0; i < 60; i++) {
        const c = of(await ask('relay.view'), key)?.relay?.connectors.find((x) => x.id === id)
        if (c?.state === 'connected') return c
        await new Promise((r) => setTimeout(r, 250))
      }
      return assert.fail(`${id} did not connect in ${key}: ${worker.logs.join('\n')}`)
    }
    await make()
    const own = { relay: 'e2e-bot' }
    const found = await worker.request('relay.reviewConnector', { ...own, path: join(import.meta.dirname, '..', '..', 'connectors', 'template') })
    assert.ok('review' in found, JSON.stringify(found))
    const { id, channel } = found.suggest
    await worker.request('relay.saveConnector', { ...own, id, review: found.review.digest, channel, enabled: true })
    await worker.request('relay.saveConnector', { ...own, id, settings: { passphrase: 'invented' }, addAllowed: ['amelia'] })
    await connected('e2e-bot', id)
    const config = of(await ask('relay.view'), 'e2e-bot')!.configFile!
    const health = async (port: number) => fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.ok, () => false)

    // In: the shared relay is made first, the same way to run.
    assert.deepEqual(await ask('relay.checkMove', { config }), { notes: [], creates: 'orca' })
    const inside = await ask('relay.move', { config })
    assert.deepEqual([inside.relays.map((r) => [r.key, r.bots]), inside.moves?.map((m) => [m.state, m.own, m.oldAddress, m.undoBlocked])],
      [[[SHARED, ['e2e-bot']]], [['moved', true, true, undefined]]], JSON.stringify(inside))
    assert.deepEqual(host.data().storage.managed, {})
    assert.deepEqual((await connected(SHARED, id)).allowed, ['amelia'])
    assert.ok(await health(FIRST_PORT), 'the old address is answered')
    await ask('relay.saveConnector', { relay: SHARED, id, addAllowed: ['bessie'] })

    // And back, with who was let in since.
    const back = await ask('relay.undoMove', { config })
    assert.deepEqual([of(back, 'e2e-bot')?.link.mode, of(back, SHARED)?.bots, back.moves], ['orca', [], undefined], JSON.stringify(back))
    assert.deepEqual((await connected('e2e-bot', id)).allowed, ['amelia', 'bessie'])
    assert.equal(of(back, 'e2e-bot')?.link.url, `http://127.0.0.1:${FIRST_PORT}`)

    // Once more, and the old address closes.
    await ask('relay.move', { config })
    const closed = await ask('relay.closeOldAddress', { config })
    assert.equal(closed.moves?.[0].oldAddress, undefined)
    assert.ok(!(await health(FIRST_PORT)))

    // A relay its owner started: only once it is stopped.
    const other = join(root, 'bots', 'juno')
    await mkdir(other)
    await writeFile(join(other, 'bot.json'), JSON.stringify(listed[1]))
    rows.push({ ...rows[0], id: 'folder:other', path: other })
    const manual = join(root, 'manual')
    const theirs = join(manual, 'relay.toml')
    await mkdir(manual)
    const program = join(binDir, process.platform === 'win32' ? 'orca-relay.exe' : 'orca-relay')
    const port = FIRST_PORT + 15
    const made = await sys.run(program, ['init', '--path', theirs, '--state-dir', join(manual, 'state'), '--bot-name', 'Juno', '--orca-bot-id', 'e2e-other', '--listen', `127.0.0.1:${port}`], 30000, env)
    assert.equal(made.code, 0, made.stderr)
    const child = spawn(program, ['--config', theirs, '--no-env-file', 'run', '--exit-with-stdin'], { cwd: manual, env, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
    byHand = child
    for (let i = 0; i < 80 && !of(await ask('relay.view'), 'e2e-other')?.relay; i++) await new Promise((r) => setTimeout(r, 250))
    const file = of(await ask('relay.view'), 'e2e-other')!.configFile!
    const state = (view: View) => view.moves?.filter((m) => m.botId === 'e2e-other').map((m) => [m.state, !!m.ready])
    assert.deepEqual(state(await ask('relay.prepareMove', { config: file })), [['waiting', false]])
    await assert.rejects(ask('relay.move', { config: file }), /Stop Juno’s relay first/)
    const ended = new Promise((r) => child.once('exit', r))
    child.stdin.end()
    await ended
    assert.deepEqual(state(await ask('relay.view')), [['waiting', true]])
    const both = await ask('relay.move', { config: file })
    assert.deepEqual([of(both, SHARED)?.bots, state(both)], [['e2e-bot', 'e2e-other'], [['moved', false]]], JSON.stringify(both))
    const theirsAgain = await ask('relay.undoMove', { config: file })
    assert.match(theirsAgain.notice ?? '', /start Juno’s relay the way you did before/)
    assert.deepEqual([of(theirsAgain, SHARED)?.bots, state(theirsAgain)], [['e2e-bot'], []])
    assert.ok((await readdir(manual)).includes('relay.toml'))

    // A bot that leaves for good leaves nothing of its old relay.
    const gone = await ask('relay.removeBot', { botId: 'e2e-bot', keepWebhook: true })
    assert.deepEqual([gone.moves, gone.notice, host.data().storage.moves], [undefined, undefined, {}])
    for (const dir of [configDir, dataDir]) assert.deepEqual(await readdir(join(dir, 'bots')), ['shared'])
  } finally {
    byHand?.kill()
    await worker.deactivate()
  }
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
})

optIn('a move Orca was closed in is taken back at the next start, and the bot has its relay again', { skip }, async () => {
  const { root, host, worker, make } = await scene(() => [{ id: 'e2e-bot', name: 'Nova' }])
  let next: typeof worker | undefined
  try {
    await make()
    const storage = storageOf(worker)
    const { 'e2e-bot': managed } = await storage.get('managed') as unknown as Record<string, Managed>
    // As right after the first step: noted as moving, and not known as a relay of its own any more.
    await storage.set('moves', { [managed.configFile]: { botId: 'e2e-bot', bot: 'Nova', state: 'moving', port: managed.port, managed } } as never)
    await storage.set('managed', {})
    await worker.deactivate()
    next = forSelected(await mountStrict(main, { host }))
    const ask = next.whole.request as (name: string, input?: unknown) => Promise<View>
    let view = await ask('relay.view')
    for (let i = 0; i < 60 && !view.relays[0]?.relay; i++) {
      await new Promise((r) => setTimeout(r, 250))
      view = await ask('relay.view')
    }
    assert.deepEqual([view.relays.map((r) => [r.key, r.link.running, r.link.mode]), view.moves], [[['e2e-bot', true, 'orca']], undefined], next.logs.join('\n'))
    assert.match(view.relays[0].link.moveError ?? '', /did not finish, so it was taken back/)
  } finally {
    await (next ?? worker).deactivate()
  }
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
})

optIn('nothing goes while an undo is stuck, a program holds a file, or the relay ends in the middle of a move', { skip }, async () => {
  const { root, sys, env, rows, host, worker, make } = await scene(() => [{ id: 'e2e-bot', name: 'Nova' }, { id: 'e2e-other', name: 'Juno' }])
  const { configDir, dataDir } = relayPaths(sys)
  const holders: ReturnType<typeof spawn>[] = []
  /** A program that works in this folder: Windows then neither moves nor deletes it. */
  const hold = async (folder: string) => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: folder, stdio: 'ignore', windowsHide: true })
    holders.push(child)
    await new Promise((r) => child.once('spawn', r))
    return async () => {
      const ended = new Promise((r) => child.once('exit', r))
      child.kill()
      await ended
    }
  }
  const windows = process.platform === 'win32'
  try {
    const juno = join(root, 'bots', 'juno')
    await mkdir(juno)
    await writeFile(join(juno, 'bot.json'), JSON.stringify({ id: 'e2e-other', name: 'Juno' }))
    rows.push({ ...rows[0], id: 'folder:other', path: juno })
    const ask = worker.whole.request as (name: string, input?: unknown) => Promise<View & { notice?: string }>
    const of = (view: View, key: string) => view.relays.find((r) => r.key === key)
    const until = async (what: string, ok: () => Promise<unknown>) => {
      for (let i = 0; i < 240; i++) {
        if (await ok()) return
        await new Promise((r) => setTimeout(r, 250))
      }
      assert.fail(`${what}: ${worker.logs.join('\n')}`)
    }
    const sharedPid = async () => JSON.parse(await readFile(join(env.ORCA_RELAY_DISCOVERY_DIR, 'shared.json'), 'utf8')).pid as number
    const there = (path: string) => readFile(path).then(() => true, () => false)

    await make()
    const own = { relay: 'e2e-bot' }
    const found = await worker.request('relay.reviewConnector', { ...own, path: join(import.meta.dirname, '..', '..', 'connectors', 'template') })
    assert.ok('review' in found, JSON.stringify(found))
    const { id, channel } = found.suggest
    await worker.request('relay.saveConnector', { ...own, id, review: found.review.digest, channel, enabled: true })
    await worker.request('relay.saveConnector', { ...own, id, settings: { passphrase: 'invented' }, addAllowed: ['amelia'] })
    const config = of(await ask('relay.view'), 'e2e-bot')!.configFile!
    const data = join(dataDir, 'bots', (await readdir(join(dataDir, 'bots')))[0])
    const sharedData = join(dataDir, 'bots', 'shared')
    const [mine, theirs] = [join(data, 'connectors', id), join(sharedData, 'connectors', id)]
    await mkdir(mine, { recursive: true })
    await writeFile(join(mine, 'login'), 'invented')
    /** In exactly one place. */
    const login = async () => {
      const at = [await there(join(mine, 'login')), await there(join(theirs, 'login'))]
      assert.notEqual(at[0], at[1], `login: ${at}`)
      return at[0] ? 'own' : 'shared'
    }
    const seen = async (key: string) => shownAs(of(await ask('relay.view'), key)!)

    if (windows) {
      // A login in use does not move, and the old relay runs again.
      const release = await hold(mine)
      await assert.rejects(ask('relay.move', { config }), /was not moved.*runs again as before/)
      await release()
      assert.equal(await login(), 'own')
      await until('its own relay runs', async () => of(await ask('relay.view'), 'e2e-bot')?.relay)
    }

    await ask('relay.move', { config, botId: 'e2e-bot' })
    assert.equal(await login(), 'shared')
    // An undo that cannot put the login back.
    await mkdir(mine, { recursive: true })
    await writeFile(join(mine, 'other'), 'x')
    await assert.rejects(ask('relay.undoMove', { config, botId: 'e2e-bot' }), /did not finish/)
    assert.equal(await login(), 'shared')
    await assert.rejects(ask('relay.removeRelay', { relay: SHARED, keepWebhook: true, seen: await seen(SHARED) }), /has not finished/)
    assert.equal(await login(), 'shared')
    // Its record is damaged meanwhile: the relay and the plugin go on by the copy.
    const notes = async () => (await readdir(join(sharedData, 'moves')).catch(() => [])).map((f) => join(sharedData, 'moves', f))
    for (const f of (await notes()).filter((f) => f.endsWith('.json'))) await writeFile(f, '')
    await rm(mine, { recursive: true })
    await ask('relay.undoMove', { config, botId: 'e2e-bot' })
    assert.equal(await login(), 'own')
    assert.equal(of(await ask('relay.view'), 'e2e-bot')?.link.running, true)
    assert.deepEqual(await notes(), [])

    // The same with the copy damaged too: nothing is guessed, and the panel has a way on.
    await ask('relay.move', { config, botId: 'e2e-bot' })
    await mkdir(mine, { recursive: true })
    await writeFile(join(mine, 'other'), 'x')
    await assert.rejects(ask('relay.undoMove', { config, botId: 'e2e-bot' }), /did not finish/)
    assert.equal((await notes()).length, 2)
    for (const f of await notes()) await writeFile(f, '')
    await rm(mine, { recursive: true })
    await assert.rejects(ask('relay.undoMove', { config, botId: 'e2e-bot' }), /Press Set aside/)
    await assert.rejects(ask('relay.removeRelay', { relay: SHARED, keepWebhook: true, seen: await seen(SHARED) }), /Press Set aside/)
    assert.equal(await login(), 'shared')
    await ask('relay.setAsideMoves', { files: (await ask('relay.view')).unreadableMoves })
    assert.equal(await login(), 'own')
    await until('its own relay runs after setting aside', async () => of(await ask('relay.view'), 'e2e-bot')?.relay?.connectors.some((c) => c.id === id))
    assert.deepEqual([(await ask('relay.view')).unreadableMoves, await notes()], [undefined, []])

    // The shared relay is killed in the middle of a move, then of an undo.
    const settled = async () => {
      const view = await ask('relay.view')
      const half = view.moves?.find((m) => m.state === 'moving' || m.state === 'undoing')
      if (half) await ask('relay.undoMove', { config }).catch(() => undefined)
      return !half && view.relays.some((r) => r.bots.includes('e2e-bot') && r.relay)
    }
    const journal = async () => (await readdir(join(sharedData, 'moves')).catch(() => [])).find((f) => f.endsWith('.json'))
    const stage = async () => journal().then(async (f) => f && JSON.parse(await readFile(join(sharedData, 'moves', f), 'utf8')).stage).catch(() => undefined)
    const killIn = async (which: string, act: () => Promise<unknown>) => {
      const pid = await sharedPid()
      const done = act().then(() => 'through', (err: Error) => err.message)
      for (let i = 0; i < 2000 && (await stage()) !== which; i++) await new Promise((r) => setTimeout(r, 5))
      process.kill(pid, 'SIGKILL')
      await done
      await until(`settled after ${which}`, settled)
      const where = await login()
      const view = await ask('relay.view')
      assert.ok(of(view, where === 'own' ? 'e2e-bot' : SHARED)?.bots.includes('e2e-bot'), `${where}: ${JSON.stringify(view.relays)}`)
      return where
    }
    if (await killIn('going', () => ask('relay.move', { config })) === 'own') await ask('relay.move', { config })
    assert.equal(await login(), 'shared')
    if (await killIn('back', () => ask('relay.undoMove', { config })) === 'shared') await ask('relay.undoMove', { config })
    assert.equal(await login(), 'own')

    // Another bot in the shared relay; Nova's own one goes, with a file in use on Windows.
    await ask('relay.create', { botId: 'e2e-other', mode: 'orca' })
    const remove = async (key: string) => ask('relay.removeRelay', { relay: key, keepWebhook: true, seen: await seen(key) })
    const whileHeld = async (key: string, folder: string) => {
      if (windows) {
        const release = await hold(folder)
        await assert.rejects(remove(key), /in use or protected/)
        assert.ok(of(await ask('relay.view'), key)?.link.mode, 'it can be removed again')
        await release()
      }
      return remove(key)
    }
    const left = await whileHeld('e2e-bot', mine)
    assert.deepEqual([left.relays.map((r) => [r.key, r.bots]), left.notice], [[[SHARED, ['e2e-other']]], undefined])
    const inbox = join(sharedData, 'bots')
    const gone = await whileHeld(SHARED, inbox)
    assert.deepEqual([gone.relays, host.data().storage.managed, host.data().storage.moves ?? {}], [[], {}, {}])
    for (const dir of [configDir, dataDir]) assert.deepEqual(await readdir(join(dir, 'bots')), [])
    // Nobody comes back with a new one.
    const again = await ask('relay.create', { botId: 'e2e-bot', mode: 'orca' })
    assert.deepEqual(of(again, SHARED)?.bots, ['e2e-bot'])
    // Notes of a move that was through do not hold its removal back for good either.
    await mkdir(join(sharedData, 'moves'), { recursive: true })
    await writeFile(join(sharedData, 'moves', '0000000000001.json'), '')
    await assert.rejects(remove(SHARED), /Press Set aside/)
    await ask('relay.setAsideMoves', { files: (await ask('relay.view')).unreadableMoves })
    assert.deepEqual((await remove(SHARED)).relays, [])
  } finally {
    for (const child of holders) child.kill()
    await worker.deactivate()
  }
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
})
