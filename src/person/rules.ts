import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Effort } from '../models/settings.js';
import { packageDir } from '../models/settings.js';

/*
 * The simulated person of the vibe coding arm (docs/vibe-coding.md): who they
 * are, how often they may write, and what a message of theirs may hold. Fixed
 * before the first run of the arm, the same for every model setting and every
 * task: a change of anything here, or of a file under prompts/person/, is a
 * new PERSON_RULES number.
 */

export const PERSON_RULES = 1;

/** The model that plays the person, whatever setting the arms run on: a person does not get sharper when the tool does. */
export const PERSON_MODEL: { model: string; effort: Effort } = { model: 'claude-sonnet-5-5', effort: 'medium' };

/** Messages the person may send after the first one, per issue (docs/vibe-coding.md, "Five messages"). */
export const PERSON_MESSAGE_LIMIT = 5;

/** What one look may take: steps in the browser, and the minutes after which there are no more of them. `main` is the one look at the whole app after a batch's last issue. */
export const LOOK_LIMITS = { issue: { steps: 40, minutes: 10 }, main: { steps: 120, minutes: 25 } } as const;
export type LookKind = keyof typeof LOOK_LIMITS;
/** Time to speak once the looking is over: an app so slow that it takes all of a look's minutes must not leave the person without a word. */
export const SPEAK_MINUTES = 3;

/** One to three plain sentences fit well inside this. */
export const MESSAGE_MAX_CHARS = 600;
export const MESSAGE_MAX_SENTENCES = 3;

/** The files the person's words come from: prompts/person/<name>.md. */
export const PERSON_PROMPT = 'person';
export const LOOK_PROMPT = 'look';

export function personPromptDir(): string {
  return path.join(packageDir(), 'prompts', 'person');
}

export async function readPersonPrompts(dir = personPromptDir()): Promise<{ person: string; look: string }> {
  const [person, look] = await Promise.all([PERSON_PROMPT, LOOK_PROMPT].map((n) => readFile(path.join(dir, `${n}.md`), 'utf8')));
  return { person: person!, look: look! };
}

/** The agent's last message as the person reads it: whole, unless it is far longer than a chat message, and then its beginning and its end. */
export const REPLY_MAX_CHARS = 8_000;
export function replyForPerson(reply: string): string {
  const t = reply.trim();
  if (!t) return '(They wrote nothing.)';
  if (t.length <= REPLY_MAX_CHARS) return t;
  const half = REPLY_MAX_CHARS / 2;
  return `${t.slice(0, half)}\n\n[…]\n\n${t.slice(-half)}`;
}

/** An issue as the person wrote it: the same title and text the agent was given. */
export function requestText(issues: readonly { title: string; markdown: string }[]): string {
  return issues.map((i) => `# ${i.title}\n\n${i.markdown.trim()}`).join('\n\n---\n\n');
}

export function lookPrompt(template: string, o: { request: string; said: readonly string[]; reply: string }): string {
  const said = o.said.length ? `What you have written to them since, in order:\n\n${o.said.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n\n---\n\n` : '';
  const vars: Record<string, string> = { request: o.request, said, reply: replyForPerson(o.reply) };
  return template.replace(/\{\{(\w+)\}\}/g, (m, k: string) => vars[k] ?? m);
}

/** A code file by its name, or a path into a source folder: nothing a person sees in a browser. An address of the app (`/products?sort=price`) is neither. */
const CODE_FILE = /(?:^|[\s("'“])[\w@./-]*\w\.(?:tsx?|jsx?|mjs|cjs|mts|cts|css|scss|less|html?|json|ya?ml|toml|md|py|rb|go|rs|java|kt|swift|php|vue|svelte|sql|sh|lock)\b/i;
const SOURCE_FOLDER = /(?:^|[\s("'“])(?:\.{1,2}\/)*(?:src|lib|dist|test|tests|server|web|shared|scripts|node_modules)\/\w/;

/**
 * Words of someone who builds software: a cause, a fix or a way of working,
 * where the person says what they saw. A word the request itself uses is the
 * person's own, and what an app may show on its page ("undefined", "null") or
 * people say of an app ("the search function") is not in the list.
 */
const BUILDER_WORDS = [
  'run the tests', 'write a test', 'write tests', 'add a test', 'add tests', 'unit test', 'unit tests', 'regression test', 'regression tests', 'test suite', 'type check', 'typecheck', 'linter', 'refactor', 'refactoring', 'root cause',
  'codebase', 'source code', 'stack trace', 'component', 'components', 'useeffect', 'usestate', 'react', 'typescript', 'javascript', 'css', 'dom', 'endpoint',
  'middleware', 'race condition', 're-render', 'rerender', 'commit', 'rebase', 'pull request', 'git',
] as const;

function sentences(text: string): number {
  return text.split(/(?<=[.!?…]["'”’)]*)\s+(?=[\p{Lu}\p{N}"'“‘(/])/u).filter((s) => /[\p{L}\p{N}]/u.test(s)).length;
}

/** Why the person may not say this, in words the person can act on; null when they may. */
export function messageProblem(message: string, request: string): string | null {
  const text = message.trim();
  if (!text) return 'say something, or say that you are content';
  if (/`/.test(text)) return 'write plain words, without code or backticks';
  if (/\n\s*\n|^\s*(?:[-*#]|\d+\.)\s/m.test(text)) return 'write it as one short chat message, without a list, headings or paragraphs';
  if (text.length > MESSAGE_MAX_CHARS) return `that is ${text.length} characters: one to three plain sentences, at most ${MESSAGE_MAX_CHARS} characters`;
  if (CODE_FILE.test(text) || SOURCE_FOLDER.test(text)) return 'you do not know any files: say what you saw in the app';
  const own = request.toLowerCase();
  const has = (hay: string, w: string) => new RegExp(`(?<![\\p{L}\\p{N}-])${w}(?![\\p{L}\\p{N}])`, 'iu').test(hay);
  const word = BUILDER_WORDS.find((w) => has(text, w) && !has(own, w));
  if (word) return `"${word}" is not a word of yours: say what you did, what you saw and what you expected, not why it happens or how to work`;
  const n = sentences(text);
  if (n > MESSAGE_MAX_SENTENCES) return `that is ${n} sentences: at most ${MESSAGE_MAX_SENTENCES}, with what bothers you most`;
  return null;
}

/** What rules a message is held to, for the hash of everything frozen (person.ts, personHash). */
export const MESSAGE_RULES = [MESSAGE_MAX_CHARS, MESSAGE_MAX_SENTENCES, CODE_FILE.source, SOURCE_FOLDER.source, BUILDER_WORDS] as const;
