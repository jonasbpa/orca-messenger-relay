/** Which executable to run for a helper tool, and why it is not the configured one. */
export interface PickedBin {
  bin?: string;
  /** Set when the configured path was not used (missing, so PATH was tried). */
  note?: string;
}

/**
 * Picks a helper tool: the configured path when it exists, otherwise `fallback` found on
 * PATH (a winget upgrade moves ffmpeg to a new versioned folder). A bare configured name is
 * looked up on PATH as is.
 */
export function pickBin(
  name: string,
  configured: string | undefined,
  fallback: string,
  exists: (path: string) => boolean,
  onPath: (command: string) => string | undefined,
): PickedBin {
  if (configured && !/[\\/]/.test(configured)) {
    const found = onPath(configured);
    return found ? { bin: found } : { note: `${name} "${configured}" is not on PATH` };
  }
  if (configured && exists(configured)) return { bin: configured };
  const found = onPath(fallback);
  if (!configured) {
    return found ? { bin: found } : { note: `${name} is not configured and not on PATH` };
  }
  return found
    ? { bin: found, note: `${name} not found at ${configured}; using ${found} from PATH` }
    : { note: `${name} not found at ${configured} nor on PATH` };
}
