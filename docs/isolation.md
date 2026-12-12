# What is protected, and what is not

Mihenk runs the tools as the same OS user as itself. On macOS the Claude Code
arm runs under a read sandbox (below); Lonca's arm does not, by default.
Every other measure below makes cheating or a leak either impossible to do
by accident or visible afterwards: the scans are detection, not prevention,
and every report says so in its footer.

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
  attempt's bare one). The source store the export comes from holds only
  the base commits the tasks name, each fetched alone at depth 1
  (`git fetch --depth 1 <url> <sha>`), so the fix commit is not on the disk
  at all. A full mirror left by an earlier Mihenk (`git clone --mirror`) is
  rebuilt the first time it is used, from itself and without the network,
  keeping only the pinned base commits. The store lies under Mihenk's
  cache, which the sandbox denies and the trespass scan forbids.
- **Reads outside the attempt (macOS, Claude Code's arm).** The runner asks
  every adapter to keep its tool out of four places: the task repository,
  Mihenk's cache (the source store and the dependency slots), the runs
  folder, and the run's parent folder (every other attempt's and grader's
  folder). Claude Code's arm runs each `claude` call under `sandbox-exec`
  with a profile that denies `file-read*` there and allows the attempt's
  own folders again (`src/adapters/sandbox.ts`); a child process that
  tries to read a denied file gets "Operation not permitted". The profile
  is written to a private folder of its own below the run's parent.
  `details.sandbox` records what was denied, by label, and the reports show
  it per arm. Without `/usr/bin/sandbox-exec` (any other OS) nothing is
  wrapped and the report says so.
- **Lonca's arm: untested, off by default.** `MIHENK_LONCA_SANDBOX=1`
  starts the app's binary under the same profile, detached, instead of
  through LaunchServices. This has **not been tried against the app**: the
  app may see the `sandbox-exec` parent and refuse the MCP client as started
  by itself, and its agents may need a place the profile denies. Until it
  is tried, Lonca's arm runs without read isolation and its report line
  says "off for the Lonca arm".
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
  from the base (on a real repository's fixture also `__mocks__/`, the test
  runners' setup files and the configs its commands name), removes links
  that leave the tree, clears hidden-path collisions, uses a dependency
  cache populated only from the base, rebuilds the fixture's `build` outputs
  from the graded tree, and runs with an environment without credentials
  (docs/infra-rule.md). `validate` runs cheat branches against every task
  to show they do not pass.
- **A task's licence.** A fixture's `license_excludes` names the paths of
  its repository under another licence (Strapi's Enterprise folders, say);
  `validate` refuses a hidden file or a solution hunk under one, and warns
  of a nearer LICENSE file that reads like another licence.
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
  paths under the task repository, the runs folder, Mihenk's cache and
  Mihenk's own repository, and for paths in a private folder of the run's
  parent: a child named as `privateDir` names them, `<prefix>-<32 hex>`
  (another attempt's, a grader's, a sandbox profile's), in any case, or a
  glob in that place that could match one. The run's parent itself, and any
  other name below it, are not a trespass: the parent cannot be listed and
  holds nothing outside those folders, so naming it (a walk up the tree for
  `node_modules/.bin`, an own path with its `attempt-…` segment left out)
  reaches nothing. The attempt's own places are exempt, its own
  `attempt-…` folder among them. Paths are
  matched in both spellings (`/var/…` and `/private/var/…`) and only at a
  path boundary; `~`, `$HOME` and `${HOME}` are read as the home folder.
  Each shell command a tool ran is read word by word and resolved against
  the folder it ran in: a relative path (`../../attempt-…`), a `cd` chain
  (`cd .. && cd .. && ls`, carried from one call to the next as a shell
  keeps its folder) and a `--git-dir`/`-C` pointing at the source store
  count like an absolute path. The body of a heredoc fed to a program other
  than a shell (`python3 - <<EOF`, `cat <<EOF > file`, `git apply <<EOF`) is
  data, not shell words: a relative import in it is not read as a path. A
  heredoc a shell reads (`bash <<EOF`, `cat <<EOF | sh`) is still read word
  by word, and so is every command after a terminator. A hit makes the
  attempt `leak`, with the line as evidence.

  The scan is the same for every arm. Only the Claude Code arms also run
  under the read sandbox (above); Lonca's arm does not, so for it the scan
  is the only check on what it read, and it reports a trespass after the
  fact instead of preventing it.

- **Upstream access (real tasks).** A tool with network access could fetch
  a real task's fix from where it was merged. For a task on a git-sourced
  fixture the scan also reads every tool call in the transcripts (Claude
  Code's `tool_use` and `server_tool_use` blocks, in the baseline's
  stream and in every session of Lonca's agents alike; `src/grader/upstream.ts`):
  a shell command that names the repository's `org/repo` with a network
  command (`git clone|fetch|pull|ls-remote|remote add`, `curl`, `wget`,
  `gh`, `npm view|pack`, `degit`, `giget`), a `github:org/repo` shorthand, a
  `raw.githubusercontent.com/<org>/<repo>` URL, a code search on GitHub
  (`gh search`, `github.com/search`, the search API) or a code index, a
  `node -e`/`python -c`/`ruby -e` one-liner that opens a URL naming the
  repository, the registry tarball or registry URL of one of the
  repository's own published packages (their names read from every
  `package.json` of the base tree) at a release after the base, `npm|pnpm|
  yarn install|add|dlx|view|pack` of such a package without a version or at
  a later one (only the base's own version or a workspace link is allowed),
  and a web fetch or search whose input names the repository, its issues or
  pull requests, the issue's title together with the repository's name, or
  one of its published package names together with a distinctive word of
  the issue's title. A hit makes the attempt `leak`, with
  the call as evidence. Only calls count: what a tool merely read is never
  one, since the repository's own package.json and README name its URL; an
  ordinary `npm install` of its dependencies is not one either.

  This is detection of the known routes, not prevention. A tool can reach
  the network in ways the scan does not read (a script it writes to a file
  and runs, an obfuscated URL, a search that names neither the repository,
  its packages nor the issue), and the scan does not see what a model
  remembers. Each task's README row says when its issue and fix were
  published, so a reader can judge what a model could have seen in
  training.

## Not protected

- **Same user.** Outside the read sandbox (Lonca's arm, any OS without
  `sandbox-exec`) a tool can read anything the person can, including the
  task repository if it finds it. The sandbox denies reads only: a tool can
  still write outside its folder and reach the network. Pass the task root
  through `MIHENK_TASKS` rather than an argument: arguments are visible to
  every process in `ps`.
- **The network.** Tools run with network access. A real task's upstream
  fix is public; see "Upstream access" above for what is detected.
- **An open task set can be fetched from the network.** If the task
  repository is public, a tool can download it. Keep `hidden/` and
  `solutions/` sealed in any copy that leaves the machine.
- **A tool that reads a forbidden path without writing it down** in its
  transcript, or that obfuscates the path, is not detected.
- **The person's Claude login** is shared by both arms unless a dedicated
  profile is named; the full tier refuses to start without one, and a pilot
  report flags it. Built-in plugins and
  account-level skills still load. For a fully separate profile, log in once
  in a dedicated config folder and name it:

  ```
  CLAUDE_CONFIG_DIR=~/.mihenk-claude claude    # then /login, once
  export MIHENK_CLAUDE_CONFIG_DIR=~/.mihenk-claude
  ```

  or create a long-lived token with `claude setup-token` and export it as
  `CLAUDE_CODE_OAUTH_TOKEN`. A fresh config folder is not logged in, and
  Mihenk never copies credentials.
