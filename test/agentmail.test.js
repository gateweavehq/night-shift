import assert from "node:assert/strict";
import { test } from "node:test";
import { addressOf, createAgentMail, isAuthenticated } from "../src/mail/agentmail.js";
import { address } from "./fakes/fake-ask-gateway.js";

function fakeGateway(answers) {
	const calls = [];
	return {
		calls,
		async call(provider, method, path, body) {
			calls.push({ provider, method, path, body });
			return answers.shift();
		},
	};
}

test("addressOf reads a bare address and a display-name address", () => {
	assert.equal(addressOf(address("Owner")), address("owner"));
	assert.equal(addressOf(`Some One <${address("Owner")}>`), address("owner"));
	assert.equal(addressOf(""), "");
});

test("addressOf names a sender only when there is exactly one mailbox", () => {
	assert.equal(addressOf(`A <${address("a")}>, B <${address("b")}>`), "");
	assert.equal(addressOf(`${address("a")}; ${address("b")}`), "");
	// A display name that looks like an address must not stand in for the real one.
	assert.equal(addressOf(`"${address("a")}" <${address("b")}>`), "");
	assert.equal(addressOf("no address here"), "");
});

test("isAuthenticated needs no unauthenticated label and at least one passing verdict", () => {
	assert.equal(isAuthenticated({ labels: ["received"], authentication_results: { dmarc: "pass" } }), true);
	assert.equal(isAuthenticated({ authentication_results: { spf: "fail", dkim: "pass" } }), true);
	assert.equal(isAuthenticated({ labels: ["received", "Unauthenticated"], authentication_results: { dmarc: "pass" } }), false);
	assert.equal(isAuthenticated({ labels: ["received"], authentication_results: { spf: "none", dkim: "fail", dmarc: "none" } }), false);
	assert.equal(isAuthenticated({ labels: ["received"] }), false);
	assert.equal(isAuthenticated({ labels: ["received"], authentication_results: null }), false);
});

test("send posts to the inbox through the agentmail connector and returns the thread", async () => {
	const gateway = fakeGateway([{ status: 200, data: { message_id: "m1", thread_id: "t1" } }]);
	const mail = createAgentMail({ gateway, inboxId: address("inbox"), ownerEmail: address("owner") });
	assert.deepEqual(await mail.send({ subject: "S", text: "T" }), { threadId: "t1", messageId: "m1" });
	assert.deepEqual(gateway.calls[0], {
		provider: "agentmail",
		method: "POST",
		path: `/v0/inboxes/${encodeURIComponent(address("inbox"))}/messages/send`,
		body: { to: address("owner"), subject: "S", text: "T" },
	});
});

test("send passes an idempotency key as a header and checks it", async () => {
	const seen = [];
	const gateway = { async call(...args) { seen.push(args); return { status: 200, data: { message_id: "m", thread_id: "t" } }; } };
	const mail = createAgentMail({ gateway, inboxId: "i", ownerEmail: "o" });
	await mail.send({ subject: "S", text: "T", idempotencyKey: "night-shift-ask-a.b-pr7" });
	assert.deepEqual(seen[0][4], { headers: { "Idempotency-Key": "night-shift-ask-a.b-pr7" } });
	await mail.send({ subject: "S", text: "T" });
	assert.equal(seen[1][4], undefined);
	await assert.rejects(mail.send({ subject: "S", text: "T", idempotencyKey: "bad key" }), /idempotency key/);
	assert.equal(seen.length, 2);
});

test("send fails on an error status or a missing thread id", async () => {
	const mail = (answers) => createAgentMail({ gateway: fakeGateway(answers), inboxId: "i", ownerEmail: "o" });
	await assert.rejects(mail([{ status: 401, data: {} }]).send({ subject: "S", text: "T" }), /status 401/);
	await assert.rejects(mail([{ status: 200, data: {} }]).send({ subject: "S", text: "T" }), /thread id/);
});

test("readThread returns received messages, preferring the extracted reply", async () => {
	const gateway = fakeGateway([
		{
			status: 200,
			data: {
				messages: [
					{ message_id: "m1", from: "us", text: "the ask", labels: ["sent"] },
					{
						message_id: "m2",
						from: "Owner <x>",
						text: "YES abcd\n> the ask",
						extracted_text: "YES abcd",
						labels: ["received"],
						authentication_results: { dmarc: "pass" },
					},
					{ message_id: "m3", from: "Owner <x>", text: "YES abcd", labels: ["received", "unauthenticated"] },
				],
			},
		},
	]);
	const mail = createAgentMail({ gateway, inboxId: "i", ownerEmail: "o" });
	assert.deepEqual(await mail.readThread("t 1"), [
		{ id: "m2", from: "Owner <x>", text: "YES abcd", authenticated: true },
		{ id: "m3", from: "Owner <x>", text: "YES abcd", authenticated: false },
	]);
	assert.equal(gateway.calls[0].path, "/v0/inboxes/i/threads/t%201?limit=100");
});

test("readThread follows the token to older pages and returns the thread oldest first", async () => {
	const gateway = fakeGateway([
		{ status: 200, data: { messages: [{ message_id: "c", from: "x", text: "3" }, { message_id: "d", from: "x", text: "4" }], next_page_token: "older 1" } },
		{ status: 200, data: { messages: [{ message_id: "a", from: "x", text: "1" }, { message_id: "b", from: "x", text: "2" }] } },
	]);
	const mail = createAgentMail({ gateway, inboxId: "i", ownerEmail: "o" });
	assert.deepEqual((await mail.readThread("t")).map((m) => m.id), ["a", "b", "c", "d"]);
	assert.deepEqual(gateway.calls.map((c) => c.path), ["/v0/inboxes/i/threads/t?limit=100", "/v0/inboxes/i/threads/t?limit=100&page_token=older%201"]);
});

test("the adapter needs an inbox and an owner address", () => {
	assert.throws(() => createAgentMail({ gateway: {}, inboxId: "", ownerEmail: "o" }), /inbox/);
	assert.throws(() => createAgentMail({ gateway: {}, inboxId: "i", ownerEmail: " " }), /owner/);
});
