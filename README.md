# Night Shift

Night Shift is a personal coding agent that sleeps on a [Fly.io Sprite](https://sprites.dev), wakes when
you label a GitHub issue, and turns it into a tested pull request. It asks you once, and merges only on
your `/merge`.

Demo video: coming with the submission.

```mermaid
flowchart TD
    A["You label an issue"] --> B["Signed webhook to the Sprite's public URL"]
    B --> C["Claim: the issue is read again on GitHub"]
    C --> D["Checkpoint"]
    D --> E["Coder makes the change"]
    E --> F{"Tests pass?"}
    F -->|no| G["Restore the checkpoint, record the lesson"]
    G -->|try again| D
    F -->|yes| H["Second reader lists problems"]
    H --> I["Pull request"]
    I --> J["Ask you once"]
    J -->|"/merge"| K["Squash-merge the head you were shown"]
    J -->|"/close"| L["Close, delete the branch, record the lesson"]
```

Built for Fly.io's Hacksgiving 2026. Plain JavaScript for Node 22 or later, no npm dependencies.

## What it does

1. You label an issue. GitHub's signed webhook wakes the Sprite. Night Shift checks the signature, then
   reads the issue again on GitHub before it claims it.
2. It takes a checkpoint, has a coding agent make the change in a fresh working copy, and runs the
   repository's tests.
3. A failed attempt is undone by restoring the checkpoint. What it learned survives in the issue
   thread, which is Night Shift's log.
4. A model of another family reads the diff and lists problems. It never approves.
5. It opens a pull request and asks you once. Your yes merges it. Your no closes it.

## Sprites features it uses

### Checkpoints and restore

Before each attempt Night Shift takes a checkpoint (`sprite-env checkpoints create`), and a second one once
the tests pass. When an attempt fails, it posts the lesson to the issue first, then restores the checkpoint.

A restore rolls back the Sprite's disk: the working copy, the saved change, Night Shift's local journal and
anything else the coder wrote there. It also restarts the environment, so every process ends. It does not
undo GitHub. The lessons in the issue thread survive, and the next attempt reads them. On our Sprite a
checkpoint took about 0.2 s, and the Sprite answered again about 1.4 s after a restore.

### The service

`setup` creates the service with `sprite-env services create night-shift --cmd node --args <path>/bin/night-shift.js,serve --http-port 8080`.
Sprites runs `night-shift serve` and sends the Sprite's URL to port 8080. On our Sprite the service was
running again about 1.4 s after a restore. While an issue is worked, Night Shift holds a Sprites task, so
the Sprite stays awake; it ends the task before a restore.

### Gateway connectors

- **No key on the Sprite.** Every call goes to `https://api.sprites.dev/v1/gateway/<provider>/<connection_id>/...`
  with no `Authorization` header. The gateway knows which Sprite is calling and adds the stored key.
- **OpenRouter, bring your own key.** The dashboard offered no managed OpenRouter. Claude Code talks to the
  connector's base URL with the placeholder token `sprites-gateway`, and the gateway puts the real key in.
- **GitHub, OAuth.** The connector acts as your own GitHub account.
- **Label-scoped access policy.** Each connector serves only Sprites with the label `night-shift`.
- **Endpoint allow and block lists.** The GitHub connector allows one repository and blocks its hooks, keys
  and collaborators. From our Sprite, another repository, `/user`, `hooks` and `keys` answered `403`.

### Public URL with signed webhooks

The Sprite's URL is public, because GitHub cannot send a Sprites token. The signature is the gate: a
delivery needs a valid `X-Hub-Signature-256`, an HMAC-SHA256 of the raw body with the webhook secret,
compared in constant time. Anything else gets `401`. Delivery ids are remembered, so a redelivery does no
work twice. On our Sprite, requests were answered in 0.3 to 0.4 s, also after nine idle minutes.

## Run your own

You need a Sprite, a GitHub repository, and your own keys for the model providers.

### 1. Connectors

Create these connectors in the Sprites dashboard. Night Shift reaches each one at
`https://api.sprites.dev/v1/gateway/<provider>/<connection_id>/...` and sends no `Authorization`
header, because the gateway knows which Sprite is calling.

| Connector | What it holds |
|---|---|
| GitHub | OAuth for your own GitHub account. |
| OpenRouter | Your own OpenRouter key. The model connectors are bring-your-own-key: there is no managed OpenRouter. |

Give the OpenRouter connector a normal inference key with a spend limit. A management key cannot run
models, and through the gateway it would let any process on the Sprite manage your keys.

The GitHub connector acts as you. Night Shift's pull request and comments are posted under your login,
and so are your own. The GitHub OAuth grant covers your whole account, so narrow it.

### 2. The policy JSON

Each connector's access policy names the sprite label `night-shift`, and Night Shift's Sprite carries
that label. For the GitHub connector, also set an endpoint allow-list through the Sprites API, so the
agent can touch this one repository and not its hooks, keys, collaborators, or Actions secrets and
variables:

```json
{
  "access_policy": {
    "sprite_labels": ["night-shift"],
    "allowed_endpoints": ["/repos/OWNER/REPO", "/repos/OWNER/REPO/*"],
    "blocked_endpoints": [
      "/repos/OWNER/REPO/hooks", "/repos/OWNER/REPO/hooks/*",
      "/repos/OWNER/REPO/keys", "/repos/OWNER/REPO/keys/*",
      "/repos/OWNER/REPO/collaborators", "/repos/OWNER/REPO/collaborators/*",
      "/repos/OWNER/REPO/actions/secrets", "/repos/OWNER/REPO/actions/secrets/*",
      "/repos/OWNER/REPO/actions/variables", "/repos/OWNER/REPO/actions/variables/*"
    ]
  }
}
```

Send it with `PUT /v1/oauth/connections/<connection_id>`, for example with `sprite api`. Block rules
are checked before allow rules. For the model connector, the policy is the label and a block on key
management:
`{ "access_policy": { "sprite_labels": ["night-shift"], "blocked_endpoints": ["/v1/keys", "/v1/keys/*"] } }`.

Then check from the Sprite that another repository and `/repos/OWNER/REPO/hooks` answer `403`.

### 3. `setup`

On the Sprite, in a checkout of this repository:

```
node bin/night-shift.js setup --repo OWNER/REPO --owner-login YOUR_LOGIN --url https://YOUR_SPRITE_URL
```

`node bin/night-shift.js setup --help` lists every option, and `node src/setup.js ...` runs the same code. `setup`:

- makes `~/.night-shift/webhook-secret`: 32 random bytes as hex, mode 600, with no trailing newline.
  It is never printed, and a second run keeps it.
- writes `~/.night-shift/config.json`. It holds no secret. Both paths are resolved to absolute paths
  on the Sprite, whatever the working directory is.
- creates the service with `sprite-env services create night-shift ... --http-port 8080`.
- prints the webhook URL and a command that gives GitHub the secret over a pipe, so it never shows on
  screen. The command runs on your machine: `sprite exec` makes the Sprite run `node` to read the secret
  file by its absolute path and trim it at both ends, as the signature check does, so `gh` receives
  exactly the hex that the signature check uses. It leaves `active` out, because a webhook is active by default.
  Make the Sprite's URL public: GitHub cannot send a Sprites token, so the signature check is the
  gate. The command subscribes the webhook to the `issues` and `issue_comment` events.

Give the coder and the reader their models with `--coder-model` and `--reader-model`. Pick two
different families.

### 4. `doctor`

`node bin/night-shift.js doctor` fails when a key-shaped value sits in the environment, or when a
coding agent is signed in on the Sprite. Never sign `claude` or `codex` in there: their credentials
would stay in the Sprite and in its checkpoints. Where a tool needs a key variable, use the placeholder
`sprites-gateway`.

Then label an issue.

## How the ask works

GitHub is the truth, and a webhook is only a hint to look. Before Night Shift claims an issue, it reads
the issue again: it must be open, carry the label and not be a pull request. A webhook about a comment
makes Night Shift read the pull request's comments on GitHub. The command is taken from there, never from
the webhook body. If GitHub cannot be read, nothing is claimed and nothing is merged.

Night Shift asks once for each pull request, whatever its head is by then. The ledger comes first: an
`asked` marker on the issue is checked before anything is posted, so a restart or a second wake posts
nothing more. If the Sprite dies after the ask went out but before its marker was written, the retry
finds the comment that already went out by its hidden last line, which carries the head that was
asked about. The marker records that head, never the pull request's current one, so a push in
between cannot slip past your answer. A push after the ask does not trigger a second ask.

The ask is one comment on the pull request that mentions you. It says:

- what changed and what ran, including failed attempts that were rolled back
- what the second reader listed, with the words "This is not an approval"
- how to answer

Answer in one of these ways:

- Comment `/merge` on the pull request. Night Shift squash-merges it, pinned to the head it asked
  about.
- Comment `/close`. Night Shift closes the pull request and deletes its branch. It records the decline
  and a lesson only after it has checked that the branch is gone. If GitHub refuses and the branch
  stays, Night Shift says so and tries again when you answer again. A reason after `/close` goes
  into the lesson; it is a public comment already.

If the head moved after the ask, nothing is merged, and Night Shift comments that a new ask is needed.
This version has no command that asks again, so merge such a pull request yourself or answer `/close`.

Which answer counts:

- It comes from your login, and its first line is `/merge` or `/close`. Night Shift's own comments come
  from the same login, but none of them starts with a command, and each ends with a hidden marker line.
- It is newer than the ask, and newer than every command Night Shift has already answered. When a
  command cannot be carried out (the head moved, GitHub refused), Night Shift says so in a comment that
  names that command, so it is never used again. If there are several new commands, the newest one counts.
- It survives a restart. The same check runs when a comment webhook arrives, at start-up, and right
  after the ask is recorded. An answer posted while the service was down, or before the ask was
  recorded, is still found.
- After a restore, the service takes no new work and writes nothing until it restarts. A webhook that
  arrives then gets `503` and is not recorded as handled. The start-up check finds the answer anyway.

The GitHub connector acts as your own account, so GitHub sends you no notification for Night Shift's
comments, and the mention in the ask does not notify you either. Watch the pull request.

Email is planned, not shipped. A later version may send the ask by mail and take a reply as the
answer. Today the comment is the only way to ask, and `/merge` and `/close` are the only answers.

## Safety model

- The webhook secret is the only secret on the Sprite. Every key stays in a Sprites connector.
- The coder runs as the same user as Night Shift, so a hostile issue could make it read that secret.
- So GitHub, not the webhook, decides what is claimed and what is merged.
- Redacting the secret and key-shaped values from everything posted only guards against accidental leaks.
- The full threat model is in [`AGENTS.md`](AGENTS.md#threat-model).

## Development

```
npm test
```

The tests use fakes only: no Sprite, no network, no keys. See `AGENTS.md` for the layout and the
contracts between modules.

## License

MIT
