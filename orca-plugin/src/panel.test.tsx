// The panel against a stand-in worker: what it shows per focus and what it asks the worker.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import { ADMIN, BOT_TOKEN, relayInfo, telegram } from './fake-relay'
import * as panelModule from './panel'
import type { ConnectorEdit, Setup, View } from './protocol'

const bot = { id: 'bot-1', name: 'Nova' }
const setup = (over: Partial<Setup> = {}): Setup => ({
  binary: '/home/u/.local/bin/orca-relay',
  binaryVersion: '0.3.0',
  version: '0.3.0',
  canInstall: true,
  candidates: [],
  ...over
})
const linkedView = (over: Partial<Extract<View, { relay: unknown }>> = {}): View => ({
  focus: 'bot',
  bot,
  link: { url: 'http://127.0.0.1:7781', kind: 'local', mode: null, running: true },
  relay: relayInfo([telegram()]),
  error: null,
  setup: setup(),
  ...over
})
const unlinked = (over: Partial<Setup> = {}): View => ({ focus: 'bot', bot, link: null, setup: setup(over) })

/** Whether the drawn tree shows this text anywhere (titles and values included). */
const shows = (p: TestPanel, text: string) => JSON.stringify(p.tree()).includes(text)

let panel: TestPanel | undefined
afterEach(async () => {
  await panel?.unmount()
  panel = undefined
})

test('outside a bot it only asks to select one', async () => {
  panel = await mount(panelModule, { host: mockHost({ requests: { 'relay.view': { focus: 'none' } } }) })
  assert.ok(shows(panel, 'Select a bot'))
  assert.equal(panel.find({ text: 'Link relay' }), null)
  assert.deepEqual(panel.errors, [])
})

