// Which published release the panel offers: newer than the relay, or the same version to leave a local build.
import { assert, test } from 'orca/testing'
import { fakeSys } from './fake-sys'
import { relayUpgradeRelease } from './local'
import { localBuild } from './panel/logic'
import type { RelayInfo } from './protocol'

function published(version: string) {
  const sys = fakeSys(async () => new Response('{}'))
  const name = `orca-relay-${version}-x86_64-unknown-linux-gnu.tar.gz`
  sys.http.set('https://api.github.com/', async () => new Response(JSON.stringify({
    tag_name: `v${version}`,
    assets: [{ name, digest: `sha256:${'cd'.repeat(32)}`, browser_download_url: `https://github.com/jonasbpa/orca-messenger-relay/releases/download/v${version}/${name}` }]
  })))
  return sys
}

test('a local build is offered the official release of its own version; an official one only a newer release', async () => {
  const sys = published('0.3.1')
  assert.equal(await relayUpgradeRelease(sys, '0.3.1', '0.3.0'), null)
  assert.equal((await relayUpgradeRelease(sys, '0.3.1', '0.3.0', true))?.version, '0.3.1')
  assert.equal((await relayUpgradeRelease(sys, '0.3.0', '0.3.0'))?.version, '0.3.1')
  // Never back to an older release.
  assert.equal(await relayUpgradeRelease(sys, '0.3.2', '0.3.0', true), null)
})

test('the panel marks a relay only when it says it is a local build', () => {
  const relay = { version: '0.3.1' } as RelayInfo
  assert.equal(localBuild(relay), null)
  assert.equal(localBuild({ ...relay, build: { official: true, release: 'v0.3.1' } }), null)
  assert.deepEqual(localBuild({ ...relay, build: { official: false, release: null, executable: '/home/u/build/orca-relay' } }),
    { title: 'Local build, not an official release: /home/u/build/orca-relay', path: '/home/u/build/orca-relay' })
  assert.deepEqual(localBuild({ ...relay, build: { official: false, release: null } }), { title: 'Local build, not an official release', path: null })
})
