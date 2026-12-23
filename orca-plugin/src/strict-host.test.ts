// The stricter host the other tests use: that it refuses what Orca refuses, both ways.
import { assert, test } from 'orca/testing'
import { isJson, mountStrict, throughOrca } from './strict-host'

const VALUES: [string, unknown][] = [
  ['null', null], ['text', 'x'], ['a number', 1.5], ['a flag', false], ['a list', [1, ['a', null]]], ['an object', { a: { b: [] } }],
  ['a field left undefined', { a: undefined }], ['one further down', { a: [{ b: undefined }] }], ['undefined in a list', [undefined]],
  ['not a number', { a: NaN }], ['no end', { a: Infinity }], ['a function', { a: () => 1 }], ['a big integer', { a: 1n }]
]

test('the rule the panel tests use is the one of Orca', async () => {
  for (const [name, value] of VALUES) {
    let asked = false
    const passed = await throughOrca('x', value, undefined, () => { asked = true }).then(() => true, (err) => {
      assert.equal((err as Error).message, 'input: Invalid input', name)
      return false
    })
    assert.equal(passed, isJson(value), name)
    assert.equal(asked, passed, `${name}: the worker is asked only when Orca passes it on`)
  }
})

test('an answer that is not JSON fails after the worker did its work', async () => {
  let ran = 0
  const worker = await mountStrict({
    default: (orca) => {
      orca.panels.handle('bad' as never, (() => { ran++; return { notice: undefined } }) as never)
      orca.panels.handle('good' as never, (() => ({ notice: null })) as never)
      orca.panels.handle('throws' as never, (() => { throw Object.assign(new Error('its own reason'), { code: 'conflict' }) }) as never)
    }
  })
  const request = worker.request as (name: string, input?: unknown) => Promise<unknown>
  await assert.rejects(request('bad'), /bad answered with a non-JSON value/)
  assert.equal(ran, 1)
  assert.deepEqual(await request('good'), { notice: null })
  await assert.rejects(request('throws'), /^Error: its own reason$/)
  await worker.deactivate()
})
