import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { createAskAndMerge, renderAsk } from "../src/ask.js";
import { readLedger } from "../src/ledger.js";
import { address, createFakeAskGateway } from "./fakes/fake-ask-gateway.js";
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

test("a head that changed is not asked about again, unless the caller says so", async () => {
	const { gateway, build } = world();
	await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA });
	const next = "b".repeat(40);
	// The ordinary hook runs again after a push: still one ask for this pull request.
	assert.deepEqual(await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: next }), { asked: false, reason: "already asked" });
	assert.equal(gateway.state.sent.length, 1);
	// A deliberate re-ask for the new head is a separate ask, and it is sent once.
	assert.equal((await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: next, reask: true })).asked, true);
	assert.equal((await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: next, reask: true })).asked, false);
	assert.equal(gateway.state.sent.length, 2);
	assert.notEqual(gateway.state.sent[0].key, gateway.state.sent[1].key);
});

test("a failed send records nothing", async () => {
	const failing = world();
	const call = failing.gateway.call;
	failing.gateway.call = async (provider, ...rest) => (provider === "agentmail" ? { status: 503, data: "down" } : call(provider, ...rest));
	await assert.rejects(failing.build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA }), /status 503/);
	assert.equal(failing.gateway.commentsOn(5).length, 0);
});

test("an email that went out before its record was written is not sent again after a restart", async () => {
	const { gateway, build } = world();
	gateway.state.failIssueComments = 1;
	await assert.rejects(build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA }), /status 422/);
	assert.equal(gateway.state.sent.length, 1);
	assert.equal(readLedger(gateway.commentsOn(5), { login: "owner" }).length, 0);
	// A restart: the same send key gets the first answer, so the owner has one email and the record is made.
	assert.equal((await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA })).asked, true);
	assert.equal(gateway.state.sent.length, 1);
	assert.equal(readLedger(gateway.commentsOn(5), { login: "owner" })[0].thread, "thread-1");
	assert.equal((await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA })).asked, false);
});

test("an email whose answer was lost is not sent twice either", async () => {
	const { gateway, build } = world();
	gateway.state.lostReplies = 1;
	await assert.rejects(build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA }), /status 503/);
	await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA });
	assert.equal(gateway.state.sent.length, 1);
});

test("a pull request comment that went out before its record was written is not posted again", async () => {
	const { gateway, build } = world({ mail: false });
	gateway.state.failIssueComments = 1;
	await assert.rejects(build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA }), /status 422/);
	assert.equal(gateway.commentsOn(7).length, 1);
	assert.equal((await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA })).asked, true);
	assert.equal(gateway.commentsOn(7).length, 1);
	assert.equal(readLedger(gateway.commentsOn(5), { login: "owner" }).length, 1);
	assert.equal((await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA })).asked, false);
});

test("a comment that looks like an ask but is from another login does not stand in for the ask", async () => {
	const { gateway, build } = world({ mail: false });
	gateway.comment(7, "someone-else", `fake\n\n<!-- night-shift:ask {"pr":7,"sha":"${SHA}"} -->`);
	assert.equal((await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA })).asked, true);
	assert.equal(gateway.commentsOn(7).length, 2);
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

test("the four-dependency call works without mail and without a secret argument", async () => {
	const gateway = createFakeAskGateway({ agentLogin: "owner" });
	gateway.addIssue(5);
	gateway.addPull(7, { sha: SHA });
	const config = { repo: "acme/widgets", label: "night-shift", agentLogin: "owner", ownerLogin: "owner" };
	const ask = createAskAndMerge({ gateway, config, log: quiet, mail: null });
	assert.deepEqual(await ask.afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA }), { asked: true, channel: "comment" });
	assert.deepEqual(await ask.pollMail(), { checked: 0, answers: [] });
});

test("with mail, the signing secret comes from the argument or else from the Sprite's secret file", async () => {
	const code = createHmac("sha256", SECRET).update(`5|7|${SHA}`).digest("hex").slice(0, 4);
	const { gateway, build } = world();
	let reads = 0;
	const readSecret = async () => (reads++, `${SECRET}
`);
	await build({ webhookSecret: undefined, readSecret }).afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA });
	assert.equal(reads, 1);
	assert.match(gateway.state.sent[0].text, new RegExp(`Reply YES ${code} to merge`));
	// An empty file is an error that names the cause, and nothing is sent.
	const w = world();
	const broken = w.build({ webhookSecret: undefined, readSecret: async () => "  " });
	await assert.rejects(broken.afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA }), /webhook secret.*empty/);
	assert.equal(w.gateway.state.sent.length, 0);
});

test("the hook arguments are checked", async () => {
	const { build } = world();
	await assert.rejects(build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: "nope" }), /commit SHA/);
	assert.throws(() => build().afterPullRequest({ issue: 5 }), /pullRequest/);
	assert.throws(() => createAskAndMerge({ gateway: {}, config: { repo: "a/b" }, log: quiet }), /ownerLogin/);
	assert.throws(() => createAskAndMerge({ gateway: {}, config: { repo: "a/b", ownerLogin: "o" }, log: quiet, mail: {} }), /ownerEmail/);
});
