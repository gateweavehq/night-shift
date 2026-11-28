import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createRedactor } from "../src/log.js";
import { chooseTestCommand, defaultKillTree, NoTestCommandError, OUTPUT_TAIL_BYTES, runTests } from "../src/tests-runner.js";

async function withDir(files, fn) {
	const dir = await mkdtemp(path.join(tmpdir(), "ns-tests-runner-"));
	try {
		for (const [name, content] of Object.entries(files)) {
			await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
			await writeFile(path.join(dir, name), content);
		}
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const pkg = (scripts) => JSON.stringify({ name: "x", scripts });

test("the journal comes first, then .night-shift.json, then detection", async () => {
	await withDir({ "package.json": pkg({ test: "node t.js" }), ".night-shift.json": '{"test": "make check"}' }, async (dir) => {
		const journal = { testCommand: async () => "  pytest -x  " };
		assert.deepEqual(await chooseTestCommand({ dir, journal }), { command: "pytest -x", source: "journal" });
		assert.deepEqual(await chooseTestCommand({ dir, journal: { testCommand: () => null } }), { command: "make check", source: "config" });
		assert.deepEqual(await chooseTestCommand({ dir }), { command: "make check", source: "config" });
	});
	await withDir({ "package.json": pkg({ test: "node t.js" }) }, async (dir) => {
		assert.deepEqual(await chooseTestCommand({ dir }), { command: "npm test", source: "detected" });
	});
});

test("a declared test script selects npm test, whatever it says", async () => {
	const scripts = [
		'echo "Error: no test specified" && exit 1',
		'node check.js --reason "no test specified for the stub, this one is real"',
		"vitest run",
	];
	for (const script of scripts) {
		await withDir({ "package.json": pkg({ test: script }), "go.mod": "", "pytest.ini": "" }, async (dir) => {
			assert.deepEqual(await chooseTestCommand({ dir }), { command: "npm test", source: "detected" }, script);
		});
	}
	// A blank declaration is still a declaration: npm runs it, and its answer is the repository's own.
	for (const script of ["", "  "]) {
		await withDir({ "package.json": pkg({ test: script }), "go.mod": "" }, async (dir) => {
			assert.deepEqual(await chooseTestCommand({ dir }), { command: "npm test", source: "detected" }, JSON.stringify(script));
		});
	}
	// Detection goes on only for a package that declares no test script (or a non-string one).
	for (const scripts of [{ build: "tsc" }, undefined, { test: 5 }]) {
		await withDir({ "package.json": pkg(scripts), "go.mod": "" }, async (dir) => {
			assert.equal((await chooseTestCommand({ dir })).command, "go test ./...", JSON.stringify(scripts));
		});
	}
});

test("detection runs in the order npm, pytest, go, cargo", async () => {
	const cases = [
		[{ "package.json": pkg({ test: "x" }), "pytest.ini": "", "go.mod": "", "Cargo.toml": "" }, "npm test"],
		[{ "package.json": pkg({ build: "x" }), "pytest.ini": "", "go.mod": "", "Cargo.toml": "" }, "pytest"],
		[{ "package.json": pkg({ test: 'echo "Error: no test specified" && exit 1' }), "go.mod": "", "Cargo.toml": "" }, "npm test"],
		[{ "tests/test_a.py": "" }, "pytest"],
		[{ "go.mod": "", "Cargo.toml": "" }, "go test ./..."],
		[{ "Cargo.toml": "" }, "cargo test"],
		[{ "package.json": "{ not json", "Cargo.toml": "" }, "cargo test"],
	];
	for (const [files, expected] of cases) {
		await withDir(files, async (dir) => {
			assert.equal((await chooseTestCommand({ dir })).command, expected, JSON.stringify(Object.keys(files)));
		});
	}
});

test("with no command anywhere it throws, and a broken .night-shift.json is named", async () => {
	await withDir({ "README.md": "" }, async (dir) => {
		await assert.rejects(chooseTestCommand({ dir }), NoTestCommandError);
	});
	await withDir({ ".night-shift.json": "{oops" }, async (dir) => {
		await assert.rejects(chooseTestCommand({ dir }), /\.night-shift\.json is not valid JSON/);
	});
});

test("a passing run returns the exit code, the duration and the output", async () => {
	await withDir({}, async (dir) => {
		let clock = 1000;
		const result = await runTests({
			dir,
			command: `node -e "console.log('all green')"`,
			now: () => (clock += 250),
		});
		assert.equal(result.exitCode, 0);
		assert.equal(result.timedOut, false);
		assert.equal(result.durationMs, 250);
		assert.match(result.output, /all green/);
		assert.equal(result.source, "given");
	});
});

test("a failing run returns its exit code and both streams", async () => {
	await withDir({}, async (dir) => {
		const result = await runTests({
			dir,
			command: `node -e "console.log('out'); console.error('err'); process.exit(3)"`,
		});
		assert.equal(result.exitCode, 3);
		assert.match(result.output, /out/);
		assert.match(result.output, /err/);
	});
});

test("only the last 2 KB of a long output is kept", async () => {
	await withDir({}, async (dir) => {
		const result = await runTests({
			dir,
			command: `node -e "for (let i = 0; i < 3000; i++) console.log('line ' + i)"`,
		});
		assert.equal(result.exitCode, 0);
		assert.ok(Buffer.byteLength(result.output) <= OUTPUT_TAIL_BYTES);
		assert.match(result.output, /line 2999/);
		assert.doesNotMatch(result.output, /line 1\n/);
	});
});

test("the command is chosen from the journal and the directory when none is given", async () => {
	await withDir({ "package.json": pkg({ test: "node -e \"console.log('from npm')\"" }) }, async (dir) => {
		const result = await runTests({ dir, journal: { testCommand: () => `node -e "console.log('from journal')"` } });
		assert.equal(result.source, "journal");
		assert.match(result.output, /from journal/);
	});
});

test("a timeout kills the whole process tree", async () => {
	const childScript = `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync("grandchild.pid", String(grandchild.pid));
console.log("started");
setInterval(() => {}, 1000);
`;
	await withDir({ "child.cjs": childScript }, async (dir) => {
		const result = await runTests({ dir, command: "node child.cjs", timeoutMs: 1500 });
		assert.equal(result.timedOut, true);
		assert.equal(result.exitCode, null);
		assert.match(result.output, /timed out after 1500 ms/);
		assert.deepEqual(result.cleanup, { confirmed: true });

		const { readFile } = await import("node:fs/promises");
		const pid = Number(await readFile(path.join(dir, "grandchild.pid"), "utf8"));
		let alive = true;
		for (let i = 0; i < 40 && alive; i++) {
			try {
				process.kill(pid, 0);
				await new Promise((resolve) => setTimeout(resolve, 100));
			} catch {
				alive = false;
			}
		}
		assert.equal(alive, false, "the grandchild must not outlive the timeout");
	});
});

function stuckChild() {
	const fake = new EventEmitter();
	fake.pid = 1;
	fake.stdout = new EventEmitter();
	fake.stderr = new EventEmitter();
	return fake;
}

test("a timeout still returns when a stuck child never closes its pipes, and says the cleanup is unconfirmed", async () => {
	const fake = stuckChild();
	let killed = 0;
	const result = await runTests({
		dir: ".",
		command: "whatever",
		timeoutMs: 20,
		graceMs: 30,
		spawn: () => {
			setTimeout(() => fake.stdout.emit("data", Buffer.from("partial output")), 5);
			return fake;
		},
		killTree: () => {
			killed += 1;
		},
	});
	assert.equal(killed, 1);
	assert.equal(result.timedOut, true);
	assert.equal(result.exitCode, null);
	assert.equal(result.cleanup.confirmed, false);
	assert.match(result.cleanup.detail, /still open 30 ms after the kill/);
	assert.match(result.output, /partial output\ntimed out after 20 ms\ncould not confirm that the test processes ended/);
});

test("a timeout is confirmed once the kill is confirmed and the child closes", async () => {
	const fake = stuckChild();
	const result = await runTests({
		dir: ".",
		command: "whatever",
		timeoutMs: 20,
		spawn: () => fake,
		killTree: async () => {
			setTimeout(() => fake.emit("close", null, "SIGKILL"), 5);
			return { confirmed: true };
		},
	});
	assert.equal(result.timedOut, true);
	assert.deepEqual(result.cleanup, { confirmed: true });
	assert.doesNotMatch(result.output, /could not confirm/);
});

test("a kill that fails or throws is reported as a cleanup failure, even when the child closes", async () => {
	for (const [kill, expected] of [
		[async () => ({ confirmed: false, detail: "taskkill exited with code 1: Access denied" }), /code 1: Access denied/],
		[async () => {
			throw new Error("boom");
		}, /the kill failed: boom/],
	]) {
		const fake = stuckChild();
		const result = await runTests({
			dir: ".",
			command: "whatever",
			timeoutMs: 20,
			spawn: () => fake,
			killTree: (child) => {
				// The shell dies either way: the failure is about the rest of the tree.
				setTimeout(() => child.emit("close", null, "SIGKILL"), 2);
				return kill();
			},
		});
		assert.equal(result.timedOut, true);
		assert.equal(result.exitCode, null);
		assert.equal(result.cleanup.confirmed, false);
		assert.match(result.cleanup.detail, expected);
		assert.match(result.output, expected);
	}
});

test("a run that does not time out has no cleanup result", async () => {
	await withDir({}, async (dir) => {
		const result = await runTests({ dir, command: `node -e "process.exit(0)"` });
		assert.equal(result.cleanup, null);
	});
});

function fakeTaskkill({ code, stderr = "", stdout = "", error, never = false }) {
	const calls = [];
	const spawn = (file, args) => {
		calls.push([file, ...args]);
		if (error) throw error;
		const killer = new EventEmitter();
		killer.stdout = new EventEmitter();
		killer.stderr = new EventEmitter();
		killer.kill = () => {
			killer.killed = true;
		};
		if (!never) {
			setTimeout(() => {
				if (stdout) killer.stdout.emit("data", Buffer.from(stdout));
				if (stderr) killer.stderr.emit("data", Buffer.from(stderr));
				killer.emit("close", code);
			}, 1);
		}
		return killer;
	};
	return { spawn, calls };
}

function fakeShell() {
	return { pid: 4242, killed: 0, kill() { this.killed += 1; } };
}

test("on Windows the kill is confirmed only by a taskkill that exits 0", async () => {
	const ok = fakeTaskkill({ code: 0, stdout: "SUCCESS" });
	const shell = fakeShell();
	assert.deepEqual(await defaultKillTree(shell, { platform: "win32", spawn: ok.spawn }), { confirmed: true });
	assert.deepEqual(ok.calls, [["taskkill", "/pid", "4242", "/T", "/F"]]);
	assert.equal(shell.killed, 0);
});

test("on Windows a failed taskkill exit is reported, and the shell is still stopped", async () => {
	const denied = fakeTaskkill({ code: 1, stderr: "ERROR: The process \"4242\" could not be terminated.\nReason: Access denied.\n" });
	const shell = fakeShell();
	const result = await defaultKillTree(shell, { platform: "win32", spawn: denied.spawn });
	assert.equal(result.confirmed, false);
	assert.match(result.detail, /taskkill exited with code 1: ERROR: The process "4242" could not be terminated\. Reason: Access denied\./);
	assert.equal(shell.killed, 1);

	// 128 is "no such process": the root is gone, so children it left behind cannot be found.
	const missing = await defaultKillTree(fakeShell(), { platform: "win32", spawn: fakeTaskkill({ code: 128 }).spawn });
	assert.equal(missing.confirmed, false);
	assert.match(missing.detail, /code 128/);
});

test("on Windows a taskkill that cannot start or never finishes is reported", async () => {
	const noStart = await defaultKillTree(fakeShell(), { platform: "win32", spawn: fakeTaskkill({ error: new Error("ENOENT") }).spawn });
	assert.equal(noStart.confirmed, false);
	assert.match(noStart.detail, /taskkill could not start: ENOENT/);

	const hung = fakeTaskkill({ never: true });
	const result = await defaultKillTree(fakeShell(), { platform: "win32", spawn: hung.spawn, taskkillTimeoutMs: 20 });
	assert.equal(result.confirmed, false);
	assert.match(result.detail, /did not finish within 20 ms/);
});

test("without a process id there is nothing to stop and that is said", async () => {
	const result = await defaultKillTree({ kill() {} }, { platform: "win32" });
	assert.equal(result.confirmed, false);
	assert.match(result.detail, /never started/);
});

test("a command that cannot start is reported, not thrown", async () => {
	const fake = new EventEmitter();
	fake.stdout = new EventEmitter();
	fake.stderr = new EventEmitter();
	const promise = runTests({ dir: ".", command: "nope", spawn: () => fake });
	fake.emit("error", new Error("spawn failed"));
	const result = await promise;
	assert.equal(result.exitCode, null);
	assert.match(result.output, /spawn failed/);
});

// A child that is created ("spawn") and then ends the way the test says.
function startedChild(end) {
	const fake = new EventEmitter();
	fake.pid = 1;
	fake.stdout = new EventEmitter();
	fake.stderr = new EventEmitter();
	setImmediate(() => {
		fake.emit("spawn");
		end(fake);
	});
	return fake;
}

test("a child that was created and then died on a signal has started, though it has no exit code", async () => {
	const result = await runTests({ dir: ".", command: "x", spawn: () => startedChild((child) => child.emit("close", null, "SIGKILL")) });
	assert.equal(result.started, true);
	assert.equal(result.exitCode, null);
	assert.equal(result.signal, "SIGKILL");
	assert.equal(result.timedOut, false);
});

test("an error after a successful spawn belongs to the running tests", async () => {
	const result = await runTests({ dir: ".", command: "x", spawn: () => startedChild((child) => child.emit("error", new Error("pipe broke"))) });
	assert.equal(result.started, true);
	assert.match(result.output, /running tests errored: pipe broke/);
	assert.doesNotMatch(result.output, /could not start/);
});

test("a child that was created and then timed out has started", async () => {
	const result = await runTests({
		dir: ".",
		command: "x",
		timeoutMs: 20,
		spawn: () => startedChild(() => {}),
		killTree: (child) => {
			setImmediate(() => child.emit("close", null, "SIGKILL"));
			return { confirmed: true };
		},
	});
	assert.equal(result.timedOut, true);
	assert.equal(result.started, true);
});

test("a command that ran to an exit code has started, and one that could not be created has not", async () => {
	await withDir({}, async (dir) => {
		const result = await runTests({ dir, command: `node -e "process.exit(4)"` });
		assert.equal(result.exitCode, 4);
		assert.equal(result.started, true);
	});
	const failed = await runTests({ dir: ".", command: "x", spawn: () => { throw new Error("no process for you"); } });
	assert.equal(failed.started, false);
	const noSpawn = new EventEmitter();
	noSpawn.stdout = new EventEmitter();
	noSpawn.stderr = new EventEmitter();
	const pending = runTests({ dir: ".", command: "x", spawn: () => noSpawn });
	noSpawn.emit("error", new Error("spawn failed"));
	assert.equal((await pending).started, false);
});

test("the output is redacted before it is cut to its last 2 KB", async () => {
	const key = "sk-test-not-a-key-Q7Zk9Xw2Lp4Rt8Vb";
	const text = `${"a".repeat(4)} ${key} ${"z".repeat(OUTPUT_TAIL_BYTES - 20)}`;
	const redact = (value) => value.replaceAll(key, "[redacted]");
	const run = (options) => runTests({ dir: ".", command: "x", ...options, spawn: () => startedChild((child) => {
		child.stdout.emit("data", Buffer.from(text));
		child.emit("close", 1, null);
	}) });
	// Without it, the cut lands in the key and leaves its end.
	assert.match((await run({})).output, /Q7Zk9Xw2Lp4Rt8Vb|Zk9Xw2Lp4Rt8Vb|Xw2Lp4Rt8Vb/);
	const clean = await run({ redact });
	assert.doesNotMatch(clean.output, /Xw2Lp4Rt8Vb/);
	assert.match(clean.output, /\[redacted\]/);
});

// ---- the capture, the trim and the final cut all come after redaction ----

// 64 hex characters that do not repeat in any run of eight, built here so no real secret is written down.
const HEX_SECRET = Array.from({ length: 64 }, (_, i) => "0123456789abcdef"[(i * i + 3 * i + (i >> 3)) % 16]).join("");
const secretPieces = (text) => Array.from({ length: HEX_SECRET.length - 7 }, (_, i) => HEX_SECRET.slice(i, i + 8)).filter((piece) => String(text).includes(piece));

// A child that prints the chunks in order, then exits with 1.
const printing = (chunks, spawnOptions = {}) => () =>
	startedChild((child) => {
		for (const chunk of chunks) child.stdout.emit("data", Buffer.from(chunk));
		child.emit("close", 1, null);
	}, spawnOptions);

// `trimAt` is the buffer length that makes the tail trim; the secret starts `offset` characters before the trim's cut.
for (const [name, trimAt, keep] of [["the old 4 KB trim", 2 * OUTPUT_TAIL_BYTES, OUTPUT_TAIL_BYTES], ["the new trim", 2 * (OUTPUT_TAIL_BYTES + 256), OUTPUT_TAIL_BYTES + 256]]) {
	for (const offset of [1, 32, 63]) {
		test(`a secret cut at offset ${offset} by ${name} leaves no piece in the output`, async () => {
			const redact = createRedactor({ secrets: [HEX_SECRET] });
			// First chunk is exactly at the trim size, the second pushes it over. The cut then falls
			// `offset` characters into the secret.
			const total = trimAt + 1;
			const cutAt = total - keep;
			const secretAt = cutAt - offset;
			const stream = "z".repeat(secretAt) + HEX_SECRET + "z".repeat(total - secretAt - HEX_SECRET.length);
			assert.equal(stream.length, total);
			const result = await runTests({ dir: ".", command: "x", redact, spawn: printing([stream.slice(0, trimAt), stream.slice(trimAt)]) });
			assert.deepEqual(secretPieces(result.output), []);
		});
	}
}

test("an appended diagnostic is redacted before the final cut", async () => {
	const key = "sk-test-not-a-key-Q7Zk9Xw2Lp4Rt8Vb";
	const redact = createRedactor({ secrets: [HEX_SECRET] });
	const result = await runTests({
		dir: ".",
		command: "x",
		timeoutMs: 20,
		redact,
		spawn: () => startedChild(() => {}),
		killTree: () => ({ confirmed: false, detail: `${key} ${"d".repeat(2058 - key.length - 1)}` }),
		graceMs: 1,
	});
	assert.equal(result.timedOut, true);
	// The cut would have landed inside the key, leaving its end.
	assert.doesNotMatch(result.output, /Zk9Xw2Lp|Xw2Lp4Rt8Vb|Lp4Rt8Vb/);
});

// ---- raw text first, then flatten; one decoder per stream; the taskkill capture keeps its head ----

// A taskkill that prints the chunks and exits with 1. Chunks may be Buffers.
function printingTaskkill(stdoutChunks, stderrChunks = []) {
	return () => {
		const killer = new EventEmitter();
		killer.stdout = new EventEmitter();
		killer.stderr = new EventEmitter();
		setImmediate(() => {
			for (const chunk of stdoutChunks) killer.stdout.emit("data", chunk);
			for (const chunk of stderrChunks) killer.stderr.emit("data", chunk);
			killer.emit("close", 1, null);
		});
		return killer;
	};
}

for (const offset of [1, 32, 63]) {
	test(`the taskkill capture, stopped inside the secret at offset ${offset}, leaves no piece of it`, async () => {
		const redact = createRedactor({ secrets: [HEX_SECRET] });
		// Blanks collapse to one, so the end of the capture comes into the 200 characters that are shown.
		const first = " ".repeat(2000 + 256 - offset) + HEX_SECRET.slice(0, offset);
		const second = HEX_SECRET.slice(offset) + " more";
		const result = await defaultKillTree({ pid: 7, kill() {} }, { platform: "win32", spawn: printingTaskkill([first, second]), redact });
		assert.equal(result.confirmed, false);
		assert.deepEqual(secretPieces(result.detail), []);
	});
}

test("the taskkill capture decodes a character split across two chunks", async () => {
	const bytes = Buffer.from("ERROR: 日本語 failed", "utf8");
	const result = await defaultKillTree({ pid: 7, kill() {} }, { platform: "win32", spawn: printingTaskkill([bytes.subarray(0, 9), bytes.subarray(9)]) });
	assert.match(result.detail, /ERROR: 日本語 failed/);
});

test("test output decodes a character split across two chunks", async () => {
	const bytes = Buffer.from("fail: 日本語 ok", "utf8");
	const result = await runTests({ dir: ".", command: "x", spawn: printing([bytes.subarray(0, 9), bytes.subarray(9)]) });
	assert.match(result.output, /fail: 日本語 ok/);
});
// Live captures keep one stream, in the order the chunks arrive: a secret printed in pieces stays in one piece.

// A taskkill that prints [stream, chunk] pairs in order and exits with 1.
function orderedTaskkill(pairs) {
	return () => {
		const killer = new EventEmitter();
		killer.stdout = new EventEmitter();
		killer.stderr = new EventEmitter();
		setImmediate(() => {
			for (const [stream, chunk] of pairs) killer[stream].emit("data", chunk);
			killer.emit("close", 1, null);
		});
		return killer;
	};
}

test("a taskkill capture cut after a secret that a stderr chunk interrupted keeps no fragment of it", async () => {
	const redact = createRedactor({ secrets: [HEX_SECRET] });
	const pairs = [
		["stdout", " ".repeat(2000)],
		["stdout", HEX_SECRET.slice(0, 32)],
		["stderr", " ".repeat(300)],
		["stdout", HEX_SECRET.slice(32)],
	];
	const result = await defaultKillTree({ pid: 7, kill() {} }, { platform: "win32", spawn: orderedTaskkill(pairs), redact });
	assert.deepEqual(secretPieces(result.detail), []);
});

test("a secret printed half on stdout and half on stderr is one piece in arrival order, and is redacted", async () => {
	const redact = createRedactor({ secrets: [HEX_SECRET] });
	const spawn = () =>
		startedChild((child) => {
			child.stdout.emit("data", Buffer.from(`${"f".repeat(2050)}${HEX_SECRET.slice(0, 32)}`));
			child.stderr.emit("data", Buffer.from(HEX_SECRET.slice(32)));
			child.emit("close", 1, null);
		});
	const result = await runTests({ dir: ".", command: "x", spawn, redact });
	assert.deepEqual(secretPieces(result.output), []);
	assert.match(result.output, /\[redacted\]$/);
});

test("the tail of the output ends with the last thing printed, whichever stream it came on", async () => {
	const spawn = () =>
		startedChild((child) => {
			child.stderr.emit("data", Buffer.from("e".repeat(2048)));
			child.stdout.emit("data", Buffer.from("final failure"));
			child.emit("close", 1, null);
		});
	const result = await runTests({ dir: ".", command: "x", spawn });
	assert.ok(result.output.endsWith("final failure"));
});
