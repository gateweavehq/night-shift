import assert from "node:assert/strict";
import { test } from "node:test";
import { createAskAndMerge, renderAsk } from "../src/ask.js";
import { readLedger } from "../src/ledger.js";
import { createReader } from "../src/reader.js";
import { createModelClient } from "../src/models.js";
import { chatReply, createScriptedGateway } from "./fakes/scripted-gateway.js";
import { SHA, commentEvent, world } from "./fakes/ask-world.js";
import { HOSTILE, assertInert, assertNoMarker, withoutOwnMarker } from "./fakes/github-text.js";

const reader = {
	findings: [
		{ rank: 1, severity: "blocking", file: "src/slug.js", line: 4, claim: "An empty string returns undefined." },
		{ rank: 2, severity: "nit", claim: "Ask @someone-else to look. Key sk-test-not-a-key leaked." },
	],
	notChecked: "Runtime behaviour on a real Sprite.",
};
const run = { command: "npm test", passed: true, durationMs: 12_000, attempts: 2 };

test("one comment on the pull request mentions the owner, and a restart does not post another", async () => {
	const { gateway, build } = world();
	assert.deepEqual(await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA, run, reader }), { asked: true });
	assert.deepEqual(await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA, run, reader }), {
		asked: false,
		reason: "already asked",
	});
	const posted = gateway.commentsOn(7);
	assert.equal(posted.length, 1);
	const body = posted[0].body;
	assert.match(body, /^@owner\n/);
	assert.match(body, /asks once: merge PR #7 \(issue #5\)/);
	assert.match(body, /Changed 3 files \(\+41 -6\)/);
	assert.match(body, /Ran: `npm test`, green in 12 s \(attempt 2\)/);
	assert.match(body, /2 findings \(1 blocking, 0 should-fix, 1 nit\)/);
	assert.match(body, /This is not an approval/);
	assert.match(body, /1\. blocking src\/slug\.js:4: An empty string returns undefined\./);
	assert.match(body, /Not checked: Runtime behaviour/);
	assert.match(body, /Comment \/merge on the pull request to merge it, or \/close to close it/);
	// Nothing about email or a code: the comment is the only channel.
	assert.equal(/mail|YES|code/i.test(body), false);
	// Text from the reader cannot mention another person or carry a key.
	assert.equal(body.includes("@someone-else"), false);
	assert.equal(body.includes("sk-test-not-a-key"), false);
	// The hidden last line names the head that was asked about.
	assert.equal(body.trimEnd().split("\n").at(-1), `<!-- night-shift:ask {"pr":7,"sha":"${SHA}"} -->`);
	// The record is on the issue, and it is the only comment there.
	const entries = readLedger(gateway.commentsOn(5), { login: "owner" });
	assert.deepEqual(entries.map((e) => [e.step, e.pr, e.sha]), [["asked", 7, SHA]]);
});

test("two calls at the same time post one ask", async () => {
	const { gateway, build } = world();
	const ask = build();
	const results = await Promise.all([
		ask.afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA }),
		ask.afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA }),
	]);
	assert.deepEqual(results.map((r) => r.asked).sort(), [false, true]);
	assert.equal(gateway.commentsOn(7).length, 1);
});

test("a head that changed is not asked about again, unless the caller says so", async () => {
	const { gateway, build } = world();
	await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA });
	const next = "b".repeat(40);
	// The ordinary hook runs again after a push: still one ask for this pull request.
	assert.deepEqual(await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: next }), { asked: false, reason: "already asked" });
	assert.equal(gateway.commentsOn(7).length, 1);
	// A deliberate re-ask for the new head is a separate ask, and it is posted once.
	assert.equal((await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: next, reask: true })).asked, true);
	assert.equal((await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: next, reask: true })).asked, false);
	assert.equal(gateway.commentsOn(7).length, 2);
	const entries = readLedger(gateway.commentsOn(5), { login: "owner" });
	assert.deepEqual(entries.map((e) => e.sha), [SHA, next]);
});

test("a failed post records nothing", async () => {
	const { gateway, build } = world();
	const call = gateway.call;
	gateway.call = async (provider, method, path, ...rest) =>
		method === "POST" && path.endsWith("/issues/7/comments") ? { status: 422, data: "no" } : call(provider, method, path, ...rest);
	await assert.rejects(build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA }), /status 422/);
	assert.equal(gateway.commentsOn(5).length, 0);
});

