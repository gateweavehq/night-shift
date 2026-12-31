// `main(["serve"])` end to end, with fakes and no network: the webhook, the claim, the runner, the ask, the merge,
// the filter in front of every GitHub write and the stop after a restore.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { main } from "../bin/night-shift.js";
import { readLedger } from "../src/ledger.js";
import { sign } from "../src/webhook.js";
import { createFakeGithub } from "./fakes/fake-github.js";
import { createFakeWorkspaceFactory } from "./fakes/fake-workspace.js";
import { manualTimers } from "./fakes/periodic-timers.js";

const OWNER = "owner";
const REPO = "acme/widgets";
// 64 hex characters, as setup makes it. Its 8-character pieces do not occur in ordinary text.
const SECRET = "9f3c1b7ad25e46808fb1c7d3e5a2940b6d18c3f7a5e2b9046c1d8f3a7e5b2c90";
const KEY = "sk-test-not-a-key";
const FILES = { "package.json": '{"scripts":{"test":"node --test"}}', "src/app.js": "export const value = 1;\n" };
const green = { exitCode: 0, output: "all good" };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, what = "the condition") {
	for (let i = 0; i < 400; i++) {
		if (await check()) return;
		await sleep(10);
	}
	throw new Error(`timed out waiting for ${what}`);
}

const pieces = (secret) => Array.from({ length: secret.length - 7 }, (_, i) => secret.slice(i, i + 8));
// Every place a secret or a piece of it could be.
const leaks = (text) => [SECRET, KEY, ...pieces(SECRET)].filter((needle) => text.includes(needle));

const writesOf = (github, { blobs = false } = {}) =>
	github.state.requests
		.filter((r) => ["POST", "PATCH", "PUT"].includes(r.method) && r.body !== undefined)
		.filter((r) => blobs || !r.path.endsWith("/git/blobs"))
		.map((r) => `${r.method} ${r.path} ${JSON.stringify(r.body)}`);

const writeApp = (content) => async ({ workdir }) => {
	await writeFile(path.join(workdir, "src", "app.js"), content);
	return { ok: true, summary: "Changed the value." };
};

