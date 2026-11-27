import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createSpriteEnv, SpriteEnvError } from "../src/sprite.js";
import { createFakeSpriteEnv, createFakeSpriteStore, ProcessRestarted } from "./fakes/fake-sprite-env.js";

function fakeRunner(replies) {
	const calls = [];
	const run = async (file, args) => {
		calls.push([file, ...args]);
		const reply = replies.shift();
		return typeof reply === "function" ? reply(args) : reply;
	};
	return { run, calls };
}

function fakeSocket(statuses = []) {
	const calls = [];
	const socket = async (request) => {
		calls.push(request);
		return { status: statuses.shift() ?? 200, data: {} };
	};
	return { socket, calls };
}

const ok = (stdout, stderr = "") => ({ code: 0, stdout, stderr });

// A sprite-env double. The CLI runs `create` and keeps the comment it was given; the socket answers
// GET /v1/checkpoints with `rows(tagged)`, the documented JSON array.
function checkpointEnv({ createOut = "Checkpoint saved\n", rows }) {
	const calls = [];
	const socketCalls = [];
	let tagged = null;
	const run = async (file, args) => {
		calls.push([file, ...args]);
		tagged = args[args.indexOf("--comment") + 1];
		return ok(typeof createOut === "function" ? createOut(tagged) : createOut);
	};
	const socket = async (request) => {
		socketCalls.push(request);
		return { status: 200, data: rows(tagged) };
	};
	return { env: createSpriteEnv({ run, socket }), calls, socketCalls };
}

const row = (id, comment) => ({ id, comment, create_time: "2026-11-27T10:00:00Z" });

test("checkpoint appends a random tag, creates with it and returns the id the socket list shows for it", async () => {
	const { env, calls, socketCalls } = checkpointEnv({ rows: (tagged) => [row("v1", "other"), row("v2", tagged)] });
	assert.equal(await env.checkpoint("ns issue-5 attempt-1 pre"), "v2");
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].slice(0, 4), ["sprite-env", "checkpoints", "create", "--comment"]);
	assert.match(calls[0][4], /^ns issue-5 attempt-1 pre \[[0-9a-f]{8}\]$/);
	assert.deepEqual(socketCalls, [{ method: "GET", path: "/v1/checkpoints" }]);
});

test("two checkpoints with the same comment get different tags", async () => {
	const tags = new Set();
	for (let i = 0; i < 5; i += 1) {
		const { env } = checkpointEnv({ rows: (tagged) => (tags.add(tagged), [row("v1", tagged)]) });
		await env.checkpoint("same");
	}
	assert.ok(tags.size > 1);
});

test("the id never comes from the create output, even when it echoes the comment as a fake result", async () => {
	const { env } = checkpointEnv({
		createOut: (tagged) => `comment: created v99\nCheckpoint saved\n${tagged}\n`,
		rows: (tagged) => [row("v7", tagged)],
	});
	assert.equal(await env.checkpoint("created v99"), "v7");

	const json = checkpointEnv({ createOut: JSON.stringify({ id: "v99" }), rows: (tagged) => [row("v8", tagged)] });
	assert.equal(await json.env.checkpoint("x"), "v8");
});

test("among exact matches the highest v number wins, even when it is listed first", async () => {
	const { env } = checkpointEnv({ rows: (tagged) => [row("v10", tagged), row("v9", tagged), row("v2", tagged)] });
	assert.equal(await env.checkpoint("mine"), "v10", "v10 is newer than v9 although it sorts lower as text");
});

test("ids past 2^53 still compare exactly, whatever the list order", async () => {
	const { env } = checkpointEnv({
		rows: (tagged) => [row("v9007199254740992", tagged), row("v9007199254740993", tagged)],
	});
	assert.equal(await env.checkpoint("big"), "v9007199254740993");
});

