import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { projectDirName } from '../../src/adapters/lonca/paths.js';

/** One line of a session file as Claude Code writes it: a model's answer, or its own message in place of one that failed for good. */
export const callLine = (o: { at: number; cwd: string; failed?: string; text?: string }): string =>
  JSON.stringify({
    type: 'assistant',
    timestamp: new Date(o.at).toISOString(),
    cwd: o.cwd,
    sessionId: 's',
    ...(o.failed ? { isApiErrorMessage: true, error: o.failed } : {}),
    message: { id: `m-${o.at}`, model: o.failed ? '<synthetic>' : 'claude-haiku-5-5', content: [{ type: 'text', text: o.text ?? 'x' }], usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
  });

/** A session that ran in `cwd`, in the Claude profile the tests use, with these calls: `[when, the provider's failure or null]`. */
export async function writeSession(cwd: string, calls: readonly (readonly [number, string | null])[]): Promise<void> {
  const dir = path.join(process.env.MIHENK_CLAUDE_CONFIG_DIR!, 'projects', projectDirName(cwd));
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 's.jsonl'), `${calls.map(([at, failed]) => callLine({ at, cwd, ...(failed ? { failed } : {}) })).join('\n')}\n`);
}
