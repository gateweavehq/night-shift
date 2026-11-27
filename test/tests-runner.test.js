import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { chooseTestCommand, NoTestCommandError, OUTPUT_TAIL_BYTES, runTests } from "../src/tests-runner.js";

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

test("detection runs in the order npm, pytest, go, cargo", async () => {
	const cases = [
		[{ "package.json": pkg({ test: "x" }), "pytest.ini": "", "go.mod": "", "Cargo.toml": "" }, "npm test"],
		[{ "package.json": pkg({ build: "x" }), "pytest.ini": "", "go.mod": "", "Cargo.toml": "" }, "pytest"],
		[{ "package.json": pkg({ test: 'echo "Error: no test specified" && exit 1' }), "go.mod": "", "Cargo.toml": "" }, "go test ./..."],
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

test("a timeout still returns when a stuck child never closes its pipes", async () => {
	const fake = new EventEmitter();
	fake.pid = 1;
	fake.stdout = new EventEmitter();
	fake.stderr = new EventEmitter();
	let killed = 0;
	const promise = runTests({
		dir: ".",
		command: "whatever",
		timeoutMs: 20,
		spawn: () => {
			setTimeout(() => fake.stdout.emit("data", Buffer.from("partial output")), 5);
			return fake;
		},
		killTree: () => {
			killed += 1;
		},
	});
	const result = await promise;
	assert.equal(killed, 1);
	assert.equal(result.timedOut, true);
	assert.equal(result.exitCode, null);
	assert.match(result.output, /partial output\ntimed out/);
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