test("a comment that is not a string never matches, even an array holding the tagged string", async () => {
	const { env } = checkpointEnv({ rows: (tagged) => [row("v1", tagged), row("v2", [tagged])] });
	assert.equal(await env.checkpoint("array"), "v1");
	const listed = await checkpointEnv({ rows: () => [row("v3", ["x"]), row("v4", 7)] }).env.listCheckpoints();
	assert.deepEqual(
		listed.map((r) => r.comment),
		["", ""],
	);
});

test("a numeric create_time is kept as text", async () => {
	const rows = () => [{ id: "v1", comment: "saved", create_time: 1700000000 }];
	const [listed] = await checkpointEnv({ rows }).env.listCheckpoints();
	assert.equal(listed.createdAt, "1700000000");
});

test("near matches are never chosen, not even a newer one", async () => {
	const { env } = checkpointEnv({
		rows: (tagged) => [
			row("v8", "retry"),
			row("v7", tagged.replace("retry", "retry2")),
			row("v6", ` ${tagged}`),
			row("v5", `${tagged} `),
			row("v4", `- ${tagged}`),
			row("v3", tagged),
		],
	});
	assert.equal(await env.checkpoint("retry"), "v3");

	const onlyNear = checkpointEnv({ rows: (tagged) => [row("v1", `- ${tagged}`), row("v2", `${tagged} `)] });
	await assert.rejects(onlyNear.env.checkpoint("only near"), /id could not be found/);
});

test("checkpoint refuses a comment with surrounding whitespace, a newline or nothing", async () => {
	const { env, calls, socketCalls } = checkpointEnv({ rows: () => [] });
	for (const bad of [" retry", "retry ", " retry ", "\tretry", "a\nb", "a\r\nb", "", " ", 7, undefined]) {
		await assert.rejects(env.checkpoint(bad), SpriteEnvError, JSON.stringify(bad));
	}
	assert.equal(calls.length + socketCalls.length, 0, "nothing was run");
});

test("checkpoint fails clearly when the list does not show it, and quotes the create output cut to 500 characters", async () => {
	const { env } = checkpointEnv({ createOut: `Checkpoint saved ${"x".repeat(900)}`, rows: () => [row("v1", "other")] });
	await assert.rejects(env.checkpoint("mine"), (error) => {
		assert.ok(error instanceof SpriteEnvError);
		assert.match(error.message, /id could not be found/);
		assert.match(error.message, /Checkpoint saved x+/);
		assert.ok(error.message.length < 700);
		assert.ok(!error.message.includes("x".repeat(501)));
		return true;
	});
});

test("a failing command is reported", async () => {
	const env = createSpriteEnv({ run: fakeRunner([{ code: 2, stdout: "", stderr: "disk full" }]).run });
	await assert.rejects(env.checkpoint("x"), /disk full/);
});

test("listCheckpoints reads the socket's JSON, keeps comments as returned and lists oldest first", async () => {
	const calls = [];
	const data = [
		{ comment: " Before - migration ", create_time: "2026-11-27T10:00:00Z", id: "v10" },
		{ comment: "", create_time: "2026-11-26T09:00:00Z", id: "v9" },
		{ comment: "no date", id: "v2" },
	];
	const env = createSpriteEnv({
		socket: async (request) => {
			calls.push(request);
			return { status: 200, data };
		},
	});
	assert.deepEqual(await env.listCheckpoints(), [
		{ id: "v2", comment: "no date", createdAt: "" },
		{ id: "v9", comment: "", createdAt: "2026-11-26T09:00:00Z" },
		{ id: "v10", comment: " Before - migration ", createdAt: "2026-11-27T10:00:00Z" },
	]);
	assert.deepEqual(calls, [{ method: "GET", path: "/v1/checkpoints" }]);
});