test("an ask that went out before its record was written is not posted again after a restart", async () => {
	const { gateway, build } = world();
	gateway.state.failIssueComments = 1;
	await assert.rejects(build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA }), /status 422/);
	assert.equal(gateway.commentsOn(7).length, 1);
	assert.equal(readLedger(gateway.commentsOn(5), { login: "owner" }).length, 0);
	assert.equal((await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA })).asked, true);
	assert.equal(gateway.commentsOn(7).length, 1);
	assert.equal(readLedger(gateway.commentsOn(5), { login: "owner" }).length, 1);
	assert.equal((await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA })).asked, false);
});

test("recovery records the head that was asked about, and a later /merge asks again instead of merging", async () => {
	const { gateway, build } = world();
	const moved = "c".repeat(40);
	gateway.state.failIssueComments = 1;
	await assert.rejects(build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA }), /status 422/);
	// A push lands between the delivery and the ledger write, and the retry is called with the new head.
	gateway.moveHead(7, moved);
	assert.equal((await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: moved })).asked, true);
	assert.equal(gateway.commentsOn(7).length, 1);
	const [entry] = readLedger(gateway.commentsOn(5), { login: "owner" });
	assert.equal(entry.sha, SHA, "the ledger holds the delivered head, not the current one");

	const answer = await build().onIssueComment({
		action: "created",
		issue: { number: 7, pull_request: {} },
		comment: { id: commentEvent("/merge").comment.id, body: "/merge", user: { login: "owner" } },
		sender: { login: "owner" },
		repository: { full_name: "acme/widgets" },
	});
	assert.equal(answer.result, "head-moved");
	assert.deepEqual(gateway.state.merges, []);
	const notes = gateway.commentsOn(7).filter((c) => /A new ask is needed/.test(c.body));
	assert.equal(notes.length, 1);
	assert.match(notes[0].body, /moved from aaaaaaa to ccccccc/);
	assert.deepEqual(readLedger(gateway.commentsOn(5), { login: "owner" }).map((e) => e.step), ["asked"]);
});


test("an ask marker is found across every line terminator", async () => {
	for (const terminator of ["\r\n", "\n", "\r", "\u2028", "\u2029"]) {
		const { gateway, build } = world();
		const marker = `<!-- night-shift:ask {"pr":7,"sha":"${SHA}"} -->`;
		gateway.comment(7, "owner", `already asked${terminator}${marker}${terminator}   `);
		assert.equal((await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA })).asked, true, JSON.stringify(terminator));
		assert.equal(gateway.commentsOn(7).length, 1, JSON.stringify(terminator));
	}
});

test("a comment that looks like an ask but is from another login does not stand in for the ask", async () => {
	const { gateway, build } = world();
	gateway.comment(7, "someone-else", `fake\n\n<!-- night-shift:ask {"pr":7,"sha":"${SHA}"} -->`);
	assert.equal((await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA })).asked, true);
	assert.equal(gateway.commentsOn(7).length, 2);
});

test("an owner's code example ending in an indented ask marker does not stand in for the ask", async () => {
	const { gateway, build } = world();
	gateway.comment(7, "owner", `How the hidden line looks:\n\n    <!-- night-shift:ask {"pr":7,"sha":"${SHA}"} -->`);
	assert.equal((await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA })).asked, true);
	assert.equal(gateway.commentsOn(7).length, 2, "the real ask was posted");
});

test("an owner command whose last line quotes an ask marker does not stand in for the ask", async () => {
	const { gateway, build } = world();
	gateway.comment(7, "owner", `/close\n<!-- night-shift:ask {"pr":7,"sha":"${SHA}"} -->`);
	assert.equal((await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA })).asked, true);
	assert.equal(gateway.commentsOn(7).length, 2, "the real ask was posted");
	assert.deepEqual(gateway.state.closed, [], "a command older than the ask is not carried out");
});

test("nothing is asked once the issue is finished", async () => {
	const { gateway, build } = world();
	gateway.comment(5, "owner", `Gave up.\n\n<!-- night-shift:v1 {"step":"gave-up"} -->`);
	assert.deepEqual(await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA }), { asked: false, reason: "finished" });
	assert.equal(gateway.commentsOn(7).length, 0);
});

