import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from '../util/fs.js';
import { shellQuote } from './repo-facts.js';

/*
 * A `gh` that performs nothing, first on the Claude Code arms' PATH. Without
 * it those arms would run the person's own, signed-in GitHub CLI, while
 * Lonca's arm finds Mihenk's stand-in gh first (adapters/lonca/fake-gh.ts):
 * the arms would not run in the same environment, and a benchmark run would
 * act as the person on GitHub. Every call is answered with one stderr line
 * and a non-zero exit, and its argv is logged to a harness file in the
 * attempt's transcripts. It removes the easy route to the upstream; the
 * upstream scan still voids an attempt that reaches it another way
 * (docs/isolation.md).
 */

/** The stub's answer to every call, on stderr. */
export const GH_STUB_MESSAGE = 'gh: not available in this environment';
/** Its exit code: a failure, not one gh gives a meaning of its own (4 is "auth required"). */
export const GH_STUB_EXIT = 1;
/** The log of its calls, under the attempt's transcripts/ (a harness file: scanned for the canary only). */
export const GH_STUB_LOG = 'gh-stub-calls.jsonl';

/** The stub's program: node only, no module of Mihenk's, the log's path written in. */
function stubProgram(logFile: string): string {
  return [
    "'use strict';",
    "const fs = require('node:fs');",
    `const log = ${JSON.stringify(logFile)};`,
    'try {',
    "  fs.appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), argv: process.argv.slice(2), cwd: process.cwd() }) + '\\n');",
    '} catch {',
    '  // a call that cannot be logged is still refused',
    '}',
    `process.stderr.write(${JSON.stringify(`${GH_STUB_MESSAGE}\n`)});`,
    `process.exit(${GH_STUB_EXIT});`,
    '',
  ].join('\n');
}

/**
 * Write `gh` into `binDir` (the attempt's own adapter folder): a shell
 * wrapper that runs the stub under this node. Returns the folder to put
 * first on PATH.
 */
export async function installGhStub(binDir: string, logFile: string, node = process.execPath): Promise<string> {
  await mkdir(binDir, { recursive: true });
  await mkdir(path.dirname(logFile), { recursive: true });
  const program = path.join(binDir, 'gh-stub.cjs');
  await writeFile(program, stubProgram(logFile));
  const gh = path.join(binDir, 'gh');
  await writeFile(gh, `#!/bin/sh\nexec ${shellQuote([node, program])} "$@"\n`);
  await chmod(gh, 0o755);
  return binDir;
}

/**
 * A hash of every file in a stand-in's folder. The adapter takes it when it
 * writes the stand-in and again after the tool stopped: a tool that replaced
 * or removed the stand-in could have reached the person's gh by the bare
 * name, so the scan manifest names the stand-in only when the two agree.
 */
export async function binFingerprint(binDir: string): Promise<string> {
  const names = (await readdir(binDir).catch(() => [] as string[])).sort();
  const parts: string[] = [];
  for (const n of names) parts.push(`${n}\0${sha256(await readFile(path.join(binDir, n)).catch(() => Buffer.from('')))}`);
  return sha256(parts.join('\n'));
}
