export function build(spec: Record<string, any>, root: string): any;
export function leftOut(spec: Record<string, any>, root: string): string[];
export function regradedResults(spec: Record<string, any>, root: string): string[];
export const DAY_HOURS: number;
type Person = { hours: number; stepSeconds: number; reads: number; recalls: number };
export const HUMAN: Readonly<{ readWpm: number; writeWpm: number; cardWords: number; typical: Person; slow: Person; quick: Person }>;
export function asks(delivery: any, from: { read?: number; issueWords: number }): any;
export function attention(asked: any, h?: Person): { issue: number; look: number };
export function workingDay(delivery: any, asked: any, o?: { h?: Person; trying?: number; writing?: boolean; alone?: boolean }): { each: number; issues: number; attention: number };
