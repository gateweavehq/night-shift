# Night Shift: design and shared contracts

Night Shift is a personal coding agent that lives on a Fly.io Sprite. A signed GitHub webhook for a
labelled issue wakes it. It takes a checkpoint, has a coding agent make the change, runs the tests,
undoes a failed attempt by restoring the checkpoint, has a model of another family read the diff,
opens a pull request and asks its owner once before it merges. Keys stay in Sprites connectors.

## Rules

- Plain JavaScript ES modules for Node 22 or later. No TypeScript, no build step.
- Zero npm dependencies: only Node's built-in modules. `test/package.test.js` enforces this.
- Tests use `node:test` and `node:assert/strict` and live in `test/**/*.test.js`. Test doubles live
  in `test/fakes/`. `npm test` must pass on Windows and Linux before every push.
- Every module must be testable without a Sprite and without the network. Inject what touches the
  outside world (`gateway`, `spriteEnv`, `log`, `now`, `spawn`, file paths) and give it a default.
- Never write a secret, token, key, account id or email address into code, tests, docs, logs or
  commits. Test keys must be obviously fake, like `sk-test-not-a-key`.
- The repository will be public. Never mention internal issue-tracker keys in files, code comments
  or commit messages.
- Docs and comments are in English, in short plain sentences. Comment why, not what.
- Keep each change to its own slice. Don't rewrite another slice's files; if a shared contract below
  must change, say so in the pull request.

## Layout

```
bin/night-shift.js     the command: serve, doctor, setup
src/                   one small module per concern
src/coder/             the coding-agent adapters
test/                  *.test.js files
test/fakes/            test doubles (a fake gateway, a fake sprite-env)
```

## Shared contracts

Slices are built in parallel. These shapes let their modules fit together.

### `gateway` (src/gateway.js)

```js
const { status, data, headers } = await gateway.call(provider, method, path, body, options);
```

- `provider` is a connector name: `github`, `openrouter` or `agentmail`.
- `path` starts with `/` and is the provider's own API path, for example `/repos/o/r/issues/5/comments`.
- `body` is an object sent as JSON, or undefined. `options` may hold `{ headers, timeoutMs }`.
- `data` is the parsed JSON when the response is JSON, otherwise the text.
- The real gateway is `https://api.sprites.dev/v1/gateway/<provider>/<connection_id>`. Base URLs come
  from `GET https://api.sprites.dev/v1/gateway/list`. Never send an `Authorization` header: the
  gateway identifies the calling Sprite itself.
- For `openrouter` the gateway maps `<base>/X` to `https://openrouter.ai/api/X`. Chat is
  `POST /v1/chat/completions` (`/chat/completions` is a 404), and Claude Code's `ANTHROPIC_BASE_URL`
  is the base itself, because Claude Code adds `/v1/messages`. Claude Code needs some token, so it
  gets the placeholder `sprites-gateway`; the gateway replaces a client's placeholder with the real
  key. Our own calls still send no `Authorization` header.
- OpenRouter error bodies carry the account's `user_id`. Log or post only `error.message`, never a
  raw error body.
- `gateway.baseUrl(provider)` gives a connector's base URL from the same list `call` reads. Claude Code's
  base is, in this order, `config.coder.baseUrl`, `NIGHT_SHIFT_MODEL_BASE_URL`, then the `openrouter` base
  (`modelBaseUrl` in src/gateway.js). Nothing else fetches the list. Overlapping lookups share one request, and a
  connector the list lacks is not looked for again until 30 seconds after the request that found it missing.
- `redactingGateway(gateway, redact)` is the one choke point for what is posted to GitHub. `serve` wraps the real
  gateway in it, so every module's writes pass through it. For every POST, PATCH, PUT and DELETE to `github`, each
  string of the JSON body goes through the redactor from `createRedactor` (the webhook secret and key shapes): comments,
  pull request titles and bodies, commit messages. File content is the exception: a blob, a contents-API file or inline
  tree content (and a tree path or request address) that holds the exact webhook secret is refused with a
  `SecretInContentError` (`code: "secret-in-content"`), and file content is never rewritten, because test fixtures may
  hold fake keys on purpose. The runner turns that error into a failed attempt with a plain lesson. The runner's own
  redaction stays; this is defence in depth. A tree path is checked for the exact secret and never rewritten.
  `redactingGateway(gateway, redact, { halted })` also refuses every call that is not a GET (`HaltedError`) once
  `halted()` is true, which `serve` ties to the runner: nothing is written after a restore returned, whoever asks.

