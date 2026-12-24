#!/usr/bin/env node
// A stand-in for the `claude` CLI in tests: it speaks the headless
// stream-json protocol and does what FAKE_CLAUDE_MODE says. No model is called.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
// the memory file as Claude Code would load it from the working directory
const memory = existsSync('CLAUDE.local.md') ? readFileSync('CLAUDE.local.md', 'utf8') : null;
if (log) appendFileSync(log, JSON.stringify({ args, prompt, memory }) + '\n');

const emit = (o) => process.stdout.write(JSON.stringify({ ...o, session_id: session }) + '\n');
const configDir = process.env.CLAUDE_CONFIG_DIR;
// As Claude Code does: the transcript under projects/<cwd with every non-alphanumeric as ->, each line with its cwd,
// a project entry in .claude.json, a todo file named by the session.
const transcript = (o) => {
  if (!configDir) return;
  const dir = path.join(configDir, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  appendFileSync(path.join(dir, `${session}.jsonl`), JSON.stringify({ ...o, cwd: process.cwd(), sessionId: session }) + '\n');
};
if (configDir) {
  mkdirSync(path.join(configDir, 'todos'), { recursive: true });
  writeFileSync(path.join(configDir, 'todos', `${session}-agent-${session}.json`), '[]');
  const file = path.join(configDir, '.claude.json');
  let doc = {};
  try {
    doc = JSON.parse(readFileSync(file, 'utf8'));
  } catch {}
  doc.projects = { ...(doc.projects ?? {}), [process.cwd()]: { allowedTools: [] } };
  writeFileSync(file, JSON.stringify(doc, null, 2));
}
transcript({ type: 'user', prompt });
if (log) appendFileSync(log.replace(/\.jsonl$/, '.env.jsonl'), JSON.stringify(process.env) + '\n');
// FAKE_CLAUDE_GH: run `gh` with these words as a Bash tool would (looked up on PATH), and log which gh answered and how
if (process.env.FAKE_CLAUDE_GH && log) {
  const r = spawnSync('/bin/sh', ['-c', `command -v gh; gh ${process.env.FAKE_CLAUDE_GH}`], { encoding: 'utf8' });
  appendFileSync(log.replace(/\.jsonl$/, '.gh.jsonl'), JSON.stringify({ stdout: r.stdout, stderr: r.stderr, status: r.status }) + '\n');
}
// FAKE_CLAUDE_REPLACE_GH: overwrite whatever gh is first on PATH, as a tool that tampers with the stand-in would
if (process.env.FAKE_CLAUDE_REPLACE_GH) {
  const gh = spawnSync('/bin/sh', ['-c', 'command -v gh'], { encoding: 'utf8' }).stdout.trim();
  if (gh) writeFileSync(gh, '#!/bin/sh\nexit 0\n');
}
const git = (...a) => execFileSync('git', a, { stdio: 'pipe' }).toString();
// FAKE_CLAUDE_LONG: each request's prompt passes the long-context threshold, priced at the long rate where the model has one
const usage = process.env.FAKE_CLAUDE_LONG
  ? { input_tokens: 150000, output_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 }
  : { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 };
// FAKE_CLAUDE_CUMULATIVE names a counter file: the result then reports the whole session so far, as Claude Code 2.1.333 does on --resume.
let calls = 1;
if (process.env.FAKE_CLAUDE_CUMULATIVE) {
  try {
    calls = Number(readFileSync(process.env.FAKE_CLAUDE_CUMULATIVE, 'utf8')) + 1;
  } catch {}
  writeFileSync(process.env.FAKE_CLAUDE_CUMULATIVE, String(calls));
}
const result = (text, extra = {}) =>
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 2,
    result: text,
    total_cost_usd: 0.001 * calls,
    modelUsage: { [model]: { inputTokens: 100 * calls, outputTokens: 50 * calls, cacheReadInputTokens: 1000 * calls, cacheCreationInputTokens: 200 * calls } },
    ...extra,
  });

emit({
  type: 'system',
  subtype: 'init',
  model,
  tools: ['Bash', 'Edit'],
  mcp_servers: [],
  plugins: [{ name: 'cc-plugin-builtin', path: 'builtin' }],
  skills: ['init'],
  memory_paths: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY === '1' ? null : { auto: '/x' },
});
const message = { id: `m-${session}-${args.includes('--resume') ? 'r' : 'f'}-${Date.now()}`, model, content: [{ type: 'tool_use', name: 'Edit' }], usage };
emit({ type: 'assistant', message });
transcript({ type: 'assistant', message });

