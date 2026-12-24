#!/usr/bin/env node
// A stand-in for the `claude` call that plays the person (src/person/): it
// connects to the browser's tools the way Claude Code would, takes the steps
// FAKE_PERSON_SCRIPT gives for this look, and reports usage. No model is called.
//
// FAKE_PERSON_SCRIPT: a JSON list with one entry per look (the last one
// repeats); an entry is a list of [tool, arguments]. `ref: "~words"` is the
// mark of the first thing on the page whose line holds the words. Beside the
// tools: ["peek", {path}] tries to read a file, ["say-nothing"] ends the call,
// ["api-error"] ends it as a failure of the provider, ["foreign", {tool}] lists
// a tool the person must not have. A step may last as long as Claude Code would
// let it: the server's own `timeout`, else its default for such a server
// (60 seconds, or FAKE_PERSON_STEP_MS).
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const args = process.argv.slice(2);
const arg = (name) => args[args.indexOf(name) + 1];
const log = process.env.FAKE_PERSON_LOG;
const before = (() => {
  try {
    return readFileSync(log, 'utf8').split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
})();
const looks = JSON.parse(process.env.FAKE_PERSON_SCRIPT);
const steps = looks[Math.min(before, looks.length - 1)];
const prompt = readFileSync(0, 'utf8');
const model = arg('--model');
const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

const { mcpServers } = JSON.parse(readFileSync(arg('--mcp-config'), 'utf8'));
const [[name, server]] = Object.entries(mcpServers);
const client = new Client({ name: 'fake-person', version: '1' });
await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
const tools = (await client.listTools()).tools.map((t) => `mcp__${name}__${t.name}`);
const foreign = steps.filter(([t]) => t === 'foreign').map(([, a]) => a.tool);
emit({ type: 'system', subtype: 'init', model, tools: [...tools, ...foreign], mcp_servers: [{ name, status: 'connected' }] });

const stepMs = server.timeout >= 1000 ? server.timeout : Number(process.env.FAKE_PERSON_STEP_MS ?? 60_000);
const answers = [];
let page = '';
let failure = null;
for (const [tool, given = {}] of steps) {
  if (tool === 'foreign') {
    // the look must be ended from outside: wait to be stopped
    await new Promise((r) => setTimeout(r, 5_000));
    continue;
  }
  if (tool === 'say-nothing') break;
  if (tool === 'api-error') {
    failure = { result: 'API Error: 529', terminal_reason: 'api_error', api_error_status: 529 };
    break;
  }
  if (tool === 'peek') {
    try {
      readFileSync(given.path, 'utf8');
      answers.push({ tool, text: 'read' });
    } catch (e) {
      answers.push({ tool, text: `denied (${e.code})` });
    }
    continue;
  }
  const a = { ...given };
  if (typeof a.ref === 'string' && a.ref.startsWith('~')) {
    const line = page.split('\n').find((l) => l.includes(a.ref.slice(1)) && /\[ref=\w+\]/.test(l));
    a.ref = line ? /\[ref=(\w+)\]/.exec(line)[1] : 'e0';
  }
  const r = await client.callTool({ name: tool, arguments: a }, undefined, { timeout: stepMs }).catch((e) => ({ isError: true, content: [{ type: 'text', text: `No answer: ${e.message}` }] }));
  const text = r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  if (!['tell', 'content'].includes(tool)) page = text;
  answers.push({ tool, args: a, text, error: !!r.isError, picture: r.content.some((c) => c.type === 'image') });
}
await client.close();
appendFileSync(log, `${JSON.stringify({ args, prompt, cwd: process.cwd(), room: readdirSync('.'), systemPrompt: readFileSync(arg('--system-prompt-file'), 'utf8'), env: process.env, tools, answers })}\n`);
emit({
  type: 'result', subtype: 'success', is_error: failure !== null, num_turns: steps.length, result: 'done', total_cost_usd: 0.01, ...failure,
  modelUsage: { [model]: { inputTokens: 1000, outputTokens: 100, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
});
