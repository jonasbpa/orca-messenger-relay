// Follows a relay's GET /v1/events (server-sent events) and hands each event over. Reconnects
// with a growing pause until stopped.
import type { Fetch } from './relay'

export type RelayEvent = { type: string; [key: string]: unknown }

/** The longest event taken: the relay's are a few hundred bytes, so more is not one of them. */
export const MAX_EVENT_CHARS = 1024 * 1024

/**
 * Reads `data:` lines of an event stream body. Lines end with LF, CRLF or CR (a proxy may rewrite
 * them) and a blank line ends an event; an event over the limit ends the stream with an error.
 */
export async function readEvents(body: ReadableStream<Uint8Array>, onEvent: (e: RelayEvent) => void): Promise<void> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let data: string[] = []
  let size = 0
  const line = (text: string) => {
    if (text.startsWith('data:')) {
      size += text.length
      data.push(text.slice(5).replace(/^ /, ''))
    }
    if (text || !data.length) return
    const json = data.join('\n')
    data = []
    size = 0
    try {
      const event = JSON.parse(json) as RelayEvent
      if (event && typeof event.type === 'string') onEvent(event)
    } catch {
      // Not an event this plugin knows.
    }
  }
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      // A CR at the end may be the first half of a CRLF: it waits for the next chunk.
      const lines = buffer.split(/\r\n|\n|\r(?!$)/)
      buffer = lines.pop() ?? ''
      for (const text of lines) line(text)
      if (size + buffer.length > MAX_EVENT_CHARS) throw new Error('The relay sent an event that is too long.')
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

/** Follows one relay until `signal` aborts. `target` is asked again before each connection: a
 *  local relay gets a new session token at each start. */
export async function follow(
  fetchImpl: Fetch,
  target: () => Promise<{ url: string; token: string } | null>,
  onEvent: (e: RelayEvent) => void,
  signal: AbortSignal,
  sleep: (ms: number) => Promise<void>
): Promise<void> {
  let pause = 1000
  while (!signal.aborted) {
    try {
      const t = await target()
      if (!t || signal.aborted) return
      const res = await fetchImpl(`${t.url}/v1/events`, {
        headers: { authorization: `Bearer ${t.token}`, accept: 'text/event-stream' },
        redirect: 'error',
        signal
      })
      if (res.ok && res.body) {
        pause = 1000
        onEvent({ type: 'connected' })
        await readEvents(res.body, onEvent)
      }
    } catch {
      // Stopped, restarting or gone: try again after a pause.
    }
    if (signal.aborted) return
    onEvent({ type: 'disconnected' })
    await sleep(pause)
    pause = Math.min(pause * 2, 30000)
  }
}