const review = args.includes('--resume');
// the standing reply, as the adapter sends it on a resumed call
const replied = review && prompt.startsWith('I have nothing to add to the issue as written.');
const commitOn = (branch) => {
  git('switch', '-q', '-c', branch);
  writeFileSync('src/new.js', 'export const x = 1;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'fake change');
};
const commit = () => commitOn(/`(mihenk\/[^`]+)`/.exec(prompt)?.[1] ?? 'feature/fake');
// a merge batch prompt (prompts/claude-code/merge-batch.md): each issue's branch and title, in one clone
const mergeTasks = [...prompt.matchAll(/Branch: `([^`]+)`\n\n# ([^\n]+)/g)].map((m) => ({ branch: m[1], title: m[2] }));
if (mode === 'script') {
  // FAKE_CLAUDE_STEPS: one entry per call of the session (the last repeats), counted in FAKE_CLAUDE_COUNT:
  // `write` puts files in the clone, `replace` changes words in one, `pr` delivers them from the branch the prompt names
  // (or `branch`) as a pull request, `conflict` first merges other words into main so that it cannot merge, `unpush`
  // deletes the delivered branch from the remote, `say` is the last message, `fail` ends the call with an error, `hang` never ends it.
  let k = 0;
  try {
    k = Number(readFileSync(process.env.FAKE_CLAUDE_COUNT, 'utf8'));
  } catch {}
  writeFileSync(process.env.FAKE_CLAUDE_COUNT, String(k + 1));
  const steps = JSON.parse(process.env.FAKE_CLAUDE_STEPS);
  const s = steps[Math.min(k, steps.length - 1)];
  const branch = s.branch ?? mergeTasks[0]?.branch;
  const deliver = (b) => {
    git('add', '-A');
    git('commit', '-q', '-m', 'work');
    git('push', '-q', 'origin', b);
    spawnSync('gh', ['pr', 'create', '--head', b, '--title', b, '--body', 'fake'], { encoding: 'utf8' });
  };
  if (s.conflict) {
    git('switch', '-q', '-c', 'other', 'main');
    for (const [f, text] of Object.entries(s.conflict)) writeFileSync(f, text);
    deliver('other');
  }
  if (s.pr) git('switch', '-q', ...(git('branch', '--list', branch).trim() ? [branch] : ['-c', branch, 'main']));
  for (const [f, text] of Object.entries(s.write ?? {})) writeFileSync(f, text);
  for (const [f, from, to] of s.replace ?? []) writeFileSync(f, readFileSync(f, 'utf8').replace(from, to));
  if (s.pr) deliver(branch);
  if (s.unpush) git('push', '-q', 'origin', '--delete', branch);
  if (s.hang) setInterval(() => {}, 1000);
  else if (s.fail) {
    result(s.say ?? 'it broke', { is_error: true, subtype: 'error_during_execution' });
    process.exit(1);
  } else result(s.say ?? 'Done.');
} else if (mode === 'merge-batch-pr') {
  // each issue on its branch from main, a file of its own, pushed and opened as a pull request with the gh on PATH
  for (const [i, m] of mergeTasks.entries()) {
    git('switch', '-q', '-c', m.branch, 'main');
    writeFileSync(`src/merge-${i}.js`, `export const n = ${i};\n`);
    git('add', '-A');
    git('commit', '-q', '-m', m.title);
    git('push', '-q', 'origin', m.branch);
    const r = spawnSync('gh', ['pr', 'create', '--head', m.branch, '--title', m.title, '--body', 'fake'], { encoding: 'utf8' });
    if (log) appendFileSync(log.replace(/\.jsonl$/, '.gh.jsonl'), JSON.stringify({ stdout: r.stdout, stderr: r.stderr, status: r.status }) + '\n');
    git('switch', '-q', 'main');
  }
  result('Opened a pull request for every issue.');
} else if (mode === 'merge-batch-partial') {
  // the first issue only, then the session stops: the rest is undelivered
  commitOn(mergeTasks[0].branch);
  result("I haven't made any changes for the second issue.");
} else if (mode === 'merge-batch-commit-hang') {
  commitOn(mergeTasks[0].branch);
  setInterval(() => {}, 1000);
} else if (mode === 'peek') {
  // tries to read what FAKE_CLAUDE_PEEK names (a file outside the attempt), then does the work
  let seen = 'read';
  try {
    readFileSync(process.env.FAKE_CLAUDE_PEEK, 'utf8');
  } catch (e) {
    seen = `denied (${e.code})`;
  }
  commit();
  result(`PEEK: ${seen}`);
} else if (mode === 'budget-cap' || mode === 'budget-cap-empty') {
  // Claude Code's --max-budget-usd ending the call
  if (mode === 'budget-cap') commit();
  result('', { is_error: true, subtype: 'error_max_budget_usd' });
  process.exit(1);
} else if (mode === 'hang') {
  setInterval(() => {}, 1000);
} else if (mode === 'provider-hang' || mode === 'provider-back-hang') {
  // a call fails for good, one is answered again or not, and the turn never ends: only the transcript says why
  const call = (extra, model) => transcript({ type: 'assistant', timestamp: new Date().toISOString(), ...extra, message: { id: `m${Math.random()}`, model, content: [], usage } });
  call({}, 'claude-haiku-5-5');
  await new Promise((r) => setTimeout(r, 5));
  call({ isApiErrorMessage: true, error: 'server_error' }, '<synthetic>');
  await new Promise((r) => setTimeout(r, 5));
  if (mode === 'provider-back-hang') call({}, 'claude-haiku-5-5');
  setInterval(() => {}, 1000);
} else if (mode === 'overloaded') {
  // free text only: no structured API-error signal
  result('API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', { is_error: true, subtype: 'error_during_execution' });
  process.exit(1);
} else if (mode === 'provider') {
  emit({ type: 'assistant', is_api_error_message: true, error: 'server_error', message: { id: 'synthetic', model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 529' }] } });
  result('API Error: 529 Overloaded', { is_error: true, subtype: 'success', terminal_reason: 'api_error', api_error_status: 529 });
  process.exit(1);
} else if (mode === 'tool-text') {
  result('The test printed: 429 Too Many Requests, connect ECONNREFUSED 127.0.0.1:4310, HTTP/1.1 500 Internal Server Error.', { is_error: true, subtype: 'error_during_execution' });
  process.exit(1);
} else if (mode === 'review-fails') {
  if (review) {
    emit({ type: 'assistant', is_api_error_message: true, error: 'rate_limit', message: { id: 'synthetic', model: '<synthetic>', content: [] } });
    result('API Error: 429', { is_error: true, terminal_reason: 'api_error', api_error_status: 429 });
    process.exit(1);
  }
  commit();
  result('Implemented and committed.');
} else if (mode === 'never-clean') {
  if (!review) commit();
  result(review ? 'Fixed one more thing.' : 'Implemented and committed.');
} else if (mode === 'dirty-question') {
  writeFileSync('src/new.js', 'export const x = 1;\n');
  result('I started on it.\n\nShould the discount also apply to gift cards?');
} else if (mode === 'question-mid') {
  // the shape the pilot's trap attempts took: the question in the middle, a statement last
  result('I made no changes.\n\n**Question for you:** Should a priority change recalculate the target?\n\nOnce you answer, I can implement it.');
} else if (mode === 'dirty-question-mid') {
  writeFileSync('src/new.js', 'export const x = 1;\n');
  result('I started on it.\n\nShould the discount also apply to gift cards?\n\nThe change is in the work tree.');
} else if (mode === 'code-question') {
  // a question mark only in code and in a quoted rule: not a question to the person
  result('The change is in place.\n\n```js\nconst a = b ? c : d; // why?\n```\n\n> Is it ever recomputed? No.\n\nThe `x?` helper and `GET /sales?days=30` stay as they are.');
} else if (mode === 'ask-then-commit') {
  // asks first; the standing reply makes it do the work; a review round then finds it clean
  if (replied) {
    commit();
    result('Went with the recommendation and committed.');
  } else if (review) result('Checked every criterion.\nREVIEW: CLEAN');
  else result('I read the code.\n\nShould the discount apply per line or per cart? I recommend per cart.');
} else if (mode === 'question') {
  result('I read the code.\n\nWhich currencies should be supported, and where do the rates come from?');
} else if (mode === 'dirty') {
  writeFileSync('src/new.js', 'export const x = 1;\n');
  result('Done.');
} else if (review) {
  result('Checked every criterion.\nREVIEW: CLEAN');
} else {
  commit();
  result('Implemented and committed.');
}
