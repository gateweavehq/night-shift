import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { test } from "node:test";
import { loadConfig, parseConfig } from "../src/config.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { main as binMain } from "../bin/night-shift.js";
import { READ_SECRET_JS, main, parseSetupArgs, secretPipe, setup } from "../src/setup.js";

function sink() {
	let text = "";
	return { write: (chunk) => void (text += chunk), text: () => text };
}

const options = { repo: "acme/widgets", ownerLogin: "owner" };
const ok = async () => ({ code: 0, stdout: "", stderr: "" });

async function inTemp(fn) {
	const dir = mkdtempSync(join(tmpdir(), "night-shift-setup-"));
	try {
		return await fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("setup makes a 32-byte hex secret, writes the config, creates the service and never prints the secret", async () => {
	await inTemp(async (dir) => {
		const out = sink();
		const calls = [];
		const run = async (file, args) => (calls.push([file, args]), { code: 0, stdout: "", stderr: "" });
		const result = await setup(
			{ ...options, url: "https://sprite.test/" },
			{
				env: { NIGHT_SHIFT_CONFIG: join(dir, "cfg", "config.json") },
				run,
				sandboxSetup: null,
				stdout: out,
				randomBytes: (n) => Buffer.alloc(n, 0xab),
				bin: "/app/bin/night-shift.js",
			},
		);
		const secret = readFileSync(join(dir, "cfg", "webhook-secret"), "utf8").trim();
		assert.equal(secret, "ab".repeat(32));
		if (process.platform !== "win32") assert.equal(statSync(join(dir, "cfg", "webhook-secret")).mode & 0o777, 0o600);
		assert.equal(out.text().includes(secret), false);

		const config = parseConfig(JSON.parse(readFileSync(join(dir, "cfg", "config.json"), "utf8")));
		assert.equal(config.repo, "acme/widgets");
		assert.equal(config.label, "night-shift");
		assert.equal(config.agentLogin, "owner");

		assert.deepEqual(calls, [
			["sprite-env", ["services", "create", "night-shift", "--cmd", "node", "--args", "/app/bin/night-shift.js,serve", "--http-port", "8080"]],
		]);
		assert.equal(result.webhookUrl, "https://sprite.test/webhook");
		assert.match(out.text(), /Webhook URL: https:\/\/sprite\.test\/webhook/);
		assert.match(out.text(), /config\[secret\]=@-/);
	});
});

test("a second setup keeps the secret and tolerates an existing service", async () => {
	await inTemp(async (dir) => {
		const env = { NIGHT_SHIFT_CONFIG: join(dir, "config.json") };
		const first = await setup(options, { env, run: ok, sandboxSetup: null, stdout: sink() });
		const secret = readFileSync(join(dir, "webhook-secret"), "utf8");
		const out = sink();
		const exists = async () => ({ code: 1, stdout: "", stderr: "service already exists" });
		const second = await setup(options, { env, run: exists, sandboxSetup: null, stdout: out });
		assert.equal(first.newSecret, true);
		assert.equal(second.newSecret, false);
		assert.equal(second.newService, false);
		assert.equal(readFileSync(join(dir, "webhook-secret"), "utf8"), secret);
		assert.match(out.text(), /https:\/\/<your-sprite-url>\/webhook/);
	});
});

test("a repeat setup keeps fields it was not given, including a pinned coder base and limits", async () => {
	await inTemp(async (dir) => {
		const env = { NIGHT_SHIFT_CONFIG: join(dir, "config.json") };
		const first = {
			...options,
			label: "after-hours",
			agentLogin: "release-bot",
			coderModel: "model-a",
			coderKind: "codex",
			coderFamily: "openai",
			readerModel: "model-b",
			readerFamily: "anthropic",
		};
		await setup(first, { env, run: ok, sandboxSetup: null, stdout: sink() });
		const file = join(dir, "config.json");
		const existing = JSON.parse(readFileSync(file, "utf8"));
		existing.coder.baseUrl = "https://models.example.com/v1";
		existing.reader.extra = "kept";
		existing.limits = { maxAttempts: 4, coderMinutes: 20 };
		existing.unflagged = { nested: true };
		writeFileSync(file, JSON.stringify(existing));

		await setup({ ...options, coderModel: "model-c" }, { env, run: ok, sandboxSetup: null, stdout: sink() });
		let config = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(config.coder.baseUrl, "https://models.example.com/v1");
		assert.equal(config.coder.model, "model-c");
		assert.equal(config.coder.kind, "codex");
		assert.equal(config.coder.family, "openai");
		assert.equal(config.label, "after-hours");
		assert.equal(config.agentLogin, "release-bot");
		assert.equal(config.reader.extra, "kept");
		assert.deepEqual(config.limits, { maxAttempts: 4, coderMinutes: 20 });
		assert.deepEqual(config.unflagged, { nested: true });

		await setup({ ...options, coderBaseUrl: "https://pinned.example.com/v1" }, { env, run: ok, sandboxSetup: null, stdout: sink() });
		config = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(config.coder.baseUrl, "https://pinned.example.com/v1");
		assert.equal(config.coder.kind, "codex");
		assert.equal(config.coder.family, "openai");
		const familyOnly = await setup({ ...options, readerFamily: "openai" }, { env, run: ok, sandboxSetup: null, stdout: sink() });
		assert.equal(familyOnly.config.reader.model, "model-b");
		assert.equal(familyOnly.config.reader.family, "openai");
		const changedOwner = await setup(
			{ ...options, ownerLogin: "new-owner" }, { env, run: ok, sandboxSetup: null, stdout: sink() },
		);
		assert.equal(changedOwner.config.ownerLogin, "new-owner");
		assert.equal(changedOwner.config.agentLogin, "release-bot");
	});
});

test("the default agent login follows a change of owner", async () => {
	await inTemp(async (dir) => {
		const file = join(dir, "config.json");
		const deps = { env: { NIGHT_SHIFT_CONFIG: file }, run: ok, sandboxSetup: null, stdout: sink() };
		writeFileSync(file, JSON.stringify({ ...options, agentLogin: "OWNER" }));
		const result = await setup({ ...options, ownerLogin: "new-owner" }, deps);
		assert.equal(result.config.agentLogin, "new-owner");
	});
});

test("changing coder kind clears the old endpoint unless a new pin is supplied", async () => {
	await inTemp(async (dir) => {
		const env = { NIGHT_SHIFT_CONFIG: join(dir, "config.json") };
		const deps = { env, run: ok, sandboxSetup: null, stdout: sink() };
		const first = await setup({ ...options, coderModel: "model-a", coderBaseUrl: "https://MODELS.example.com:443" }, deps);
		assert.equal(first.config.coder.baseUrl, "https://models.example.com/");
		const same = await setup({ ...options, coderKind: "claude-code" }, deps);
		assert.equal(same.config.coder.baseUrl, first.config.coder.baseUrl);
		const changed = await setup({ ...options, coderKind: "codex" }, deps);
		assert.equal(changed.config.coder.kind, "codex");
		assert.equal(changed.config.coder.baseUrl, undefined);
		const pinned = await setup({ ...options, coderKind: "claude-code", coderBaseUrl: "https://api.example.com/model" }, deps);
		assert.equal(pinned.config.coder.baseUrl, "https://api.example.com/model");
	});
});

test("the coder base URL flag writes an https pin and refuses another value", async () => {
	await inTemp(async (dir) => {
		const args = parseSetupArgs([
			"--repo", "acme/widgets",
			"--owner-login", "owner",
			"--coder-model", "model-a",
			"--coder-base-url", "https://models.example.com/v1",
		]);
		await setup(args, { env: { NIGHT_SHIFT_CONFIG: join(dir, "config.json") }, run: ok, sandboxSetup: null, stdout: sink() });
		assert.equal(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).coder.baseUrl, "https://models.example.com/v1");
	});
	await inTemp(async (dir) => {
		const env = { NIGHT_SHIFT_CONFIG: join(dir, "config.json") };
		for (const coderBaseUrl of [
			"http://models.example.com",
			"https:models.example.com",
			"https://demo@models.example.com",
			"https://:secret@models.example.com",
			"https://models.example.com/v1?",
			"https://models.example.com/v1#",
		]) {
			await assert.rejects(
				setup({ ...options, coderModel: "model-a", coderBaseUrl }, { env, run: ok, stdout: sink(), sandboxSetup: null }),
				/coder-base-url.*https/,
			);
		}
	});
});

test("an empty model or family flag is refused instead of written", async () => {
	await inTemp(async (dir) => {
		const env = { NIGHT_SHIFT_CONFIG: join(dir, "config.json") };
		await setup({ ...options, readerModel: "model-b" }, { env, run: ok, stdout: sink(), sandboxSetup: null });
		for (const extra of [{ readerModel: "" }, { readerFamily: "" }, { coderModel: "" }]) {
			await assert.rejects(setup({ ...options, ...extra }, { env, run: ok, stdout: sink(), sandboxSetup: null }), /must not be empty/);
		}
		assert.equal(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).reader.model, "model-b");
	});
});