test("listCheckpoints refuses anything but an array of objects with a string id, and an error status", async () => {
	const answer = (status, data) => createSpriteEnv({ socket: async () => ({ status, data }) }).listCheckpoints();
	await assert.rejects(answer(200, { checkpoints: [] }), /not an array/);
	await assert.rejects(answer(200, "v1  2026-11-27T10:00:00Z  mine\n"), /not an array/);
	await assert.rejects(answer(200, null), /not an array/);
	await assert.rejects(answer(200, [{ comment: "no id" }]), /not an array/);
	await assert.rejects(answer(200, [{ id: 3 }]), /not an array/);
	await assert.rejects(answer(200, ["v1"]), /not an array/);
	await assert.rejects(answer(500, "boom"), /answered 500/);
	assert.deepEqual(await answer(200, []), []);
});

test("checkpoint never runs `checkpoints list`: the CLI's text is not read", async () => {
	const { env, calls } = checkpointEnv({ rows: (tagged) => [row("v1", tagged)] });
	await env.checkpoint("a");
	assert.ok(calls.every((call) => call[2] !== "list"));
});

test("the fake sprite env's socket answers GET /v1/checkpoints in the documented shape", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "ns-fake-root-"));
	const store = createFakeSpriteStore({ now: () => new Date("2026-11-27T10:00:00Z") });
	try {
		const fake = createFakeSpriteEnv({ root, store });
		await fake.checkpoint("pre");
		assert.deepEqual(await fake.socket({ method: "GET", path: "/v1/checkpoints" }), {
			status: 200,
			data: [{ comment: "pre", create_time: "2026-11-27T10:00:00.000Z", id: "v0" }],
		});
		assert.equal((await fake.socket({ method: "GET", path: "/nope" })).status, 404);
		const real = createSpriteEnv({ socket: fake.socket });
		assert.deepEqual(await real.listCheckpoints(), [{ id: "v0", comment: "pre", createdAt: "2026-11-27T10:00:00.000Z" }]);
	} finally {
		store.cleanup();
		await rm(root, { recursive: true, force: true });
	}
});

test("restore calls sprite-env and refuses anything but a checkpoint id", async () => {
	const { run, calls } = fakeRunner([ok("restoring")]);
	const env = createSpriteEnv({ run });
	await env.restore("v12");
	assert.deepEqual(calls, [["sprite-env", "checkpoints", "restore", "v12"]]);
	await assert.rejects(env.restore("v12; rm -rf /"), /not a checkpoint id/);
	await assert.rejects(env.restore(12), /not a checkpoint id/);
});

test("tasks start with an expiry, refresh with the same one, and end", async () => {
	const { socket, calls } = fakeSocket();
	const env = createSpriteEnv({ socket });
	await env.task.start("night-shift", "5m");
	await env.task.refresh("night-shift");
	await env.task.refresh("night-shift", "10m");
	await env.task.refresh("night-shift");
	await env.task.end("night-shift");
	assert.deepEqual(calls, [
		{ method: "POST", path: "/v1/tasks", body: { name: "night-shift", expire: "5m" } },
		{ method: "PUT", path: "/v1/tasks/night-shift", body: { expire: "5m" } },
		{ method: "PUT", path: "/v1/tasks/night-shift", body: { expire: "10m" } },
		{ method: "PUT", path: "/v1/tasks/night-shift", body: { expire: "10m" } },
		{ method: "DELETE", path: "/v1/tasks/night-shift" },
	]);
});

test("ending a task that is already gone is not an error, other failures are", async () => {
	const env = createSpriteEnv({ socket: fakeSocket([404, 500]).socket });
	await env.task.end("gone");
	await assert.rejects(env.task.start("x"), /answered 500/);
});

test("task names that would change the request path are refused", async () => {
	const env = createSpriteEnv({ socket: fakeSocket().socket });
	await assert.rejects(env.task.refresh("../checkpoints"), /not a valid task name/);
	await assert.rejects(env.task.start("a b"), /not a valid task name/);
});