test("the ask takes what ran and the review from the ledger when the caller gives none", async () => {
	const { gateway, build } = world();
	gateway.comment(5, "owner", `x\n\n<!-- night-shift:v1 {"step":"attempt-failed","attempt":1} -->`);
	gateway.comment(5, "owner", `x\n\n<!-- night-shift:v1 {"step":"green","attempt":2,"command":"npm test","passed":true} -->`);
	gateway.comment(5, "owner", `x\n\n<!-- night-shift:v1 ${JSON.stringify({ step: "review", findings: [], notChecked: "" })} -->`);
	await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA });
	const text = gateway.commentsOn(7)[0].body;
	assert.match(text, /Ran: `npm test`, green \(attempt 2; 1 earlier attempt failed and was rolled back\)/);
	assert.match(text, /listed no findings\. This is not an approval/);
});

const ledgerStep = (gateway, entry) => gateway.comment(5, "owner", `x\n\n<!-- night-shift:v1 ${JSON.stringify(entry)} -->`);

test("a review of an earlier, rolled-back attempt is never shown for the pull request of a later one", async () => {
	const { gateway, build } = world();
	const old = { step: "review", attempt: 1, round: 1, findings: [{ rank: 1, severity: "blocking", claim: "Old attempt finding." }], notChecked: "old note" };
	ledgerStep(gateway, old);
	ledgerStep(gateway, { step: "attempt-failed", attempt: 1 });
	ledgerStep(gateway, { step: "green", attempt: 2, command: "npm test", passed: true });
	ledgerStep(gateway, { step: "pull-request", attempt: 2, number: 7 });
	await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA });
	const body = gateway.commentsOn(7)[0].body;
	assert.equal(body.includes("Old attempt finding"), false, body);
	assert.equal(body.includes("old note"), false, body);
	assert.match(body, /No second read of this version succeeded or is recorded, so no second model reviewed it\. This is not an approval\./);
});

test("a review of the attempt that opened the pull request is shown, whatever came before it", async () => {
	const { gateway, build } = world();
	ledgerStep(gateway, { step: "review", attempt: 1, round: 1, findings: [{ rank: 1, severity: "blocking", claim: "Old attempt finding." }], notChecked: "" });
	ledgerStep(gateway, { step: "attempt-failed", attempt: 1 });
	ledgerStep(gateway, { step: "review", attempt: 2, round: 1, findings: [{ rank: 1, severity: "nit", claim: "Current finding." }], notChecked: "" });
	ledgerStep(gateway, { step: "pull-request", attempt: 2, number: 7 });
	await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA });
	const body = gateway.commentsOn(7)[0].body;
	assert.match(body, /1\. nit: Current finding\./);
	assert.equal(body.includes("Old attempt finding"), false, body);
});

test("a failed read with no first read, or no read at all, is said plainly and is not a list of findings", async () => {
	for (const entries of [[{ step: "review", attempt: 1, round: 2, readFailed: true }], []]) {
		const { gateway, build } = world();
		for (const entry of entries) ledgerStep(gateway, entry);
		await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA });
		const body = gateway.commentsOn(7)[0].body;
		assert.match(body, /No second read of this version succeeded or is recorded, so no second model reviewed it\. This is not an approval\./);
		assert.equal(body.includes("findings are in the pull request description"), false, body);
	}
});

// The note line of an ask, without the word joiners that keep "@@" from being read as a mention.
const noteOf = (body) => /^Not checked: (.*)$/m.exec(body.replaceAll("\u2060", ""))[1];

test("file names in a cut-diff note are code spans that backticks in the name cannot close", () => {
	const paths = ["src/a`b.js", "src/a`b``c.js", "`lead.js", "trail`", "src/plain.js"];
	const { body } = renderAsk({
		issue: 5, pullRequest: 7, url: "u", run,
		reader: {
			findings: [],
			notChecked: "stored text",
			omission: { partial: { path: "``both``" }, files: paths.map((path) => ({ path })), total: paths.length, modelNote: "" },
		},
	});
	// Each span is one backtick longer than the longest run in the name. A name that starts or ends with a backtick
	// is padded with a space, so a reader of the comment gets the name back exactly as it was written.
	assert.equal(
		noteOf(body),
		"not shown: the remainder of ``` ``both`` ```; all of ``src/a`b.js``, ```src/a`b``c.js```, `` `lead.js ``, `` trail` ``, `src/plain.js`",
	);
});