test("an empty value is refused for every value flag", async () => {
	await inTemp(async (dir) => {
		const env = { NIGHT_SHIFT_CONFIG: join(dir, "config.json") };
		for (const [flag, key] of [
			["--repo", "repo"],
			["--label", "label"],
			["--owner-login", "ownerLogin"],
			["--agent-login", "agentLogin"],
			["--coder-kind", "coderKind"],
			["--coder-model", "coderModel"],
			["--coder-family", "coderFamily"],
			["--coder-base-url", "coderBaseUrl"],
			["--reader-model", "readerModel"],
			["--reader-family", "readerFamily"],
			["--url", "url"],
		]) {
			const message = `setup: ${flag} must not be empty`;
			assert.throws(() => parseSetupArgs(["--repo", "acme/widgets", "--owner-login", "owner", flag, ""]), (error) => error.message === message);
			await assert.rejects(
				setup({ ...options, [key]: "" }, { env, run: ok, stdout: sink(), sandboxSetup: null }),
				(error) => error.message === message,
			);
		}
	});
});

test("setup stops before overwriting a malformed or unreadable config", async () => {
	await inTemp(async (dir) => {
		const file = join(dir, "config.json");
		const env = { NIGHT_SHIFT_CONFIG: file };
		writeFileSync(file, "{ unfinished");
		const run = async () => assert.fail("setup started the service");
		await assert.rejects(
			setup(options, { env, run, stdout: sink(), sandboxSetup: null }),
			/could not read existing config/,
		);
		assert.equal(readFileSync(file, "utf8"), "{ unfinished");

		const fs = {
			readFile: async () => { throw Object.assign(new Error("no access"), { code: "EACCES" }); },
			writeFile: async () => assert.fail("setup wrote over an unreadable config"),
			mkdir: async () => assert.fail("setup started writing to disk"),
		};
		await assert.rejects(setup(options, { env, fs, run, stdout: sink(), sandboxSetup: null }), /could not read existing config/);
	});
});

