import assert from "node:assert/strict";
import { test } from "node:test";
import { createLog, createRedactor, hasKeyShape, redactKeyShapes } from "../src/log.js";

function capture(secrets) {
	const lines = [];
	return { lines, log: createLog({ secrets, write: (line) => lines.push(line), now: () => new Date(0) }) };
}

test("log redacts the given secrets, also inside fields, errors and JSON escapes", () => {
	const secret = 'pa"ss\\word-123';
	const { log, lines } = capture([secret]);
	log.info(`value is ${secret}`, { nested: { deep: [secret] }, error: new Error(`failed with ${secret}`) });
	assert.equal(lines.length, 1);
	assert.equal(lines[0].includes("word-123"), false);
	assert.ok(lines[0].includes("[redacted]"));
	assert.equal(JSON.parse(lines[0]).level, "info");
});

test("log redacts anything shaped like a key", () => {
	const { log, lines } = capture([]);
	const keys = ["sk-test-not-a-key-0123456789abcdef", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "gho_abcdefghijklmnopqrstuvwxyz0123456789", "github_pat_11ABC_defghijklmnopqrstuv", "xoxb-123-456-abc"];
	log.warn(`keys: ${keys.join(" ")}`, { header: `Bearer ${keys[0]}` });
	for (const key of keys) assert.equal(lines[0].includes(key), false, key);
});

test("log leaves ordinary text and the placeholder alone", () => {
	const { log, lines } = capture([""]);
	log.error("the risk-free desk-top is sprites-gateway", { issue: 5 });
	assert.ok(lines[0].includes("risk-free desk-top is sprites-gateway"));
	assert.equal(hasKeyShape("sprites-gateway"), false);
	assert.equal(hasKeyShape("sk-test-not-a-key-0123456789abcdef"), true);
});

test("log redacts a key that follows a newline or other escaped character", () => {
	const { log, lines } = capture([]);
	const key = "sk-test-not-a-key-0123456789abcdef";
	log.info(`first line\n${key}`, {
		tab: `a\t${key}`,
		quote: `"${key}"`,
		nested: { deep: [{ text: `x\r\n${key}` }] },
		error: new Error(`failed\n${key}`, { cause: new Error(`cause\n${key}`) }),
		[`name\n${key}`]: 1,
	});
	assert.equal(lines.length, 1);
	assert.equal(lines[0].includes("not-a-key"), false, lines[0]);
	assert.equal(JSON.parse(lines[0]).message, "first line\n[redacted]");
	assert.equal(JSON.parse(lines[0]).error.message, "failed\n[redacted]");
});

test("log redacts a secret that follows a newline, and a caller cannot overwrite the level", () => {
	const secret = "whsec-test-secret-value-1234";
	const { log, lines } = capture([secret]);
	log.warn(`a\n${secret}`, { level: "debug", error: new Error(`b\n${secret}`) });
	assert.equal(lines[0].includes("secret-value"), false);
	assert.equal(JSON.parse(lines[0]).level, "warn");
});

test("createRedactor removes the given secrets and key shapes", () => {
	const redact = createRedactor({ secrets: ["whsec-test-not-a-secret"] });
	assert.equal(redact("a whsec-test-not-a-secret b sk-test-not-a-key-1234567890 c"), "a [redacted] b [redacted] c");
	assert.equal(createRedactor()("plain text"), "plain text");
});

// ---- key shapes have the lengths of real keys ----

test("real-looking keys are redacted, and names such as sk-SK.json are left alone", () => {
	const hex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
	const keys = [
		`sk-or-v1-${hex}`,
		"sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-",
		"sk-0123456789abcdef0123456789",
		`ghp_${hex.slice(0, 36)}`,
		`gho_${hex.slice(0, 36)}`,
		`ghu_${hex.slice(0, 36)}`,
		`ghs_${hex.slice(0, 36)}`,
		`ghr_${hex.slice(0, 36)}`,
		`github_pat_${hex.slice(0, 22)}`,
	];
	for (const key of keys) {
		assert.equal(redactKeyShapes(`a ${key} b`), "a [redacted] b", key);
		assert.equal(hasKeyShape(key), true, key);
	}
	for (const name of ["sk-SK.json", "sk-Latn-SK.json", "locales/sk-SK.json", "ghp_short", "github_pat_short"]) {
		assert.equal(redactKeyShapes(`see ${name} here`), `see ${name} here`, name);
		assert.equal(hasKeyShape(name), false, name);
	}
});

test("the fake key the repository's tests use is still redacted", () => {
	assert.equal(redactKeyShapes("a sk-test-not-a-key b"), "a [redacted] b");
	assert.equal(redactKeyShapes("a sk-or-test-not-a-key b"), "a [redacted] b");
});
