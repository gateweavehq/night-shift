import assert from "node:assert/strict";
import { test } from "node:test";
import { createGateway, modelBaseUrl, redactingGateway, SecretInContentError } from "../src/gateway.js";
import { createRedactor } from "../src/log.js";
import { createScriptedGateway } from "./fakes/scripted-gateway.js";
import { startFakeGateway } from "./fakes/fake-gateway.js";

test("gateway discovers connectors from the list URL and calls them", async () => {
	const fake = await startFakeGateway({ issues: [{ number: 5, labels: [{ name: "night-shift" }] }] });
	try {
		const gateway = createGateway({ listUrl: fake.listUrl });
		const res = await gateway.call("github", "GET", "/repos/acme/widgets/issues?state=open&labels=night-shift");
		assert.equal(res.status, 200);
		assert.equal(res.data[0].number, 5);
		assert.ok(res.headers["content-type"].includes("json"));
		assert.equal(fake.state.requests[0].path, "/v1/gateway/list");
	} finally {
		await fake.close();
	}
});

test("gateway sends a JSON body and never an Authorization header", async () => {
	const fake = await startFakeGateway();
	try {
		const gateway = createGateway({ listUrl: fake.listUrl });
		const res = await gateway.call("github", "POST", "/repos/acme/widgets/issues/7/comments", { body: "hi" }, {
			headers: { Authorization: "Bearer sk-test-not-a-key", "X-Extra": "1" },
		});
		assert.equal(res.status, 201);
		for (const request of fake.state.requests) {
			assert.equal(request.headers.authorization, undefined);
		}
		const post = fake.state.requests.at(-1);
		assert.equal(post.headers["x-extra"], "1");
		assert.equal(post.headers["content-type"], "application/json");
		assert.deepEqual(JSON.parse(post.body), { body: "hi" });
	} finally {
		await fake.close();
	}
});

test("gateway returns the parsed body and the status when a request fails", async () => {
	const fake = await startFakeGateway();
	try {
		const gateway = createGateway({ listUrl: fake.listUrl });
		const res = await gateway.call("github", "GET", "/repos/acme/widgets/nothing");
		assert.equal(res.status, 404);
		assert.deepEqual(res.data, { message: "not found" });
	} finally {
		await fake.close();
	}
});

test("gateway parses a JSON media type in any case, and returns the text of a plain-text response", async () => {
	const fake = await startFakeGateway();
	try {
		const gateway = createGateway({ listUrl: fake.listUrl });
		const json = await gateway.call("github", "GET", "/repos/acme/widgets/mixed-case-json");
		assert.deepEqual(json.data, { ok: true });
		const text = await gateway.call("github", "GET", "/repos/acme/widgets/plain-text");
		assert.equal(text.status, 200);
		assert.equal(text.data, "just text");
	} finally {
		await fake.close();
	}
});

test("gateway reads the base URL for a connector listed with a trailing slash", async () => {
	const fake = await startFakeGateway();
	try {
		const gateway = createGateway({ listUrl: fake.listUrl });
		// The fake has no openrouter routes, so a 404 from the right host proves discovery worked.
		const res = await gateway.call("openrouter", "GET", "/models");
		assert.equal(res.status, 404);
		assert.equal(fake.state.requests.at(-1).path, "/v1/gateway/openrouter/conn_fake2/models");
	} finally {
		await fake.close();
	}
});

test("gateway refuses an unknown provider and a path without a leading slash", async () => {
	const fake = await startFakeGateway();
	try {
		const gateway = createGateway({ listUrl: fake.listUrl });
		await assert.rejects(gateway.call("agentmail", "GET", "/inboxes"), /no gateway connector/);
		await assert.rejects(gateway.call("github", "GET", "repos/x"), /must start with/);
	} finally {
		await fake.close();
	}
});

test("baseUrl gives the connector's base from the list, without a trailing slash", async () => {
	const fake = await startFakeGateway();
	try {
		const gateway = createGateway({ listUrl: fake.listUrl });
		assert.equal(await gateway.baseUrl("openrouter"), `${fake.base}/v1/gateway/openrouter/conn_fake2`);
		await assert.rejects(() => gateway.baseUrl("nothing"), /no gateway connector/);
		assert.equal(fake.state.requests.filter((r) => r.path === "/v1/gateway/list").length, 2, "one look, and one more for a connector that is missing");
	} finally {
		await fake.close();
	}
});

test("the model base URL comes from the config, then the environment, then the gateway list", async () => {
	const asked = [];
	const gateway = { baseUrl: async (provider) => (asked.push(provider), "https://gw.example.test/openrouter/x") };
	assert.equal(await modelBaseUrl({ config: { coder: { baseUrl: "https://configured.test" } }, env: { NIGHT_SHIFT_MODEL_BASE_URL: "https://env.test" }, gateway }), "https://configured.test");
	assert.equal(await modelBaseUrl({ config: { coder: {} }, env: { NIGHT_SHIFT_MODEL_BASE_URL: "https://env.test" }, gateway }), "https://env.test");
	assert.deepEqual(asked, []);
	assert.equal(await modelBaseUrl({ config: { coder: { baseUrl: " " } }, env: {}, gateway }), "https://gw.example.test/openrouter/x");
	assert.deepEqual(asked, ["openrouter"]);
	await assert.rejects(() => modelBaseUrl({ config: {}, env: {}, gateway: {} }), /no model base URL/);
});