/** Starts `main(["serve"])` over an in-memory GitHub, a Sprite whose restore returns at once, and scripted coder, tests and reader. */
async function startService({ coderKind = "edit-loop", configExtra = {}, deps: extraDeps = {}, issues = {}, baseUrl, github: sharedGithub } = {}) {
	const dir = mkdtempSync(path.join(tmpdir(), "ns-serve-e2e-"));
	const config = {
		repo: REPO,
		label: "night-shift",
		agentLogin: OWNER,
		ownerLogin: OWNER,
		coder: { kind: coderKind, model: "coder-model", family: "alpha" },
		reader: { model: "reader-model", family: "beta" },
		limits: { maxAttempts: 2, coderMinutes: 1, testMinutes: 1 },
		...configExtra,
	};
	writeFileSync(path.join(dir, "config.json"), JSON.stringify(config));
	writeFileSync(path.join(dir, "webhook-secret"), SECRET);
	// `github` is a GitHub that outlives this service, as GitHub does when the service restarts.
	const github = sharedGithub ?? createFakeGithub({ agentLogin: OWNER, issues, hexShas: true });
	// A read of a pull request that a test holds back until it says so.
	/** @type {{ gate: Promise<unknown> | null, reads: number }} */
	const held = { gate: null, reads: 0 };
	const gatewayOf = baseUrl ? { call: github.call, baseUrl } : github;
	const script = { coder: [], tests: [], reviews: [] };
	const seen = { coder: [], tests: [], restores: [], checkpoints: 0, logs: [] };
	const sprite = {
		checkpoint: async () => `v${seen.checkpoints++}`,
		// A real restore answers at once and the process is replaced about a second later. This one only answers.
		restore: async (id) => void seen.restores.push(id),
		listCheckpoints: async () => [],
		task: { start: async () => {}, refresh: async () => {}, end: async () => {} },
	};
	const workspaces = createFakeWorkspaceFactory({ default: FILES });
	let live;
	const deps = {
		// With `baseUrl`, the gateway can also say where a connector lives, as the real one does.
		gateway: {
			...gatewayOf,
			call: async (provider, method, route, ...rest) => {
				if (held.gate && method === "GET" && /\/pulls\/\d+$/.test(route.split("?")[0])) {
					held.reads++;
					await held.gate;
				}
				return gatewayOf.call(provider, method, route, ...rest);
			},
		},
		spriteEnv: sprite,
		reader: { review: async () => script.reviews.shift() ?? { findings: [], notChecked: "runtime behaviour" } },
		retry: { delays: [], sleep: async () => {} },
		logWrite: (line) => seen.logs.push(line),
		runnerOptions: {
			createWorkspace: async (options) => workspaces(options),
			openWorkspace: async (options) => workspaces.open(options),
			runTests: async (options) => {
				seen.tests.push(options);
				const next = script.tests.shift() ?? green;
				return { source: "given", timedOut: false, cleanup: null, started: true, durationMs: 1200, ...next, command: options.command };
			},
		},
		onListening: (handle) => void (live = handle),
		// These tests are about the flow, not the sandbox (test/sandbox.test.js), so they run without one on every platform.
		sandbox: null,
		...extraDeps,
	};
	if (coderKind === "edit-loop" && !extraDeps.coderOptions) {
		deps.coder = {
			run: async (task) => {
				seen.coder.push(task);
				return (script.coder.shift() ?? writeApp("export const value = 2;\n"))(task);
			},
		};
	}
	const env = {
		NIGHT_SHIFT_CONFIG: path.join(dir, "config.json"),
		NIGHT_SHIFT_WEBHOOK_SECRET_FILE: path.join(dir, "webhook-secret"),
		PORT: "0",
	};
	const stdout = { write() {} };
	assert.equal(await main(["serve"], { env, stdout, deps }), null);
	let counter = 0;
	const service = {
		dir,
		github,
		script,
		seen,
		sprite,
		held,
		app: live.app,
		runner: live.runner,
		startup: live.startup,
		deliveriesFile: path.join(dir, "deliveries.jsonl"),
		ledger: (number) => readLedger(github.commentsOn(number), { login: OWNER }),
		steps: (number) => readLedger(github.commentsOn(number), { login: OWNER }).map((e) => e.step),
		async post(event, payload, { signature, delivery = `d-${++counter}` } = {}) {
			const raw = JSON.stringify(payload);
			const res = await fetch(`http://127.0.0.1:${live.port}/webhook`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-github-event": event,
					"x-github-delivery": delivery,
					"x-hub-signature-256": signature ?? sign(SECRET, raw),
				},
				body: raw,
			});
			return res.status;
		},
		label: (number) => service.post("issues", { action: "labeled", label: { name: "night-shift" }, issue: { number }, repository: { full_name: REPO } }),
		// A comment as GitHub delivers it. `shown` is what is really on GitHub; by default the comment is stored there as the event says.
		async comment(body, { login = OWNER, sender = login, number = 101, shown } = {}) {
			const stored = shown === null ? { id: 987_654 } : github.addComment(number, shown?.body ?? body, shown?.login ?? login);
			return service.post("issue_comment", {
				action: "created",
				issue: { number, pull_request: {} },
				comment: { id: stored.id, body, user: { login } },
				sender: { login: sender },
				repository: { full_name: REPO },
			});
		},
		issue: (number, extra = {}) =>
			github.state.issues.set(number, { number, state: "open", labels: [{ name: "night-shift" }], title: "Fix the value", body: "Make the value 2.", ...extra }),
		async stop() {
			await live.app.queue.idle();
			await live.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
	return service;
}

async function withService(options, fn) {
	const service = await startService(options);
	try {
		await fn(service);
	} finally {
		await service.stop();
	}
}

// ---- the whole path ----

