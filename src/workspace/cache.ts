import os from 'node:os';
import path from 'node:path';

/** Mihenk's cache: installed dependency sets (`deps/`) and source mirrors (`sources/`). */
export function cacheRoot(): string {
  return process.env.MIHENK_CACHE ?? path.join(os.homedir(), '.cache', 'mihenk');
}
