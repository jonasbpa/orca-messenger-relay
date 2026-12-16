// Runs src/worker.ts's activate(orca) over a mock Orca host and a fake relay.
import { afterEach, assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { ADMIN, BOT_TOKEN, fakeRelay, telegram } from './fake-relay'
import * as main from './worker'

const BOT_HOME = '/home/u/.orca/bots/nova'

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
      ...extra.results
    }
  })
}

function useRelay() {
  const relay = fakeRelay()
  main.deps.fetch = relay.fetch
  main.deps.readFile = async (path) => {
    if (path.replace(/\\/g, '/') === `${BOT_HOME}/bot.json`) return JSON.stringify({ id: 'bot-1', name: 'Nova' })
    throw Object.assign(new Error('missing'), { code: 'ENOENT' })
  }
  main.deps.restartWait = { firstDelayMs: 0, stepMs: 1, totalMs: 200 }
  return relay
}

const linked = { storage: { links: { 'bot-1': { url: 'http://127.0.0.1:7780' } } }, secrets: { 'admin-token:bot-1': ADMIN } }

let stop: (() => Promise<void>) | undefined
afterEach(async () => {
  await stop?.()
  stop = undefined
})

test('outside a bot there is nothing to show', async () => {
  useRelay()
  for (const focus of ['project', 'none'] as const) {
    const worker = await mountWorker(main, { host: host(focus) })
    assert.deepEqual(await worker.request('relay.view'), { focus: 'none' })
    await worker.deactivate()
  }
})

test('a focus Orca cannot name is unknown, not a bot', async () => {
  useRelay()
  const worker = await mountWorker(main, {
    host: host('bot', { results: { 'workspace.list': () => Promise.reject(hostError('unavailable')) } })
  })
  stop = () => worker.deactivate()
  const v = await worker.request('relay.view')
  assert.equal(v.focus, 'unknown')
})

test('a bot without a relay asks to link one; a wrong token is not kept', async () => {
  const relay = useRelay()
  const h = host('bot')
  const worker = await mountWorker(main, { host: h })
  stop = () => worker.deactivate()
  assert.deepEqual(await worker.request('relay.view'), { focus: 'bot', bot: { id: 'bot-1', name: 'Nova' }, link: null })

  await assert.rejects(
    worker.request('relay.link', { botId: 'bot-1', url: 'http://127.0.0.1:7780', token: 'b'.repeat(40) }),
    /refused the admin token/
  )
  await assert.rejects(
    worker.request('relay.link', { botId: 'bot-1', url: 'http://192.168.1.5:7780', token: ADMIN }),
    /needs https/
  )
  assert.deepEqual(h.data().secrets, {})

  const v = await worker.request('relay.link', { botId: 'bot-1', url: 'http://127.0.0.1:7780/', token: ADMIN })
  assert.equal(v.focus === 'bot' && v.link?.url, 'http://127.0.0.1:7780')
  assert.equal(h.data().secrets['admin-token:bot-1'], ADMIN)
  // The token reaches the relay and nothing else; the answer never carries it.
  assert.ok(relay.calls.every((c) => c.path === '/v1/connectors'))
  assert.ok(!JSON.stringify(v).includes(ADMIN))
  assert.deepEqual(worker.refusals, [])
})

test('shows the relay channels and saves an edit', async () => {
  const relay = useRelay()
  const worker = await mountWorker(main, { host: host('bot', linked) })
  stop = () => worker.deactivate()
  const v = await worker.request('relay.view')
  assert.ok(v.focus === 'bot' && v.link && v.relay)
  assert.equal(v.relay?.connectors[0].id, 'telegram')

  const after = await worker.request('relay.saveConnector', {
    botId: 'bot-1',
    id: 'telegram',
    allowed: ['42', '7'],
    token: BOT_TOKEN
  })
  const put = relay.calls.find((c) => c.method === 'PUT')
  assert.deepEqual(put?.body, { allowed: ['42', '7'], token: BOT_TOKEN })
  assert.equal(put?.path, '/v1/connectors/telegram')
  assert.ok(after.focus === 'bot' && after.link && after.relay)
  assert.deepEqual(after.relay?.connectors[0].allowed, ['42', '7'])
  assert.ok(!JSON.stringify(after).includes(BOT_TOKEN))
})

test('saves relay-wide behavior', async () => {
  const relay = useRelay()
  const worker = await mountWorker(main, { host: host('bot', linked) })
  stop = () => worker.deactivate()
  const v = await worker.request('relay.saveSettings', { botId: 'bot-1', echo: false, quietMs: 3000 })
  const put = relay.calls.find((c) => c.method === 'PUT')
  assert.equal(put?.path, '/v1/settings')
  assert.deepEqual(put?.body, { echo: false, quietMs: 3000 })
  assert.ok(v.focus === 'bot' && v.link && v.relay?.settings.quietMs === 3000)
})

test('a refused edit reaches the panel with the relay reason', async () => {
  useRelay()
  const worker = await mountWorker(main, { host: host('bot', linked) })
  stop = () => worker.deactivate()
  await assert.rejects(
    worker.request('relay.saveConnector', { botId: 'bot-1', id: 'telegram', allowed: ['@x'] }),
    /digits only/
  )
})

test('acts only on the bot that is selected', async () => {
  useRelay()
  const worker = await mountWorker(main, { host: host('project', linked) })
  stop = () => worker.deactivate()
  await assert.rejects(worker.request('relay.saveConnector', { botId: 'bot-1', id: 'telegram', enabled: false }), /Another bot/)
  await assert.rejects(worker.request('relay.unlink', { botId: 'bot-1' }), /Another bot/)
})

test('a relay that is down is shown as an error, and forgetting it removes the token', async () => {
  const relay = useRelay()
  relay.down = true
  const h = host('bot', linked)
  const worker = await mountWorker(main, { host: h })
  stop = () => worker.deactivate()
  const v = await worker.request('relay.view')
  assert.ok(v.focus === 'bot' && v.link && v.relay === null && /does not answer/.test(v.error ?? ''))
  const gone = await worker.request('relay.unlink', { botId: 'bot-1' })
  assert.ok(gone.focus === 'bot' && gone.link === null)
  assert.deepEqual(h.data().secrets, {})
  assert.deepEqual(h.data().storage.links, {})
})

test('a new channel is added from its preset', async () => {
  const relay = useRelay()
  relay.info.connectors = []
  const worker = await mountWorker(main, { host: host('bot', linked) })
  stop = () => worker.deactivate()
  const v = await worker.request('relay.saveConnector', {
    botId: 'bot-1',
    id: 'telegram',
    preset: 'telegram',
    enabled: true,
    allowed: ['42'],
    token: BOT_TOKEN
  })
  assert.ok(v.focus === 'bot' && v.link && v.relay?.connectors.length === 1)
  assert.deepEqual(relay.info.connectors[0], telegram({ allowed: ['42'] }))
})
