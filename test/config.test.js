import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { configPaths, isValidWebhookSecret, loadConfig, parseConfig, WEBHOOK_SECRET_PROBLEM } from "../src/config.js";

const valid = { repo: "acme/widgets", label: "night-shift", agentLogin: "night-shift-bot" };

test("parseConfig fills in the limits and keeps other fields", () => {
	const config = parseConfig({ ...valid, ownerLogin: "owner", limits: { maxAttempts: 3 } });
	assert.deepEqual(config.limits, { maxAttempts: 3, coderMinutes: 15, testMinutes: 10 });
	assert.equal(config.ownerLogin, "owner");
});

test("parseConfig rejects a missing or malformed field", () => {
	assert.throws(() => parseConfig(null), /JSON object/);
	assert.throws(() => parseConfig({ ...valid, repo: "nope" }), /owner\/name/);
	assert.throws(() => parseConfig({ ...valid, label: "" }), /label/);
	assert.throws(() => parseConfig({ repo: valid.repo, label: "x" }), /agentLogin/);
});

test("loadConfig reads the config and the secret from the overridable paths", async () => {
	const files = new Map([
		[join("cfg", "config.json"), JSON.stringify(valid)],
		[join("cfg", "webhook-secret"), "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6\n"],
	]);
	const readFile = async (path) => {
		if (!files.has(path)) throw new Error(`missing ${path}`);
		return files.get(path);
	};
	const env = { NIGHT_SHIFT_CONFIG: join("cfg", "config.json") };
	const loaded = await loadConfig({ env, readFile });
	assert.equal(loaded.webhookSecret, "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6");
	assert.equal(loaded.config.repo, "acme/widgets");

	files.set(join("cfg", "webhook-secret"), "  \n");
	await assert.rejects(loadConfig({ env, readFile }), /empty/);
});

test("configPaths defaults to ~/.night-shift", () => {
	const paths = configPaths({ env: {}, homedir: () => "home" });
	assert.equal(paths.configPath, join("home", ".night-shift", "config.json"));
	assert.equal(paths.secretPath, join("home", ".night-shift", "webhook-secret"));
});

test("configPaths keeps the handled delivery ids beside the config, and the path can be overridden", () => {
	assert.equal(configPaths({ env: {}, homedir: () => "home" }).deliveriesPath, join("home", ".night-shift", "deliveries.jsonl"));
	assert.equal(configPaths({ env: { NIGHT_SHIFT_DELIVERIES_FILE: "x.jsonl" } }).deliveriesPath, "x.jsonl");
});

// ---- the webhook secret must be a value the redactor can always find ----

const HEX64 = "0123456789abcdef".repeat(4);
const badSecrets = { "one with spaces": "abc def ghi jkl mno pqr stu vwx yz0123456789", "one with a multibyte character": `${"a".repeat(40)}\u00e9`, "one of 400 characters": "a".repeat(400), "one of 20 characters": "a".repeat(20) };

test("a webhook secret of 64 hex characters is accepted", async () => {
	assert.equal(isValidWebhookSecret(HEX64), true);
	const readFile = async (path) => (path.endsWith("config.json") ? JSON.stringify(valid) : `${HEX64}\n`);
	assert.equal((await loadConfig({ env: { NIGHT_SHIFT_CONFIG: join("cfg", "config.json") }, readFile })).webhookSecret, HEX64);
});

for (const [name, secret] of Object.entries(badSecrets)) {
	test(`loadConfig refuses ${name}, and the message does not hold it`, async () => {
		assert.equal(isValidWebhookSecret(secret), false);
		const readFile = async (path) => (path.endsWith("config.json") ? JSON.stringify(valid) : `${secret}\n`);
		const error = await loadConfig({ env: { NIGHT_SHIFT_CONFIG: join("cfg", "config.json") }, readFile }).catch((e) => e);
		assert.equal(error.message, WEBHOOK_SECRET_PROBLEM);
		assert.equal(error.message.includes(secret), false);
	});
}
