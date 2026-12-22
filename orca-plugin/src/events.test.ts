// The relay's event stream: every line ending the format allows, split anywhere, and bounded.
import { assert, test } from 'orca/testing'
import { MAX_EVENT_CHARS, readEvents, type RelayEvent } from './events'

function stream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    }
  })
}

async function events(chunks: string[]): Promise<RelayEvent[]> {
  const seen: RelayEvent[] = []
  await readEvents(stream(chunks), (e) => seen.push(e))
  return seen
}

const EXPECTED = [{ type: 'state', id: 'telegram' }, { type: 'outbox', pending: 2 }]

test('events are read whatever line ending a proxy leaves, wherever the chunks split', async () => {
  const text = ': hello\n\nevent: relay\ndata: {"type":"state",\ndata: "id":"telegram"}\n\ndata:{"type":"outbox","pending":2}\n\n'
  for (const end of ['\n', '\r\n', '\r']) {
    // The last CR of a stream may still be half a CRLF, so a comment line follows it.
    const sent = `${text}: end\n`.replace(/\n/g, end)
    assert.deepEqual(await events([sent]), EXPECTED)
    assert.deepEqual(await events([...sent]), EXPECTED)
  }
})

test('text that is not an event is skipped, and an event over the limit ends the stream', async () => {
  assert.deepEqual(await events(['data: not json\n\ndata: {"no":"type"}\n\ndata: {"type":"ok"}\n\n']), [{ type: 'ok' }])
  const half = 'x'.repeat(MAX_EVENT_CHARS / 2 + 1)
  await assert.rejects(events([half, half]), /too long/)
  await assert.rejects(events([`data: ${half}\n`, `data: ${half}\n`]), /too long/)
})
