import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createGateway } from "../src/gateway.js";
import { createLog } from "../src/log.js";
import { readLedger } from "../src/ledger.js";
import { createApp } from "../src/server.js";
import { marker } from "../src/ledger.js";
import { createDeliveryStore, createWebhookHandler, sign } from "../src/webhook.js";
import { startFakeGateway } from "./fakes/fake-gateway.js";

const SECRET = "whsec-test-secret-value-1234";
const config = { repo: "acme/widgets", label: "night-shift", agentLogin: "night-shift-bot", limits: {} };

async function setup(extra = {}, fakeOptions = {}) {
	const fake = await startFakeGateway({ issues: [{ number: 5, labels: [{ name: "night-shift" }] }], ...fakeOptions });
	const logs = [];
	const log = createLog({ secrets: [SECRET], write: (line) => logs.push(line) });
	const deliveriesFile = join(mkdtempSync(join(tmpdir(), "ns-hook-")), "deliveries.jsonl");
	const onIssueCalls = [];
	const onCommentCalls = [];
	const app = createApp({
		config,
		webhookSecret: SECRET,
		gateway: createGateway({ listUrl: fake.listUrl }),
		log,
		onIssue: async (job) => void onIssueCalls.push(job.number),
		onComment: async (payload) => void onCommentCalls.push(payload.comment.body),
		deliveriesPath: deliveriesFile,
		...extra,
	});
	const { port } = await app.listen(0, "127.0.0.1");
	let counter = 0;
	async function post(event, payload, { signature, delivery = `d-${++counter}`, rawBody } = {}) {
		const body = rawBody ?? JSON.stringify(payload);
		const headers = { "content-type": "application/json", "x-github-event": event, "x-github-delivery": delivery };
		const sig = signature === undefined ? sign(SECRET, body) : signature;
		if (sig !== null) headers["x-hub-signature-256"] = sig;
		const started = performance.now();
		const res = await fetch(`http://127.0.0.1:${port}/webhook`, { method: "POST", headers, body });
		return { status: res.status, ms: performance.now() - started };
	}
	return {
		app, fake, logs, post, deliveriesFile, onIssueCalls, onCommentCalls,
		async stop() {
			await app.queue.idle();
			app.server.closeAllConnections();
			await app.close();
			await fake.close();
			rmSync(dirname(deliveriesFile), { recursive: true, force: true });
		},
	};
}

const repository = { full_name: "acme/widgets" };
const labeled = (number, name = "night-shift", repo = repository) => ({
	action: "labeled",
	label: { name },
	issue: { number },
	repository: repo,
});

test("a signed issues.labeled delivery gets 202 fast, and the issue is claimed exactly once", async () => {
	const t = await setup();
	try {
		await t.post("ping", {}); // warm up the connection and the JIT
		const res = await t.post("issues", labeled(5));
		assert.equal(res.status, 202);
		assert.ok(res.ms < 200, `took ${res.ms} ms`);
		await t.app.queue.idle();
		assert.deepEqual(t.onIssueCalls, [5]);

		const comments = t.fake.commentsOn(5);
		assert.equal(comments.length, 1);
		assert.match(comments[0].body, /^Night Shift picked this up\./);
		const entries = readLedger(comments, { login: "night-shift-bot" });
		assert.deepEqual(entries.map((e) => [e.step, e.attempt]), [["claimed", 1]]);

		// The same issue labelled again in a new delivery is not claimed a second time.
		assert.equal((await t.post("issues", labeled(5))).status, 202);
		await t.app.queue.idle();
		assert.equal(t.fake.commentsOn(5).length, 1);
	} finally {
		await t.stop();
	}
});