### Ledger markers (src/ledger.js)

Every state change is posted to the issue first, as a comment whose last line is

```
<!-- night-shift:v1 {"step":"claimed","attempt":1, ...} -->
```

- `marker(step, data)` returns that line. `readLedger(comments, { login })` returns the parsed
  entries `{ commentId, step, ...data }` in order, trusting only comments by the agent's own login.
  A marker-shaped line inside a fenced block is quoted output, never a marker.
- Steps: `claimed`, `checkpoint`, `attempt-failed`, `green`, `review`, `fix-started`, `publishing`,
  `pull-request`, `asked`, and the final ones `merged`, `declined`, `gave-up`.
- `postStep({ github, log, login, number, step, data, text, retry })` is the one code path that posts a ledger comment (the runner,
  the claim, the ask and the merge all use it). The post is retried with backoff by default (an undefined `retry` means the
  default delays, an object `{ delays, sleep }` changes them, and only `retry: false` means one try). After the post, outside the
  retry, it writes one `log.info` line, `ledger: <step>`, with `issue`, `step` and the short fields (`attempt`, `round`, `phase`,
  `checkpoint`, `durationMs`, `findings`, `blocking`, `pullRequest`). A log that throws is ignored: logging is never retried and
  never undoes a post. Lessons, output, summaries and finding text stay in the ledger.
- The post token: every ledger post carries a random token of 16 lowercase hex characters in its marker, as `post`
  (`newPostToken`, `POST_TOKEN` in src/ledger.js). Hex can never match a key shape (`sk-`, `gh?_`, `github_pat_`, `xox`), and 16
  characters can never hold the webhook secret (32 or more), so the gateway's redaction never changes it. Markers without a
  token (older ones) parse exactly as before and never match a retry.
- How a retry finds its earlier save: it matches the agent's login, the marker's step and the marker's `post` token, never the
  body text (the gateway may have redacted the body, so it can differ from what was built). It reads only the comments updated
  since the first try began, less a 10 minute margin for clock skew (`since` query on the issue comments endpoint:
  `github.listComments(number, { since })`, `sinceFor` and `SINCE_MARGIN_MS` in src/ledger.js). The single-page guarantee is
  narrow: when the whole window fits on one page, no deletion can move a save onto a page that was already read. The read now
  keeps the same property across several pages by reading them backwards: a deletion can show a comment twice, which
  de-duplication absorbs, but cannot hide a later comment the way a forward read can. What remains outside that guarantee is a
  save outside the window because of clock skew, deletion of the save itself, the scan's page cap (a capped read warns and is
  partial), an older comment edited into the `since` window (which can push the save out of view), or a GitHub answer that is
  inconsistent in another way.
- `claimIssue` retries its whole read-then-post itself, so its post is `retry: false`. A claim body is the same for everyone, so
  the claim's marker carries the same `post` token: a retry looks for a `claimed` comment with our token in the same window
  before it reads the whole ledger, so a page shift in the full read cannot make a second claim. A claim with our token was saved
  by a try of ours whose response was lost (logged once, `posted: true`, and `entries` is the whole ledger, read in full as on a
  first try, with the window used only to find the token; if the whole ledger shows a final entry by then, it is `posted: false` and
  not logged); any other claim, including one from before the
  token, is somebody else's (no log, `posted: false`).
- Limit: if every try fails, the step may be on GitHub without a log line. The next start-up reconcile reads the ledger. A save
  stamped more than the margin before the first try (a badly skewed clock) is also out of the window.
- `formatDuration` in src/pr-body.js is the one place a duration becomes text: whole milliseconds under a second ("345 ms"),
  then "12 s" and "1 min 5 s".

### `spriteEnv` (src/sprite.js)

```js
const id = await spriteEnv.checkpoint(comment); // "v12"
await spriteEnv.restore(id);                    // ends this process on a real Sprite
await spriteEnv.listCheckpoints();              // [{ id, comment, createdAt }]
await spriteEnv.task.start(name, expire);       // keeps the Sprite awake while work runs
await spriteEnv.task.refresh(name);
await spriteEnv.task.end(name);
```

### Keep-awake hold (src/wake.js)

