// The panel against a stand-in worker: what it shows per focus and what it asks the worker.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import { ADMIN, BOT_TOKEN, relayInfo, telegram } from './fake-relay'
import * as panelModule from './panel'
import type { ConnectorEdit, View } from './protocol'

const bot = { id: 'bot-1', name: 'Nova' }
const linkedView = (over: Partial<Extract<View, { relay: unknown }>> = {}): View => ({
  focus: 'bot',
  bot,
  link: { url: 'http://127.0.0.1:7780' },
  relay: relayInfo([telegram()]),
  error: null,
  ...over
})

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

test('links a relay and never keeps the token in the form', async () => {
  let sent: { botId: string; url: string; token: string } | undefined
  const host = mockHost({
    requests: {
      'relay.view': { focus: 'bot', bot, link: null },
      'relay.link': (input) => {
        sent = input
        return linkedView()
      }
    }
  })
  panel = await mount(panelModule, { host })
  assert.ok(shows(panel, 'No relay linked to Nova'))
  await panel.type({ label: 'Admin token' }, ADMIN)
  await panel.press({ text: 'Link relay' })
  assert.deepEqual(sent, { botId: 'bot-1', url: 'http://127.0.0.1:7780', token: ADMIN })
  assert.ok(panel.find({ text: 'Relay linked.' }))
  assert.ok(shows(panel, 'Telegram'))
  assert.ok(!JSON.stringify(panel.tree()).includes(ADMIN))
  assert.deepEqual(panel.refusals, [])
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
  assert.ok(panel.find({ text: 'Relay online' }))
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
  assert.ok(panel.find({ text: 'Relay offline' }))
  assert.ok(panel.find({ text: 'The relay does not answer.' }))
})
