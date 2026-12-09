import { realpathSync } from 'node:fs';

/**
 * Values a tool under test must never see in its environment: the task
 * repository's path and the sealing key. The runner registers them; every
 * adapter builds its child environment with `toolEnv`.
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

/** Variables a host agent session sets; a tool under test starts clean of them. */
const HOST_SESSION = /^(CLAUDECODE|CLAUDE_CODE_.*|CLAUDE_AGENT_SDK_.*|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_PREVIEW_.*|AI_AGENT|MIHENK_.*)$/;
/** Credentials a CLI needs to sign in are kept. */
const KEEP = /^(CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CONFIG_DIR)$/;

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
  return { ...env, ...extra };
}
