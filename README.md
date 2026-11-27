# Night Shift

A personal coding agent that sleeps on a [Fly.io Sprite](https://sprites.dev), wakes when you label a
GitHub issue, and asks you before it merges.

Built for Fly.io's Hacksgiving 2026. Plain JavaScript for Node 22 or later, no npm dependencies.

## What it does

1. You label an issue. GitHub's signed webhook wakes the Sprite, and Night Shift checks the signature.
2. It takes a checkpoint, has a coding agent make the change in a fresh working copy, and runs the
   repository's tests.
3. A failed attempt is undone by restoring the checkpoint. What it learned survives in the issue
   thread, which is Night Shift's log.
4. A model of another family reads the diff and lists problems. It never approves.
5. It opens a pull request and asks you once. Your yes merges it. Your no closes it.

Keys stay in Sprites connectors. The one secret on the Sprite is the webhook secret.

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
| AgentMail (optional) | Your own AgentMail key. Without it the ask is a comment on the pull request. |

The GitHub connector acts as you. Night Shift's pull request and comments are posted under your login,
and so are your own. The GitHub OAuth grant covers your whole account, so narrow it.

### 2. The policy JSON

Each connector's access policy names the sprite label `night-shift`, and Night Shift's Sprite carries
that label. For the GitHub connector, also set an endpoint allow-list through the Sprites API, so the
agent can touch this one repository and not its hooks, keys, collaborators or workflows:

```json
{
  "access_policy": {
    "sprite_labels": ["night-shift"],
    "allowed_endpoints": ["/repos/OWNER/REPO", "/repos/OWNER/REPO/*"],
    "blocked_endpoints": [
      "/repos/OWNER/REPO/hooks*",
      "/repos/OWNER/REPO/keys*",
      "/repos/OWNER/REPO/collaborators*",
      "/repos/OWNER/REPO/actions/*"
    ]
  }
}
```

Send it with `PUT /v1/oauth/connections/<connection_id>`, for example with `sprite api`. Block rules
are checked before allow rules. For the model and mail connectors the policy is only
`{ "access_policy": { "sprite_labels": ["night-shift"] } }`.

Then check from the Sprite that another repository and `/repos/OWNER/REPO/hooks` answer `403`.

### 3. `setup`

On the Sprite, in a checkout of this repository:

```
node bin/night-shift.js setup --repo OWNER/REPO --owner-login YOUR_LOGIN \
  --owner-email YOUR_ADDRESS --mail-inbox YOUR_AGENTMAIL_INBOX --url https://YOUR_SPRITE_URL
```

Leave out `--owner-email` and `--mail-inbox` to ask by pull request comment instead. `setup`:

- makes `~/.night-shift/webhook-secret`: 32 random bytes as hex, mode 600. It is never printed, and a
  second run keeps it.
- writes `~/.night-shift/config.json`. It holds no secret.
- creates the service with `sprite-env services create night-shift ... --http-port 8080`.
- prints the webhook URL and a command that gives GitHub the secret over a pipe, so it never shows on
  screen. Make the Sprite's URL public: GitHub cannot send a Sprites token, so the signature check is
  the gate. Subscribe the webhook to the `issues` and `issue_comment` events.

Give the coder and the reader their models with `--coder-model` and `--reader-model`. Pick two
different families.

### 4. `doctor`

`node bin/night-shift.js doctor` fails when a key-shaped value sits in the environment, or when a
coding agent is signed in on the Sprite. Never sign `claude` or `codex` in there: their credentials
would stay in the Sprite and in its checkpoints. Where a tool needs a key variable, use the placeholder
`sprites-gateway`.

Then label an issue.

## How the ask works

Night Shift asks once for each pull request head. The ledger comes first: an `asked` marker on the
issue is checked before anything is sent, so a restart or a second wake sends nothing more.

The ask says:

- what changed and what ran, including failed attempts that were rolled back
- what the second reader listed, with the words "This is not an approval"
- how to answer

It goes by one email through the AgentMail connector, or, without mail, as one comment on the pull
request that mentions you.

Answer in one of these ways:

- Comment `/merge` on the pull request. Night Shift squash-merges it, pinned to the head it asked
  about.
- Reply `YES <code>` in the ask's thread, from your own address. The code is the first 4 characters of
  HMAC(webhook secret, `issue|pull request|head SHA`), so nothing has to be stored to check it.
- Reply `NO`, or comment `/close`. Night Shift closes the pull request, deletes its branch and records a
  lesson that the next run reads.

If the head moved after the ask, nothing is merged. Night Shift comments that a new ask is needed.

A few rules follow from sharing your login:

- A `/merge` counts only when it comes from your login and carries no Night Shift marker. Night Shift's
  own comments come from the same login, so the marker is what tells them apart.
- GitHub does not notify you about your own comments, so the mention in the no-mail ask is not a
  notification. Use mail, or watch the pull request.
- A wrong code, a wrong thread or a wrong sender does nothing.

Replies arrive by polling: a sleeping Sprite does not poll, so mail is checked on every wake and while
Night Shift holds the Sprite awake after an ask.

## Development

```
npm test
```

The tests use fakes only: no Sprite, no network, no keys. See `AGENTS.md` for the layout and the
contracts between modules.

## License

MIT