const SECRET = "9f3c1b7ad25e46808fb1c7d3e5a2940b6d18c3f7a5e2b9046c1d8f3a7e5b2c90";
const KEY = "sk-test-not-a-key";
const guarded = () => {
	const inner = createScriptedGateway(() => ({ status: 201, data: {} }));
	return { inner, gateway: redactingGateway(inner, createRedactor({ secrets: [SECRET] })) };
};
const b64 = (text) => Buffer.from(text).toString("base64");

test("every string of a GitHub write is redacted: comments, pull request titles and bodies, commit messages", async () => {
	const { inner, gateway } = guarded();
	await gateway.call("github", "POST", "/repos/o/r/issues/1/comments", { body: `x ${SECRET} y ${KEY}` });
	await gateway.call("github", "POST", "/repos/o/r/pulls", { title: `t ${SECRET}`, head: "b", base: "main", body: `b ${KEY}` });
	await gateway.call("github", "POST", "/repos/o/r/git/commits", { message: `m ${SECRET}`, tree: "t", parents: ["p"] });
	await gateway.call("github", "PATCH", "/repos/o/r/pulls/3", { title: KEY, nested: { list: [`a ${SECRET}`] } });
	await gateway.call("github", "PUT", "/repos/o/r/pulls/3/merge", { merge_method: "squash", sha: "abc", commit_message: SECRET });
	const sent = JSON.stringify(inner.calls.map((c) => c.body));
	assert.equal(sent.includes(SECRET), false);
	assert.equal(sent.includes(KEY), false);
	assert.equal(inner.calls.length, 5);
	assert.equal(inner.calls[0].body.body, "x [redacted] y [redacted]");
	assert.equal(inner.calls[4].body.merge_method, "squash");
});

test("reads, other providers and bodies without a secret pass through as they are", async () => {
	const { inner, gateway } = guarded();
	const body = { model: "m", messages: [{ role: "user", content: `${KEY} ${SECRET}` }] };
	await gateway.call("openrouter", "POST", "/v1/chat/completions", body);
	await gateway.call("github", "GET", "/repos/o/r/issues/1");
	assert.equal(inner.calls[0].body, body);
	assert.equal(inner.calls[1].body, undefined);
});

test("file content that holds the exact secret is refused, in base64 or plain, and never forwarded", async () => {
	const { inner, gateway } = guarded();
	const refused = [
		["POST", "/repos/o/r/git/blobs", { content: b64(`const a = "${SECRET}";
`), encoding: "base64" }],
		["POST", "/repos/o/r/git/blobs", { content: `const a = "${SECRET}";`, encoding: "utf-8" }],
		["POST", "/repos/o/r/git/blobs", { content: `const a = "${SECRET}";` }],
		["PUT", "/repos/o/r/contents/src/a.js", { message: "m", content: b64(SECRET) }],
		["POST", "/repos/o/r/git/trees", { tree: [{ path: "a.js", mode: "100644", type: "blob", content: SECRET }] }],
		["POST", "/repos/o/r/git/trees", { tree: [{ path: `${SECRET}.js`, mode: "100644", type: "blob", sha: "s" }] }],
		["POST", `/repos/o/r/git/refs`.replace("refs", `refs/${SECRET}`), { ref: "r", sha: "s" }],
	];
	for (const [method, path, body] of refused) {
		const error = await gateway.call("github", method, path, body).catch((e) => e);
		assert.ok(error instanceof SecretInContentError, `${method} ${path}`);
		assert.equal(error.code, "secret-in-content");
		assert.equal(error.message.includes(SECRET), false);
	}
	assert.equal(inner.calls.length, 0);
});

test("file content with a fake key, or with no secret, is forwarded byte for byte", async () => {
	const { inner, gateway } = guarded();
	const blob = { content: b64(`const fixture = "${KEY}";
`), encoding: "base64" };
	const tree = { base_tree: "t", tree: [{ path: `fixtures/${KEY}.txt`, mode: "100644", type: "blob", content: `fake ${KEY}` }, { path: "b", mode: "100644", type: "blob", sha: "s" }] };
	await gateway.call("github", "POST", "/repos/o/r/git/blobs", blob);
	await gateway.call("github", "POST", "/repos/o/r/git/trees", tree);
	assert.deepEqual(inner.calls[0].body, blob);
	assert.deepEqual(inner.calls[1].body, tree);
});

test("the filter keeps the gateway's other methods", async () => {
	const gateway = redactingGateway({ call: async () => ({ status: 200 }), baseUrl: async () => "https://x.test" }, createRedactor());
	assert.equal(await gateway.baseUrl("openrouter"), "https://x.test");
});
