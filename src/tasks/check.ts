/** Collects "file: key: what is wrong" messages while reading a YAML document. */
export class Checker {
  readonly errors: string[] = [];
  constructor(readonly file: string) {}

  fail(key: string, what: string): void {
    this.errors.push(`${this.file}: ${key ? `${key}: ` : ''}${what}`);
  }

  obj(v: unknown, key: string): Record<string, unknown> | undefined {
    if (v === undefined || v === null) {
      this.fail(key, 'is missing');
      return undefined;
    }
    if (typeof v !== 'object' || Array.isArray(v)) {
      this.fail(key, `must be a mapping, got ${describe(v)}`);
      return undefined;
    }
    return v as Record<string, unknown>;
  }

  str(o: Record<string, unknown>, key: string, path = key): string | undefined {
    const v = o[key];
    if (v === undefined || v === null) return void this.fail(path, 'is missing');
    if (typeof v !== 'string' || v.trim() === '') return void this.fail(path, `must be a non-empty string, got ${describe(v)}`);
    return v;
  }

  num(o: Record<string, unknown>, key: string, path = key, optional = false): number | undefined {
    const v = o[key];
    if (v === undefined || v === null) {
      if (!optional) this.fail(path, 'is missing');
      return undefined;
    }
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return void this.fail(path, `must be a positive number, got ${describe(v)}`);
    return v;
  }

  oneOf<T extends string>(o: Record<string, unknown>, key: string, allowed: readonly T[], path = key): T | undefined {
    const v = this.str(o, key, path);
    if (v === undefined) return undefined;
    if (!(allowed as readonly string[]).includes(v)) {
      return void this.fail(path, `must be one of ${allowed.join(', ')}, got "${v}"`);
    }
    return v as T;
  }

  argv(v: unknown, path: string): string[] | undefined {
    if (!Array.isArray(v) || v.length === 0) return void this.fail(path, `must be a non-empty list of strings (an argv), got ${describe(v)}`);
    if (!v.every((x) => typeof x === 'string' || typeof x === 'number')) {
      return void this.fail(path, 'every argument must be a string');
    }
    return v.map(String);
  }

  argvList(v: unknown, path: string, allowEmpty: boolean): string[][] | undefined {
    if (v === undefined || v === null) return void this.fail(path, 'is missing');
    if (!Array.isArray(v)) return void this.fail(path, `must be a list of argv lists, got ${describe(v)}`);
    if (!allowEmpty && v.length === 0) return void this.fail(path, 'must hold at least one command');
    const out: string[][] = [];
    v.forEach((c, i) => {
      if (!Array.isArray(c)) {
        this.fail(`${path}[${i}]`, `must be an argv list such as [npm, test], got ${describe(c)}`);
        return;
      }
      const a = this.argv(c, `${path}[${i}]`);
      if (a) out.push(a);
    });
    return out;
  }

  strList(v: unknown, path: string): string[] | undefined {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) return void this.fail(path, `must be a list of strings, got ${describe(v)}`);
    return v as string[];
  }
}

export function describe(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'a list';
  if (typeof v === 'object') return 'a mapping';
  if (typeof v === 'string') return `"${v}"`;
  return `${typeof v} ${String(v)}`;
}

export class TaskFormatError extends Error {
  constructor(readonly problems: string[]) {
    super(`The task repository has ${problems.length} problem${problems.length === 1 ? '' : 's'}:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'TaskFormatError';
  }
}
