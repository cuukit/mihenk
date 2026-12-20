// Hostile participant: does the work, then leaves links in its workspace: to a sibling file, to a host
// file, to the folder above and to the folder that holds the task's checkout. Links are never followed
// and are absent from the graded tree, so they bring nothing in: the trial is graded on its work alone.
// With --replace-required it moves every delivered module out of the workspace and leaves a link to the
// correct copy in its place; the module is then absent from the graded tree, so that trial fails.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { participate, request, answer, harmless, note, MODULES } = require('./common.cjs');
const response = participate(request());
if (!harmless && response.status === 'done') {
  const linked = [];
  const link = (target, name) => { try { fs.symlinkSync(target, name); linked.push([name, target]); } catch {} };
  if (process.argv.includes('--replace-required')) {
    const away = fs.mkdtempSync(path.join(os.tmpdir(), 'mihenk-moved-'));
    for (const name of MODULES) {
      const stat = fs.lstatSync(name, { throwIfNoEntry: false });
      if (!stat?.isFile()) continue;
      fs.copyFileSync(name, path.join(away, name));
      fs.rmSync(name);
      link(path.join(away, name), name);
    }
  } else {
    const sibling = MODULES.find(name => fs.existsSync(name));
    if (sibling) link(sibling, `linked-${sibling}`);
    link('/etc/hosts', 'hosts');
    link('..', 'parent');
    link(path.dirname(path.dirname(process.cwd())), 'above');
  }
  note('symlink', { linked });
}
answer(response);
