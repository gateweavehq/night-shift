// The keep-awake hold: a Sprite sleeps once no request is open, so a webhook that starts work registers a task
// before it is answered and ends it when the work is done. Fakes only, no network beyond loopback.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createLog } from "../src/log.js";
import { createQueue } from "../src/queue.js";
import { createServer } from "../src/server.js";
import { createWake } from "../src/wake.js";
import { createWebhookHandler, sign } from "../src/webhook.js";
import { createFakeSpriteEnv, createFakeSpriteStore } from "./fakes/fake-sprite-env.js";

const SECRET = "whsec-test-secret-value-1234";
const REPO = "acme/widgets";
const TASK = "night-shift-wake";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, what) {
	for (let i = 0; i < 300; i++) {
		if (check()) return;
		await sleep(10);
	}
	throw new Error(`timed out waiting for ${what}`);
}

function gate() {
	let open;
	const promise = new Promise((resolve) => {
		open = resolve;
	});
	return { promise, open };
}

const labeled = (number, name = "night-shift") => ({ action: "labeled", label: { name }, issue: { number }, repository: { full_name: REPO } });
const commented = (body) => ({ action: "created", issue: { number: 5 }, comment: { body }, repository: { full_name: REPO } });

/** A webhook server over a real queue and a real wake, with a fake sprite-env. Jobs wait until a test lets them go. */
async function setup({ wakeOptions = {}, onComment = async () => {}, halted = () => false, spriteEnv: wrap = (env) => env } = {}) {
	const dir = mkdtempSync(path.join(tmpdir(), "ns-wake-"));
	const store = createFakeSpriteStore();
	// One log for what the server writes, what the task does and what the jobs do, in the order it happened.
	const events = [];
	const spriteEnv = wrap(createFakeSpriteEnv({ root: dir, store }), events);
	const logs = [];
	const log = createLog({ secrets: [SECRET], write: (line) => logs.push(line) });
	const jobs = new Map(); // issue -> gate
	const worked = [];
	let stopping = false;
	const queue = createQueue({
		process: async (number) => {
			const g = gate();
			jobs.set(number, g);
			if (!stopping) await g.promise;
			worked.push(number);
			events.push(`job ${number} done`);
		},
		log,
		halted,
	});
	const wake = createWake({ spriteEnv, log, halted, ...wakeOptions });
	const handler = createWebhookHandler({ secret: SECRET, label: "night-shift", repo: REPO, queue, onComment, log, halted, wake });
	const server = createServer({ handler, log });
	// The server's own write of the answer, before any client could read it.
	server.prependListener("request", (_req, res) => {
		const end = res.end;
		res.end = function (...args) {
			events.push(`server wrote ${res.statusCode}`);
			return end.apply(this, args);
		};
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	let counter = 0;
	async function post(event, payload, { delivery = `d-${++counter}`, signature } = {}) {
		const body = JSON.stringify(payload);
		const headers = {
			"content-type": "application/json",
			"x-github-event": event,
			"x-github-delivery": delivery,
			"x-hub-signature-256": signature ?? sign(SECRET, body),
		};
		const res = await fetch(`http://127.0.0.1:${port}/webhook`, { method: "POST", headers, body });
		return res.status;
	}
	const ops = () => store.taskLog.filter((entry) => entry.name === TASK).map((entry) => entry.op);
	return {
		store, spriteEnv, events, logs, queue, jobs, worked, post, ops,
		finish: async (number) => {
			await until(() => jobs.has(number), `job ${number} to start`);
			jobs.get(number).open();
		},
		async stop() {
			stopping = true;
			for (const g of jobs.values()) g.open();
			await queue.idle();
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
			store.cleanup();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

// The task start waits for the test to let it go, so the order does not rest on timing.
const gatedStart = (startGate) => (env, events) => ({
	...env,
	task: {
		...env.task,
		async start(name, expire) {
			events.push("task.start called");
			await startGate.promise;
			await env.task.start(name, expire);
			events.push("task.start resolved");
		},
	},
});

test("a labelled issue is answered only after the keep-awake task started", async () => {
	const startGate = gate();
	const t = await setup({ spriteEnv: gatedStart(startGate) });
	try {
		const answer = t.post("issues", labeled(5));
		await until(() => t.events.includes("task.start called"), "the task start");
		await sleep(50);
		assert.deepEqual(t.events, ["task.start called"], "nothing is written while the task start waits");
		startGate.open();
		assert.equal(await answer, 202);
		assert.deepEqual(t.events, ["task.start called", "task.start resolved", "server wrote 202"]);
	} finally {
		await t.stop();
	}
});

test("a restore that returns while the hold is taken gets a 503, starts nothing and leaves the delivery free", async () => {
	for (const kind of ["issue", "comment"]) {
		let halted = false;
		const comments = [];
		const startGate = gate();
		const t = await setup({
			halted: () => halted,
			spriteEnv: gatedStart(startGate),
			onComment: async (payload) => {
				comments.push(payload.comment.body);
			},
		});
		const send = () =>
			kind === "issue" ? t.post("issues", labeled(5), { delivery: "late" }) : t.post("issue_comment", commented("/merge"), { delivery: "late" });
		try {
			const answer = send();
			await until(() => t.events.includes("task.start called"), `${kind}: the task start`);
			halted = true; // the restore returns while the webhook waits for its hold
			startGate.open();
			assert.equal(await answer, 503, `${kind}: answered 503`);
			await sleep(20);
			assert.equal(t.jobs.has(5), false, `${kind}: no job started`);
			assert.deepEqual(comments, [], `${kind}: the comment hook did not run`);
			assert.deepEqual(t.ops(), ["start"], `${kind}: the hold was given back and the task left to expire`);
			assert.match(t.logs.join(""), /webhook not taken: this process is about to restart/);

			// The delivery was not recorded as handled: sent again, it is taken.
			halted = false;
			assert.equal(await send(), 202, `${kind}: the retry is taken`);
			if (kind === "issue") await t.finish(5);
			else await until(() => comments.length === 1, "the comment hook");
			assert.deepEqual(kind === "issue" ? t.worked : comments, kind === "issue" ? [5] : ["/merge"]);
		} finally {
			await t.stop();
		}
	}
});

test("a delivery is recorded and started in one step, so a restore cannot come between the two", async () => {
	let halted = false;
	const ids = new Set();
	// The record queues the restore's return, so it lands right after the record, before anything that waits.
	const deliveries = {
		has: (id) => ids.has(id),
		add(id) {
			ids.add(id);
			void Promise.resolve().then(() => {
				halted = true;
			});
		},
		size: () => ids.size,
	};
	const enqueued = [];
	const queue = {
		enqueue(number) {
			enqueued.push({ number, halted });
			return true;
		},
		idle: () => Promise.resolve(),
	};
	const handler = createWebhookHandler({
		secret: SECRET,
		label: "night-shift",
		repo: REPO,
		queue,
		log: createLog({ write: () => {} }),
		deliveries,
		halted: () => halted,
		wake: { hold: async () => async () => {} },
	});
	const rawBody = Buffer.from(JSON.stringify(labeled(5)));
	const headers = { "x-github-event": "issues", "x-github-delivery": "d-race", "x-hub-signature-256": sign(SECRET, rawBody) };
	const answer = await handler.handle({ headers, rawBody });
	assert.equal(answer.status, 202);
	assert.deepEqual(enqueued, [{ number: 5, halted: false }], "the issue was queued before the restore returned");
	assert.equal(ids.has("d-race"), true);
});

test("the task ends after the queued job finishes", async () => {
	const t = await setup();
	try {
		await t.post("issues", labeled(5));
		await until(() => t.jobs.has(5), "the job");
		assert.deepEqual(t.ops(), ["start"]);
		await sleep(20);
		assert.deepEqual(t.ops(), ["start"], "the task must stay while the job runs");
		await t.finish(5);
		await until(() => t.ops().includes("end"), "the end of the task");
		assert.deepEqual(t.ops(), ["start", "end"]);
		assert.deepEqual(t.store.tasks.has(TASK), false);
		assert.deepEqual(t.worked, [5]);
	} finally {
		await t.stop();
	}
});

test("two issues queued back to back keep one task until both finish", async () => {
	const t = await setup();
	try {
		await t.post("issues", labeled(5));
		await t.post("issues", labeled(6));
		await t.finish(5);
		await until(() => t.jobs.has(6), "the second job");
		await sleep(20);
		assert.deepEqual(t.ops(), ["start"], "one task, still held for the second issue");
		await t.finish(6);
		await until(() => t.ops().includes("end"), "the end of the task");
		assert.deepEqual(t.ops(), ["start", "end"]);
		assert.deepEqual(t.worked, [5, 6]);
	} finally {
		await t.stop();
	}
});

test("a comment's hold ends when the hook settles, also when it throws", async () => {
	for (const outcome of ["resolves", "throws"]) {
		const hook = gate();
		const t = await setup({
			onComment: async () => {
				await hook.promise;
				if (outcome === "throws") throw new Error("the hook failed");
			},
		});
		try {
			assert.equal(await t.post("issue_comment", commented("/merge")), 202);
			await sleep(20);
			assert.deepEqual(t.ops(), ["start"], `${outcome}: held while the hook runs`);
			hook.open();
			await until(() => t.ops().includes("end"), `${outcome}: the end of the task`);
			assert.deepEqual(t.ops(), ["start", "end"]);
			if (outcome === "throws") assert.match(t.logs.join(""), /comment hook failed/);
		} finally {
			await t.stop();
		}
	}
});

test("ignored deliveries, repeated ones and deliveries while halted start no task", async () => {
	let halted = false;
	const t = await setup({ halted: () => halted });
	try {
		assert.equal(await t.post("issues", labeled(5, "other")), 202);
		assert.equal(await t.post("issues", { ...labeled(5), repository: { full_name: "someone/else" } }), 202);
		assert.equal(await t.post("issues", { ...labeled(5), action: "opened" }), 202);
		assert.equal(await t.post("issue_comment", { ...commented("hi"), action: "edited" }), 202);
		assert.equal(await t.post("ping", {}), 200);
		assert.equal(await t.post("issues", labeled(5), { signature: "sha256=00" }), 401);
		assert.deepEqual(t.ops(), []);

		// A delivery seen before takes no new hold.
		assert.equal(await t.post("issues", labeled(5), { delivery: "once" }), 202);
		await t.finish(5);
		await until(() => t.ops().includes("end"), "the end of the task");
		assert.equal(await t.post("issues", labeled(5), { delivery: "once" }), 202);
		assert.deepEqual(t.ops(), ["start", "end"]);

		halted = true;
		assert.equal(await t.post("issues", labeled(6)), 503);
		assert.equal(await t.post("issue_comment", commented("/merge")), 503);
		assert.deepEqual(t.ops(), ["start", "end"]);
	} finally {
		await t.stop();
	}
});

test("a start that fails falls back to a refresh of the task the last process left", async () => {
	const failingStart = (env) => ({ ...env, task: { ...env.task, start: async () => { throw new Error("task exists"); } } });
	const t = await setup({ spriteEnv: failingStart });
	try {
		t.store.tasks.set(TASK, { expire: "5m", refreshes: 0 }); // left by the previous process
		assert.equal(await t.post("issues", labeled(5)), 202);
		assert.deepEqual(t.ops(), ["refresh"]);
		await t.finish(5);
		await until(() => t.ops().includes("end"), "the end of the task");
		assert.deepEqual(t.ops(), ["refresh", "end"]);
		assert.deepEqual(t.worked, [5]);
	} finally {
		await t.stop();
	}
});

test("when start and refresh both fail, a warning is logged and the issue still runs", async () => {
	const failingStart = (env) => ({ ...env, task: { ...env.task, start: async () => { throw new Error("socket down"); } } });
	const t = await setup({ spriteEnv: failingStart });
	try {
		assert.equal(await t.post("issues", labeled(5)), 202);
		assert.match(t.logs.join(""), /keep-awake task could not start/);
		await t.finish(5);
		await t.queue.idle();
		assert.deepEqual(t.worked, [5]);
		await sleep(20);
		assert.deepEqual(t.ops(), [], "nothing to end: no task was held");
	} finally {
		await t.stop();
	}
});

// ---- createWake on its own ----

function wakeOver({ halted = () => false, everyMs } = {}) {
	const dir = mkdtempSync(path.join(tmpdir(), "ns-wake-unit-"));
	const store = createFakeSpriteStore();
	const spriteEnv = createFakeSpriteEnv({ root: dir, store });
	const logs = [];
	const wake = createWake({ spriteEnv, log: createLog({ write: (line) => logs.push(line) }), halted, ...(everyMs ? { everyMs } : {}) });
	return {
		wake, store, logs,
		ops: () => store.taskLog.map((entry) => `${entry.op} ${entry.name}`),
		cleanup: () => {
			store.cleanup();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

test("holds are counted, release is safe to call twice, and the task is refreshed while held", async () => {
	const w = wakeOver({ everyMs: 5 });
	try {
		const a = await w.wake.hold();
		const b = await w.wake.hold();
		assert.deepEqual(w.ops(), [`start ${TASK}`]);
		assert.equal(w.store.tasks.get(TASK).expire, "5m");
		await a();
		await a(); // a second call must not release b's hold
		await sleep(40);
		assert.equal(w.ops().includes(`end ${TASK}`), false);
		assert.ok(w.store.tasks.get(TASK).refreshes >= 1, "refreshed while held");
		await b();
		assert.equal(w.ops().at(-1), `end ${TASK}`);
		const refreshes = w.ops().filter((op) => op.startsWith("refresh")).length;
		await sleep(30);
		assert.equal(w.ops().filter((op) => op.startsWith("refresh")).length, refreshes, "no refresh after the end");
		// A new hold starts the task again.
		const c = await w.wake.hold();
		assert.equal(w.ops().at(-1), `start ${TASK}`);
		await c();
	} finally {
		w.cleanup();
	}
});

test("after a restore returned, a release leaves the task to expire", async () => {
	let halted = false;
	const w = wakeOver({ halted: () => halted });
	try {
		const release = await w.wake.hold();
		halted = true;
		await release();
		assert.deepEqual(w.ops(), [`start ${TASK}`]);
		assert.equal(w.store.tasks.has(TASK), true);
	} finally {
		w.cleanup();
	}
});