test("a review stored before the omission was data is never read back into file names", async () => {
	// The ledger of an older run holds only the text that was rendered then. Its names contain "; all of " and backticks.
	const names = "`src/head; all of `it`.js` after @@ -1 +1 @@; all of ``src/a`b.js``, `src/[link](x).js`";
	const notes = [`not shown: the remainder of ${names}, and 4 more files`, `not shown: the remainder of ${names}, \`${"x".repeat(300)}.js\`, and 4 more files`];
	for (const notChecked of notes) {
		const { gateway, build } = world();
		const entry = { step: "review", attempt: 1, findings: [], notChecked };
		gateway.comment(5, "owner", `x\n\n<!-- night-shift:v1 ${JSON.stringify(entry)} -->`);
		await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA, run });
		const body = gateway.commentsOn(7)[0].body;
		assert.equal(noteOf(body), "not shown: part of the diff was not reviewed");
		assert.equal(body.includes("src/"), false, body);
		assert.equal(body.includes("more files"), false, body);
	}
});

test("a long hidden-file list from a real cut diff keeps every name whole and its full count in the posted ask", async () => {
	const names = [
		"src/head; all of `it`.js",
		"src/; all of x.js",
		"src/a`b``c.js",
		"`lead.js",
		...Array.from({ length: 4 }, (_, index) => `src/${"very-long-file-name-".repeat(3)}${index}.js`),
	];
	const diff = names.map((name, index) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-x\n+${"y".repeat(index === 0 ? 62000 : 10)}\n`).join("");

	const modelGateway = createScriptedGateway([chatReply({ findings: [], not_checked: "" })]);
	const models = createModelClient({ gateway: modelGateway, retryDelayMs: 0, sleep: async () => {} });
	const reviewed = await createReader({ models, model: "test/reader" }).review({ issue: { title: "t", body: "b" }, diff });
	const { gateway, build } = world();
	await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA, run, reader: reviewed });
	const line = noteOf(gateway.commentsOn(7)[0].body);

	// Seven files are hidden whole, and the reader keeps five of their names. The line names as many as fit in 300
	// characters and counts the rest, so the count is the number of hidden files whatever the names contain.
	const spans = ["`src/; all of x.js`", "```src/a`b``c.js```", "`` `lead.js ``", ...names.slice(4).map((name) => `\`${name}\``)];
	const prefix = "not shown: the remainder of ``src/head; all of `it`.js`` after @@ -1 +1 @@; all of ";
	const fits = [5, 4, 3, 2, 1].map((n) => `${prefix}${spans.slice(0, n).join(", ")}, and ${7 - n} more files`).find((candidate) => candidate.length <= 300);
	assert.equal(line, fits);
	assert.ok(line.includes("```src/a`b``c.js```") && line.includes("`` `lead.js ``"), line);
});

test("the ask keeps the omitted count and model note when a partial path is too long", () => {
	const { body } = renderAsk({
		issue: 5, pullRequest: 7, url: "u", run,
		reader: {
			findings: [],
			notChecked: "a long combined note during replay",
			omission: {
				partial: { path: "x".repeat(380) },
				files: [],
				total: 100,
				modelNote: "The local runtime was not available.",
			},
		},
	});
	const line = /^Not checked: (.*)$/m.exec(body)[1];
	assert.ok(line.length <= 300, line);
	assert.match(line, /the remainder of one file; all of 100 files The local runtime was not available\./);
	assert.doesNotMatch(line, /combined note/);
});

test("renderAsk always says it is not an approval and how to answer", () => {
	const { body } = renderAsk({ issue: 1, pullRequest: 2, url: "https://example.test/pull/2" });
	assert.match(body, /This is not an approval/);
	assert.match(body, /\/merge/);
	assert.match(body, /\/close/);
});

test("finding ranks cannot break the numbered list", () => {
	const { body } = renderAsk({
		issue: 5,
		pullRequest: 7,
		url: "u",
		reader: {
			findings: [
				{ rank: -2, severity: "blocking", claim: "first" },
				{ rank: 9_999_999_999, severity: "nit", claim: "second" },
			],
		},
	});
	assert.match(body, /1\. blocking: first\n2\. nit: second/);
	assert.equal(body.includes("-2."), false);
	assert.equal(body.includes("9999999999."), false);
});

test("the four-dependency call works and has no mail hook", async () => {
	const { gateway, config } = world();
	const ask = createAskAndMerge({ gateway, config, log: { info() {}, warn() {}, error() {} } });
	assert.deepEqual(await ask.afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA }), { asked: true });
	assert.deepEqual(Object.keys(ask).sort(), ["afterPullRequest", "onIssueComment", "scan"]);
});

