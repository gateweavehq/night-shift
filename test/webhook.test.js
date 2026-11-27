import assert from "node:assert/strict";
import { test } from "node:test";
import { createGateway } from "../src/gateway.js";
import { createLog } from "../src/log.js";
import { readLedger } from "../src/ledger.js";
import { createApp } from "../src/server.js";
import { sign } from "../src/webhook.js";
import { startFakeGateway } from "./fakes/fake-gateway.js";

const SECRET = "whsec-test-secret-value-1234";
const config = { repo: "acme/widgets", label: "night-shift", agentLogin: "night-shift-bot", limits: {} };

async function setup(extra = {}) {
	const fake = await startFakeGateway({ issues: [{ number: 5, labels: [{ name: "night-shift" }] }] });
	const logs = [];
	const log = createLog({ secrets: [SECRET], write: (line) => logs.push(line) });
	const onIssueCalls = [];
	const onCommentCalls = [];
	const app = createApp({
		config,
		webhookSecret: SECRET,
		gateway: createGateway({ listUrl: fake.listUrl }),
		log,
		onIssue: async (job) => void onIssueCalls.push(job.number),
		onComment: async (payload) => void onCommentCalls.push(payload.comment.body),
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
		app, fake, logs, post, onIssueCalls, onCommentCalls,
		async stop() {
			await app.queue.idle();
			app.server.closeAllConnections();
			await app.close();
			await fake.close();
		},
	};
}

const labeled = (number, name = "night-shift") => ({ action: "labeled", label: { name }, issue: { number } });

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
		assert.equal((await t.post("issues", { action: "opened", issue: { number: 5 } })).status, 202);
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
		const created = { action: "created", comment: { body: "/merge" }, issue: { number: 5 } };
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
		const created = { action: "created", comment: { body: "x" }, issue: { number: 5 } };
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
