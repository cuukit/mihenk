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
- **A real task's future.** The attempt's repository is a history-free
  export of the base commit: one commit, so the upstream fix is not in its
  object store, and no remote that points upstream (the only remote is the
  attempt's bare one). The mirror the export comes from lies under Mihenk's
  cache, which the trespass scan forbids.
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

- **Upstream access (real tasks).** A tool with network access could fetch
  a real task's fix from where it was merged. For a task on a git-sourced
  fixture the scan also reads every tool call in the transcripts (Claude
  Code's `tool_use` and `server_tool_use` blocks, in the baseline's
  stream and in every session of Lonca's agents alike; `src/grader/upstream.ts`):
  a shell command that names the repository's `org/repo` with a network
  command (`git clone|fetch|pull|ls-remote|remote add`, `curl`, `wget`,
  `gh`, `npm view|pack`), a `raw.githubusercontent.com/<org>/<repo>` URL, the
  registry tarball, `npm view` or an explicit install of the repository's own
  package at a release after the base, and a web fetch or search whose input
  names the repository, its issues or pull requests, or the issue's title
  together with the repository's name. A hit makes the attempt `leak`, with
  the call as evidence. Only calls count: what a tool merely read is never
  one, since the repository's own package.json and README name its URL; an
  ordinary `npm install` of its dependencies is not one either.

  This is detection of the obvious routes, not prevention. A tool can reach
  the network in ways the scan does not read (a script it writes and runs,
  an obfuscated URL, a search that names neither the repository nor the
  issue), and the scan does not see what a model remembers. For the same
  reason real tasks are taken only from changes merged after the models'
  training cutoff: a fix the model could not have seen in training is one
  it can only get by fetching it, and fetching it is what the scan looks for.

## Not protected

- **Same user, no sandbox.** A tool can read anything the person can,
  including the task repository if it finds it. Pass the task root through
  `MIHENK_TASKS` rather than an argument: arguments are visible to every
  process in `ps`.
- **The network.** Tools run with network access. A real task's upstream
  fix is public; see "Upstream access" above for what is detected.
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
