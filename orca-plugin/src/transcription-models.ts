// Pinned upstream GGML files. Sizes and SHA-256 digests come from the revision's LFS metadata.
export const MODEL_REVISION = '5359861c739e955e79d9a303bcbc70fb988958b1'
export const WHISPER_MODELS = [
  { id: 'tiny', label: 'Tiny', bytes: 77691713, sha256: 'be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21', ram: 1, threads: 1 },
  { id: 'base', label: 'Base', bytes: 147951465, sha256: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe', ram: 2, threads: 2 },
  { id: 'small', label: 'Small', bytes: 487601967, sha256: '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b', ram: 3, threads: 4 },
  { id: 'medium', label: 'Medium', bytes: 1533763059, sha256: '6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208', ram: 5, threads: 6 },
  { id: 'large-v3-turbo', label: 'Large v3 Turbo', bytes: 1624555275, sha256: '1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69', ram: 6, threads: 8 },
  { id: 'large-v3', label: 'Large v3', bytes: 3095033483, sha256: '64d182b440b98d5203c4f9bd541544d84c605196c4f7b845dfa11fb23594d1e2', ram: 8, threads: 12 }
] as const

export type ModelId = (typeof WHISPER_MODELS)[number]['id']
export type ModelGoal = 'balanced' | 'speed' | 'quality'
export type ModelFile = { path: string; name: string; bytes: number; id?: ModelId; englishOnly?: boolean }
export type WhisperHardware = {
  cpuThreads: number | null
  usableMemoryBytes: number | null
  availableDiskBytes: number | null
  /** Only set for a backend confirmed in the selected whisper.cpp runtime. */
  accelerator?: { backend: string; availableMemoryBytes: number | null }
}
export const MODEL_DISK_RESERVE = 64 * 1024 ** 2
const GiB = 1024 ** 3
const priorities = {
  speed: ['large-v3-turbo', 'base', 'tiny', 'small', 'medium', 'large-v3'],
  balanced: ['large-v3-turbo', 'medium', 'small', 'base', 'tiny', 'large-v3'],
  quality: ['large-v3', 'medium', 'large-v3-turbo', 'small', 'base', 'tiny']
} as const

/** Resource thresholds are conservative guidance, never speed or quality guarantees. */
export function recommendWhisper(
  hardware: WhisperHardware,
  language: string,
  goal: ModelGoal,
  files: ModelFile[],
  activeModel?: string | null
): { id: ModelId; path?: string; reason: string } {
  const memory = hardware.usableMemoryBytes
  const available = hardware.availableDiskBytes
  const cpu = hardware.cpuThreads
  if (memory === null || cpu === null) {
    const tiny = files.find((f) => f.id === 'tiny' && (!f.englishOnly || language === 'en'))
    return { id: 'tiny', path: tiny?.path, reason: 'Hardware is partly unknown. Start with the smallest multilingual model.' }
  }
  const models = priorities[goal].map((id) => WHISPER_MODELS.find((m) => m.id === id)!)
  const usableFiles = files.filter((f) => !f.englishOnly || language === 'en')
  const accelMemory = hardware.accelerator?.availableMemoryBytes ?? 0
  const fits = (m: (typeof WHISPER_MODELS)[number]) =>
    memory >= m.ram * GiB && (cpu >= m.threads || (cpu >= 2 && accelMemory >= m.ram * GiB)) &&
      (goal !== 'speed' || ['tiny', 'base'].includes(m.id) || accelMemory >= m.ram * GiB)
  const candidates = models.filter((m) =>
    fits(m) && (usableFiles.some((f) => f.id === m.id) || (available !== null && available >= m.bytes + MODEL_DISK_RESERVE))
  )
  const preferred = candidates[0]
  const existing = usableFiles.find((f) => f.path === activeModel && candidates.some((m) => m.id === f.id)) ??
    candidates.slice(0, 2).map((m) => usableFiles.find((f) => f.id === m.id)).find(Boolean)
  if (existing?.id) {
    return { id: existing.id, path: existing.path, reason: 'A compatible installed model fits this host and avoids a download.' }
  }
  if (!preferred) {
    return { id: 'tiny', reason: 'Resources are limited or storage is unverified. Check available memory and disk before using Tiny.' }
  }
  const purpose = goal === 'quality' ? 'quality' : goal === 'speed' ? 'speed' : 'a balance of speed and quality'
  const engine = accelMemory >= preferred.ram * GiB ? `${hardware.accelerator?.backend} acceleration` : `${cpu} CPU threads`
  return { id: preferred.id, reason: `Fits this host’s available memory and ${engine}, with a preference for ${purpose}.` }
}

export function modelFilename(id: ModelId): string {
  return `ggml-${id}.bin`
}

/** The pinned upstream URL of a catalog model. */
export function modelUrl(id: ModelId): string {
  return `https://huggingface.co/ggerganov/whisper.cpp/resolve/${MODEL_REVISION}/${modelFilename(id)}`
}
