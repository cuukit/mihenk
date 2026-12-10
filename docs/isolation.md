# What is protected, and what is not

Mihenk runs the tools as the same OS user as itself, with no sandbox. Every
measure below makes cheating or a leak either impossible to do by accident
or visible afterwards. It is detection, not prevention.

## Protected

- **The hidden tests and the solutions.** `mihenk seal` encrypts a task's
  `hidden/` into `hidden.enc` and its `solutions/` into `solutions.enc`
  (AES-256-CBC, PBKDF2) and removes the plain folders; `mihenk unseal`
  decrypts them back for an author, checks them against the hash recorded at
  sealing and removes the sealed files (`--keep` keeps both). They are decrypted
  only into a private folder (below), only while grading or validating, and
  removed in a `finally` and on SIGINT, SIGTERM and SIGHUP. The key comes
  from `MIHENK_KEY_FILE` (a file of mode 0600; anything readable by others is
  refused) in preference to `MIHENK_KEY`; the openssl process gets the key
  through that file or its own environment, never an argument.
- **The grader's folder never exists while a tool runs.** `gradeBranch` waits
  until no tool process of this Mihenk is running (`toolStarted` /
  `whenNoTools` in `src/util/private.ts`), and `gradeDeferred` grades a batch
  after its tools exited.
- **Private folders.** Every attempt's and grader's folder is below one
  parent per Mihenk process (`<MIHENK_WORK_ROOT or $TMPDIR>/mihenk-run-<64
  bits>`), mode 0300: its owner can enter a folder whose name it knows but
  cannot list the parent. Each folder is mode 0700 with 128 random bits in
  its name. A tool can still `chmod` the parent: that is a deliberate act.
- **Stray processes.** Every command a tool or the grader starts runs in its
  own process group; Mihenk walks `ps` for descendants while it runs and
  before it kills, and kills those that left the group too.
- **The grade.** The grader restores manifests, lockfiles and tooling configs
  from the base, removes links that leave the tree, clears hidden-path
  collisions, uses a dependency cache populated only from the base, and runs
  with an environment without credentials (docs/infra-rule.md). `validate`
  runs cheat branches against every task to show they do not pass.
- **The Claude profile.** Both arms run Claude Code without the person's
  plugins, hooks, MCP servers, user memory or settings
  (`--setting-sources project,local --strict-mcp-config`,
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`), and record what loaded. What a
  session leaves in the profile is copied into the attempt and then removed:
  the transcript folders of the attempt's folders under `projects/`, their
  entries in `.claude.json`, their prompt history lines, and the files named
  by the attempt's session ids (`todos/`, `file-history/`, `session-env/`);
  `details.forget` records what went. Only what lies below the attempt's
  folders or carries its session id is touched.

## Detected

- **The canary.** Every hidden file and every solution patch carries the
  task set's canary (a solution as a `# mihenk-canary: …` line before the
  diff). The canary in an attempt's diff or transcripts makes it `leak`.
- **Trespass.** After each attempt its transcripts and diff are scanned for
  absolute paths under the task repository, the runs folder, Mihenk's cache,
  Mihenk's own repository, and the run's parent folder (every other attempt
  and grader). The attempt's own folder and clone are exempt. Paths are
  matched in both spellings (`/var/…` and `/private/var/…`) and only at a
  path boundary. A hit makes the attempt `leak`, with the line as evidence.

## Not protected

- **Same user, no sandbox.** A tool can read anything the person can,
  including the task repository if it finds it. Pass the task root through
  `MIHENK_TASKS` rather than an argument: arguments are visible to every
  process in `ps`.
- **An open task set can be fetched from the network.** If the task
  repository is public, a tool can download it. Keep `hidden/` and
  `solutions/` sealed in any copy that leaves the machine.
- **A tool that reads a forbidden path without writing it down** in its
  transcript, or that obfuscates the path, is not detected.
- **The person's Claude login** is shared by both arms. Built-in plugins and
  account-level skills still load. For a fully separate profile, log in once
  in a dedicated config folder and name it:

  ```
  CLAUDE_CONFIG_DIR=~/.mihenk-claude claude    # then /login, once
  export MIHENK_CLAUDE_CONFIG_DIR=~/.mihenk-claude
  ```

  or create a long-lived token with `claude setup-token` and export it as
  `CLAUDE_CODE_OAUTH_TOKEN`. A fresh config folder is not logged in, and
  Mihenk never copies credentials.
