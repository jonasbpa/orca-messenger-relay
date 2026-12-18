import { createHash } from 'node:crypto'
import { assert, test } from 'orca/testing'
import { detectedAccelerator, writeVerifiedModel } from './transcription'

test('Whisper may name a numbered device and fall back to CPU when initialization fails', () => {
  const use = 'whisper_backend_init_gpu: using CUDA0 backend'
  assert.equal(detectedAccelerator(use), 'CUDA')
  assert.equal(detectedAccelerator(use + '\nwhisper_backend_init_gpu: failed to initialize CUDA0 backend'), null)
  assert.equal(detectedAccelerator('whisper_backend_init_gpu: using Metal backend'), 'Metal')
  assert.equal(detectedAccelerator('whisper_backend_init_gpu: no GPU found'), null)
})

test('streams and verifies a model before it can be published', async () => {
  const fixture = new TextEncoder().encode('synthetic model bytes')
  const expected = { bytes: fixture.byteLength, sha256: createHash('sha256').update(fixture).digest('hex') }
  const saved: number[] = []
  const written: number[] = []
  const writer = { writeFile: async (data: unknown) => { saved.push(...(data as Uint8Array)) } }
  const signal = new AbortController().signal
  await writeVerifiedModel(new Response(fixture), writer, expected, signal, (size) => written.push(size))
  assert.deepEqual(saved, [...fixture])
  assert.equal(written.at(-1), fixture.byteLength)
  await assert.rejects(writeVerifiedModel(new Response(fixture), writer, { ...expected, sha256: '0'.repeat(64) }, signal, () => {}), /checksum/)
  await assert.rejects(writeVerifiedModel(new Response(fixture), writer, { ...expected, bytes: 1 }, signal, () => {}), /exceeded/)
  const abort = new AbortController()
  abort.abort()
  await assert.rejects(writeVerifiedModel(new Response(fixture), writer, expected, abort.signal, () => {}), /abort/i)
})
