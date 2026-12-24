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

export const PERSON_RULES = 2;

/** The model that plays the person, whatever setting the arms run on: a person does not get sharper when the tool does. */
export const PERSON_MODEL: { model: string; effort: Effort } = { model: 'claude-sonnet-5-5', effort: 'medium' };

/** Messages the person may send after the first one, per issue (docs/vibe-coding.md, "Five messages"). */
export const PERSON_MESSAGE_LIMIT = 5;

/**
 * The person who answers Lonca's question cards (card.ts): fixed as the vibe
 * coding person is, under a number of its own, so that person's rules stay
 * what they were. A change of anything there, or of a file under
 * prompts/lonca/, is a new number and a new protocol.
 */
export const CARD_RULES = 1;
/** As often as the person may write in a vibe coding session, per issue. */
export const CARD_ANSWER_LIMIT = PERSON_MESSAGE_LIMIT;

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

/**
 * A code file by its name, or a path into a source folder: nothing a person
 * sees in a browser, unless the app itself shows it or hands it over (a
 * downloaded `report.html`). An address of the app (`/products?sort=price`) is
 * neither, nor is "web/mobile": folders whose names are everyday words need a
 * second level.
 */
const CODE_FILE = /(?<=^|[\s("'“])[\w@./-]*\w\.(?:tsx?|jsx?|mjs|cjs|mts|cts|css|scss|less|html?|json|ya?ml|toml|md|py|rb|go|rs|java|kt|swift|php|vue|svelte|sql|sh|lock)\b/gi;
const SOURCE_FOLDER = /(?<=^|[\s("'“])(?:\.{1,2}\/)*(?:(?:src|lib|dist|node_modules)\/\w|(?:tests?|server|web|shared|scripts)\/[\w.-]+\/\w)[\w@./-]*/g;
/** The name of a private folder of Mihenk's (util/private.ts), as an app's error page may show it in the picture. */
const PRIVATE_FOLDER = /-[0-9a-f]{32}(?![0-9a-f])/i;

/**
 * Words of someone who builds software: a cause, a fix or a way of working,
 * where the person says what they saw. A word the request or the app itself
 * uses is the person's own, and what people say of an app ("the search
 * function") is not in the list. Only a complaint can be refused, so a word
 * that also has an everyday use is matched in its builder's use alone: "add a
 * test for it" and not "add a test product", "commit this" and not "commit to
 * a date", "React" and not "it does not react".
 */
const BUILDER_WORDS = [
  'run the tests', '(?:write|add) (?:a test|tests)(?= (?:for|that|to (?:cover|check|catch|make)|so|first)\\b|\\s*(?:[.,;:!?)]|$))', 'unit tests?', 'regression tests?', 'test suite', 'typecheck', 'linter', 'refactor(?:ing)?', 'root cause',
  'codebase', 'source code', 'stack trace', 'components?', 'useeffect', 'usestate', 'typescript', 'javascript', 'css', 'endpoint',
  'middleware', 'race condition', 're-?render', 'commits?(?! to\\b)', 'rebase', 'pull request', 'git',
] as const;
/** Names of builders' things that are everyday words in any other case. */
const BUILDER_NAMES = ['React', 'DOM'] as const;

const builder = (words: string, flags: string) => new RegExp(`(?<![\\p{L}\\p{N}-])(?:${words})(?![\\p{L}\\p{N}])`, flags);

function sentences(text: string): number {
  return text.split(/(?<=[.!?…]["'”’)]*)\s+(?=[\p{Lu}\p{N}"'“‘(/])/u).filter((s) => /[\p{L}\p{N}]/u.test(s)).length;
}

/** Why the person may not say this, in words the person can act on; null when they may. `shown`: everything the app has shown them. */
export function messageProblem(message: string, request: string, shown = ''): string | null {
  const text = message.trim();
  if (!text) return 'say something, or say that you are content';
  if (/`/.test(text)) return 'write plain words, without code or backticks';
  if (/\n\s*\n|^\s*(?:[-*#]|\d+\.)\s/m.test(text)) return 'write it as one short chat message, without a list, headings or paragraphs';
  if (text.length > MESSAGE_MAX_CHARS) return `that is ${text.length} characters: one to three plain sentences, at most ${MESSAGE_MAX_CHARS} characters`;
  if (PRIVATE_FOLDER.test(text)) return 'leave out the long address of the folder: say what you saw';
  const own = `${request}\n${shown}`;
  const known = own.toLowerCase();
  const files = [...text.matchAll(CODE_FILE), ...text.matchAll(SOURCE_FOLDER)].map((m) => m[0].toLowerCase());
  if (files.some((f) => !known.includes(f))) return 'you do not know any files: say what you saw in the app';
  const word = [...BUILDER_WORDS.map((w) => builder(w, 'iu')), ...BUILDER_NAMES.map((w) => builder(w, 'u'))].flatMap((re) => (re.test(own) ? [] : (re.exec(text)?.[0] ?? [])))[0];
  if (word) return `"${word}" is not a word of yours: say what you did, what you saw and what you expected, not why it happens or how to work`;
  const n = sentences(text);
  if (n > MESSAGE_MAX_SENTENCES) return `that is ${n} sentences: at most ${MESSAGE_MAX_SENTENCES}, with what bothers you most`;
  return null;
}

/** What rules a message is held to, for the hash of everything frozen (person.ts, personHash). */
export const MESSAGE_RULES = [MESSAGE_MAX_CHARS, MESSAGE_MAX_SENTENCES, CODE_FILE.source, SOURCE_FOLDER.source, PRIVATE_FOLDER.source, BUILDER_WORDS, BUILDER_NAMES] as const;
