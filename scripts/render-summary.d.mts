export function problems(data: unknown): string[];
export function render(template: string, data: unknown): string;
export function gapOf(values: Record<string, { v: number; text: unknown }>): { id: string; times: number | null } | null;