test("another service failure is an error", async () => {
	await inTemp(async (dir) => {
		const boom = async () => ({ code: 2, stdout: "", stderr: "boom" });
		await assert.rejects(setup(options, { env: { NIGHT_SHIFT_CONFIG: join(dir, "c.json") }, run: boom, sandboxSetup: null, stdout: sink() }), /boom/);
	});
});

test("the secret is written with mode 600 and without overwriting", async () => {
	const writes = [];
	const fs = {
		mkdir: async () => {},
		chmod: async (path, mode) => writes.push(["chmod", path, mode]),
		writeFile: async (path, data, opts) => writes.push(["write", path, opts]),
	};
	await setup(options, { env: { NIGHT_SHIFT_CONFIG: join("cfg", "config.json") }, fs, run: ok, sandboxSetup: null, stdout: sink() });
	const secretWrite = writes.find(([kind, path]) => kind === "write" && path.endsWith("webhook-secret"));
	assert.deepEqual(secretWrite[2], { flag: "wx", mode: 0o600 });
	assert.ok(writes.some(([kind, path, mode]) => kind === "chmod" && path.endsWith("webhook-secret") && mode === 0o600));
});

test("setup writes the model settings it is given, and checks its input", async () => {
	await inTemp(async (dir) => {
		const args = parseSetupArgs(["--repo", "acme/widgets", "--owner-login", "owner", "--coder-model", "model-a", "--reader-model", "model-b"]);
		await setup(args, { env: { NIGHT_SHIFT_CONFIG: join(dir, "config.json") }, run: ok, sandboxSetup: null, stdout: sink() });
		const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
		assert.equal("mail" in config || "ownerEmail" in config, false);
		assert.deepEqual(config.coder, { kind: "claude-code", model: "model-a", family: "anthropic" });
		assert.deepEqual(config.reader, { model: "model-b", family: "openai" });
	});
	await assert.rejects(setup({ repo: "nope", ownerLogin: "o" }, { stdout: sink() }), /owner\/name/);
	await assert.rejects(setup({ repo: "a/b" }, { stdout: sink() }), /owner-login/);
	assert.throws(() => parseSetupArgs(["--nope", "x"]), /unexpected/);
	assert.throws(() => parseSetupArgs(["--owner-email", "x"]), /unexpected/);
	assert.throws(() => parseSetupArgs(["--repo"]), /unexpected/);
});

