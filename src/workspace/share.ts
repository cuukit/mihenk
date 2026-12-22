import { constants } from 'node:fs';
import { chmod, copyFile, lstat, readFile, rename, rm, utimes } from 'node:fs/promises';
import path from 'node:path';
import { walkEntries } from '../grader/protect.js';
import { cloneDirsAtOnce } from '../util/fs.js';

/** What sharing did: files that now share their bytes with a sibling's, and how many bytes that is. */
export type Shared = { files: number; bytes: number };

const PARALLEL = 32;
/** Clones per perl process: their paths go in its arguments, which the system bounds. */
const CHUNK = 400;

/**
 * Clone each pair's file, or make nothing: a plain copy would gain no room.
 * On macOS through clonefileat(2), as the cache's folders are cloned: Node's
 * own `COPYFILE_FICLONE` writes a full copy there (measured on 22.16) and
 * its clone-or-fail is not implemented.
 */
async function cloneFiles(pairs: [string, string][]): Promise<boolean[]> {
  if (process.platform === 'darwin') return cloneDirsAtOnce(pairs);
  return Promise.all(
    pairs.map(([src, dest]) =>
      copyFile(src, dest, constants.COPYFILE_FICLONE_FORCE).then(
        () => true,
        () => false,
      ),
    ),
  );
}

async function inParallel<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const settled = await Promise.allSettled(
    Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
      while (next < items.length) await work(items[next++]!);
    }),
  );
  const failed = settled.find((s) => s.status === 'rejected');
  if (failed) throw (failed as PromiseRejectedResult).reason;
}

/**
 * Make the files of `tree` that a sibling holds byte for byte at the same
 * path share the sibling's blocks (a copy-on-write clone, never a link: a
 * later write to either side leaves the other as it was). Package managers
 * that clone from a store of their own share already; the others write every
 * version of a repository's dependencies out in full.
 *
 * The clone is compared, not the sibling: what replaces a file has been read
 * and is that file, whatever happens to the sibling meanwhile. Mode and
 * modification time (to the millisecond) stay the file's own; its extended
 * attributes, which no check reads, become the sibling's. Where files cannot be cloned the
 * tree is left alone.
 */
export async function shareWithSiblings(tree: string, siblings: string[]): Promise<Shared> {
  const shared: Shared = { files: 0, bytes: 0 };
  if (!siblings.length) return shared;
  let left = (await walkEntries(tree)).filter((e) => e.kind === 'file').map((e) => e.rel);
  for (const sibling of siblings) {
    const same = new Set<string>();
    await inParallel(left, async (rel) => {
      const other = await lstat(path.join(sibling, rel)).catch(() => null);
      if (!other?.isFile() || !other.size) return;
      const st = await lstat(path.join(tree, rel));
      if (st.size === other.size && st.nlink === 1) same.add(rel);
    });
    const done = new Set<string>();
    const candidates = [...same].sort();
    for (let at = 0; at < candidates.length; at += CHUNK) {
      const chunk = candidates.slice(at, at + CHUNK).map((rel, k) => ({ rel, file: path.join(tree, rel), temp: path.join(tree, path.dirname(rel), `.mihenk-share-${process.pid}-${k}`) }));
      try {
        const cloned = await cloneFiles(chunk.map((c) => [path.join(sibling, c.rel), c.temp]));
        // not one of a whole chunk: this volume or platform does not clone
        if (!cloned.some(Boolean)) return shared;
        await inParallel(
          chunk.filter((_, k) => cloned[k]),
          async ({ rel, file, temp }) => {
            const [mine, clone] = await Promise.all([readFile(file), readFile(temp)]);
            if (!mine.equals(clone)) return;
            const st = await lstat(file);
            await chmod(temp, 0o600);
            // to the millisecond; extended attributes are the sibling's
            await utimes(temp, st.atime, st.mtime);
            await chmod(temp, st.mode & 0o7777);
            await rename(temp, file);
            done.add(rel);
            shared.files += 1;
            shared.bytes += st.size;
          },
        );
      } finally {
        await inParallel(chunk, ({ temp }) => rm(temp, { force: true }));
      }
    }
    left = left.filter((rel) => !done.has(rel));
  }
  return shared;
}