test("a signed issues.labeled webhook ends in an open pull request and one ask, and the owner's /merge merges the asked head", async () => {
	await withService({}, async (t) => {
		t.issue(1);
		assert.equal(await t.label(1), 202);
		await until(() => t.steps(1).includes("asked"), "the ask");

		assert.deepEqual(t.steps(1), ["claimed", "checkpoint", "green", "review", "publishing", "pull-request", "asked"]);
		assert.equal(t.github.state.pulls.length, 1);
		const pull = t.github.state.pulls[0];
		assert.equal(pull.state, "open");
		const asks = t.github.commentsOn(101).filter((c) => /asks once/.test(c.body));
		assert.equal(asks.length, 1);
		assert.match(asks[0].body, /^@owner\n/);
		assert.match(asks[0].body, /Comment \/merge/);
		const asked = t.ledger(1).find((e) => e.step === "asked");
		assert.deepEqual([asked.pr, asked.sha], [101, pull.head.sha]);

		// Another login's /merge does nothing, even when the event says it came from the owner: GitHub is asked, and it
		// holds no such command from the owner.
		const listings = () => t.github.state.requests.filter((r) => r.method === "GET" && r.path.includes("/issues/101/comments")).length;
		const before = listings();
		assert.equal(await t.comment("/merge", { login: "mallory" }), 202);
		assert.equal(await t.comment("/merge", { login: OWNER, shown: { login: "mallory" } }), 202);
		assert.equal(await t.comment("/merge", { login: OWNER, shown: { body: "thanks, looks fine" } }), 202);
		assert.equal(await t.comment("/merge", { login: OWNER, shown: null }), 202);
		await until(() => listings() - before >= 3, "the reads of the forged comments");
		await sleep(50);
		assert.deepEqual(t.github.state.merges, []);
		assert.equal(t.steps(1).includes("merged"), false);

		// The owner's own /merge, which GitHub shows as the owner's, merges the head that was asked about.
		assert.equal(await t.comment("/merge"), 202);
		await until(() => t.steps(1).includes("merged"), "the merge");
		assert.deepEqual(t.github.state.merges, [{ number: 101, sha: pull.head.sha }]);
		assert.equal(pull.merged, true);
	});
});

test("a /merge whose webhook never arrives is merged exactly once by the next periodic scan", async () => {
	const timers = manualTimers();
	await withService({ deps: { scanIntervalMs: 1, scanTimer: timers } }, async (t) => {
		t.issue(1);
		await t.label(1);
		await until(() => t.steps(1).includes("asked"), "the ask");
		await t.startup;
		assert.equal(timers.count(), 1);
		const pull = t.github.state.pulls[0];
		// The command exists on GitHub, but no issue_comment delivery ever reaches the service.
		t.github.addComment(101, "/merge", OWNER);
		await timers.fireOldest();
		assert.equal(t.steps(1).at(-1), "merged");
		assert.deepEqual(t.github.state.merges, [{ number: 101, sha: pull.head.sha }]);
	});
});

test("a /merge from another login does nothing", async () => {
	await withService({}, async (t) => {
		t.issue(1);
		await t.label(1);
		await until(() => t.steps(1).includes("asked"), "the ask");
		const reads = () => t.github.state.requests.length;
		const before = reads();
		assert.equal(await t.comment("/merge", { login: "mallory" }), 202);
		await sleep(100);
		assert.deepEqual(t.github.state.merges, []);
		// The signed body is the first filter: GitHub is not even asked.
		assert.equal(t.github.state.requests.slice(before).filter((r) => r.path.includes("/issues/101/comments")).length, 0);
		assert.equal(t.steps(1).at(-1), "asked");
	});
});

test("a forged, correctly signed issues.labeled for an issue GitHub shows without the label makes no claim", async () => {
	await withService({}, async (t) => {
		t.issue(2, { labels: [] });
		t.issue(3, { state: "closed" });
		t.issue(4, { pull_request: { url: "x" } });
		for (const number of [2, 3, 4, 99]) {
			assert.equal(await t.label(number), 202);
			await t.app.queue.idle();
		}
		for (const number of [2, 3, 4, 99]) assert.deepEqual(t.github.commentsOn(number), [], `issue ${number}`);
		assert.equal(t.seen.coder.length, 0);
		assert.equal(t.seen.checkpoints, 0);
		assert.match(t.seen.logs.join(""), /not confirmed by GitHub/);
	});
});

// ---- the filter in front of GitHub ----

const LEAKY = `The failing test printed ${SECRET} and ${KEY}`;