test('a bot without a relay: install, then set up in the chosen mode', async () => {
  const asked: unknown[] = []
  let view = unlinked({ binary: null })
  const host = mockHost({
    requests: {
      'relay.view': () => view,
      'relay.install': (input) => {
        asked.push(['install', input])
        view = unlinked()
        return view
      },
      'relay.create': (input) => {
        asked.push(['create', input])
        return linkedView({ link: { url: 'http://127.0.0.1:7781', kind: 'local', mode: 'orca', running: true } })
      }
    }
  })
  panel = await mount(panelModule, { host })
  assert.ok(shows(panel, 'Nova has no relay yet'))
  await panel.press({ text: 'Install relay' })
  assert.deepEqual(asked, [['install', { botId: 'bot-1' }]])
  assert.ok(shows(panel, 'Set up a relay for Nova'))
  assert.equal(panel.valueOf({ label: 'How it runs' }), 'service')
  await panel.select({ label: 'How it runs' }, 'orca')
  await panel.press({ text: 'Set up relay' })
  assert.deepEqual(asked[1], ['create', { botId: 'bot-1', mode: 'orca' }])
  assert.ok(shows(panel, 'Runs inside Orca.'))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('one click links a relay already running on this computer', async () => {
  let paired: unknown
  const host = mockHost({
    requests: {
      'relay.view': unlinked({ candidates: [{ url: 'http://127.0.0.1:7790', botName: 'The bot', version: '0.3.0' }] }),
      'relay.pair': (input) => {
        paired = input
        return linkedView()
      }
    }
  })
  panel = await mount(panelModule, { host })
  await panel.press({ role: 'button', text: /The bot/ })
  assert.deepEqual(paired, { botId: 'bot-1', url: 'http://127.0.0.1:7790' })
  assert.ok(panel.find({ text: 'Relay linked to Nova.' }))
})

test('links a relay on another machine and never keeps the token in the form', async () => {
  let sent: { botId: string; url: string; token: string } | undefined
  const host = mockHost({
    requests: {
      'relay.view': unlinked(),
      'relay.linkRemote': (input) => {
        sent = input
        return linkedView({ link: { url: 'https://relay.example.internal:7780', kind: 'remote', mode: null, running: true } })
      }
    }
  })
  panel = await mount(panelModule, { host })
  await panel.toggle({ label: 'Relay on another machine' })
  await panel.type({ label: 'Relay URL' }, 'https://relay.example.internal:7780', { replace: true })
  await panel.type({ label: 'Admin token' }, ADMIN)
  await panel.press({ text: 'Link relay' })
  assert.deepEqual(sent, { botId: 'bot-1', url: 'https://relay.example.internal:7780', token: ADMIN })
  assert.ok(shows(panel, 'Telegram'))
  assert.ok(!JSON.stringify(panel.tree()).includes(ADMIN))
  assert.deepEqual(panel.refusals, [])
})

test('switches how a relay set up by the panel runs, and stops it', async () => {
  const asked: unknown[] = []
  const managed = (mode: 'orca' | 'service', running = true) =>
    linkedView({ link: { url: 'http://127.0.0.1:7781', kind: 'local', mode, running } })
  const host = mockHost({
    requests: {
      'relay.view': managed('orca'),
      'relay.setMode': (input) => {
        asked.push(input)
        return managed('service')
      },
      'relay.stop': (input) => {
        asked.push(input)
        return managed('service', false)
      }
    }
  })
  panel = await mount(panelModule, { host })
  await panel.toggle({ label: 'Relay' })
  await panel.select({ label: 'How it runs' }, 'service')
  assert.ok(shows(panel, 'Runs at logon as a service.'))
  await panel.press({ text: 'Stop' })
  assert.deepEqual(asked, [{ botId: 'bot-1', mode: 'service' }, { botId: 'bot-1' }])
})

test('pastes the webhook once; it is never shown back', async () => {
  let saved: unknown
  const info = relayInfo([telegram()])
  info.webhook.configured = false
  info.settings.webhookUrl = false
  const host = mockHost({
    requests: {
      'relay.view': linkedView({ relay: info }),
      'relay.saveSettings': (input) => {
        saved = input
        return linkedView()
      }
    }
  })
  panel = await mount(panelModule, { host })
  await panel.type({ label: 'Webhook URL' }, 'https://hooks.example.invalid/x')
  await panel.type({ label: 'Signing secret' }, 'whsec_dGVzdA==')
  await panel.press({ text: 'Save webhook' })
  assert.deepEqual(saved, { botId: 'bot-1', webhookUrl: 'https://hooks.example.invalid/x', webhookSigningKey: 'whsec_dGVzdA==' })
  assert.ok(!shows(panel, 'hooks.example.invalid'))
})

test('a change the worker reports refreshes the panel', async () => {
  let calls = 0
  const host = mockHost({ requests: { 'relay.view': () => (calls++, linkedView()) } })
  panel = await mount(panelModule, { host })
  const before = calls
  await panel.post('relay.changed', {})
  assert.ok(calls > before)
})

test('shows channels and edits the allowlist and token', async () => {
  const edits: ConnectorEdit[] = []
  const host = mockHost({
    requests: {
      'relay.view': linkedView(),
      'relay.saveConnector': (edit) => {
        edits.push(edit)
        return linkedView({ relay: relayInfo([telegram({ allowed: ['42', '7'] })]) })
      }
    }
  })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: 'Connected' }))
  assert.ok(panel.find({ text: 'Relay running' }))
  await panel.press({ text: 'Edit' })
  await panel.type({ label: 'Telegram user ids' }, '42\n7', { replace: true })
  await panel.type({ label: 'Bot token' }, BOT_TOKEN)
  await panel.press({ text: 'Save' })
  assert.deepEqual(edits, [{ botId: 'bot-1', id: 'telegram', allowed: ['42', '7'], token: BOT_TOKEN }])
  assert.ok(panel.find({ text: /Saved\./ }))
  assert.ok(shows(panel, '42, 7'))
  assert.ok(!JSON.stringify(panel.tree()).includes(BOT_TOKEN))
  assert.deepEqual(panel.errors, [])
})

test('the switch turns a channel off', async () => {
  const edits: ConnectorEdit[] = []
  const host = mockHost({
    requests: {
      'relay.view': linkedView(),
      'relay.saveConnector': (edit) => {
        edits.push(edit)
        return linkedView({ relay: relayInfo([telegram({ enabled: false })]) })
      }
    }
  })
  panel = await mount(panelModule, { host })
  await panel.toggle({ label: 'Enabled' })
  assert.deepEqual(edits, [{ botId: 'bot-1', id: 'telegram', enabled: false }])
  assert.ok(panel.find({ text: 'Off' }))
})

test('adds a WhatsApp channel from its preset', async () => {
  const edits: ConnectorEdit[] = []
  const host = mockHost({
    requests: {
      'relay.view': linkedView({ relay: relayInfo([]) }),
      'relay.saveConnector': (edit) => {
        edits.push(edit)
        return linkedView()
      }
    }
  })
  panel = await mount(panelModule, { host })
  await panel.press({ text: 'Add channel' })
  await panel.select({ label: 'Channel' }, 'whatsmeow')
  assert.equal(panel.find({ label: 'Bot token' }), null)
  await panel.type({ label: 'Phone numbers' }, '15550100')
  await panel.press({ role: 'button', text: 'Add channel' })
  assert.deepEqual(edits, [
    { botId: 'bot-1', id: 'whatsapp', preset: 'whatsmeow', allowed: ['15550100'], enabled: true }
  ])
})

