import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseConfig } from "../src/config.js";
import { parseSetupArgs, setup } from "../src/setup.js";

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
		const first = await setup(options, { env, run: ok, stdout: sink() });
		const secret = readFileSync(join(dir, "webhook-secret"), "utf8");
		const out = sink();
		const exists = async () => ({ code: 1, stdout: "", stderr: "service already exists" });
		const second = await setup(options, { env, run: exists, stdout: out });
		assert.equal(first.newSecret, true);
		assert.equal(second.newSecret, false);
		assert.equal(second.newService, false);
		assert.equal(readFileSync(join(dir, "webhook-secret"), "utf8"), secret);
		assert.match(out.text(), /https:\/\/<your-sprite-url>\/webhook/);
	});
});

test("another service failure is an error", async () => {
	await inTemp(async (dir) => {
		const boom = async () => ({ code: 2, stdout: "", stderr: "boom" });
		await assert.rejects(setup(options, { env: { NIGHT_SHIFT_CONFIG: join(dir, "c.json") }, run: boom, stdout: sink() }), /boom/);
	});
});

test("the secret is written with mode 600 and without overwriting", async () => {
	const writes = [];
	const fs = {
		mkdir: async () => {},
		chmod: async (path, mode) => writes.push(["chmod", path, mode]),
		writeFile: async (path, data, opts) => writes.push(["write", path, opts]),
	};
	await setup(options, { env: { NIGHT_SHIFT_CONFIG: join("cfg", "config.json") }, fs, run: ok, stdout: sink() });
	const secretWrite = writes.find(([kind, path]) => kind === "write" && path.endsWith("webhook-secret"));
	assert.deepEqual(secretWrite[2], { flag: "wx", mode: 0o600 });
	assert.ok(writes.some(([kind, path, mode]) => kind === "chmod" && path.endsWith("webhook-secret") && mode === 0o600));
});

test("setup writes the mail and model settings it is given, and checks its input", async () => {
	await inTemp(async (dir) => {
		const args = parseSetupArgs([
			"--repo", "acme/widgets", "--owner-login", "owner", "--owner-email", "owner-placeholder", "--mail-inbox", "inbox-placeholder",
			"--coder-model", "model-a", "--reader-model", "model-b",
		]);
		await setup(args, { env: { NIGHT_SHIFT_CONFIG: join(dir, "config.json") }, run: ok, stdout: sink() });
		const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
		assert.deepEqual(config.mail, { inboxId: "inbox-placeholder" });
		assert.deepEqual(config.coder, { kind: "claude-code", model: "model-a", family: "anthropic" });
		assert.deepEqual(config.reader, { model: "model-b", family: "openai" });
	});
	await assert.rejects(setup({ repo: "nope", ownerLogin: "o" }, { stdout: sink() }), /owner\/name/);
	await assert.rejects(setup({ repo: "a/b" }, { stdout: sink() }), /owner-login/);
	await assert.rejects(setup({ repo: "a/b", ownerLogin: "o", mailInbox: "i" }, { stdout: sink() }), /owner-email/);
	assert.throws(() => parseSetupArgs(["--nope", "x"]), /unexpected/);
	assert.throws(() => parseSetupArgs(["--repo"]), /unexpected/);
});
