import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { createAskAndMerge, renderAsk } from "../src/ask.js";
import { readLedger } from "../src/ledger.js";
import { address } from "./fakes/fake-ask-gateway.js";
import { SECRET, SHA, world } from "./fakes/ask-world.js";

const quiet = { info() {}, warn() {}, error() {} };

const reader = {
	findings: [
		{ rank: 1, severity: "blocking", file: "src/slug.js", line: 4, claim: "An empty string returns undefined." },
		{ rank: 2, severity: "nit", claim: "Ask @someone-else to look. Key sk-test-not-a-key leaked." },
	],
	notChecked: "Runtime behaviour on a real Sprite.",
};
const run = { command: "npm test", passed: true, durationMs: 12_000, attempts: 2 };

test("with mail, one email goes out and a restart does not send another", async () => {
	const { gateway, build } = world();
	const first = await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA, run, reader });
	assert.deepEqual(first, { asked: true, channel: "mail" });
	const again = await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA, run, reader });
	assert.deepEqual(again, { asked: false, reason: "already asked" });
	assert.equal(gateway.state.sent.length, 1);

	const [mail] = gateway.state.sent;
	assert.equal(mail.to, address("owner"));
	assert.match(mail.subject, /asks once: merge PR #7 \(issue #5\)/);
	const code = createHmac("sha256", SECRET).update(`5|7|${SHA}`).digest("hex").slice(0, 4);
	assert.match(mail.text, new RegExp(`Reply YES ${code} to merge, or NO to close`));
	assert.match(mail.text, /Changed 3 files \(\+41 -6\)/);
	assert.match(mail.text, /Ran: `npm test`, green in 12 s \(attempt 2\)/);
	assert.match(mail.text, /2 findings \(1 blocking, 0 should-fix, 1 nit\)/);
	assert.match(mail.text, /This is not an approval/);
	assert.match(mail.text, /1\. blocking src\/slug\.js:4: An empty string returns undefined\./);
	assert.match(mail.text, /Not checked: Runtime behaviour/);
	assert.match(mail.text, /\/merge or \/close on the pull request/);
	// Text from the reader cannot mention another person or carry a key.
	assert.equal(mail.text.includes("@someone-else"), false);
	assert.equal(mail.text.includes("sk-test-not-a-key"), false);
	// The record is on the issue, and it is the only comment there.
	const entries = readLedger(gateway.commentsOn(5), { login: "owner" });
	assert.deepEqual(
		entries.map((e) => [e.step, e.pr, e.sha, e.channel, e.thread]),
		[["asked", 7, SHA, "mail", "thread-1"]],
	);
	assert.equal(gateway.commentsOn(7).length, 0);
});

test("without mail, one comment on the pull request mentions the owner", async () => {
	const { gateway, build } = world({ mail: false });
	assert.deepEqual(await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA, run, reader }), {
		asked: true,
		channel: "comment",
	});
	assert.equal((await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA, run, reader })).asked, false);
	assert.equal(gateway.state.sent.length, 0);
	const posted = gateway.commentsOn(7);
	assert.equal(posted.length, 1);
	assert.match(posted[0].body, /^@owner\n/);
	assert.match(posted[0].body, /This is not an approval/);
	assert.match(posted[0].body, /Comment \/merge on the pull request to merge it, or \/close to close it/);
	assert.equal(readLedger(gateway.commentsOn(5), { login: "owner" })[0].channel, "comment");
});

test("two calls at the same time send one ask", async () => {
	const { gateway, build } = world();
	const ask = build();
	const results = await Promise.all([
		ask.afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA }),
		ask.afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA }),
	]);
	assert.deepEqual(results.map((r) => r.asked).sort(), [false, true]);
	assert.equal(gateway.state.sent.length, 1);
});

test("a new head gets a new ask, and a failed send records nothing", async () => {
	const { gateway, build } = world();
	await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA });
	const next = "b".repeat(40);
	assert.equal((await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: next })).asked, true);
	assert.equal(gateway.state.sent.length, 2);

	const failing = world();
	const call = failing.gateway.call;
	failing.gateway.call = async (provider, ...rest) => (provider === "agentmail" ? { status: 503, data: "down" } : call(provider, ...rest));
	await assert.rejects(failing.build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA }), /status 503/);
	assert.equal(failing.gateway.commentsOn(5).length, 0);
});

test("nothing is asked once the issue is finished", async () => {
	const { gateway, build } = world();
	gateway.comment(5, "owner", `Gave up.\n\n<!-- night-shift:v1 {"step":"gave-up"} -->`);
	assert.deepEqual(await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA }), { asked: false, reason: "finished" });
	assert.equal(gateway.state.sent.length, 0);
});

test("the ask takes what ran and the review from the ledger when the caller gives none", async () => {
	const { gateway, build } = world();
	gateway.comment(5, "owner", `x\n\n<!-- night-shift:v1 {"step":"attempt-failed","attempt":1} -->`);
	gateway.comment(5, "owner", `x\n\n<!-- night-shift:v1 {"step":"green","attempt":2,"command":"npm test","passed":true} -->`);
	gateway.comment(5, "owner", `x\n\n<!-- night-shift:v1 ${JSON.stringify({ step: "review", findings: [], notChecked: "" })} -->`);
	await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA });
	const text = gateway.state.sent[0].text;
	assert.match(text, /Ran: `npm test`, green \(attempt 2; 1 earlier attempt failed and was rolled back\)/);
	assert.match(text, /listed no findings\. This is not an approval/);
});

test("renderAsk always says it is not an approval and how to answer", () => {
	for (const channel of ["mail", "comment"]) {
		const { body } = renderAsk({ channel, issue: 1, pullRequest: 2, url: "https://example.test/pull/2", code: "abcd" });
		assert.match(body, /This is not an approval/);
		assert.match(body, /merge/);
	}
});

test("the hook arguments are checked", async () => {
	const { build } = world();
	await assert.rejects(build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: "nope" }), /commit SHA/);
	assert.throws(() => build().afterPullRequest({ issue: 5 }), /pullRequest/);
	assert.throws(() => createAskAndMerge({ gateway: {}, config: { repo: "a/b", ownerLogin: "o" }, log: quiet }), /secret/);
});
