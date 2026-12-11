import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main as binMain, unexpectedFailureLine } from "../bin/night-shift.js";
import { noDna, outputMode } from "../src/no-dna.js";
import { main as setupMain } from "../src/setup.js";

const KEY = "sk-test-not-a-key-0123456789abcdef";

function sink() {
	let text = "";
	return { write: (chunk) => void (text += chunk), text: () => text };
}

async function inTemp(fn) {
	const dir = mkdtempSync(join(tmpdir(), "night-shift-nodna-"));
	try {
		return await fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

// A clean machine: the credential folders and the config live in an empty temp folder.
const envIn = (dir, extra = {}) => ({
	NIGHT_SHIFT_CLAUDE_DIR: join(dir, ".claude"),
	NIGHT_SHIFT_CODEX_DIR: join(dir, ".codex"),
	NIGHT_SHIFT_CONFIG: join(dir, "cfg", "config.json"),
	...extra,
});

async function doctor(args, env) {
	const out = sink();
	const err = sink();
	const code = await binMain(["doctor", ...args], { env, stdout: out, stderr: err, deps: { doctor: { platform: "win32" } } });
	return { code, out: out.text(), err: err.text() };
}

test("noDna is true only for a set, non-empty value", () => {
	assert.equal(noDna({ NO_DNA: "1" }), true);
	assert.equal(noDna({ NO_DNA: "" }), false);
	assert.equal(noDna({}), false);
	assert.deepEqual(outputMode(["--json", "--no-json", "x"], {}), { json: false, rest: ["x"] });
});

test("doctor --json prints one object with ok true on a clean machine", async () => {
	await inTemp(async (dir) => {
		const r = await doctor(["--json"], envIn(dir));
		assert.equal(r.code, 0);
		assert.equal(r.err, "");
		assert.equal(r.out.trim().split("\n").length, 1);
		const body = JSON.parse(r.out);
		assert.equal(body.ok, true);
		assert.deepEqual(body.problems, []);
		assert.equal(typeof body.sandbox.skipped, "string");
	});
});

test("doctor --json lists a key-shaped variable and never prints its value", async () => {
	await inTemp(async (dir) => {
		const r = await doctor(["--json"], envIn(dir, { OPENAI_API_KEY: KEY }));
		assert.equal(r.code, 1);
		assert.equal(r.err, "");
		const body = JSON.parse(r.out);
		assert.equal(body.ok, false);
		assert.match(body.problems[0], /OPENAI_API_KEY/);
		assert.equal((r.out + r.err).includes(KEY), false);
	});
});

test("doctor lists the self-test checks in JSON, and a failed check fails the object", async () => {
	await inTemp(async (dir) => {
		mkdirSync(join(dir, "cfg"));
		writeFileSync(join(dir, "cfg", "config.json"), JSON.stringify({ repo: "acme/widgets", label: "night-shift", agentLogin: "o", ownerLogin: "o", coder: { kind: "edit-loop", model: "m", family: "alpha" }, reader: { model: "r", family: "beta" } }));
		writeFileSync(join(dir, "cfg", "webhook-secret"), "9f3c1b7ad25e46808fb1c7d3e5a2940b6d18c3f7a5e2b9046c1d8f3a7e5b2c90");
		const run = async (checks) => {
			const out = sink();
			const err = sink();
			const sandbox = {
				paths: { socketDir: join(dir, "sock"), proxySocket: join(dir, "sock", "p"), binDir: join(dir, "bin") },
				init: async () => {},
				selfTest: async () => ({ ok: checks.every((check) => check.ok), checks }),
			};
			const createProxy = () => ({ listen: async () => {}, close: async () => {} });
			const deps = { doctor: { platform: "linux", sandbox, gateway: { baseUrl: async () => "https://api.example.test/v1" }, createProxy } };
			const code = await binMain(["doctor", "--json"], { env: envIn(dir), stdout: out, stderr: err, deps });
			return { code, out: out.text(), err: err.text() };
		};
		const good = await run([{ name: "a", ok: true, detail: "held" }]);
		assert.equal(good.code, 0);
		assert.equal(good.err, "");
		assert.deepEqual(JSON.parse(good.out).sandbox, { ok: true, checks: [{ name: "a", ok: true, detail: "held" }] });
		const bad = await run([{ name: "a", ok: true, detail: "held" }, { name: "b", ok: false, detail: "it connected" }]);
		assert.equal(bad.code, 1);
		assert.equal(bad.err, "");
		const body = JSON.parse(bad.out);
		assert.equal(body.ok, false);
		assert.equal(body.sandbox.ok, false);
		assert.equal(body.sandbox.checks[1].detail, "it connected");
	});
});

test("NO_DNA turns doctor JSON on, --no-json turns it off, an empty NO_DNA is unset", async () => {
	await inTemp(async (dir) => {
		const on = await doctor([], envIn(dir, { NO_DNA: "1" }));
		assert.equal(JSON.parse(on.out).ok, true);
		const off = await doctor(["--no-json"], envIn(dir, { NO_DNA: "1" }));
		assert.match(off.out, /^night-shift doctor: ok\n/);
		const empty = await doctor([], envIn(dir, { NO_DNA: "" }));
		assert.match(empty.out, /^night-shift doctor: ok\n/);
	});
});

test("doctor text mode is unchanged without the flag", async () => {
	await inTemp(async (dir) => {
		const r = await doctor([], envIn(dir, { OPENAI_API_KEY: KEY }));
		assert.equal(r.code, 1);
		assert.match(r.err, /^night-shift doctor: environment variable OPENAI_API_KEY holds a key-shaped value/);
		assert.equal(r.err.includes(KEY), false);
	});
});

const SECRET = "ab".repeat(32);

async function setup(args, env, extra = {}) {
	const out = sink();
	const err = sink();
	const code = await binMain(["setup", ...args], {
		env,
		stdout: out,
		stderr: err,
		deps: { setup: { run: async () => ({ code: 0, stdout: "", stderr: "" }), sandboxSetup: null, randomBytes: (n) => Buffer.alloc(n, 0xab), ...extra } },
	});
	return { code, out: out.text(), err: err.text() };
}

test("setup --json prints one object and the secret value appears nowhere", async () => {
	await inTemp(async (dir) => {
		const r = await setup(["--repo", "acme/widgets", "--owner-login", "owner", "--url", "https://sprite.test", "--json"], envIn(dir));
		assert.equal(r.code, 0);
		assert.equal(r.err, "");
		assert.equal(r.out.trim().split("\n").length, 1);
		const body = JSON.parse(r.out);
		assert.equal(body.ok, true);
		assert.equal(body.newSecret, true);
		assert.equal(body.newService, true);
		assert.equal(body.webhookUrl, "https://sprite.test/webhook");
		assert.equal(body.configPath, join(dir, "cfg", "config.json"));
		assert.ok(Array.isArray(body.sandbox));
		assert.match(body.next.join("\n"), /config\[secret\]=@-/);
		assert.equal((r.out + r.err).includes(SECRET), false);
	});
});

test("setup under NO_DNA is JSON, and --no-json brings the text back", async () => {
	await inTemp(async (dir) => {
		const args = ["--repo", "acme/widgets", "--owner-login", "owner"];
		const on = await setup(args, envIn(dir, { NO_DNA: "1" }));
		assert.equal(JSON.parse(on.out).ok, true);
		const off = await setup([...args, "--no-json"], envIn(dir, { NO_DNA: "1" }));
		assert.match(off.out, /^night-shift: config written to /);
		const empty = await setup(args, envIn(dir, { NO_DNA: "" }));
		assert.match(empty.out, /^night-shift: config written to /);
	});
});

test("setup usage errors and failures are JSON on stderr under NO_DNA", async () => {
	await inTemp(async (dir) => {
		const env = envIn(dir, { NO_DNA: "1" });
		const usage = await setup(["--nope", "x"], env);
		assert.equal(usage.code, 2);
		assert.equal(usage.out, "");
		const body = JSON.parse(usage.err);
		assert.equal(body.ok, false);
		assert.match(body.error, /unexpected argument "--nope"/);
		const failed = await setup(["--repo", "bad", "--owner-login", "o"], env);
		assert.equal(failed.code, 1);
		assert.deepEqual(Object.keys(JSON.parse(failed.err)), ["ok", "error"]);
	});
});

test("setup --help is JSON under --json and plain text otherwise", async () => {
	const out = sink();
	assert.equal(await setupMain(["--help", "--json"], { stdout: out, stderr: sink(), env: {} }), 0);
	const body = JSON.parse(out.text());
	assert.equal(body.ok, true);
	assert.match(body.usage, /usage: night-shift setup/);
});

test("an unknown command is a JSON error in JSON mode and the old text otherwise", async () => {
	const err = sink();
	assert.equal(await binMain(["nonsense"], { env: { NO_DNA: "1" }, stdout: sink(), stderr: err }), 2);
	assert.deepEqual(JSON.parse(err.text()), { ok: false, error: "usage: night-shift <serve|doctor|setup>" });
	const plain = sink();
	assert.equal(await binMain(["nonsense"], { env: {}, stdout: sink(), stderr: plain }), 2);
	assert.equal(plain.text(), "usage: night-shift <serve|doctor|setup>\n");
});

test("an unexpected doctor or setup failure stays machine-readable under NO_DNA", () => {
	const error = new Error("disk vanished");
	const json = JSON.parse(unexpectedFailureLine(error, ["doctor"], { NO_DNA: "1" }));
	assert.equal(json.ok, false);
	assert.equal(json.error, "disk vanished");

	// An explicit --json asks for the machine contract without NO_DNA.
	assert.equal(JSON.parse(unexpectedFailureLine(error, ["setup", "--json"], {})).ok, false);

	// The human forms are unchanged: plain text, and --no-json wins over NO_DNA.
	assert.equal(unexpectedFailureLine(error, ["doctor"], {}), "night-shift: disk vanished\n");
	assert.equal(unexpectedFailureLine(error, ["doctor", "--no-json"], { NO_DNA: "1" }), "night-shift: disk vanished\n");

	// serve is a service, outside the one-shot contract: text even under NO_DNA.
	assert.equal(unexpectedFailureLine(error, ["serve"], { NO_DNA: "1" }), "night-shift: disk vanished\n");
});
