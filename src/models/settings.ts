import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { Checker, TaskFormatError } from '../tasks/check.js';
import { sha256 } from '../util/fs.js';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];
export type ModelChoice = { model: string; effort: Effort };
export const ROLES = ['planner', 'implementer', 'test_scenario', 'test_runner', 'final_check', 'reviewer', 'lead'] as const;
export type Role = (typeof ROLES)[number];

export type ModelSetting = {
  id: string;
  description: string;
  /** What a baseline adapter uses for everything. */
  default: ModelChoice;
  /** Per-role choices for an orchestrating tool such as Lonca. */
  roles?: Record<Role, ModelChoice>;
};

/** The repository's own models/ directory (next to dist/ and src/). */
export function packageDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

export function parseModelSetting(doc: unknown, file: string): ModelSetting {
  const c = new Checker(file);
  const o = c.obj(doc, '') ?? {};
  const choice = (v: unknown, key: string): ModelChoice | undefined => {
    const m = c.obj(v, key);
    if (!m) return undefined;
    const model = c.str(m, 'model', `${key}.model`);
    const effort = c.oneOf(m, 'effort', EFFORTS, `${key}.effort`);
    return model && effort ? { model, effort } : undefined;
  };
  const id = c.str(o, 'id');
  const description = c.str(o, 'description');
  const def = choice(o.default, 'default');
  let roles: ModelSetting['roles'];
  if (o.roles !== undefined && o.roles !== null) {
    const r = c.obj(o.roles, 'roles');
    if (r) {
      const out: Partial<Record<Role, ModelChoice>> = {};
      for (const role of ROLES) {
        const ch = choice(r[role], `roles.${role}`);
        if (ch) out[role] = ch;
      }
      for (const k of Object.keys(r)) if (!(ROLES as readonly string[]).includes(k)) c.fail(`roles.${k}`, `is not a role; roles are ${ROLES.join(', ')}`);
      roles = out as Record<Role, ModelChoice>;
    }
  }
  if (c.errors.length || !id || !description || !def) throw new TaskFormatError(c.errors);
  return { id, description, default: def, ...(roles ? { roles } : {}) };
}

/** Load models/<name>.yaml; `name` may also be a path to a YAML file. */
export async function loadModelSetting(name: string, dir = path.join(packageDir(), 'models')): Promise<ModelSetting> {
  const file = name.endsWith('.yaml') || name.includes('/') ? path.resolve(name) : path.join(dir, `${name}.yaml`);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    throw new Error(`No model setting "${name}" (looked for ${file})`);
  }
  const setting = parseModelSetting(YAML.parse(text), file);
  if (!name.includes('/') && !name.endsWith('.yaml') && setting.id !== name) {
    throw new TaskFormatError([`${file}: id: "${setting.id}" must match the file name "${name}"`]);
  }
  return setting;
}

/** Two runs are comparable only when this matches: the content, not the name. */
export function settingHash(s: ModelSetting): string {
  const canon = (v: unknown): unknown =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]))
      : v;
  return sha256(JSON.stringify(canon(s)));
}