test("the coder's output, the reader's findings and the issue text leave no secret in any GitHub write", async () => {
	await withService({}, async (t) => {
		t.issue(1, { title: `Fix the value ${SECRET}`, body: `Token ${KEY} and ${SECRET}` });
		t.script.coder.push(async ({ workdir }) => {
			await writeFile(path.join(workdir, "src", "app.js"), "export const value = 2;\n");
			return { ok: true, summary: LEAKY };
		});
		t.script.tests.push({ exitCode: 0, output: LEAKY });
		t.script.reviews.push({
			findings: [{ rank: 1, severity: "nit", file: "src/app.js", line: 1, claim: LEAKY, evidence: LEAKY, fix: LEAKY }],
			notChecked: LEAKY,
		});
		await t.label(1);
		await until(() => t.steps(1).includes("asked"), "the ask");
		// The owner pastes the secret into a /close reason. Nothing upstream cleaned that text.
		// The secret starts after 180 characters, where a cut to 200 characters used to leave a piece of it.
		assert.equal(await t.comment(`/close ${"x".repeat(180)} ${SECRET} and ${KEY}`), 202);
		await until(() => t.steps(1).includes("declined"), "the decline");

		const writes = writesOf(t.github);
		assert.ok(writes.length > 8);
		assert.deepEqual(leaks(writes.join("\n")), []);
		assert.deepEqual(t.github.state.blobs.filter((b) => leaks(b.toString("utf8")).length > 0), []);
		assert.match(t.github.state.pulls[0].title, /^Fix the value/);
	});
});

test("red tests that print the secret leave it out of the ledger and the lesson", async () => {
	await withService({}, async (t) => {
		t.issue(1);
		t.script.tests.push({ exitCode: 1, output: `${LEAKY}\nnot ok 1 - value` });
		await t.label(1);
		await until(() => t.seen.restores.length === 1, "the restore");
		assert.deepEqual(t.steps(1), ["claimed", "checkpoint", "attempt-failed"]);
		assert.deepEqual(leaks(writesOf(t.github).join("\n")), []);
		assert.match(t.github.commentsOn(1).at(-1).body, /not ok 1 - value/);
	});
});

test("a coder that writes the secret into a file gets its blob write refused and the attempt failed", async () => {
	await withService({}, async (t) => {
		t.issue(1);
		t.script.coder.push(async ({ workdir }) => {
			await writeFile(path.join(workdir, "src", "app.js"), `export const leaked = "${SECRET}";\n`);
			return { ok: true, summary: "Changed the value." };
		});
		await t.label(1);
		await until(() => t.seen.restores.length === 1, "the restore");

		assert.deepEqual(t.steps(1), ["claimed", "checkpoint", "green", "review", "attempt-failed"]);
		assert.equal(t.github.state.blobs.length, 0, "the blob was never stored");
		assert.deepEqual(t.github.state.pulls, []);
		assert.deepEqual(t.github.state.commits, []);
		assert.equal(t.github.state.requests.filter((r) => r.path.endsWith("/git/blobs")).length, 0, "the write was refused before it reached GitHub");
		const failed = t.ledger(1).at(-1);
		assert.match(failed.lesson, /held the webhook secret/);
		assert.deepEqual(leaks(JSON.stringify(t.github.commentsOn(1))), []);
		assert.deepEqual(leaks(t.seen.logs.join("")), []);
	});
});

test("a file with a fake key in it is committed as it is: file content is never rewritten", async () => {
	await withService({}, async (t) => {
		const content = `export const fixture = "${KEY}";\n`;
		t.issue(1);
		t.script.coder.push(writeApp(content));
		await t.label(1);
		await until(() => t.steps(1).includes("asked"), "the ask");
		assert.equal(t.github.state.blobs.length, 1);
		assert.equal(t.github.state.blobs[0].toString("utf8"), content);
	});
});

test("a file whose name holds the exact secret is refused and the attempt fails with a plain reason", async () => {
	await withService({}, async (t) => {
		t.issue(1);
		t.script.coder.push(async ({ workdir }) => {
			await writeFile(path.join(workdir, "src", `${SECRET}.js`), "export const harmless = 1;\n");
			return { ok: true, summary: "Added a file." };
		});
		await t.label(1);
		await until(() => t.seen.restores.length === 1, "the restore");

		assert.deepEqual(t.steps(1), ["claimed", "checkpoint", "green", "review", "attempt-failed"]);
		assert.equal(t.github.state.requests.filter((r) => r.path.endsWith("/git/trees")).length, 0, "the tree was never sent");
		assert.deepEqual(t.github.state.pulls, []);
		assert.deepEqual(t.github.state.commits, []);
		assert.match(t.ledger(1).at(-1).lesson, /held the webhook secret in its content or its name/);
		assert.deepEqual(leaks(writesOf(t.github).join("\n")), []);
		assert.deepEqual(leaks(JSON.stringify(t.github.commentsOn(1))), []);
	});
});