test("a wrong or missing signature gets 401 and queues nothing", async () => {
	const t = await setup();
	try {
		const body = JSON.stringify(labeled(5));
		const wrong = sign("another-secret", body);
		assert.equal((await t.post("issues", null, { rawBody: body, signature: wrong })).status, 401);
		assert.equal((await t.post("issues", null, { rawBody: body, signature: null })).status, 401);
		assert.equal((await t.post("issues", null, { rawBody: body, signature: "sha256=abc" })).status, 401);
		assert.equal((await t.post("issues", null, { rawBody: body, signature: sign(SECRET, `${body} `) })).status, 401);
		await t.app.queue.idle();
		assert.deepEqual(t.app.queue.pending(), []);
		assert.deepEqual(t.onIssueCalls, []);
		assert.equal(t.fake.commentsOn(5).length, 0);
	} finally {
		await t.stop();
	}
});

test("a bad signature does not use up a delivery id", async () => {
	const t = await setup();
	try {
		const body = JSON.stringify(labeled(5));
		assert.equal((await t.post("issues", null, { rawBody: body, signature: "sha256=00", delivery: "same" })).status, 401);
		assert.equal((await t.post("issues", null, { rawBody: body, delivery: "same" })).status, 202);
		await t.app.queue.idle();
		assert.deepEqual(t.onIssueCalls, [5]);
	} finally {
		await t.stop();
	}
});

test("ping gets 200", async () => {
	const t = await setup();
	try {
		assert.equal((await t.post("ping", { zen: "Keep it logically awesome." })).status, 200);
	} finally {
		await t.stop();
	}
});

test("other labels, other events and repeated deliveries get 202 and are ignored", async () => {
	const t = await setup();
	try {
		assert.equal((await t.post("issues", labeled(5, "bug"))).status, 202);
		assert.equal((await t.post("issues", { action: "opened", issue: { number: 5 }, repository })).status, 202);
		assert.equal((await t.post("push", { ref: "refs/heads/main" })).status, 202);
		await t.app.queue.idle();
		assert.deepEqual(t.onIssueCalls, []);

		assert.equal((await t.post("issues", labeled(5), { delivery: "once" })).status, 202);
		assert.equal((await t.post("issues", labeled(5), { delivery: "once" })).status, 202);
		await t.app.queue.idle();
		assert.deepEqual(t.onIssueCalls, [5]);
		const claims = t.fake.state.requests.filter((r) => r.method === "POST");
		assert.equal(claims.length, 1);
	} finally {
		await t.stop();
	}
});

test("issue_comment.created is handed to the hook, and a failing hook does not fail the delivery", async () => {
	const t = await setup();
	try {
		const created = { action: "created", comment: { body: "/merge" }, issue: { number: 5 }, repository };
		assert.equal((await t.post("issue_comment", created)).status, 202);
		assert.equal((await t.post("issue_comment", { ...created, action: "edited" })).status, 202);
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(t.onCommentCalls, ["/merge"]);
	} finally {
		await t.stop();
	}

	const failing = await setup({
		onComment: async () => {
			throw new Error("hook broke");
		},
	});
	try {
		const created = { action: "created", comment: { body: "x" }, issue: { number: 5 }, repository };
		assert.equal((await failing.post("issue_comment", created)).status, 202);
		await new Promise((resolve) => setImmediate(resolve));
		assert.ok(failing.logs.some((line) => line.includes("comment hook failed")));
	} finally {
		await failing.stop();
	}
});

test("other paths and methods are refused, and bad JSON with a good signature is a 400", async () => {
	const t = await setup();
	try {
		const base = `http://127.0.0.1:${t.app.server.address().port}`;
		assert.equal((await fetch(`${base}/other`, { method: "POST" })).status, 404);
		assert.equal((await fetch(`${base}/webhook`)).status, 405);
		const bad = "not json";
		assert.equal((await t.post("issues", null, { rawBody: bad })).status, 400);
	} finally {
		await t.stop();
	}
});

