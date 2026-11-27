import assert from "node:assert/strict";
import { test } from "node:test";
import { addressOf, createAgentMail } from "../src/mail/agentmail.js";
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
					{ message_id: "m2", from: "Owner <x>", text: "YES abcd\n> the ask", extracted_text: "YES abcd", labels: ["received"] },
				],
			},
		},
	]);
	const mail = createAgentMail({ gateway, inboxId: "i", ownerEmail: "o" });
	assert.deepEqual(await mail.readThread("t 1"), [{ id: "m2", from: "Owner <x>", text: "YES abcd" }]);
	assert.equal(gateway.calls[0].path, "/v0/inboxes/i/threads/t%201?limit=100");
});

test("the adapter needs an inbox and an owner address", () => {
	assert.throws(() => createAgentMail({ gateway: {}, inboxId: "", ownerEmail: "o" }), /inbox/);
	assert.throws(() => createAgentMail({ gateway: {}, inboxId: "i", ownerEmail: " " }), /owner/);
});