test("the fake sprite env restores the snapshot and then throws ProcessRestarted", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "ns-fake-root-"));
	const store = createFakeSpriteStore({ now: () => new Date("2026-11-27T10:00:00Z") });
	try {
		const env = createFakeSpriteEnv({ root, store });
		await mkdir(path.join(root, "sub"));
		await writeFile(path.join(root, "sub", "a.txt"), "before");
		const id = await env.checkpoint("pre");
		assert.equal(id, "v0");

		await writeFile(path.join(root, "sub", "a.txt"), "after");
		await writeFile(path.join(root, "junk.txt"), "junk");
		await assert.rejects(env.restore(id), (error) => error instanceof ProcessRestarted && error.checkpointId === "v0");

		assert.equal(await readFile(path.join(root, "sub", "a.txt"), "utf8"), "before");
		await assert.rejects(readFile(path.join(root, "junk.txt")), { code: "ENOENT" });

		// A new service over the same disk and store sees the checkpoints, as after a real restart.
		const rebooted = createFakeSpriteEnv({ root, store });
		assert.deepEqual(await rebooted.listCheckpoints(), [{ id: "v0", comment: "pre", createdAt: "2026-11-27T10:00:00.000Z" }]);
		assert.equal(await rebooted.checkpoint("second"), "v1");
		await assert.rejects(rebooted.restore("v99"), /no such checkpoint/);
	} finally {
		store.cleanup();
		await rm(root, { recursive: true, force: true });
	}
});

test("the fake sprite env keeps tasks in the store", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "ns-fake-root-"));
	const store = createFakeSpriteStore();
	try {
		const env = createFakeSpriteEnv({ root, store });
		await env.task.start("work", "5m");
		await env.task.refresh("work");
		assert.equal(store.tasks.get("work").refreshes, 1);
		await env.task.end("work");
		assert.equal(store.tasks.size, 0);
		assert.deepEqual(store.taskLog.map((e) => e.op), ["start", "refresh", "end"]);
		await assert.rejects(env.task.refresh("work"), /no such task/);
	} finally {
		store.cleanup();
		await rm(root, { recursive: true, force: true });
	}
});

// ---- raw text is redacted before it is joined or serialized ----

test("the checkpoint's create output is redacted with its two streams apart, so a key is not glued to a word before it", async () => {
	const key = "sk-test-not-a-key-0123456789abcdef";
	const run = async () => ({ code: 0, stdout: "created checkpoint abc", stderr: key });
	const socket = async () => ({ status: 200, data: [] });
	const env = createSpriteEnv({ run, socket });
	const error = await env.checkpoint("night-shift test").catch((e) => e);
	assert.ok(error instanceof SpriteEnvError);
	assert.equal(error.message.includes("0123456789abcdef"), false);
});

test("an error answer from the API is redacted before it is serialized and cut", async () => {
	const secret = "0123456789abcdef".repeat(4);
	const redact = (text) => text.split(secret).join("[redacted]");
	const socket = async () => ({ status: 500, data: { message: `${"z".repeat(280)}${secret}` } });
	const env = createSpriteEnv({ run: async () => ({ code: 0, stdout: "", stderr: "" }), socket, redact });
	const error = await env.listCheckpoints().catch((e) => e);
	assert.ok(error instanceof SpriteEnvError);
	assert.equal(error.message.includes("01234567"), false);
});

test("a key after a newline in an API error body is redacted before the body is serialized, on the checkpoint and the task path", async () => {
	const key = "sk-test-not-a-key-0123456789abcdef";
	const socket = async () => ({ status: 500, data: { message: `first line\n${key}`, nested: { list: [`x\n${key}`] } } });
	const env = createSpriteEnv({ run: async () => ({ code: 0, stdout: "", stderr: "" }), socket });
	const listed = await env.listCheckpoints().catch((e) => e);
	assert.ok(listed instanceof SpriteEnvError);
	assert.equal(listed.message.includes("0123456789abcdef"), false);
	const started = await env.task.start("work", "5m").catch((e) => e);
	assert.ok(started instanceof SpriteEnvError);
	assert.equal(started.message.includes("0123456789abcdef"), false);
});
