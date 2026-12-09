/**
 * Markup that is already safe. Only this module's tag and the chart code make
 * it; every other value is escaped on the way in, so a task title, a question
 * or a grader log can never become markup.
 */
export class Raw {
  constructor(readonly value: string) {}
  toString(): string {
    return this.value;
  }
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ENTITIES[c]!);
}

export type Value = Raw | string | number | boolean | null | undefined | Value[];

function piece(v: Value): string {
  if (v === null || v === undefined || v === false || v === true) return '';
  if (v instanceof Raw) return v.value;
  if (Array.isArray(v)) return v.map(piece).join('');
  return esc(String(v));
}

/** A template tag that escapes every interpolated value that is not Raw. */
export function html(strings: TemplateStringsArray, ...values: Value[]): Raw {
  let out = strings[0]!;
  for (let i = 0; i < values.length; i++) out += piece(values[i]!) + strings[i + 1]!;
  return new Raw(out);
}

/** Trusted markup produced by this module's own code (the logo, chart geometry). */
export function trusted(s: string): Raw {
  return new Raw(s);
}
