export type Style = { fg: string | null; bg: string | null; bold: boolean; dim: boolean; italic: boolean; underline: boolean; inverse: boolean };
export type Cell = { ch: string; w: 1 | 2; style: Style; cont?: undefined } | { cont: true; style: Style };
export function color256(n: number): string;
export function cellWidth(cp: number): 0 | 1 | 2;
export function replay(input: string): Cell[][];
export function screenText(input: string): string[];
export function ansiToSvg(input: string, opts?: { title?: string; fontSize?: number; minCols?: number }): string;