test("no log line contains the webhook secret", async () => {
	const t = await setup();
	try {
		const body = JSON.stringify(labeled(5));
		await t.post("issues", null, { rawBody: body, signature: `sha256=${SECRET}` });
		await t.post("issues", labeled(5));
		await t.post("issues", labeled(6, "bug"));
		await t.app.queue.idle();
		assert.ok(t.logs.length > 0, "the run should have logged something");
		for (const line of t.logs) assert.equal(line.includes(SECRET), false, line);
	} finally {
		await t.stop();
	}
});

test("a failing job is logged and the queue carries on", async () => {
	const t = await setup({
		onIssue: async ({ number }) => {
			if (number === 5) throw new Error("boom");
		},
	});
	try {
		await t.post("issues", labeled(5));
		await t.app.queue.idle();
		assert.ok(t.logs.some((line) => line.includes("issue failed")));
		await t.post("issues", labeled(5), {});
		await t.app.queue.idle();
		assert.deepEqual(t.app.queue.pending(), []);
	} finally {
		await t.stop();
	}
});

const fastRetry = { delays: [0, 0, 0], sleep: async () => {} };
const bot = "night-shift-bot";
const note = (id, step) => ({ id, user: { login: bot }, body: `note\n\n${marker(step, {})}` });

test("a delivery from another repository is ignored, even with a shared issue number", async () => {
	const t = await setup();
	try {
		const other = { full_name: "someone-else/widgets" };
		assert.equal((await t.post("issues", labeled(5, "night-shift", other))).status, 202);
		assert.equal((await t.post("issues", { ...labeled(5), repository: undefined })).status, 202);
		const comment = { action: "created", comment: { body: "/merge" }, issue: { number: 5 }, repository: other };
		assert.equal((await t.post("issue_comment", comment)).status, 202);
		await t.app.queue.idle();
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(t.onIssueCalls, []);
		assert.deepEqual(t.onCommentCalls, []);
		assert.equal(t.fake.commentsOn(5).length, 0);

		// The configured repository, written in another case, still counts.
		assert.equal((await t.post("issues", labeled(5, "night-shift", { full_name: "Acme/Widgets" }))).status, 202);
		await t.app.queue.idle();
		assert.deepEqual(t.onIssueCalls, [5]);
		assert.equal(t.fake.commentsOn(5).length, 1);
	} finally {
		await t.stop();
	}
});

test("a repeated ping is ignored like any repeated delivery", async () => {
	const t = await setup();
	try {
		assert.equal((await t.post("ping", {}, { delivery: "ping-1" })).status, 200);
		assert.equal((await t.post("ping", {}, { delivery: "ping-1" })).status, 202);
		assert.equal((await t.post("ping", {}, { delivery: "ping-2" })).status, 200);
	} finally {
		await t.stop();
	}
});

test("delivery ids are not forgotten when many others arrive", async () => {
	const queued = [];
	const handler = createWebhookHandler({
		secret: SECRET,
		label: "night-shift",
		repo: "acme/widgets",
		queue: { enqueue: (n) => (queued.push(n), true), idle: async () => {} },
		log: createLog({ write: () => {} }),
	});
	const deliver = (delivery, number) => {
		const rawBody = Buffer.from(JSON.stringify(labeled(number)));
		const headers = { "x-github-event": "issues", "x-github-delivery": delivery, "x-hub-signature-256": sign(SECRET, rawBody) };
		return handler.handle({ headers, rawBody });
	};
	assert.equal((await deliver("first", 1)).status, 202);
	for (let i = 0; i < 5000; i++) await deliver(`other-${i}`, 2);
	assert.deepEqual((await deliver("first", 1)).body, { ignored: "repeated delivery" });
	assert.equal(queued.filter((n) => n === 1).length, 1);
});

