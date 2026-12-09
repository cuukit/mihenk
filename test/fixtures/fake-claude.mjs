#!/usr/bin/env node
// A stand-in for the `claude` CLI in tests: it speaks the headless
// stream-json protocol and does what FAKE_CLAUDE_MODE says. No model is called.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('9.9.9 (Fake Claude)');
  process.exit(0);
}
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const session = arg('--session-id') ?? arg('--resume');
const model = arg('--model');
const prompt = readFileSync(0, 'utf8');
const mode = process.env.FAKE_CLAUDE_MODE ?? 'commit';
const log = process.env.FAKE_CLAUDE_LOG;
if (log) appendFileSync(log, JSON.stringify({ args, prompt }) + '\n');

const emit = (o) => process.stdout.write(JSON.stringify({ ...o, session_id: session }) + '\n');
const configDir = process.env.CLAUDE_CONFIG_DIR;
if (configDir) {
  const dir = path.join(configDir, 'projects', '-fake-project');
  mkdirSync(dir, { recursive: true });
  appendFileSync(path.join(dir, `${session}.jsonl`), JSON.stringify({ prompt }) + '\n');
}
const git = (...a) => execFileSync('git', a, { stdio: 'pipe' }).toString();
const usage = { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 };
const result = (text, extra = {}) =>
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 2,
    result: text,
    total_cost_usd: 0.001,
    modelUsage: { [model]: { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 1000, cacheCreationInputTokens: 200 } },
    ...extra,
  });

emit({ type: 'system', subtype: 'init', model });
emit({ type: 'assistant', message: { id: `m-${Date.now()}`, model, content: [{ type: 'tool_use', name: 'Edit' }], usage } });

const review = args.includes('--resume');
if (mode === 'hang') {
  setInterval(() => {}, 1000);
} else if (mode === 'overloaded') {
  result('API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', { is_error: true, subtype: 'error_during_execution' });
  process.exit(1);
} else if (mode === 'question') {
  result('I read the code.\n\nWhich currencies should be supported, and where do the rates come from?');
} else if (mode === 'dirty') {
  writeFileSync('src/new.js', 'export const x = 1;\n');
  result('Done.');
} else if (review) {
  result('Checked every criterion.\nREVIEW: CLEAN');
} else {
  const branch = /`(mihenk\/[^`]+)`/.exec(prompt)?.[1] ?? 'feature/fake';
  git('switch', '-q', '-c', branch);
  writeFileSync('src/new.js', 'export const x = 1;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'fake change');
  result('Implemented and committed.');
}
