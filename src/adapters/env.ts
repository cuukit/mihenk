import { realpathSync } from 'node:fs';
import path from 'node:path';
import { gradingTmp } from '../util/tmp.js';

/**
 * Values a tool under test must never see in its environment: the task
 * repository's path and the sealing key. The runner registers them; every
 * adapter builds its child environment with `toolEnv` or `cleanEnv`.
 */
const secrets = new Set<string>();

export function registerSecret(value: string | undefined): void {
  if (!value) return;
  secrets.add(value);
  try {
    secrets.add(realpathSync(value));
  } catch {
    // not a path
  }
}

export function registeredSecrets(): string[] {
  return [...secrets];
}

/** Variables a host agent session sets; a tool under test starts clean of them. */
const HOST_SESSION = /^(CLAUDECODE|CLAUDE_CODE_.*|CLAUDE_AGENT_SDK_.*|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_PREVIEW_.*|AI_AGENT|MIHENK_.*)$/;
/**
 * The GitHub CLI's credentials and host: no arm acts as the person on GitHub
 * (docs/isolation.md). Never in a tool's environment, whatever else is kept.
 */
export const GITHUB_KEYS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_HOST'] as const;
const withoutGithub = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  for (const k of GITHUB_KEYS) delete env[k];
  return env;
};
/** Credentials a CLI needs to sign in are kept. */
const KEEP = /^(CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CONFIG_DIR)$/;

/**
 * The person's environment minus the host session's variables and anything
 * that carries a registered secret. Only for launching a program that builds
 * its own environment (macOS `open`); a tool or tool-written code gets
 * `cleanEnv`.
 */
export function toolEnv(cwd: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (HOST_SESSION.test(k) && !KEEP.test(k)) continue;
    if ([...secrets].some((s) => v.includes(s))) continue;
    env[k] = v;
  }
  delete env.OLDPWD;
  env.PWD = cwd;
  return withoutGithub({ ...env, ...extra });
}

/**
 * The fixed part of every environment Mihenk builds for a tool or for code a
 * tool wrote: the same locale and time zone on every machine, so a test that
 * formats a date or a number cannot pass on one machine and fail on another.
 */
export const FIXED_ENV = { LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', TZ: 'UTC' } as const;

/** Variables taken from the person's environment as they are, when set. Nothing else is. */
const BASE_KEYS = ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'SHELL', 'TERM'];
/** A proxy or a corporate CA the network needs; they carry no credential of the model provider. */
const NETWORK_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'];
/** What Claude Code needs to reach the API as the person (never given to tool-written code). */
export const CLAUDE_AUTH_KEYS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'];

/** The PATH every child gets: this node first, so `node`, `npm` and `npx` are the ones Mihenk runs on. */
export function childPath(): string {
  const dirs = [path.dirname(process.execPath), ...(process.env.PATH ?? '/usr/bin:/bin').split(':')].filter(Boolean);
  return [...new Set(dirs)].join(':');
}

export type CleanEnvOptions = {
  /** Keep the Claude Code auth variables (for a Claude Code process, never for tests). */
  claudeAuth?: boolean;
  extra?: Record<string, string>;
};

/**
 * An environment built from an allow-list: PATH, HOME, TMPDIR and the like,
 * the fixed locale and time zone, network proxies, and the Claude auth
 * variables only when asked. NODE_OPTIONS, CI, FORCE_COLOR, the host
 * session's variables, GitHub's tokens and everything else are left out.
 */
export function cleanEnv(cwd: string, o: CleanEnvOptions = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const keys = [...BASE_KEYS, ...NETWORK_KEYS, ...(o.claudeAuth ? CLAUDE_AUTH_KEYS : [])];
  for (const k of keys) {
    const v = process.env[k];
    if (v === undefined || v === '') continue;
    if (!CLAUDE_AUTH_KEYS.includes(k) && [...secrets].some((s) => v.includes(s))) continue;
    env[k] = v;
  }
  env.PATH = childPath();
  env.PWD = cwd;
  Object.assign(env, FIXED_ENV);
  return withoutGithub({ ...env, ...(o.extra ?? {}) });
}

/**
 * The grader's environment: the allow-list without any credential. Tests the
 * tool wrote run here, so they never see a Claude token. Inside a grading
 * step (`withGradingTmp`) the temp dir is the step's own: no two gradings,
 * and no two steps of one, share a path under it. Outside one (the Lonca
 * arm's install environment) it is the person's, as for any tool.
 */
export function graderEnv(cwd: string): NodeJS.ProcessEnv {
  const tmp = gradingTmp();
  return cleanEnv(cwd, {
    extra: {
      npm_config_update_notifier: 'false',
      npm_config_fund: 'false',
      npm_config_audit: 'false',
      NO_UPDATE_NOTIFIER: '1',
      ...(tmp ? { TMPDIR: tmp, TMP: tmp, TEMP: tmp } : {}),
    },
  });
}
