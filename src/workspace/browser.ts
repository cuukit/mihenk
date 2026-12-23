import type { Fixture } from '../tasks/types.js';
import { exec } from '../util/exec.js';
import { graderEnv } from '../adapters/env.js';

const LAUNCH = "import('playwright').then(async ({ chromium }) => { const b = await chromium.launch(); await b.close(); }).catch((e) => { console.error(String(e && e.message || e)); process.exit(1); })";

/**
 * Why the repository's own Playwright cannot open its Chromium on this
 * machine, or null when it can. The browser is not in node_modules: it sits
 * in the person's Playwright cache, which an install under Mihenk's rules (no
 * install scripts, no network while grading) never fills. Asked before every
 * attempt, because without it each hidden browser test would fail for every
 * tool and read as the tool's failure instead of the machine's.
 */
export async function browserProblem(fixture: Fixture, repoDir: string): Promise<string | null> {
  if (!fixture.browser) return null;
  const r = await exec([process.execPath, '-e', LAUNCH], { cwd: repoDir, env: graderEnv(repoDir), timeoutMs: 60_000, track: true });
  if (r.code === 0) return null;
  const why = (r.stderr || r.stdout).trim().split('\n').slice(0, 4).join(' ').slice(0, 600);
  return `the Chromium of fixture ${fixture.id}'s Playwright does not start on this machine (install it with \`npx playwright install chromium\` in the fixture's repository): ${why || `exit ${r.code}${r.timedOut ? ', timed out' : ''}`}`;
}