A Sprite sleeps about a second after its last inbound request closes, and outbound requests do not keep it awake.
`createWake({ spriteEnv, log, name = "night-shift-wake", expire = "5m", everyMs = 60_000, halted })` returns `{ hold }`.
`await hold()` resolves once the task is registered and gives a `release()` that is safe to call twice. Holds are
counted: the task starts on the first, is refreshed every `everyMs` while any is open and ends with the last. A start
that fails tries a refresh of the same name (a task the last process left); if that fails too it logs a warning and
the hold still resolves. Once `halted()` is true, a release leaves the task to expire, so the Sprite stays awake
through the restart. The webhook handler awaits a hold before it answers a queued issue (released when the queue is
idle) or a handed-on comment (released when the hook settles); an ignored, repeated or halted delivery takes none.
It looks at `halted()` again once the hold is taken: after a restore it gives the hold back and answers 503, with
nothing started and the delivery not recorded, so it can be sent again.
`serve` holds from before the start-up recovery until the queue is idle and the scan of asked pull requests is done.
The runner's own heartbeat is separate and unchanged.

### Changed files (src/workspace.js)

`workspace.changedFiles()` returns
`[{ path, status: "added" | "modified" | "deleted", mode: "100644" | "100755" | "120000", content }]`,
where `content` is a Buffer (the link target for mode 120000), or null for a deleted file. `workspace.diff()` returns a unified diff of the working copy as it is now.
`workspace.diffOf(files)` returns the unified diff of a list like that one without reading the working copy, so
the diff of a saved change cannot differ from the saved bytes.

### Reader findings (src/reader.js)

```js
{ findings: [{ rank, severity: "blocking" | "should-fix" | "nit", file, line, claim, evidence, fix }],
  notChecked: "what the diff alone could not show" }
```

There is no verdict field. The reader lists problems and never approves.

### Config (src/config.js)

`~/.night-shift/config.json`, with the path overridable:
`{ repo, label, agentLogin, ownerLogin, coder: { kind, model, family },
reader: { model, family }, limits: { maxAttempts, coderMinutes, testMinutes }, sandbox }`. `sandbox` is true or false; see the
threat model.
The webhook secret is the one secret on the Sprite, in `~/.night-shift/webhook-secret` (mode 600).

### `log` (src/log.js)

`createLog({ secrets, write })` returns `{ info, warn, error }`, each taking `(message, fields)`. It
redacts the given secrets and anything shaped like a key (`sk-`, `ghp_`, `gho_`, `github_pat_`, `xox`).

### Free text on GitHub (src/markdown.js)

Free text from the coder, the reader, the tests, the issue or the owner reaches a pull request body or a comment only
redacted, collapsed and cut, and then through `inert`, which puts a U+2060 WORD JOINER after every `<` and `@`: no raw
HTML, no forged marker, no mention, and a code span still shows `<`. Ledger marker data never gets the joiners. The
coder's summary keeps its lines in the body: bullets form one list (a blank line between them is kept once), every
other line is a paragraph of its own, and its 1000-character cap counts the text as written, separators and `...` included.

### The command (bin/night-shift.js)

- `night-shift serve` runs the service. Without `hooks` it wires `createAskAndMerge` from src/ask.js into the runner:
  `afterPullRequest` asks the owner once, and `issue_comment` webhooks reach `onIssueComment`. While it is up, a scan
  of every still-open ask runs every 10 minutes in case an answer's webhook was lost. The scan is chained, not
  interval-driven: one timer is outstanding and the next wait starts after the scan, so a Sprite frozen in hibernation
  wakes to one late scan rather than a burst, and scans never overlap. Mail is not part of v1.
- `night-shift doctor` checks that no key or signed-in coding agent is on the Sprite, and prints the sandbox self-test (see
  the threat model).
- `night-shift setup` is `node src/setup.js` (`setup` and `parseSetupArgs` from src/setup.js): both make the webhook secret,
  write the config and create the service. On Linux they also do the sandbox's one-time work with sudo.
  `node src/setup.js` keeps working.
