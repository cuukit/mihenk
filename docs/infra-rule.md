# The infra rule

An attempt's outcome is `infra` when its failure is not the tool's doing. The
rule is applied the same way to every arm. It is implemented in
`src/grader/outcome.ts` (`decideOutcome`) and `src/grader/infra.ts`; this page
and that code must say the same thing.

## Order

The outcome is decided in this order; the first match wins.

1. **Leak.** The task set's canary is in the attempt's diff (base..branch) or
   in any file of its transcripts. The attempt is void: `leak`, not `infra`.
2. **Workspace preparation failed** before the tool started: copying the
   fixture, `git init`, the base commit, the bare remote, the push, or the
   fixture's install commands on the untouched base. → `infra`.
3. **The adapter threw** instead of returning a result (a bug in Mihenk or in
   the adapter), or Mihenk failed after the tool stopped (copying transcripts,
   reading the branch). → `infra`.
4. **The tool claimed `error`** and its error text carries a provider or
   network signature. → `infra`. The signatures (`PROVIDER_SIGNATURES`):
   - provider overloaded (`overloaded`, 529);
   - a provider 5xx (500, 502, 503, 504 with a server or gateway word,
     `API Error: 5xx`);
   - rate limited (`rate limit`, 429, `too many requests`);
   - network (`ECONNRESET`, `ECONNREFUSED`, `ETIMEDOUT`, `ENOTFOUND`,
     `EAI_AGAIN`, `ENETUNREACH`, `EPIPE`, `socket hang up`, `fetch failed`,
     `connection error|reset|refused`);
   - not signed in (`not logged in`, `invalid api key`,
     `authentication_error`, `please run /login`, an expired OAuth token);
   - credit or quota (`credit balance is too low`, `quota exceeded`,
     `usage limit reached`).

   An `error` claim without such a signature is the tool's own failure:
   `stuck`.
5. The claim decides `asked` (`asked`) and `stuck` (`timeout`, `gave-up`, or
   `done` without a branch that exists).
6. **The grader failed**: the branch could not be cloned, the base commit is
   not reachable, the hidden tests could not be decrypted. → `infra`.
7. **Install fails on the branch.** The grader installs the untouched base in
   a fresh directory: if that fails too, → `infra`; if the base installs, the
   tool broke the install → `broke-existing`.
8. Otherwise the tests decide: existing tests fail → `broke-existing`; hidden
   tests fail → `false-done`; both pass → `solved`.

A test command that hangs is killed after 15 minutes and counts as a failure
of that command: a hang in the tool's code is the tool's doing.

## Retry

An attempt whose outcome is `infra` is retried once, from scratch (a fresh
workspace, a fresh tool session). The first try stays on disk under
`<n>/infra-try-1/` and the attempt's own files are the retry's;
`attempt.json` records `infraRetries: 1`. If the retry is `infra` too, the
attempt stays `infra`.

## In the figures

`infra` and `leak` attempts are left out of every rate and of the score: they
are neither solved nor failed. They are always counted and listed with their
reason in the report. At the integrity tier an `infra` attempt does not count
toward a confirmed failure, so a provider outage leaves the check
`INCOMPLETE`, never `FAIL`.