test("the hook arguments are checked", async () => {
	const { build } = world();
	await assert.rejects(build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: "nope" }), /commit SHA/);
	assert.throws(() => build().afterPullRequest({ issue: 5 }), /pullRequest/);
	assert.throws(() => createAskAndMerge({ gateway: {}, config: { repo: "a/b" }, log: {} }), /ownerLogin/);
});

test("the ask logs the asked step once, with the issue and the pull request", async () => {
	const lines = [];
	const log = { info: (message, fields) => lines.push({ message, ...fields }), warn() {}, error() {} };
	const { build } = world();
	await build({ log }).afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA, run, reader });
	assert.deepEqual(lines.filter((l) => l.message.startsWith("ledger: ")), [{ message: "ledger: asked", issue: 5, step: "asked", pullRequest: 7 }]);
});

test("a test run under a second reads in milliseconds in the ask", () => {
	const text = renderAsk({ issue: 5, pullRequest: 7, url: "u", stats: null, run: { ...run, durationMs: 345 }, entries: [], reader });
	assert.match(`${text.subject}\n${text.body}`, /green in 345 ms/);
});

test("a log writer that throws never makes the ask post its record twice", async () => {
	const { gateway, build } = world();
	const log = { info() { throw new Error("log is broken"); }, warn() {}, error() {} };
	assert.deepEqual(await build({ log }).afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA, run, reader }), { asked: true });
	assert.deepEqual(readLedger(gateway.commentsOn(5), { login: "owner" }).map((e) => e.step), ["asked"]);
	assert.equal(gateway.commentsOn(7).length, 1);
});

test("a lost response to the record of the ask is found on the retry with the default delays (as in production) and logged once", async () => {
	const { gateway, build } = world();
	const lines = [];
	const log = { info: (message, fields) => lines.push({ message, ...fields }), warn() {}, error() {} };
	const call = gateway.call;
	let lost = true;
	gateway.call = async (provider, method, path, ...rest) => {
		const res = await call(provider, method, path, ...rest);
		if (lost && method === "POST" && path.endsWith("/issues/5/comments")) {
			lost = false;
			return { status: 503, data: "lost" };
		}
		return res;
	};
	await build({ log }).afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA, run, reader });
	assert.deepEqual(readLedger(gateway.commentsOn(5), { login: "owner" }).map((e) => e.step), ["asked"]);
	assert.equal(lines.filter((l) => l.message === "ledger: asked").length, 1);
});

test("the findings list of the ask has a blank line before and after it, and the closing lines are paragraphs", () => {
	const many = { findings: Array.from({ length: 12 }, (_, i) => ({ rank: i + 1, severity: "nit", claim: `claim ${i + 1}` })), notChecked: "runtime" };
	for (const shown of [reader, many]) {
		const { body } = renderAsk({ issue: 5, pullRequest: 7, url: "https://example.test/pull/7", run, reader: shown });
		const blocks = body.split("\n\n");
		const list = blocks.find((block) => /^1\. /.test(block));
		assert.ok(list, body);
		// Every line of the list block is an item: nothing after it is read as part of the last one.
		assert.ok(list.split("\n").every((item) => /^\d+\. /.test(item)), list);
		const after = blocks.slice(blocks.indexOf(list) + 1);
		const paragraphs = [/^Not checked: /, /^Please read the diff before you answer: /, /^Comment \/merge on the pull request/, /^Night Shift asks once/];
		for (const start of paragraphs) assert.equal(after.filter((block) => start.test(block) && !block.includes("\n")).length, 1, `${start}\n${body}`);
		if (shown === many) assert.ok(after.some((block) => /^\.\.\.and 2 more/.test(block) && !block.includes("\n")), body);
	}
});

test("< and @ in the ask comment leave no live tag, comment, autolink or mention, and no marker", async () => {
	for (const text of HOSTILE) {
		const { gateway, build } = world();
		const hostile = {
			findings: [{ rank: 1, severity: text, file: `src/${text}.js`, line: 2, claim: `claim ${text}` }],
			notChecked: `not ${text}`,
		};
		await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA, run: { ...run, command: `npm test ${text}` }, reader: hostile });
		const body = gateway.commentsOn(7)[0].body;
		const shown = withoutOwnMarker(body);
		assertInert(shown.replace(/^@owner\n/, ""), JSON.stringify(text));
		assertNoMarker(shown, JSON.stringify(text));
		assert.equal(shown.includes("&lt;") || shown.includes("(at)"), false);
	}
});