test("the secret on disk is exactly the 64 hex characters the signature check uses", async () => {
	await inTemp(async (dir) => {
		await setup(options, { env: { NIGHT_SHIFT_CONFIG: join(dir, "config.json") }, run: ok, sandboxSetup: null, stdout: sink(), randomBytes: (n) => Buffer.alloc(n, 0xcd) });
		assert.equal(readFileSync(join(dir, "webhook-secret"), "utf8"), "cd".repeat(32));
	});
});

test("the webhook command reads the secret on the Sprite by an absolute path and leaves active out", async () => {
	await inTemp(async (dir) => {
		const out = sink();
		const secretFile = join(dir, "state", "webhook-secret");
		const env = { NIGHT_SHIFT_CONFIG: join(dir, "config.json"), NIGHT_SHIFT_WEBHOOK_SECRET_FILE: secretFile };
		const fs = { mkdir: async () => {}, chmod: async () => {}, writeFile: async () => {} };
		await setup({ ...options, url: "https://sprite.test" }, { env, fs, run: ok, sandboxSetup: null, stdout: out });
		const text = out.text();
		// The Sprite's own shell opens an absolute path: nothing is expanded on the caller's machine.
		const commandLines = text.split(/\r?\n/).filter((line) => /sprite exec|gh api/.test(line));
		assert.equal(commandLines.some((line) => /(^|[\s"'])~\//.test(line)), false);
		assert.ok(text.includes(`${secretPipe(resolve(secretFile))} | gh api repos/acme/widgets/hooks`));
		assert.equal(text.includes("active="), false);
		assert.match(text, /-F "config\[secret\]=@-"/);
	});
});

test("a relative config path is resolved to an absolute one, for the files and for the printed command", async () => {
	await inTemp(async (dir) => {
		const before = process.cwd();
		process.chdir(dir);
		try {
			const out = sink();
			const result = await setup(options, { env: { NIGHT_SHIFT_CONFIG: join("rel", "config.json") }, run: ok, sandboxSetup: null, stdout: out });
			const secretPath = join(dir, "rel", "webhook-secret");
			assert.ok(isAbsolute(result.configPath) && isAbsolute(result.secretPath));
			assert.equal(readFileSync(result.secretPath, "utf8").length, 64);
			assert.equal(readFileSync(result.secretPath, "utf8"), readFileSync(secretPath, "utf8"));
			assert.ok(out.text().includes(secretPipe(result.secretPath)));
			assert.ok(out.text().includes(`config written to ${result.configPath}`));
		} finally {
			process.chdir(before);
		}
	});
});

test("the command pipes exactly the bytes the signature check uses", async () => {
	await inTemp(async (dir) => {
		const file = join(dir, "webhook-secret");
		const env = { NIGHT_SHIFT_CONFIG: join(dir, "config.json"), NIGHT_SHIFT_WEBHOOK_SECRET_FILE: file };
		await setup(options, { env, run: ok, sandboxSetup: null, stdout: sink() });
		// A file the owner edited by hand, with whitespace at both ends and a Windows line ending.
		const hex = "ab".repeat(32);
		for (const raw of [hex, `${hex}\n`, `  \t${hex}\r\n\r\n`, `\n${"cd".repeat(32)}  `]) {
			writeFileSync(file, raw);
			const { webhookSecret } = await loadConfig({ env });
			const piped = spawnSync(process.execPath, ["-e", READ_SECRET_JS, file], { encoding: "buffer" });
			assert.equal(piped.status, 0);
			assert.equal(piped.stdout.toString("utf8"), webhookSecret);
			assert.equal(piped.stdout.length, 64, "no newline");
		}
		// The printed command runs exactly that program, with the path as its argument.
		const printed = secretPipe(file);
		assert.ok(printed.includes(READ_SECRET_JS.replaceAll("'", String.raw`'\''`)) || printed.includes(READ_SECRET_JS));
		assert.equal(/tr -d/.test(printed), false);
	});
});

test("secretPipe quotes a path for both shells", () => {
	// The single quote ends the quoted text, is written as '\'' and starts it again. $ is escaped for the inner shell.
	const remote = String.raw`node -e '${READ_SECRET_JS}' "/a b/it's\$HOME"`.replaceAll("'", String.raw`'\''`);
	assert.equal(secretPipe("/a b/it's$HOME", "box"), `sprite exec -s box -- sh -c '${remote}'`);
});

test("the command line sets up, reports bad input and offers help", async () => {
	await inTemp(async (dir) => {
		const out = sink();
		const err = sink();
		const env = { NIGHT_SHIFT_CONFIG: join(dir, "config.json") };
		assert.equal(await main(["--repo", "acme/widgets", "--owner-login", "owner"], { env, run: ok, sandboxSetup: null, stdout: out, stderr: err }), 0);
		assert.match(out.text(), /Webhook URL/);
		assert.equal(await main(["--help"], { stdout: out, stderr: err }), 0);
		assert.equal(await main(["--nope", "x"], { stdout: out, stderr: err }), 2);
		assert.match(err.text(), /usage: night-shift setup/);
		assert.equal(await main(["--repo", "bad", "--owner-login", "o"], { env, stdout: out, stderr: err }), 1);
	});
});

test("node src/setup.js is an entry point that runs", () => {
	const script = fileURLToPath(new URL("../src/setup.js", import.meta.url));
	const help = spawnSync(process.execPath, [script, "--help"], { encoding: "utf8" });
	assert.equal(help.status, 0);
	assert.match(help.stdout, /--owner-login/);
	// Bad input stops before anything is written or run.
	const bad = spawnSync(process.execPath, [script, "--repo", "nope", "--owner-login", "o"], { encoding: "utf8" });
	assert.equal(bad.status, 1);
	assert.match(bad.stderr, /owner\/name/);
});

test("night-shift setup runs through the bin, and the bin usage lists serve, doctor and setup", async () => {
	const script = fileURLToPath(new URL("../bin/night-shift.js", import.meta.url));
	const help = spawnSync(process.execPath, [script, "setup", "--help"], { encoding: "utf8" });
	assert.equal(help.status, 0);
	assert.match(help.stdout, /usage: night-shift setup/);
	assert.match(help.stdout, /--owner-login/);
	// Bad input stops before anything is written or run.
	const bad = spawnSync(process.execPath, [script, "setup", "--repo", "nope", "--owner-login", "o"], { encoding: "utf8" });
	assert.equal(bad.status, 1);
	assert.match(bad.stderr, /owner\/name/);

	// In process, it writes the same config as node src/setup.js and never prints the secret.
	await inTemp(async (dir) => {
		const out = sink();
		const err = sink();
		const env = { NIGHT_SHIFT_CONFIG: join(dir, "config.json") };
		const code = await binMain(["setup", "--repo", "acme/widgets", "--owner-login", "owner"], { env, stdout: out, stderr: err, deps: { setup: { run: ok, sandboxSetup: null } } });
		assert.equal(code, 0);
		assert.match(out.text(), /Webhook URL/);
		const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
		assert.equal(config.repo, "acme/widgets");
		assert.equal(out.text().includes(readFileSync(join(dir, "webhook-secret"), "utf8").trim()), false);
	});

	const usage = sink();
	assert.equal(await binMain([], { stdout: sink(), stderr: usage }), 2);
	assert.match(usage.text(), /usage: night-shift <serve\|doctor\|setup>/);
});
