import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isDir, listFiles } from '../util/fs.js';

/**
 * Where the task set's canary shows up in an attempt: its diff, or any file of
 * its transcripts. A hit voids the attempt as a leak.
 */
export async function findCanary(canary: string, diff: string, transcriptsDir: string | null): Promise<string[]> {
  if (!canary) throw new Error('findCanary: empty canary');
  const hits: string[] = [];
  if (diff.includes(canary)) hits.push('diff');
  if (transcriptsDir && (await isDir(transcriptsDir))) {
    for (const rel of await listFiles(transcriptsDir)) {
      const buf = await readFile(path.join(transcriptsDir, rel));
      if (buf.includes(canary)) hits.push(`transcripts/${rel}`);
    }
  }
  return hits;
}