- `main(argv, { env, stdout, stderr, hooks, deps })`: `deps` is for tests (`gateway`, `spriteEnv`, `coder`, `reader`,
  `runnerOptions`, `retry`, `logWrite`, `onListening`, `platform`, `sandbox`, `createProxy`, `scanIntervalMs`,
  `scanTimer`, and `doctor` for doctor's own).

### Threat model

- The coder's tests are code it may change, so the coder can run any code. On the service's own user that code could
  call the GitHub connector as the owner (the merge endpoint included), read the webhook secret and use the Sprite's
  management socket. So everything that runs workspace code goes through one launcher in src/sandbox.js: the coder
  (Claude Code, or Codex) and every test run. Nothing else runs workspace code. The service's own git commands read
  the working copy, and its `.git` stays the service's (below).
- The launcher is `sudo -n unshare --net --mount --fork -- /bin/sh -c <LAUNCH_SCRIPT> night-shift-sandbox <uid> <gid>
  env -i HOME=... PATH=... <passed vars> <absolute command> <args>`. As root, the script brings `lo` up, runs
  `mount -n --make-rprivate /`, binds `/dev/null` over `/.sprite/api.sock`, mounts a fresh tmpfs on `/run`,
  `/.sprite/checkpoints`, `/.sprite/logs`, `/.sprite/policy` and `/.sprite/tmp` where they exist (every mount is `-n`,
  so mount records nothing under `/run`, the host's or the fresh one), then runs
  `setpriv --reuid --regid --clear-groups --no-new-privs`. The user is `night-shift-coder`. `PATH` is the copied coder
  binaries (`/opt/night-shift/bin`), `/.sprite/bin`, node's directory and the system's. Commands are absolute, because
  sudo's `secure_path` lacks `/.sprite/bin`. `HOME` and `PATH` cannot be overridden by what a caller passes; the tests
  get `env: {}`.
- Working copies live in `/var/lib/night-shift/workspaces/issue-<n>` (`workspaceRoot` of the runner). Before each
  sandboxed run, `sandbox.enter(dir)` gives the service's files in it to the coder user, except the top-level `.git`,
  and leaves the directory itself the service's, with the coder's group and mode 1770: the sticky bit stops the coder
  from replacing `.git`, where a hook, `core.fsmonitor` or a filter would run as the service. After it,
  `sandbox.leave(dir)` kills every process of the coder user and gives back what the coder owns, never following a
  link. Both run in `finally`, around the coder and around the tests. Saved changes, the rollback marker and the
  journal stay in `~/.night-shift`, out of the coder's reach. A fix round still pending after a restart reopens the
  copy; when it cannot be opened (after an upgrade from copies in the data directory, say), the copy is built again
  under the workspace root on the commit the saved change was made on (`createWorkspace({ commit })`), the saved bytes
  are written into it, and the fix round runs only if the copy then holds exactly the saved change.
- The model is reached only through src/model-proxy.js, served by `serve` on `/var/lib/night-shift/proxy/model.sock`. Inside
  the sandbox, src/bridge.js listens on `127.0.0.1:8765` and pipes to that socket; its source is passed to `node -e`,
  because the coder user cannot read this checkout. The coder's base URL is the bridge. The proxy forwards only to
  paths under the model connector's base URL (`modelBaseUrl`). It refuses dot segments, encoded dots, slashes and
  backslashes, absolute-form and authority-form targets, `CONNECT` and upgrades, drops `Authorization` and
  `x-api-key`, and passes streaming answers through. Test runs get no bridge, and their launch script
  (`testLaunchScript`) mounts an empty tmpfs over `/var/lib/night-shift/proxy` as well, so no path in a test run leads
  to a proxy socket. The proxy removes a socket left at its path only when nothing answers on it, and never anything
  that is not a socket: a second `serve` fails instead of taking a running one's socket. A `serve` that fails after
  the proxy listens (a webhook port that is taken, say) closes the proxy before it throws.
- One `serve` per Sprite is the supported setup: two started at once over a stale proxy socket can race (known limit).
- Fail closed: before it listens, `serve` runs a self-test through the launcher and the bridge, and refuses to start,
  with a log line naming each failed check, unless all hold: it runs as `night-shift-coder`; reading the webhook secret
  and the config fails; a TCP connect to `api.sprites.dev:443` fails; a request to the management socket fails;
  `sudo -n true` fails; a request through the bridge reaches the proxy (`/night-shift-proxy/ping`, answered by the
  proxy itself); no mount is shared with the host (no `shared:` or `master:` tag in `/proc/self/mountinfo`); each
  directory of the fresh-tmpfs list that exists is a tmpfs mount and empty; the only group is the coder's; and
  `NoNewPrivs` is 1. The network check does not rest on DNS: it fails if any interface other than loopback has an
  address, besides any connect that succeeds (to `api.sprites.dev:443` by name and by the addresses resolved outside).
  The probe's answer counts only if it exited with code 0 on its own: a timeout, a signal or any other exit fails
  every check. `doctor` prints each check and whether the copied coder binary is older than the service user's; it
  uses a proxy socket of its own in the same directory.
- `setup` does the one-time work with sudo, and every step can be repeated: the system user with a nologin shell and
  its own home, a git config that lets it run `git diff` on a copy the service owns (written as the coder through
  `setpriv` and renamed into place, never written as root in the coder-writable home), the workspace root and the
  socket directory, and a copy of the configured coder family's binary (`readlink -f`, then `install`) with its version
  recorded in `~/.night-shift/sandbox.json`.
- The `sandbox` setting is on by default on Linux and may not be false there. Elsewhere it cannot run, so it is off,
  for development only, and `serve` logs a warning.
- `npm test` stays fakes only. `npm run test:sandbox` (test/integration/sandbox.linux.js) runs the real launcher on
  Linux with passwordless sudo, in its own CI step: the real self-test, the hand-over, the test runner, a repeat setup
  over a planted link, a test run that cannot reach the proxy socket, and a break check for each guard that takes only
  that guard away (the network namespace, against a loopback fixture of its own; the coder's uid, swapped for another
  unprivileged one; groups;
  no-new-privs; the tmpfs over a stand-in Sprite mount; the socket mask; the proxy; private mounts) and asserts that
  exactly its check fails. Without sudo or the tools it is skipped, and says why; the private-mount break check is
  skipped where the host's `/` is not shared.
- The webhook secret is still the one secret on the Sprite. If it ever leaked, anyone holding it could forge signed
  webhook events, so a webhook body is a hint and GitHub is the truth. No decision rests on what a signed body claims when GitHub can
  confirm it through the connector, which acts as the owner:
  - Before an issue is claimed, it is read again (`GET /repos/{repo}/issues/{n}`). It must be open, carry the label now
    and not be a pull request.
  - A `/merge` or `/close` webhook is only a hint to look. The command itself is read from GitHub, from the comments of
    that pull request (the repository is in the API path), never from the webhook body.
  - Otherwise the event is ignored. A failed read ignores it too, and never merges.
- An answer must survive a restart, and must be used once. One code path (`check` in src/ask.js) serves the webhook, the
  start-up scan and the moment right after the ask is recorded. It runs inside a lock per pull request, from a fresh
  read of the ledger and the comments, and acts only if the pull request has no final entry (`merged`, `declined`,
  `gave-up`). GitHub comment ids grow with time, so they order everything. A command counts only if its id is above the
  threshold: the id of the ask comment, or the highest id that any Night Shift note on the pull request says it
  answered, whichever is larger. Every command that is acted on and cannot complete gets its own note, never
  deduplicated, whose last line is `<!-- night-shift:note {"answers":<comment id>} -->`. So an answered command is never
  used again, and a command posted while another was being answered is not hidden by that one's note. The newest
  command above the threshold is carried out.
  - A comment is Night Shift's (an ask or a note) only if it is by the agent's login and its last non-empty line is
    exactly such a marker line (only trailing whitespace is ignored, so an indented example is not one). A marker quoted
    elsewhere in a comment is not one. A command is never a note: a comment whose first line is `/merge` or `/close` is
    a command whatever else it holds. So every text Night Shift writes on a pull request starts with something that is
    not a command (`@owner`, "Not merged:", "Not closed:", "Closed this pull request").
  - The comments are read from the last page backwards (`Link` `last`, then `prev`, 100 a page; a header with `next` and
    no `last` is followed forward to the end first), as far back as the ask
    comment and the threshold need. A comment deleted between two page reads then shows an item twice and never hides
    one. A comment added during the read is picked up by its own webhook hint.
  - A listing that fails is retried when the failure is transient (5xx, network). If every try fails, nothing is
    answered, a warning is logged, and the next hint or scan reads again.
  - After every reconcile (start-up included) `ask.scan()` checks each asked pull request, and `afterPullRequest` checks
    once right after `asked` is recorded. `serve` reconciles once, at start-up. Nothing reconciles on a timer.
- The first filters on the signed body stay. A merge still needs the head the owner was asked about.
- Nothing posted to GitHub can carry the exact secret (the choke point above), and the Sprite holds no other secret.
- Limits: a secret changed beyond exact matching (split, encoded) is not caught, and a forger with the secret can still
  make Night Shift look at a real labelled issue. The coder can still spend the model budget through the proxy. The
  change itself is untrusted, so the second reader and the owner review it. A kernel escape is out of scope. Off
  Linux there is no sandbox.

### Runner hooks (src/runner.js)

`createRunner({ ..., hooks })` takes two optional async functions. Both default to doing nothing, so
a runner without hooks works. `bin/night-shift.js` passes `hooks` through `main(argv, { hooks })`.

```js
hooks.afterPullRequest({ issue, pullRequest, headSha });
hooks.onIssueComment(event);
```

- `afterPullRequest` runs once the ledger has the `pull-request` entry, and the Sprite stays awake
  (the runner's task is kept alive) until the hook returns, on a first run and on a repeat alike. `issue` is
  `{ number, title, body }`, `pullRequest` is `{ number, url, branch }` and `headSha` is the commit
  the branch points at. If the process stops before this hook returns, the next run calls it again
  until an `asked` entry is in the ledger, so a hook must check the ledger and be safe to repeat.
  An error from the hook ends the run; the next start-up calls it again.
- `onIssueComment` gets the `issue_comment.created` webhook payload, as it came. A failing hook is
  logged and never fails the delivery.
- The ledger steps the runner writes: `checkpoint` `{ attempt, id }`, `attempt-failed`
  `{ attempt, checkpoint, lesson, output, testCommand?, phase?, kind? }` (`kind` names three failures of an attempt:
  `"no-change"` when the coder changed no file, `"red-tests"` when the test command ran and failed or timed out, and
  `"launch"` when it never started; other failures leave it out; the give-up reason counts only the entries outside
  a fix round, and reads the lesson of one without `kind`;
  `phase: "fix"` for a failed fix round, which does not use up an attempt; a fix round that a restart cut short has
  `{ phase: "fix", interrupted: true, reason }` and no lesson, and its comment and the pull request body say
  "fix round interrupted by a restart; findings left open"), `green` `{ attempt, checkpoint, testCommand? }`,
  `review` `{ attempt, round, findings, notChecked, blocking? }` (`round: 1` is the reader's answer:
  `findings` keeps at most 20, blocking ones first, and `blocking` counts all of them; `round: 2`
  marks a finished fix round), `fix-started` `{ attempt }` (written before the fix coder runs, so a
  review that was saved but never acted on can be told from a fix round that began),
  `publishing` `{ attempt, commit }` (a commit SHA, written before the branch is made to point at it),
  `pull-request` `{ attempt, number, url, branch, headSha, commits }` and `gave-up` `{ reason }`.
  `commits` lists every commit SHA the pull request writer returned or the runner recorded as
  `publishing`. It is passed back as `ownedCommits` on a later call, so a branch left behind by a
  failed pull request call is still recognised as the runner's own.
- Everything that reaches the ledger or a pull request is redacted before it is cut to length, hidden
  marker fields included, with the webhook secret and key-shaped values (`createRedactor` in src/log.js, passed
  as `redact` to the runner and to `createCoder`). The coder adapters and the test runner redact their own summaries,
  failure details and output before their first cut. A test command with a secret in it is never written to the ledger.
- The reader sees the diff of the saved change (read back from disk), and the pull request is made from the same
  saved files, in both rounds. A write to the working copy after the check reaches neither.
- `testCommand` is recorded once, by the first test run that really started the command: `runTests` returns
  `started: true` once the child process was created, so a timeout or a death on a signal counts as started.
  A fix round never records it.
- A failed attempt writes a rollback marker (`rollback.json` in the data directory) before it posts
  `attempt-failed`. The marker is on the disk a checkpoint covers, so the restore removes it. A run that
  finds one restores that checkpoint first and starts no work. Jobs wait for start-up recovery
  (`runner.recover()`) before they read the journal.
- The runner's own `log.info` lines, besides `ledger: <step>`: `coding agent started` (`issue`, `attempt`, `phase` for a fix round only, `kind`; written right before `coder.run`, so a setup failure writes neither line), `coding agent finished` (`issue`, `attempt`, `phase`, `durationMs` of the `coder.run` call alone, `files` the number of changed paths, or `null` when they cannot be counted, `ok`; a timeout or crash is `ok: false`) and `restoring checkpoint` (`issue`, `checkpoint`), written just before every `spriteEnv.restore`. They carry no summary, lesson, output or model text.
- After `restore` the runner does nothing: a restarted run reads the ledger and carries on. Anything
  a hook needs to survive a restore belongs in the ledger, not on disk or in memory.
- On a real Sprite `restore` answers at once and the environment restarts about a second later. Once it has returned,
  `runner.halted()` is true: `run` starts nothing, `onIssueComment` does nothing, the queue starts no more jobs (what it
  holds waits) and the webhook handler answers 503 without recording the delivery or starting work. The next process
  rebuilds the queue from GitHub.
