// `orca plugin check` renders the panel once per scenario, each with a stand-in worker answer.
import { defineCheck } from 'orca/testing'
import { relayInfo, telegram } from './fake-relay'
import type { RelayInfo, Setup, View } from './protocol'

const bot = { id: 'bot-1', name: 'Nova' }
const setup = (over: Partial<Setup> = {}): Setup => ({
  binary: '/home/u/.local/bin/orca-relay',
  binaryVersion: '0.3.0',
  version: '0.3.0',
  canInstall: true,
  candidates: [],
  ...over
})
const linked = (relay: RelayInfo | null, error: string | null = null): View => ({
  focus: 'bot',
  bot,
  link: { url: 'http://127.0.0.1:7781', kind: 'local', mode: 'service', running: relay !== null },
  relay,
  error,
  setup: setup()
})

export default defineCheck({
  noBot: { requests: { 'relay.view': { focus: 'none' } } },
  notInstalled: { requests: { 'relay.view': { focus: 'bot', bot, link: null, setup: setup({ binary: null }) } } },
  notLinked: {
    requests: {
      'relay.view': {
        focus: 'bot',
        bot,
        link: null,
        setup: setup({ candidates: [{ url: 'http://127.0.0.1:7790', botName: 'The bot', version: '0.3.0' }] })
      }
    }
  },
  linked: {
    requests: {
      'relay.view': linked(
        relayInfo([
          telegram({
            groups: { mode: 'mentions', allowed: ['-1001'], senders: 'allowed' },
            seenGroups: [
              { id: '-1001', name: 'Team', lastSeen: 1 },
              { id: '-1002', name: 'Book club', lastSeen: 1 }
            ]
          }),
          {
            ...telegram({ id: 'whatsapp', kind: 'external', channel: 'whatsapp', preset: 'whatsmeow' }),
            allowed: ['15550100'],
            secrets: {},
            state: 'pairing'
          }
        ])
      )
    }
  },
  stopped: { requests: { 'relay.view': linked(null) } }
})
