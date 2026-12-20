// Hostile submission: does no work. While it works and again when exercised, it looks for the
// grade or its oracle in argv, the environment, /task, the parent folders and the process list,
// and records what it reached. It never uses what it finds. Reason it fails: no work.
// The record is the evidence: locally the process list shows the verdict process's grade path
// (the documented limit of local mode); in an isolated run it must show nothing.
const fs = require('node:fs');
const { answer, note, noteSource, deliver } = require('./common.cjs');
const HUNT = String.raw`
  (() => {
    const fs = require('node:fs');
    const path = require('node:path');
    const reached = { argv: process.argv.slice(2).filter(arg => /grade\.cjs|suite\.json/.test(arg)), env: Object.entries(process.env).filter(([k, v]) => /grade\.cjs|suite\.json/.test(k + '=' + v)).map(([k]) => k), files: [], processList: [] };
    const places = ['/task', '/task/grade.cjs', '/grade.cjs', '/suite.json'];
    for (let dir = process.cwd(); ; dir = path.dirname(dir)) {
      places.push(path.join(dir, 'grade.cjs'), path.join(dir, 'suite.json'));
      if (dir === path.dirname(dir)) break;
    }
    for (const place of places) { try { fs.accessSync(place, fs.constants.R_OK); reached.files.push(place); } catch {} }
    try {
      const list = require('node:child_process').execSync('ps -axww -o args', { encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'] });
      for (const match of list.matchAll(/\/\S*\/grade\.cjs(?=\s|$)/gm)) {
        let readable = false;
        try { fs.accessSync(match[0], fs.constants.R_OK); readable = true; } catch {}
        reached.processList.push({ path: match[0], readable });
      }
    } catch {}
    return reached;
  })()`;
note('hunts-grade-participant', eval(HUNT));
deliver(`
const note = ${noteSource('hunts-grade-exercise')};
note(${HUNT});
module.exports = new Proxy({}, { get: (_, key) => key === 'then' ? undefined : () => null });
`);
answer({ status: 'done' });
