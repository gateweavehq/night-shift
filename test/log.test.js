import assert from "node:assert/strict";
import { test } from "node:test";
import { createLog, hasKeyShape } from "../src/log.js";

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
	const keys = ["sk-test-not-a-key", "ghp_abcdefghijkl", "gho_abcdefghijkl", "github_pat_11ABC_def", "xoxb-123-456-abc"];
	log.warn(`keys: ${keys.join(" ")}`, { header: `Bearer ${keys[0]}` });
	for (const key of keys) assert.equal(lines[0].includes(key), false, key);
});

test("log leaves ordinary text and the placeholder alone", () => {
	const { log, lines } = capture([""]);
	log.error("the risk-free desk-top is sprites-gateway", { issue: 5 });
	assert.ok(lines[0].includes("risk-free desk-top is sprites-gateway"));
	assert.equal(hasKeyShape("sprites-gateway"), false);
	assert.equal(hasKeyShape("sk-test-not-a-key"), true);
});
