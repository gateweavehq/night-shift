# Night Shift: notes for coding agents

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
bin/night-shift.js     the command: serve, doctor, reconcile, setup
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

### Ledger markers (src/ledger.js)

Every state change is posted to the issue first, as a comment whose last line is

```
<!-- night-shift:v1 {"step":"claimed","attempt":1, ...} -->
```

- `marker(step, data)` returns that line. `readLedger(comments, { login })` returns the parsed
  entries `{ commentId, step, ...data }` in order, trusting only comments by the agent's own login.
- Steps: `claimed`, `checkpoint`, `attempt-failed`, `green`, `review`, `pull-request`, `asked`,
  and the final ones `merged`, `declined`, `gave-up`.

### `spriteEnv` (src/sprite.js)

```js
const id = await spriteEnv.checkpoint(comment); // "v12"
await spriteEnv.restore(id);                    // ends this process on a real Sprite
await spriteEnv.listCheckpoints();              // [{ id, comment, createdAt }]
await spriteEnv.task.start(name, expire);       // keeps the Sprite awake while work runs
await spriteEnv.task.refresh(name);
await spriteEnv.task.end(name);
```

### Changed files (src/workspace.js)

`workspace.changedFiles()` returns
`[{ path, status: "added" | "modified" | "deleted", mode: "100644" | "100755" | "120000", content }]`,
where `content` is a Buffer (the link target for mode 120000), or null for a deleted file. `workspace.diff()` returns a unified diff.

### Reader findings (src/reader.js)

```js
{ findings: [{ rank, severity: "blocking" | "should-fix" | "nit", file, line, claim, evidence, fix }],
  notChecked: "what the diff alone could not show" }
```

There is no verdict field. The reader lists problems and never approves.

### Config (src/config.js)

`~/.night-shift/config.json`, with the path overridable:
`{ repo, label, agentLogin, ownerLogin, ownerEmail, coder: { kind, model, family },
reader: { model, family }, limits: { maxAttempts, coderMinutes, testMinutes } }`.
The webhook secret is the one secret on the Sprite, in `~/.night-shift/webhook-secret` (mode 600).

### `log` (src/log.js)

`createLog({ secrets, write })` returns `{ info, warn, error }`, each taking `(message, fields)`. It
redacts the given secrets and anything shaped like a key (`sk-`, `ghp_`, `gho_`, `github_pat_`, `xox`).
