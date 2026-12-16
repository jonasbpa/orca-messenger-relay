// `orca plugin check` renders the panel once per scenario, each with a stand-in worker answer.
import { defineCheck } from 'orca/testing'
import { relayInfo, telegram } from './fake-relay'
import type { View } from './protocol'

const bot = { id: 'bot-1', name: 'Nova' }
const linked = (relay: View extends infer V ? (V extends { relay: infer R } ? R : never) : never, error: string | null = null): View => ({
  focus: 'bot',
  bot,
  link: { url: 'http://127.0.0.1:7780' },
  relay,
  error
})

export default defineCheck({
  noBot: { requests: { 'relay.view': { focus: 'none' } } },
  notLinked: { requests: { 'relay.view': { focus: 'bot', bot, link: null } } },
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
  offline: { requests: { 'relay.view': linked(null, 'The relay does not answer at http://127.0.0.1:7780. Is it running?') } }
})