test('a second WhatsApp channel gets a free id and the channel in use is marked', async () => {
  const edits: ConnectorEdit[] = []
  const whatsapp = telegram({ id: 'whatsapp', kind: 'external', channel: 'whatsapp', preset: 'whatsmeow', enabled: false })
  const host = mockHost({
    requests: {
      'relay.view': linkedView({ relay: relayInfo([telegram(), whatsapp]) }),
      'relay.saveConnector': (edit) => {
        edits.push(edit)
        return linkedView()
      }
    }
  })
  panel = await mount(panelModule, { host })
  await panel.press({ text: 'Add channel' })
  // Telegram is on, so the form starts on WhatsApp.
  assert.equal(panel.valueOf({ label: 'Channel' }), 'whatsmeow')
  assert.ok(shows(panel, 'Telegram (already on)'))
  await panel.select({ label: 'Channel' }, 'whatsapp-rust')
  await panel.press({ role: 'button', text: 'Add channel' })
  assert.equal(edits[0].id, 'whatsapp-2')
  assert.equal(edits[0].preset, 'whatsapp-rust')
})

test('lets the bot into a seen group, only when mentioned', async () => {
  const edits: ConnectorEdit[] = []
  const seen = [{ id: '-1001', name: 'Team', lastSeen: 1 }, { id: '-1002', name: 'Family', lastSeen: 1 }]
  const host = mockHost({
    requests: {
      'relay.view': linkedView({ relay: relayInfo([telegram({ seenGroups: seen })]) }),
      'relay.saveConnector': (edit) => {
        edits.push(edit)
        return linkedView({
          relay: relayInfo([
            telegram({ seenGroups: seen, groups: { mode: 'mentions', allowed: ['-1001', '-1003'], senders: 'allowed' } })
          ])
        })
      }
    }
  })
  panel = await mount(panelModule, { host })
  await panel.press({ text: 'Edit' })
  await panel.select({ label: 'Groups' }, 'mentions')
  await panel.toggle({ label: 'Team' })
  await panel.type({ label: 'Other group ids' }, '-1003')
  await panel.press({ text: 'Save' })
  assert.deepEqual(edits, [
    {
      botId: 'bot-1',
      id: 'telegram',
      allowed: ['42'],
      groups: 'mentions',
      allowedGroups: ['-1001', '-1003']
    }
  ])
  assert.ok(shows(panel, 'Team, -1003 (when mentioned, allowed people)'))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
})

test('connectors without groups show no group settings', async () => {
  const wa = telegram({ id: 'whatsapp', kind: 'whatsapp-rust', channel: 'whatsapp', preset: 'whatsapp-rust', groupsSupported: false })
  panel = await mount(panelModule, { host: mockHost({ requests: { 'relay.view': linkedView({ relay: relayInfo([wa]) }) } }) })
  assert.ok(!shows(panel, 'Groups'))
  await panel.press({ text: 'Edit' })
  assert.equal(panel.find({ label: 'Groups' }), null)
})

test('changes relay-wide behavior', async () => {
  const edits: unknown[] = []
  const host = mockHost({
    requests: {
      'relay.view': linkedView(),
      'relay.saveSettings': (edit) => {
        edits.push(edit)
        return linkedView()
      }
    }
  })
  panel = await mount(panelModule, { host })
  await panel.toggle({ label: 'Reply to voice notes with their transcript' })
  await panel.select({ label: 'Wait for more messages before sending them to the bot' }, '3000')
  assert.deepEqual(edits, [
    { botId: 'bot-1', echo: false },
    { botId: 'bot-1', quietMs: 3000 }
  ])
})

test('channels set by the environment cannot be edited; worker errors are shown', async () => {
  const host = mockHost({
    requests: {
      'relay.view': linkedView({ relay: relayInfo([telegram({ envManaged: true })]) })
    }
  })
  panel = await mount(panelModule, { host })
  assert.equal(panel.find({ text: 'Edit' }), null)
  assert.ok(panel.find({ text: /RELAY_\* variables/ }))

  await panel.unmount()
  panel = await mount(panelModule, {
    host: mockHost({ requests: { 'relay.view': linkedView({ relay: null, error: 'The relay does not answer.' }) } })
  })
  assert.ok(panel.find({ text: 'Relay not answering' }))
  assert.ok(panel.find({ text: 'The relay does not answer.' }))
})
