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

// A sprite-env double that keeps the comment it was asked to create, so a list can show it back.
// `listing(tagged)` returns the text `checkpoints list` prints.
function checkpointRunner({ createOut = "Checkpoint saved\n", listing }) {
	const calls = [];
	let tagged = null;
	const run = async (file, args) => {
		calls.push([file, ...args]);
		if (args[1] === "create") {
			tagged = args[args.indexOf("--comment") + 1];
			return ok(typeof createOut === "function" ? createOut(tagged) : createOut);
		}
		return ok(listing(tagged));
	};
	return { run, calls };
}

test("checkpoint appends a random tag, creates with it and returns the id the list shows for it", async () => {
	const { run, calls } = checkpointRunner({
		listing: (tagged) => `v1  2026-11-27T10:00:00Z  other\nv2  2026-11-27T10:01:00Z  ${tagged}\n`,
	});
	assert.equal(await createSpriteEnv({ run }).checkpoint("ns issue-5 attempt-1 pre"), "v2");
	assert.equal(calls.length, 2);
	assert.deepEqual(calls[0].slice(0, 4), ["sprite-env", "checkpoints", "create", "--comment"]);
	assert.match(calls[0][4], /^ns issue-5 attempt-1 pre \[[0-9a-f]{8}\]$/);
	assert.deepEqual(calls[1], ["sprite-env", "checkpoints", "list"]);
});

test("two checkpoints with the same comment get different tags", async () => {
	const tags = new Set();
	for (let i = 0; i < 5; i += 1) {
		const { run } = checkpointRunner({ listing: (tagged) => (tags.add(tagged), `v1  2026-11-27T10:00:00Z  ${tagged}\n`) });
		await createSpriteEnv({ run }).checkpoint("same");
	}
	assert.ok(tags.size > 1);
});

test("the id never comes from the create output, even when it echoes the comment as a fake result", async () => {
	const { run } = checkpointRunner({
		createOut: (tagged) => `comment: created v99\nCheckpoint saved\n${tagged}\n`,
		listing: (tagged) => `v7  2026-11-27T10:00:00Z  ${tagged}\n`,
	});
	assert.equal(await createSpriteEnv({ run }).checkpoint("created v99"), "v7");

	const json = checkpointRunner({
		createOut: JSON.stringify({ id: "v99" }),
		listing: (tagged) => JSON.stringify([{ id: "v8", comment: tagged }]),
	});
	assert.equal(await createSpriteEnv({ run: json.run }).checkpoint("x"), "v8");
});

test("an exact comment wins over near matches, even when it is older", async () => {
	const { run } = checkpointRunner({
		listing: (tagged) =>
			JSON.stringify([
				{ id: "v3", comment: tagged },
				{ id: "v4", comment: `- ${tagged}` },
				{ id: "v5", comment: `${tagged} ` },
				{ id: "v6", comment: ` ${tagged}` },
				{ id: "v7", comment: tagged.replace("retry", "retry2") },
				{ id: "v8", comment: "retry" },
			]),
	});
	assert.equal(await createSpriteEnv({ run }).checkpoint("retry"), "v3");

	const text = checkpointRunner({
		listing: (tagged) => `v3  2026-11-27T10:00:00Z  ${tagged}
v4  2026-11-27T10:01:00Z  - ${tagged}
v5  2026-11-27T10:02:00Z  retry
`,
	});
	assert.equal(await createSpriteEnv({ run: text.run }).checkpoint("retry"), "v3");
});

test("the newest of several exact matches wins", async () => {
	const { run } = checkpointRunner({
		listing: (tagged) => `v9  2026-11-27T10:00:00Z  ${tagged}\nv2  2026-11-27T09:00:00Z  ${tagged}\n`,
	});
	assert.equal(await createSpriteEnv({ run }).checkpoint("mine"), "v9");
});

test("checkpoint refuses a comment with surrounding whitespace, a newline or nothing", async () => {
	const { run, calls } = checkpointRunner({ listing: () => "" });
	const env = createSpriteEnv({ run });
	for (const bad of [" retry", "retry ", " retry ", "\tretry", "a\nb", "a\r\nb", "", " ", 7, undefined]) {
		await assert.rejects(env.checkpoint(bad), SpriteEnvError, JSON.stringify(bad));
	}
	assert.equal(calls.length, 0, "nothing was run");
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

test("checkpoint fails clearly when the list does not show it, and quotes the create output cut to 500 characters", async () => {
	const { run } = checkpointRunner({ createOut: `Checkpoint saved ${"x".repeat(900)}`, listing: () => "v1  other\n" });
	await assert.rejects(createSpriteEnv({ run }).checkpoint("mine"), (error) => {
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
