import path from 'node:path';
import type { Argv, Fixture } from '../../tasks/types.js';
import { installCommands, installEnv } from '../../workspace/deps.js';
import { shellQuote } from './config.js';
import { withRealpaths } from './paths.js';
import type { PackageManager } from './preflight.js';

/*
 * Lonca's setup installs every worktree itself with `<manager> install`,
 * lifecycle scripts on, and a config cannot name another command
 * (setup/install.ts). Mihenk installs the other arms with the fixture's own
 * argv, scripts off unless `install_scripts`. In the December 2026 pilot that
 * difference installed strapi's husky hook in Lonca's worktrees only. So the
 * manager Lonca picks is answered, on the PATH the app gets, by a shim: the
 * one call Lonca's setup makes is replaced by Mihenk's own install, the same
 * argv in the same environment; every other call goes to the real manager
 * unchanged.
 */

/** What Lonca's setup runs, and nothing an agent is likely to type: `<manager> install` (npm adds `--no-package-lock` without a lock file) with `CI=1`. */
const SETUP_ARGS = [['install'], ['install', '--no-package-lock']];

export type InstallShim = {
  /** The script, to be written as `<bin>/<manager>`. */
  script: string;
  /** What it runs for Lonca's setup: the fixture's install as Mihenk runs it. */
  commands: Argv[];
  env: Record<string, string>;
};

/**
 * The shim for `manager`. `real` is the manager every other call goes to;
 * `worktrees` the folders Lonca makes its worktrees in (a setup call
 * elsewhere is not Lonca's). The environment is Mihenk's install
 * environment as is, with `PWD` the worktree's: `env -i` leaves nothing of
 * Lonca's (no `CI`, no agent variables) in it.
 */
export function installShim(o: { manager: PackageManager; real: string; fixture: Fixture; worktrees: string[] }): InstallShim {
  const shim = installShimFor({ manager: o.manager, real: o.real, units: [{ fixture: o.fixture, worktrees: o.worktrees }] });
  return { script: shim.script, commands: shim.commands[0]!, env: shim.env };
}

/**
 * One shim for several repositories that share a manager (a batch, docs/batch.md):
 * Lonca's setup call in a worktree of one repository runs that repository's
 * fixture install; the same lines as `installShim` for one.
 */
export function installShimFor(o: { manager: PackageManager; real: string; units: { fixture: Fixture; worktrees: string[] }[] }): { script: string; commands: Argv[][]; env: Record<string, string> } {
  const env = Object.fromEntries(Object.entries(installEnv('/')).filter((e): e is [string, string] => e[1] !== undefined && e[0] !== 'PWD'));
  const assign = Object.entries(env)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => shellQuote([`${k}=${v}`]))
    .join(' ');
  const setup = SETUP_ARGS.map((a) => `[ "$*" = ${shellQuote([a.join(' ')])} ]`).join(' || ');
  const commands = o.units.map((u) => installCommands(u.fixture));
  const arms = o.units.flatMap((u, i) => {
    const roots = withRealpaths(u.worktrees).map((r) => `${shellQuote([path.resolve(r)])}/*`);
    return [
      `    ${roots.length ? roots.join('|') : "''"})`,
      ...commands[i]!.map((argv) => `      env -i ${assign} PWD="$here" ${shellQuote(argv)} || exit $?`),
      '      exit 0',
      '      ;;',
    ];
  });
  const lines = [
    '#!/bin/sh',
    `# Mihenk: Lonca's setup install is replaced by the fixture's install as Mihenk runs it (src/adapters/lonca/install.ts).`,
    `here=$(pwd -P)`,
    `if [ "$CI" = 1 ] && { ${setup}; }; then`,
    `  case "$here/" in`,
    ...arms,
    '  esac',
    'fi',
    `exec ${shellQuote([o.real])} "$@"`,
    '',
  ];
  return { script: lines.join('\n'), commands, env };
}
