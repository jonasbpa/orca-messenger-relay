import { assert, test } from 'orca/testing'
import { recommendWhisper, type ModelGoal, type ModelId, type WhisperHardware } from './transcription-models'

const GiB = 1024 ** 3
const facts = (ram: number, cpuThreads: number): WhisperHardware => ({
  cpuThreads, usableMemoryBytes: ram * GiB, availableDiskBytes: 10 * GiB
})

test('each Whisper tier can be recommended on a suitable host', () => {
  const cases: [number, number, ModelGoal, ModelId][] = [
    [1, 1, 'balanced', 'tiny'],
    [2, 2, 'balanced', 'base'],
    [3, 4, 'balanced', 'small'],
    [5, 6, 'quality', 'medium'],
    [6, 8, 'balanced', 'large-v3-turbo'],
    [8, 12, 'quality', 'large-v3']
  ]
  for (const [ram, cpu, goal, id] of cases) {
    assert.equal(recommendWhisper(facts(ram, cpu), 'pt', goal, []).id, id)
  }
})

test('verified acceleration, installed models, language and unknown resources affect recommendations', () => {
  const turbo = { id: 'large-v3-turbo' as const, path: '/somewhere/turbo.bin', name: 'turbo.bin', bytes: 1624555275 }
  assert.equal(recommendWhisper(facts(8, 12), 'auto', 'quality', [turbo], turbo.path).path, turbo.path)
  const englishOnly = { ...turbo, englishOnly: true }
  assert.equal(recommendWhisper(facts(8, 12), 'pt', 'quality', [englishOnly], turbo.path).path, undefined)
  const hardware = facts(8, 2)
  assert.equal(recommendWhisper(hardware, 'auto', 'speed', []).id, 'base')
  hardware.accelerator = { backend: 'CUDA', availableMemoryBytes: 6 * GiB }
  assert.equal(recommendWhisper(hardware, 'auto', 'speed', [turbo]).id, 'large-v3-turbo')
  hardware.availableDiskBytes = GiB / 10
  assert.equal(recommendWhisper(hardware, 'auto', 'speed', []).id, 'tiny')
  assert.equal(recommendWhisper(hardware, 'auto', 'speed', [turbo]).path, turbo.path)
  hardware.usableMemoryBytes = null
  assert.equal(recommendWhisper(hardware, 'auto', 'quality', [turbo]).id, 'tiny')
})
