# Night Shift: notes for coding agents

Night Shift is a personal coding agent on a Fly.io Sprite. A signed GitHub webhook for a labelled issue
wakes it; it tries the change, undoes a failed attempt by restoring a checkpoint, has a model of another
family read the diff, opens a pull request and asks its owner once before it merges. See `README.md`, and `docs/design.md` for the shapes shared between modules and the full threat model.

## Commands (Node 22 or later, no dependencies to install)

- `npm test`: fakes only, no Sprite, network or keys.
- `npm run lint`: Oxlint, faults only, with types. It fetches the pinned linter into `node_modules`
  without writing it to the package; CI runs it in the test job.
- `npm run test:sandbox`: the real sandbox. Needs Linux and passwordless sudo, and creates then removes
  the user `night-shift-coder`: not for a Sprite in use. Without them it skips, which is not a pass.
- `npm install`: only wires the pre-commit secret scan into git. The scan needs `gitleaks` on `PATH`;
  without it the commit goes through unscanned.
- `node bin/night-shift.js setup --help`: the options of `setup`.
- `node bin/night-shift.js doctor`: fails where a key or a signed-in coding agent is found.

## A change

- Work on a branch and open a pull request. CI runs `npm test` on Linux and Windows with Node 22, 24
  and 26, the sandbox test on Linux, and a secret scan of the history. Merge by squash when green.
- To go back, revert that commit in a new pull request. No workflow deploys: a Sprite runs its own
  checkout, so merging does not update it, and reverting does not either.

## Waits for the owner

Merging, updating or setting up a Sprite, connector policies and keys, spending model budget, publishing.

## How we build

- Plain JavaScript ES modules: no TypeScript, no build step, no npm packages (a test enforces it).
  Tests use `node:test`, live in `test/**/*.test.js`, with doubles in `test/fakes/`.
- Every module is testable without a Sprite or the network: inject what reaches outside, with a default.
- Reproduce a fault first and repair its cause, with a test that fails without the repair.
- Read how a tool behaves in the version in use; do not write it from memory. Say what was not checked.
- This repository is public: no secret, account id, email address or internal tracker key in code,
  tests, docs, logs or commits. Test keys look fake, like `sk-test-not-a-key`.
- Commits, pull requests and comments carry no AI attribution: no `Co-authored-by` trailer naming an AI and no "Generated with" line.
- English, short plain sentences. Comment why, not what. If a shape in `docs/design.md` changes, update it and say
  so in the pull request.
- Team rules are in gateweavehq/bench `RULES.md`. Where they name other tools (Bun, Vitest,
  TypeScript), this repository keeps the ones above; moving is a change of its own.

## Traps

- `src/bridge.js` is passed as source to `node -e` inside the sandbox: import only `node:` built-ins.
- Line endings are LF (`.gitattributes`), and tests must pass on Windows too.
- Writes to GitHub go through `redactingGateway`. File content is never rewritten: content that holds the
  webhook secret is refused.
- A restore ends the process and rolls back the disk. Afterwards the runner starts nothing; what must
  survive it goes into the ledger (issue comments), not into files or memory.
- Runner hooks (`afterPullRequest`, `onIssueComment`, `src/runner.js`) may run again after a restart:
  check the ledger and be safe to repeat.
- OpenRouter error bodies carry the account's `user_id`: log or post `error.message` only. Never send an
  `Authorization` header to the gateway.

## Threat model

The coder can run any code, because its tests are code it may change. Keep these true:

- Everything that runs workspace code goes through the launcher in `src/sandbox.js`: own user, no network
  but loopback, no secret, no config, no management socket, no sudo. `.git` stays the service's.
- The model is reached only through `src/model-proxy.js`. Test runs cannot reach it.
- `serve` refuses to start unless its self-test of the sandbox passes.
- A webhook body is a hint: GitHub is read again before an issue is claimed or a command is carried out.
  A merge needs `/merge` from the owner and the head the owner was asked about.
- Left open: model budget spent through the proxy, a secret posted split or encoded, a kernel escape, two
  `serve` started at once, and no sandbox off Linux.