test("the delivery store forgets an id only after the retention time, and survives a torn file", () => {
	const dir = mkdtempSync(join(tmpdir(), "night-shift-"));
	try {
		const path = join(dir, "nested", "deliveries.jsonl");
		let clock = 1_000_000;
		const first = createDeliveryStore({ path, now: () => clock, retentionMs: 1000 });
		first.add("old");
		clock += 600;
		first.add("new");
		appendFileSync(path, '{"id":"torn'); // a crash in the middle of a write
		const second = createDeliveryStore({ path, now: () => clock, retentionMs: 1000 });
		assert.equal(second.has("old") && second.has("new"), true);
		clock += 600; // "old" is now 1200 ms old, "new" 600 ms
		assert.equal(second.has("old"), false);
		assert.equal(second.has("new"), true);
		const third = createDeliveryStore({ path, now: () => clock, retentionMs: 1000 });
		assert.equal(third.size(), 1);
		assert.equal(readFileSync(path, "utf8").includes("old"), false); // pruned on load
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an id recorded after a torn journal was repaired survives another restart", () => {
	const dir = mkdtempSync(join(tmpdir(), "night-shift-"));
	try {
		const path = join(dir, "deliveries.jsonl");
		const clock = () => 1_000_000;
		const first = createDeliveryStore({ path, now: clock });
		first.add("before");
		appendFileSync(path, '{"id":"torn'); // a crash in the middle of a write, no newline
		const second = createDeliveryStore({ path, now: clock });
		assert.equal(second.has("before"), true);
		assert.equal(second.has("torn"), false);
		second.add("after"); // the first record written after recovery
		const third = createDeliveryStore({ path, now: clock });
		assert.equal(third.has("before"), true);
		assert.equal(third.has("after"), true);
		assert.equal(readFileSync(path, "utf8").endsWith("\n"), true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a delivery handled before a restart is ignored after it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "night-shift-"));
	const deliveriesPath = join(dir, "deliveries.jsonl");
	try {
		const before = await setup({ deliveriesPath });
		try {
			assert.equal((await before.post("issues", labeled(5), { delivery: "d-restart" })).status, 202);
			assert.equal((await before.post("ping", {}, { delivery: "p-restart" })).status, 200);
			await before.app.queue.idle();
			assert.deepEqual(before.onIssueCalls, [5]);
		} finally {
			await before.stop();
		}
		const after = await setup({ deliveriesPath });
		try {
			assert.equal((await after.post("issues", labeled(5), { delivery: "d-restart" })).status, 202);
			assert.equal((await after.post("ping", {}, { delivery: "p-restart" })).status, 202);
			await after.app.queue.idle();
			assert.deepEqual(after.onIssueCalls, []);
			assert.equal(after.fake.commentsOn(5).length, 0);
		} finally {
			await after.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a finalized issue with no earlier claim gets no claim comment and no work", async () => {
	const t = await setup({}, { comments: { 5: [note(50, "merged")] } });
	try {
		assert.equal((await t.post("issues", labeled(5))).status, 202);
		await t.app.queue.idle();
		assert.equal(t.fake.commentsOn(5).length, 1); // only the final note that was already there
		assert.equal(t.fake.state.requests.some((r) => r.method === "POST"), false);
		assert.deepEqual(t.onIssueCalls, []);
	} finally {
		await t.stop();
	}
});

test("a GitHub 503 while claiming is retried, and the claim is posted once", async () => {
	const t = await setup({ retry: fastRetry });
	try {
		t.fake.fail("GET", /comments$/, 503, { times: 1 });
		t.fake.fail("POST", /comments$/, 503, { times: 2 });
		assert.equal((await t.post("issues", labeled(5))).status, 202);
		await t.app.queue.idle();
		assert.equal(t.fake.commentsOn(5).length, 1);
		assert.deepEqual(t.onIssueCalls, [5]);
	} finally {
		await t.stop();
	}
});

test("a claim that was posted but answered with an error is found again, not posted twice", async () => {
	const t = await setup({ retry: fastRetry });
	try {
		t.fake.fail("POST", /comments$/, 503, { times: 1, commit: true });
		await t.post("issues", labeled(5));
		await t.app.queue.idle();
		assert.equal(t.fake.commentsOn(5).length, 1);
		assert.deepEqual(t.onIssueCalls, [5]);
	} finally {
		await t.stop();
	}
});

test("a claim saved by GitHub whose response was lost is logged once", async () => {
	const t = await setup({ retry: fastRetry });
	try {
		t.fake.fail("POST", /comments$/, 503, { times: 1, commit: true });
		await t.post("issues", labeled(5));
		await t.app.queue.idle();
		assert.equal(t.fake.commentsOn(5).length, 1);
		assert.equal(t.logs.filter((line) => line.includes('"message":"ledger: claimed"')).length, 1);
	} finally {
		await t.stop();
	}
});

test("a failure that will not pass is logged after the retries, and a 4xx is not retried", async () => {
	const t = await setup({ retry: fastRetry });
	try {
		t.fake.fail("GET", /comments$/, 503, { times: 100 });
		await t.post("issues", labeled(5));
		await t.app.queue.idle();
		assert.equal(t.fake.state.requests.filter((r) => r.method === "GET" && r.path.endsWith("/comments")).length, 4);
		assert.ok(t.logs.some((line) => line.includes("issue failed")));
		assert.deepEqual(t.onIssueCalls, []);
	} finally {
		await t.stop();
	}
	const denied = await setup({ retry: fastRetry });
	try {
		denied.fake.fail("GET", /comments$/, 403, { times: 100 });
		await denied.post("issues", labeled(5));
		await denied.app.queue.idle();
		assert.equal(denied.fake.state.requests.filter((r) => r.path.endsWith("/comments")).length, 1);
	} finally {
		await denied.stop();
	}
});

test("after a restore the handler answers 503 and starts nothing, and a halted queue keeps what it holds", async () => {
	let halted = false;
	const t = await setup({ halted: () => halted });
	try {
		assert.equal((await t.post("issues", labeled(5))).status, 202);
		await t.app.queue.idle();
		assert.deepEqual(t.onIssueCalls, [5]);

		halted = true;
		const deliveries = readFileSync(t.deliveriesFile, "utf8").length;
		assert.equal((await t.post("issues", labeled(5), { delivery: "after-restore" })).status, 503);
		assert.equal((await t.post("issue_comment", { action: "created", repository, issue: { number: 5 }, comment: { body: "/merge" } })).status, 503);
		assert.equal((await t.post("issues", labeled(5), { signature: "sha256=00" })).status, 401);
		assert.equal(readFileSync(t.deliveriesFile, "utf8").length, deliveries);
		assert.deepEqual(t.onCommentCalls, []);

		// The same queue, halted, holds an item and starts nothing.
		const worked = [];
		const queue = (await import("../src/queue.js")).createQueue({ process: async (n) => void worked.push(n), log: { error() {} }, halted: () => halted });
		assert.equal(queue.enqueue(7), true);
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.deepEqual(worked, []);
		assert.deepEqual(queue.pending(), [7]);
	} finally {
		await t.stop();
	}
});

test("a forged labeled delivery for an issue GitHub shows without the label, closed, or as a pull request makes no claim", async () => {
	const t = await setup({}, {
		issues: [
			{ number: 5, labels: [{ name: "night-shift" }] },
			{ number: 6, labels: [] },
			{ number: 7, labels: [{ name: "night-shift" }], state: "closed" },
			{ number: 8, labels: [{ name: "night-shift" }], pull_request: { url: "x" } },
		],
	});
	try {
		for (const number of [6, 7, 8, 404, 5]) {
			assert.equal((await t.post("issues", labeled(number))).status, 202);
			await t.app.queue.idle();
		}
		assert.deepEqual(t.onIssueCalls, [5]);
		for (const number of [6, 7, 8, 404]) assert.deepEqual(t.fake.commentsOn(number), []);
		assert.match(t.logs.join(""), /not confirmed by GitHub/);
	} finally {
		await t.stop();
	}
});
