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

test("checkpoint creates through sprite-env and reads the id from the output", async () => {
	const { run, calls } = fakeRunner([ok("Creating checkpoint...\nCheckpoint v12 created\n")]);
	const env = createSpriteEnv({ run });
	assert.equal(await env.checkpoint("ns issue-5 attempt-1 pre"), "v12");
	assert.deepEqual(calls, [["sprite-env", "checkpoints", "create", "--comment", "ns issue-5 attempt-1 pre"]]);
});

test("checkpoint reads the id from stderr and ignores an id-like word in an echoed comment", async () => {
	const comment = "retry after v3 broke";
	const { run } = fakeRunner([ok("", `comment: ${comment}\ncreated v7\n`)]);
	assert.equal(await createSpriteEnv({ run }).checkpoint(comment), "v7");
});

test("checkpoint reads the id even when the comment looks like the front of it", async () => {
	const first = fakeRunner([ok("Checkpoint created: v12\n")]);
	assert.equal(await createSpriteEnv({ run: first.run }).checkpoint("v1"), "v12");
	assert.equal(first.calls.length, 1, "no list call is needed");

	const second = fakeRunner([ok("comment: v12\ncreated v13\n")]);
	assert.equal(await createSpriteEnv({ run: second.run }).checkpoint("v12"), "v13");
	assert.equal(second.calls.length, 1);

	// When the only id-like text is the echo itself, fall back to the list.
	const third = fakeRunner([ok("created checkpoint with comment v1\n"), ok("v1  2026-11-27T10:00:00Z  v1\n")]);
	assert.equal(await createSpriteEnv({ run: third.run }).checkpoint("v1"), "v1");
	assert.equal(third.calls.length, 2);
});

test("the id is read from the result line even when the comment is the id itself", async () => {
	const same = fakeRunner([ok("Checkpoint created: v12\n")]);
	assert.equal(await createSpriteEnv({ run: same.run }).checkpoint("v12"), "v12");
	assert.equal(same.calls.length, 1, "no list call is needed");

	const field = fakeRunner([ok("comment: v99\nid: v5\n")]);
	assert.equal(await createSpriteEnv({ run: field.run }).checkpoint("v99"), "v5");

	const json = fakeRunner([ok(JSON.stringify({ id: "v6", comment: "v9" }))]);
	assert.equal(await createSpriteEnv({ run: json.run }).checkpoint("v9"), "v6");

	const echoOnly = fakeRunner([ok("Creating checkpoint v3 ...\n"), ok("v4  2026-11-27T10:00:00Z  v3\n")]);
	assert.equal(await createSpriteEnv({ run: echoOnly.run }).checkpoint("v3"), "v4", "an id-like token that is not the result is not taken");
});

test("the fallback keeps a listed comment as printed and prefers an exact match over a newer near match", async () => {
	const dash = fakeRunner([ok("done\n"), ok("v3  2026-11-27T10:00:00Z  - retry\nv4  2026-11-27T10:01:00Z  other\n")]);
	const env = createSpriteEnv({ run: dash.run });
	assert.equal(await env.checkpoint("- retry"), "v3");

	const list = "v3  2026-11-27T10:00:00Z  retry\nv4  2026-11-27T10:01:00Z  - retry\n";
	const exactFirst = fakeRunner([ok("done\n"), ok(list)]);
	assert.equal(await createSpriteEnv({ run: exactFirst.run }).checkpoint("retry"), "v3", "the newer '- retry' is only a near match");

	const json = JSON.stringify([
		{ id: "v1", comment: "pre" },
		{ id: "v2", comment: "pre-x" },
		{ id: "v3", comment: "- pre" },
	]);
	const jsonRun = fakeRunner([ok("done\n"), ok(json)]);
	assert.equal(await createSpriteEnv({ run: jsonRun.run }).checkpoint("pre"), "v1", "the newer near matches lose");
	const near = fakeRunner([ok("done\n"), ok("v7  2026-11-27T10:00:00Z  - only near\n")]);
	assert.equal(await createSpriteEnv({ run: near.run }).checkpoint("only near"), "v7");
});

test("the fallback matches a comment that ends in a separator", async () => {
	const { run } = fakeRunner([
		ok("done\n"),
		ok("v8  2026-11-27T10:00:00Z  retry-\nv9  2026-11-27T11:00:00Z  retry\nv10  2026-11-27T12:00:00Z  other\n"),
	]);
	assert.equal(await createSpriteEnv({ run }).checkpoint("retry-"), "v8");
});

test("the text list keeps the whole comment and trims only column separators", async () => {
	const text = [
		"v1  2026-11-27T10:00:00Z  retry-",
		"v2 | 2026-11-27T10:01:00Z | -dash first |",
		"- v3: 2026-11-27T10:02:00Z - spaced - out",
		"v4  2026-11-27T10:03:00Z  a  double  space",
		"v5  2026-11-27T10:04:00Z",
	].join("\n");
	const rows = await createSpriteEnv({ run: fakeRunner([ok(text)]).run }).listCheckpoints();
	assert.deepEqual(
		rows.map((r) => [r.id, r.comment]),
		[
			["v1", "retry-"],
			["v2", "-dash first"],
			["v3", "- spaced - out"],
			["v4", "a  double  space"],
			["v5", ""],
		],
	);
});

test("checkpoint lists and takes the newest with the comment when the output has no id", async () => {
	const { run, calls } = fakeRunner([
		ok("done\n"),
		ok("v1  2026-11-27T10:00:00Z  other\nv4  2026-11-27T11:00:00Z  mine\nv2  2026-11-27T10:30:00Z  mine\nv5  2026-11-27T12:00:00Z  mine\n"),
	]);
	assert.equal(await createSpriteEnv({ run }).checkpoint("mine"), "v5");
	assert.deepEqual(calls[1], ["sprite-env", "checkpoints", "list"]);
});

test("checkpoint fails clearly when no id can be found", async () => {
	const { run } = fakeRunner([ok("done\n"), ok("v1  other\n")]);
	await assert.rejects(createSpriteEnv({ run }).checkpoint("mine"), /id could not be found/);
});

test("checkpoint rejects an empty comment and a failing command", async () => {
	const env = createSpriteEnv({ run: fakeRunner([{ code: 2, stdout: "", stderr: "disk full" }]).run });
	await assert.rejects(env.checkpoint(" "), SpriteEnvError);
	await assert.rejects(env.checkpoint("x"), /disk full/);
});

test("listCheckpoints reads JSON and text, oldest first", async () => {
	const json = JSON.stringify({ checkpoints: [{ id: "v3", comment: "c", created_at: "2026-11-27T10:00:00Z" }, { id: "v1", comment: "a" }, { id: "latest" }] });
	const fromJson = await createSpriteEnv({ run: fakeRunner([ok(json)]).run }).listCheckpoints();
	assert.deepEqual(fromJson, [
		{ id: "v1", comment: "a", createdAt: "" },
		{ id: "v3", comment: "c", createdAt: "2026-11-27T10:00:00Z" },
	]);

	const text = "ID  CREATED  COMMENT\nv10  2026-11-27T10:00:00Z  ns issue-5 attempt-2 pre\nv9  2026-11-27 09:00:00  \"quoted\"\n";
	const fromText = await createSpriteEnv({ run: fakeRunner([ok(text)]).run }).listCheckpoints();
	assert.deepEqual(
		fromText.map((r) => [r.id, r.comment, r.createdAt]),
		[
			["v9", "quoted", "2026-11-27 09:00:00"],
			["v10", "ns issue-5 attempt-2 pre", "2026-11-27T10:00:00Z"],
		],
	);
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