// ---- after a restore ----

test("after a restore returns, the process takes no new work, writes nothing and answers webhooks without starting work", async () => {
	await withService({}, async (t) => {
		t.issue(1);
		t.issue(2);
		let release;
		const gate = new Promise((resolve) => (release = resolve));
		t.script.coder.push(async () => {
			await gate;
			return { ok: false, error: "gave up" };
		});
		// Both deliveries arrive while the first issue is being worked on.
		assert.equal(await t.label(1), 202);
		await until(() => t.seen.coder.length === 1, "the coder");
		assert.equal(await t.label(2), 202);
		release();
		await until(() => t.seen.restores.length === 1, "the restore");
		await t.app.queue.idle();
		assert.equal(t.runner.halted(), true);

		// The queued issue waits. It was not claimed and no coder ran for it.
		assert.deepEqual(t.app.queue.pending(), [2]);
		assert.deepEqual(t.github.commentsOn(2), []);
		assert.equal(t.seen.coder.length, 1);
		assert.equal(t.seen.checkpoints, 1);

		// A new webhook is answered, starts nothing and leaves no trace.
		const requests = t.github.state.requests.length;
		const deliveries = statSync(t.deliveriesFile).size;
		t.issue(3);
		assert.equal(await t.label(3), 503);
		assert.equal(await t.comment("/merge"), 503);
		assert.equal(await t.post("ping", {}), 503);
		assert.equal(await t.post("issues", {}, { signature: "sha256=00" }), 401, "a bad signature is still refused");
		await sleep(100);
		assert.equal(t.github.state.requests.length, requests, "GitHub was not asked or written to");
		assert.equal(statSync(t.deliveriesFile).size, deliveries);
		assert.deepEqual(t.app.queue.pending(), [2]);
		assert.deepEqual(t.github.commentsOn(3), []);
		assert.equal(t.seen.restores.length, 1);

		// The runner itself refuses a job and ignores a comment.
		assert.deepEqual(await t.runner.run({ number: 2 }), { status: "halted" });
		assert.equal(await t.runner.onIssueComment({ action: "created" }), undefined);
		assert.deepEqual(t.github.commentsOn(2), []);
	});
});

// ---- the model base URL ----

// A stand-in for the `claude` program: it records its environment and changes a file in the working copy.
function fakeClaude(captured) {
	return (command, args, options) => {
		const child = new EventEmitter();
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		const answer = async () => {
			captured.push({ command, env: options.env });
			await writeFile(path.join(options.cwd, "src", "app.js"), "export const value = 2;\n");
			child.stdout.emit("data", JSON.stringify({ type: "result", is_error: false, result: "Changed the value." }));
			child.emit("close", 0, null);
		};
		setImmediate(() => void answer());
		return child;
	};
}

test("Claude Code gets the openrouter base from the gateway list when none is configured", async () => {
	const captured = [];
	const asked = [];
	const service = await startService({
		coderKind: "claude-code",
		baseUrl: async (provider) => {
			asked.push(provider);
			return "https://api.example.test/v1/gateway/openrouter/conn-1";
		},
		deps: { coderOptions: { spawn: fakeClaude(captured), parentEnv: { HOME: tmpdir(), PATH: "" } } },
	});
	try {
		assert.deepEqual(asked, ["openrouter"]);
		service.issue(1);
		assert.equal(await service.label(1), 202);
		await until(() => captured.length === 1, "Claude Code");
		assert.equal(captured[0].env.ANTHROPIC_BASE_URL, "https://api.example.test/v1/gateway/openrouter/conn-1");
		assert.equal(captured[0].env.ANTHROPIC_AUTH_TOKEN, "sprites-gateway");
		await until(() => service.steps(1).includes("asked"), "the ask");
		assert.equal(asked.length, 1, "the list is read once");
	} finally {
		await service.stop();
	}
});

