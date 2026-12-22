import { assert, test } from 'orca/testing'
import { ADMIN, fakeRelay } from './fake-relay'
import { checkToken, connectors, RelayError, relayUrl, saveConnector, splitList, waitForRestart } from './relay'

test('plain http only to this machine, https anywhere, an address only', () => {
  assert.equal(relayUrl(' http://127.0.0.1:7780/ '), 'http://127.0.0.1:7780')
  assert.equal(relayUrl('http://localhost:7780'), 'http://localhost:7780')
  assert.equal(relayUrl('http://[::1]:7780'), 'http://[::1]:7780')
  assert.equal(relayUrl('https://relay.example.internal:7780'), 'https://relay.example.internal:7780')
  for (const bad of [
    'http://10.0.0.5:7780',
    'ftp://127.0.0.1',
    'http://user:pw@127.0.0.1:7780',
    'http://127.0.0.1:7780/v1',
    'http://127.0.0.1:7780?x=1',
    'not a url'
  ]) {
    assert.throws(() => relayUrl(bad), (e: unknown) => e instanceof RelayError)
  }
})

test('admin tokens are long and have no spaces', () => {
  assert.equal(checkToken(` ${ADMIN} `), ADMIN)
  assert.throws(() => checkToken('short'))
  assert.throws(() => checkToken(`${ADMIN} x`))
})

test('lists split on lines and commas', () => {
  assert.deepEqual(splitList('42\n 7 ,\n\n9'), ['42', '7', '9'])
})

test('waits for the relay to answer again after a restart', async () => {
  const relay = fakeRelay()
  relay.down = true
  setTimeout(() => (relay.down = false), 20)
  const info = await waitForRestart(relay.fetch, 'http://127.0.0.1:7780', ADMIN, { firstDelayMs: 0, stepMs: 5, totalMs: 2000 })
  assert.equal(info?.connectors.length, 1)
  relay.down = true
  assert.equal(await waitForRestart(relay.fetch, 'http://127.0.0.1:7780', ADMIN, { firstDelayMs: 0, stepMs: 5, totalMs: 30 }), null)
})

test('an old relay without the endpoint is named as such', async () => {
  const relay = fakeRelay()
  const old = (url: string, init?: RequestInit) =>
    url.endsWith('/v1/connectors') ? Promise.resolve(new Response('{"ok":false,"error":"not found"}', { status: 404 })) : relay.fetch(url, init)
  await assert.rejects(connectors(old, 'http://127.0.0.1:7780', ADMIN), /too old/)
})

test('an older relay that only takes whole lists gets them, from what it has now', async () => {
  const relay = fakeRelay()
  relay.old = true
  const edit = { id: 'telegram', addAllowed: ['7'], removeAllowed: ['42'] }
  assert.equal(await saveConnector(relay.fetch, 'http://127.0.0.1:7780', ADMIN, edit), false)
  assert.deepEqual(relay.calls.at(-1)?.body, { allowed: ['7'] })
})
