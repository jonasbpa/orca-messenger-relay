// For the tests: a view as the bot selected in Orca has it. Most tests are about one bot and its
// own relay; those about the whole list read the view itself.
import type { PluginRequests } from 'orca'
import type { TestWorker } from 'orca/testing'
import type { Bot, LeftRelay, LinkInfo, RelayInfo, Setup, View } from './protocol'
import { botView } from './shown'

export type SelectedView = { left?: LeftRelay[] } & (
  | { focus: 'none' }
  | { focus: 'unknown'; reason: string }
  | { focus: 'bot'; bot: Bot; link: null; setup: Setup }
  | { focus: 'bot'; bot: Bot; link: LinkInfo; relay: RelayInfo | null; error: string | null; setup: Setup }
)

export function selectedView(view: View): SelectedView {
  const { selected, reason, bots: _bots, relays: _relays, setup: _setup, left, ...more } = view
  const rest = { ...more, ...(left ? { left } : {}) }
  const v = botView(view, selected)
  if (!v) return reason === undefined ? { ...rest, focus: 'none' } : { ...rest, focus: 'unknown', reason }
  const { row, ...shown } = v
  return { ...rest, focus: 'bot', ...shown } as SelectedView
}

type Shown<T> = T extends View ? SelectedView & Omit<T, keyof View> : T
export type SelectedWorker = Omit<TestWorker, 'request'> & {
  /** The worker itself, whose views name every bot and relay. */
  whole: TestWorker
  request<N extends keyof PluginRequests>(name: N, input?: PluginRequests[N] extends { input: infer I } ? I : undefined, caller?: { panel?: string }): Promise<Shown<PluginRequests[N]['output']>>
}

/** The worker, with every view it answers as the selected bot has it. */
export function forSelected(worker: TestWorker): SelectedWorker {
  const ask = worker.request.bind(worker) as (name: string, input?: unknown, caller?: unknown) => Promise<unknown>
  return Object.assign(Object.create(worker), {
    whole: worker,
    request: async (name: string, input?: unknown, caller?: unknown) => {
      const answer = await ask(name, input, caller) as View | null
      return answer && typeof answer === 'object' && 'relays' in answer ? selectedView(answer) : answer
    }
  }) as SelectedWorker
}