test("serve fails clearly when Claude Code has no base URL anywhere", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "ns-serve-nourl-"));
	try {
		writeFileSync(
			path.join(dir, "config.json"),
			JSON.stringify({
				repo: REPO,
				label: "night-shift",
				agentLogin: OWNER,
				ownerLogin: OWNER,
				coder: { kind: "claude-code", model: "m", family: "alpha" },
				reader: { model: "m", family: "beta" },
			}),
		);
		writeFileSync(path.join(dir, "webhook-secret"), SECRET);
		const env = { NIGHT_SHIFT_CONFIG: path.join(dir, "config.json"), NIGHT_SHIFT_WEBHOOK_SECRET_FILE: path.join(dir, "webhook-secret"), PORT: "0" };
		const gateway = { call: async () => ({ status: 404, data: {} }), baseUrl: async () => Promise.reject(new Error("no gateway connector for provider \"openrouter\"")) };
		await assert.rejects(() => main(["serve"], { env, stdout: { write() {} }, deps: { gateway, logWrite() {} } }), /no gateway connector/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---- an approval must survive a restart ----

test("a /merge posted while the service was down merges after the restart, pinned to the asked head", async () => {
	const github = createFakeGithub({ agentLogin: OWNER, hexShas: true });
	const first = await startService({ github });
	first.issue(1);
	await first.label(1);
	await until(() => first.steps(1).includes("asked"), "the ask");
	await first.stop();

	// While the service is down: another login's /merge, an owner comment that is no command, and the owner's /merge.
	github.addComment(101, "/merge", "mallory");
	github.addComment(101, "/merge", OWNER);
	github.addComment(101, "thanks, I will look", OWNER);
	const head = github.state.pulls[0].head.sha;

	const second = await startService({ github });
	try {
		await until(() => second.steps(1).includes("merged"), "the merge after the restart");
		assert.deepEqual(github.state.merges, [{ number: 101, sha: head }]);
		assert.equal(github.state.pulls[0].merged, true);
	} finally {
		await second.stop();
	}

	// A third start finds the issue finished and merges nothing more.
	const third = await startService({ github });
	try {
		await third.app.reconcile();
		assert.equal(github.state.merges.length, 1);
	} finally {
		await third.stop();
	}
});

test("the start-up keep-awake hold is taken before any GitHub read and covers the reconcile and the scan", async () => {
	const github = createFakeGithub({ agentLogin: OWNER, hexShas: true });
	const first = await startService({ github });
	first.issue(1);
	await first.label(1);
	await until(() => first.steps(1).includes("asked"), "the ask");
	await first.stop();
	github.addComment(101, "/merge", OWNER);

	// Only the start-up task is recorded; the runner's own heartbeat has a name of its own.
	const events = [];
	const requestsBefore = github.state.requests.length;
	const record = (op) => async (name) => {
		if (name !== "night-shift-wake") return;
		events.push({ op, requests: github.state.requests.length, merges: github.state.merges.length });
	};
	const spriteEnv = {
		checkpoint: async () => "v0",
		restore: async () => {},
		listCheckpoints: async () => [],
		task: { start: record("start"), refresh: async () => {}, end: record("end") },
	};
	const second = await startService({ github, deps: { spriteEnv } });
	try {
		await until(() => events.some((e) => e.op === "end"), "the end of the start-up task");
		assert.deepEqual(events.map((e) => e.op), ["start", "end"]);
		// Started before the recovery or the reconcile read anything from GitHub.
		assert.equal(events[0].requests, requestsBefore);
		// Ended after the scan carried out the /merge, and after every GitHub call of the start-up.
		assert.equal(events[1].merges, 1);
		assert.equal(events[1].requests, github.state.requests.length);
		assert.equal(second.steps(1).includes("merged"), true);
	} finally {
		await second.stop();
	}
});

test("a /merge that was turned away with a 503 while the service restarted merges once it is back", async () => {
	const github = createFakeGithub({ agentLogin: OWNER, hexShas: true });
	const first = await startService({ github });
	await first.startup;
	first.issue(1);
	first.issue(2);
	await first.label(1);
	await until(() => first.steps(1).includes("asked"), "the ask");
	first.script.coder.push(async () => ({ ok: false, error: "gave up" }));
	await first.label(2);
	await until(() => first.seen.restores.length === 1, "the restore");
	assert.equal(first.runner.halted(), true);
	assert.equal(await first.comment("/merge"), 503);
	assert.deepEqual(github.state.merges, []);
	await first.stop();

	github.state.issues.get(2).state = "closed";
	const head = github.state.pulls[0].head.sha;
	const second = await startService({ github });
	try {
		await until(() => second.steps(1).includes("merged"), "the merge after the restart");
		assert.deepEqual(github.state.merges, [{ number: 101, sha: head }]);
	} finally {
		await second.stop();
	}
});

// ---- no write after a restore ----

test("an owner /merge whose pull request read is still pending when a restore happens sends no merge, no close and no comment", async () => {
	await withService({}, async (t) => {
		await t.startup;
		t.issue(1);
		t.issue(2);
		await t.label(1);
		await until(() => t.steps(1).includes("asked"), "the ask");

		// The owner's /merge is confirmed, and then waits on the read of the pull request.
		let release;
		t.held.gate = new Promise((resolve) => (release = resolve));
		assert.equal(await t.comment("/merge"), 202);
		await until(() => t.held.reads === 1, "the held read");

		// Meanwhile another issue ends in a restore.
		t.script.coder.push(async () => ({ ok: false, error: "gave up" }));
		await t.label(2);
		await until(() => t.seen.restores.length === 1, "the restore");
		assert.equal(t.runner.halted(), true);
		const written = writesOf(t.github, { blobs: true }).length;
		const comments = [1, 2, 101].map((n) => t.github.commentsOn(n).length);

		release();
		await until(() => t.seen.logs.join("").includes("comment hook failed"), "the refused merge");
		assert.deepEqual(t.github.state.merges, []);
		assert.equal(t.github.state.pulls[0].state, "open");
		assert.equal(writesOf(t.github, { blobs: true }).length, written);
		assert.deepEqual([1, 2, 101].map((n) => t.github.commentsOn(n).length), comments);
		assert.equal(t.steps(1).includes("merged"), false);
		assert.match(t.seen.logs.join(""), /refused to write/);
	});
});

// ---- the log shows the work ----

const ledgerLines = (logs) =>
	logs
		.join("")
		.split("\n")
		.filter((line) => line.startsWith("{"))
		.map((line) => JSON.parse(line))
		.filter((entry) => entry.message.startsWith("ledger: "));

test("every ledger step is one log line with its short fields, and no long text", async () => {
	await withService({}, async (t) => {
		t.issue(1);
		t.script.reviews.push({
			findings: [{ rank: 1, severity: "blocking", file: "src/app.js", line: 1, claim: "The value has the wrong sign.", evidence: "line 1", fix: "negate it" }],
			notChecked: "runtime behaviour",
		});
		t.script.coder.push(writeApp("export const value = 1.5;\n"), writeApp("export const value = 2;\n"));
		assert.equal(await t.label(1), 202);
		await until(() => t.steps(1).includes("asked"), "the ask");
		assert.equal(await t.comment("/merge"), 202);
		await until(() => t.steps(1).includes("merged"), "the merge");

		const lines = ledgerLines(t.seen.logs);
		const ledger = t.ledger(1);
		// One line for each ledger comment, in the order of the ledger.
		assert.deepEqual(lines.map((l) => l.step), ledger.map((e) => e.step));
		assert.deepEqual(lines.map((l) => l.step), ["claimed", "checkpoint", "green", "review", "fix-started", "review", "publishing", "pull-request", "asked", "merged"]);
		assert.ok(lines.every((l) => l.issue === 1 && l.level === "info" && l.message === `ledger: ${l.step}`));

		const [claimed, checkpoint, green, review1, fixStarted, review2, publishing, pullRequest, asked, merged] = lines;
		assert.equal(claimed.attempt, 1);
		assert.deepEqual([checkpoint.attempt, checkpoint.checkpoint], [1, "v0"]);
		assert.deepEqual([green.attempt, green.checkpoint, green.durationMs], [1, "v1", 1200]);
		assert.deepEqual([review1.round, review1.findings, review1.blocking], [1, 1, 1]);
		assert.equal(fixStarted.attempt, 1);
		assert.equal(review2.round, 2);
		assert.equal(publishing.attempt, 1);
		assert.equal(pullRequest.pullRequest, 101);
		assert.equal(asked.pullRequest, 101);
		assert.equal(merged.pullRequest, 101);

		// Long text lives in the ledger only.
		const text = t.seen.logs.join("");
		for (const long of ["The value has the wrong sign.", "negate it", "runtime behaviour", "all good"]) assert.equal(text.includes(long), false, long);
		assert.equal(ledgerLines(t.seen.logs).some((l) => "lesson" in l || "output" in l || "notChecked" in l || "summary" in l), false);
	});
});
