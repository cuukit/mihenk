import { rmSync } from 'node:fs';
import { currentRunParent } from '../../src/util/private.js';
import { descendantsOf } from '../../src/util/procs.js';

/**
 * Ends this test worker when the Vitest that forked it is gone.
 *
 * Vitest 3 leaves its workers running when it is killed itself. Such a worker finishes
 * its file, cannot send the result, reports that error over the same closed channel, and
 * so on without end: one core and about 100 MB a second, for each worker. Twenty of them
 * once held 27 GB and took the whole machine down.
 *
 * What the tests started goes too, and the folder they kept their files in: nobody else
 * knows of either any more. SIGKILL, because Vitest turns `process.exit` into an error.
 */
export function endWithRunner(): void {
  if (!process.send) return;
  const end = (): void => {
    for (const p of descendantsOf([process.pid])) try { process.kill(p.pid, 'SIGKILL'); } catch { /* already gone */ }
    const files = currentRunParent();
    try { if (files) rmSync(files, { recursive: true, force: true }); } finally { process.kill(process.pid, 'SIGKILL'); }
  };
  if (process.connected) process.once('disconnect', end);
  else end();
}
