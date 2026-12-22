// The bot's relay tools are registered through Orca's CLI, and only the one named orca-relay is ever changed.
import { assert, test } from 'orca/testing'
import { ensureRelayTool, removeRelayTool, toolCommand } from './bot-tools'
import { fakeSys } from './fake-sys'

function withCli(own: Record<string, unknown>[]) {
  const sys = fakeSys(async () => new Response('{}'))
  sys.env.ORCA_CLI_COMMAND = '/opt/orca/bin/orca'
  sys.files.set('/opt/orca/bin/orca', 'cli')
  const calls: string[][] = []
  sys.run = async (program, args) => {
    calls.push(args)
    const result = args[2] === 'add' || args[2] === 'rm' ? {} : { own, inherited: [] }
    return { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' }
  }
  return { sys, calls }
}

test('the relay tool is added when the bot has none, and left alone when it is the same', async () => {
  const command = toolCommand('/home/u/.local/share/orca-relay/bin/orca-relay', 'bot-1')
  assert.equal(command, '"/home/u/.local/share/orca-relay/bin/orca-relay" mcp --bot bot-1')
  const none = withCli([{ name: 'notion', command: 'npx', args: ['-y', 'notion'] }])
  assert.equal(await ensureRelayTool(none.sys, 'bot-1', command), 'added')
  assert.deepEqual(none.calls.at(-1)?.slice(0, 7), ['bot', 'tools', 'add', command, '--name', 'orca-relay', '--bot'])
  const same = withCli([{ name: 'orca-relay', command: '/home/u/.local/share/orca-relay/bin/orca-relay', args: ['mcp', '--bot', 'bot-1'] }])
  assert.equal(await ensureRelayTool(same.sys, 'bot-1', command), 'present')
  assert.equal(same.calls.length, 1)
})

test('a moved relay program replaces only the orca-relay tool', async () => {
  // Orca's CLI lists a tool's command line as `detail`.
  const listed = withCli([{ name: 'orca-relay', detail: '/home/u/orca-relay mcp --bot bot-1', remote: false }])
  assert.equal(await ensureRelayTool(listed.sys, 'bot-1', toolCommand('/home/u/orca-relay', 'bot-1')), 'present')
  const moved = withCli([{ name: 'orca-relay', detail: '/old/orca-relay mcp', remote: false }, { name: 'notion', detail: 'npx notion' }])
  assert.equal(await ensureRelayTool(moved.sys, 'bot-1', toolCommand('/new/orca-relay', 'bot-1')), 'replaced')
  assert.deepEqual(moved.calls.map((c) => c.slice(0, 4)), [
    ['bot', 'tools', '--bot', 'bot-1'],
    ['bot', 'tools', 'rm', 'orca-relay'],
    ['bot', 'tools', 'add', '"/new/orca-relay" mcp --bot bot-1']
  ])
})

test('removing takes back the relay tool only', async () => {
  const ours = withCli([{ name: 'orca-relay', detail: '"C:\\\\Users\\\\u\\\\orca-relay.exe" mcp --bot bot-1' }])
  assert.equal(await removeRelayTool(ours.sys, 'bot-1'), true)
  assert.deepEqual(ours.calls.at(-1)?.slice(0, 4), ['bot', 'tools', 'rm', 'orca-relay'])
  for (const own of [[], [{ name: 'orca-relay', detail: 'npx something-else' }], [{ name: 'notion', detail: 'orca-relay mcp' }]]) {
    const other = withCli(own)
    assert.equal(await removeRelayTool(other.sys, 'bot-1'), false)
    assert.equal(other.calls.length, 1)
  }
})

test('without Orca\'s CLI nothing is registered and the reason is given', async () => {
  const sys = fakeSys(async () => new Response('{}'))
  await assert.rejects(ensureRelayTool(sys, 'bot-1', toolCommand('/x/orca-relay', 'bot-1')), /orca bot tools: .*not found/)
})
