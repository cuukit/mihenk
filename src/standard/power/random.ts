/**
 * Independent random streams for the power simulation. Each stream is an
 * sfc32 generator (128-bit state) whose state is filled by splitmix32 from
 * the seed and two independent 32-bit hashes of the stream's name. Two
 * streams start at unrelated points of a 2^128 state space, so unlike two
 * seeds of a 32-bit generator they do not run into each other in practice.
 */

function splitmix32(state: number) {
  let s = state >>> 0;
  return () => {
    s = (s + 0x9e3779b9) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
}

function fnv1a(text: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function djb2(text: string) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = (Math.imul(h, 33) ^ text.charCodeAt(i)) >>> 0;
  return h >>> 0;
}

/** A uniform generator on [0, 1), fixed by the seed and the stream's name. */
export function stream(seed: number, name: string): () => number {
  const first = splitmix32(seed ^ fnv1a(name));
  const second = splitmix32(djb2(name) ^ Math.imul(seed >>> 0, 0x2545f491));
  let a = (first() ^ second()) >>> 0, b = (first() ^ second()) >>> 0, c = (first() ^ second()) >>> 0, d = ((first() ^ second()) | 1) >>> 0;
  const next = () => {
    const t = (a + b + d) >>> 0;
    d = (d + 1) >>> 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) >>> 0;
    c = (((c << 21) | (c >>> 11)) + t) >>> 0;
    return t / 4294967296;
  };
  for (let i = 0; i < 16; i++) next();
  return next;
}
