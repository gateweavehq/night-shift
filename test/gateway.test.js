import assert from "node:assert/strict";
import { test } from "node:test";
import { createGateway } from "../src/gateway.js";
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
