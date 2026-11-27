import assert from "node:assert/strict";
import { test } from "node:test";
import { createRedactor } from "../src/log.js";
import { createModelClient, ModelError } from "../src/models.js";
import { chatReply, createScriptedGateway } from "./fakes/scripted-gateway.js";

const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false };
const input = { model: "test/model", messages: [{ role: "user", content: "hi" }], schema, schemaName: "answer" };
const noWait = { retryDelayMs: 0, sleep: async () => {} };

test("it sends chat/completions through the openrouter connector with temperature 0 and a JSON schema", async () => {
	const gateway = createScriptedGateway([chatReply({ ok: true })]);
	const client = createModelClient({ gateway, timeoutMs: 5000, ...noWait });
	const result = await client.chat(input);

	assert.deepEqual(result.json, { ok: true });
	const [call] = gateway.calls;
	assert.equal(call.provider, "openrouter");
	assert.equal(call.method, "POST");
	assert.equal(call.path, "/v1/chat/completions");
	assert.equal(call.options.timeoutMs, 5000);
	assert.equal(call.body.model, "test/model");
	assert.equal(call.body.temperature, 0);
	assert.deepEqual(call.body.response_format, { type: "json_schema", json_schema: { name: "answer", strict: true, schema } });
});

test("it retries once on 429 and on 5xx, then returns the second answer", async () => {
	for (const status of [429, 500, 503]) {
		const gateway = createScriptedGateway([{ status, data: { error: { message: "busy" } } }, chatReply({ ok: true })]);
		const result = await createModelClient({ gateway, ...noWait }).chat(input);
		assert.deepEqual(result.json, { ok: true });
		assert.equal(gateway.calls.length, 2, `status ${status} should be retried once`);
	}
});

test("it gives up after the one retry and reports the status", async () => {
	const gateway = createScriptedGateway([{ status: 503 }, { status: 502 }, chatReply({ ok: true })]);
	await assert.rejects(createModelClient({ gateway, ...noWait }).chat(input), (error) => {
		assert.ok(error instanceof ModelError);
		assert.equal(error.status, 502);
		return true;
	});
	assert.equal(gateway.calls.length, 2);
});

test("it does not retry a 4xx other than 429", async () => {
	const gateway = createScriptedGateway([{ status: 400, data: { error: { message: "bad request" } } }, chatReply({ ok: true })]);
	await assert.rejects(createModelClient({ gateway, ...noWait }).chat(input), /status 400.*bad request/);
	assert.equal(gateway.calls.length, 1);
});

test("it stops waiting when the gateway is too slow", async () => {
	const gateway = { call: () => new Promise(() => {}) };
	await assert.rejects(createModelClient({ gateway, timeoutMs: 30, ...noWait }).chat(input), /timed out after 30 ms/);
});

test("it rejects a reply that is not JSON or has no content", async () => {
	const notJson = createScriptedGateway([{ data: { choices: [{ message: { content: "sorry, no" } }] } }]);
	await assert.rejects(createModelClient({ gateway: notJson, ...noWait }).chat(input), /not valid JSON/);
	const empty = createScriptedGateway([{ data: { choices: [] } }]);
	await assert.rejects(createModelClient({ gateway: empty, ...noWait }).chat(input), /no message content/);
});

test("it needs a schema, a model and messages", async () => {
	const client = createModelClient({ gateway: createScriptedGateway([]), ...noWait });
	await assert.rejects(client.chat({ ...input, schema: undefined }), /JSON schema/);
	await assert.rejects(client.chat({ ...input, model: "" }), /model/);
	await assert.rejects(client.chat({ ...input, messages: [] }), /messages/);
});

// ---- redaction comes before the 200-character error cut ----

const SECRET = Array.from({ length: 64 }, (_, i) => "0123456789abcdef"[(i * i + 3 * i + (i >> 3)) % 16]).join("");
const secretPieces = (text) => Array.from({ length: SECRET.length - 7 }, (_, i) => SECRET.slice(i, i + 8)).filter((piece) => text.includes(piece));

for (const offset of [1, 32, 63]) {
	test(`an error message with the webhook secret across the 200-character cut (offset ${offset}) carries no piece of it`, async () => {
		const message = `${"z".repeat(200 - offset)}${SECRET}${"z".repeat(30)}`;
		const gateway = createScriptedGateway([{ status: 400, data: { error: { message } } }]);
		const client = createModelClient({ gateway, redact: createRedactor({ secrets: [SECRET] }), ...noWait });
		const error = await client.chat(input).catch((e) => e);
		assert.ok(error instanceof ModelError);
		assert.equal(error.status, 400);
		assert.deepEqual(secretPieces(error.message), []);
	});
}
