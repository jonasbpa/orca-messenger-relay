// Follows a relay's GET /v1/events (server-sent events) and hands each event over. Reconnects
// with a growing pause until stopped.
import type { Fetch } from './relay'

export type RelayEvent = { type: string; [key: string]: unknown }

/** Reads `data:` lines of an event stream body. */
export async function readEvents(body: ReadableStream<Uint8Array>, onEvent: (e: RelayEvent) => void): Promise<void> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return
    buffer += decoder.decode(value, { stream: true })
    let end: number
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n')
      if (!data) continue
      try {
        const event = JSON.parse(data) as RelayEvent
        if (event && typeof event.type === 'string') onEvent(event)
      } catch {
        // Not an event this plugin knows.
      }
    }
  }
}

/** Follows one relay until `signal` aborts. */
export async function follow(
  fetchImpl: Fetch,
  url: string,
  token: string,
  onEvent: (e: RelayEvent) => void,
  signal: AbortSignal,
  sleep: (ms: number) => Promise<void>
): Promise<void> {
  let pause = 1000
  while (!signal.aborted) {
    try {
      const res = await fetchImpl(`${url}/v1/events`, {
        headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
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
