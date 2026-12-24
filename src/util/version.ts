import path from 'node:path';
import { packageDir } from '../models/settings.js';
import { readJson } from './fs.js';

/** The version in this checkout's package.json. */
export async function mihenkVersion(): Promise<string> {
  try {
    return (await readJson<{ version: string }>(path.join(packageDir(), 'package.json'))).version;
  } catch {
    return 'unknown';
  }
}
