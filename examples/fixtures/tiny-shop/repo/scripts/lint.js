// A tiny lint: no console.log left in src/.
import { readdirSync, readFileSync } from 'node:fs';

let bad = 0;
for (const f of readdirSync('src')) {
  const text = readFileSync(`src/${f}`, 'utf8');
  if (text.includes('console.log')) {
    console.error(`src/${f}: console.log left in`);
    bad++;
  }
}
process.exit(bad ? 1 : 0);
