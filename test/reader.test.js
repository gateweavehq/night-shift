import assert from "node:assert/strict";
import { test } from "node:test";
import { createRedactor } from "../src/log.js";
import { createModelClient } from "../src/models.js";
import { assertFamilies, createReader, cutDiff, MAX_DIFF_BYTES } from "../src/reader.js";
import { bannedRanges, hasBannedWords, stripBannedWords } from "../src/words-guard.js";
import { chatReply, createScriptedGateway } from "./fakes/scripted-gateway.js";

const issue = { title: "slugify drops digits", body: "slugify('a1') returns 'a'." };
const finding = (rank, extra = {}) => ({
	rank,
	severity: "should-fix",
	file: "src/slug.js",
	line: 3,
	claim: `claim ${rank}`,
	evidence: "evidence",
	fix: "fix",
	...extra,
});

function setup(replies) {
	const gateway = createScriptedGateway(replies);
	const models = createModelClient({ gateway, retryDelayMs: 0, sleep: async () => {} });
	return { gateway, reader: createReader({ models, model: "test/reader" }) };
}

test("the request holds only the issue title, the issue body and the diff", async () => {
	const { gateway, reader } = setup([chatReply({ findings: [], not_checked: "" })]);
	await reader.review({ issue: { ...issue, number: 5, labels: ["x"], author: "someone" }, diff: "diff --git a/x b/x\n" });

	const [call] = gateway.calls;
	assert.deepEqual(Object.keys(call.body).sort(), ["messages", "model", "response_format", "temperature"]);
	assert.equal(call.body.temperature, 0);
	assert.deepEqual(call.body.messages.map((message) => message.role), ["system", "user"]);
	assert.deepEqual(JSON.parse(call.body.messages[1].content), { title: issue.title, body: issue.body, diff: "diff --git a/x b/x\n" });
});

test("the response schema has no verdict or approval field", async () => {
	const { gateway, reader } = setup([chatReply({ findings: [], not_checked: "" })]);
	await reader.review({ issue, diff: "d" });
	const schema = gateway.calls[0].body.response_format.json_schema.schema;
	assert.deepEqual(Object.keys(schema.properties), ["findings", "not_checked"]);
	assert.doesNotMatch(JSON.stringify(schema), /verdict|approv/i);
});

test("a diff over 60 KB is cut and the review says which files and hunks were not seen", async () => {
	const file = (name, filler) => `diff --git a/${name} b/${name}
--- a/${name}
+++ b/${name}
@@ -1 +1 @@
${filler}
`;
	const diff = file("src/a.js", `+${"x".repeat(MAX_DIFF_BYTES)}`) + file("src/b.js", "+small");
	const { gateway, reader } = setup([chatReply({ findings: [], not_checked: "model note" })]);
	const result = await reader.review({ issue, diff });

	const sent = JSON.parse(gateway.calls[0].body.messages[1].content).diff;
	const note = "not shown: the remainder of `src/a.js` after @@ -1 +1 @@; all of `src/b.js`";
	assert.ok(sent.includes("the diff was cut here"), sent.slice(-500));
	assert.ok(sent.includes(note), sent.slice(-500));
	assert.ok(result.notChecked.includes(note));
	assert.ok(result.notChecked.includes("model note"));
	assert.equal(result.omission.modelNote, "model note");
	assert.match(gateway.calls[0].body.messages[0].content, /cut/);
});

test("a large cut diff reports the full file count and stores only names that can fit", () => {
	const long = `src/${"long-".repeat(60)}.js`;
	const names = [long, ...Array.from({ length: 99 }, (_, n) => `src/file-${n}.js`)];
	const diff = names.map((name) => `diff --git a/${name} b/${name}\n`).join("");
	const { omission, omitted } = cutDiff(diff, 1);
	assert.equal(omission.total, 100);
	assert.deepEqual(omission.files.map(({ path }) => path), names.slice(1, 6));
	assert.match(omitted, /95 more files/);
	assert.ok(!omitted.includes(long));
});

test("the cut note reads paths with spaces and a deleted file", () => {
	const first = [
		"diff --git a/src/a file.js b/src/a file.js",
		"--- a/src/a file.js",
		"+++ b/src/a file.js",
		"@@ -1 +1 @@",
		`+${"x".repeat(200)}`,
	].join("\n");
	const deleted = ["diff --git a/deleted.js b/deleted.js", "--- a/deleted.js", "+++ /dev/null", "@@ -1 +0,0 @@", "-x"].join("\n");
	assert.equal(cutDiff(`${first}\n${deleted}\n`, 150).omitted, "not shown: the remainder of `src/a file.js` after @@ -1 +1 @@; all of `deleted.js`");
});

test("a diff at the limit is sent whole, and a cut falls only at a line boundary", () => {
	assert.equal(cutDiff("x".repeat(MAX_DIFF_BYTES)).truncated, false);
	// Byte 3 is inside the multi-byte character and inside its line, so even that line is left out.
	const cut = cutDiff("a\néx\n", 3);
	assert.equal(cut.truncated, true);
	assert.ok(cut.text.startsWith("a\n[the diff was cut here: only the first 2 of 6 bytes are shown;"));
	assert.doesNotMatch(cut.text, /�|é/);
});

test("hunk content that looks like a file header does not rename its file", () => {
	const diff = [
		"diff --git a/src/real.js b/src/real.js",
		"--- a/src/real.js",
		"+++ b/src/real.js",
		"@@ -2 +2 @@",
		"-old",
		"+++ not-a-header.js",
		"-later",
		`+${"x".repeat(120)}`,
		"diff --git a/src/hidden.js b/src/hidden.js",
		"--- a/src/hidden.js",
		"+++ b/src/hidden.js",
		"@@ -1 +1 @@",
		"-x",
		"+y",
	].join("\n");
	const text = `${diff}\n`;
	const cutAt = text.indexOf(`+${"x".repeat(120)}`) + 20;
	assert.equal(cutDiff(text, cutAt).omitted, "not shown: the remainder of `src/real.js` after @@ -2 +2 @@; all of `src/hidden.js`");
});

test("rename-only and binary file headers keep their paths", () => {
	const rename = ["diff --git a/old.js b/renamed b/new name.js", "similarity index 100%", "rename from old.js", "rename to renamed b/new name.js"].join("\n");
	const binary = [
		"diff --git a/x b/y and z.dat b/x b/y and z.dat",
		"index 000..111 100644",
		"Binary files a/x b/y and z.dat and b/x b/y and z.dat differ",
	].join("\n");
	assert.equal(cutDiff(`${rename}\n${binary}\n`, rename.length + 2).omitted, "not shown: all of `x b/y and z.dat`");
	assert.equal(cutDiff(`${rename}\n`, 10).omitted, "not shown: all of `renamed b/new name.js`");
	const renamedBinary = [
		"diff --git a/x b/y and z.dat b/renamed b/out.dat",
		"similarity index 90%",
		"rename from x b/y and z.dat",
		"rename to renamed b/out.dat",
		"Binary files a/x b/y and z.dat and b/renamed b/out.dat differ",
	].join("\n");
	assert.equal(cutDiff(`${renamedBinary}\n`, 10).omitted, "not shown: all of `renamed b/out.dat`");
});

test("a cut inside the first hunk header still names that hunk in the note, prompt and review", async () => {
	const target = [
		"diff --git a/src/a.js b/src/a.js",
		"--- a/src/a.js",
		"+++ b/src/a.js",
		"@@ -10 +10 @@ function name",
		"-old",
		"+new",
	].join("\n");
	const padBase = "diff --git a/pad.js b/pad.js\n--- a/pad.js\n+++ b/pad.js\n@@ -1 +1 @@\n+";
	const pad = `${padBase}${"x".repeat(MAX_DIFF_BYTES - 5 - Buffer.byteLength(padBase) - 1 - target.indexOf("@@ -10 +10 @@"))}\n`;
	const text = `${pad}${target}\n`;
	const cut = cutDiff(text);
	assert.equal(cut.omitted, "not shown: the remainder of `src/a.js` after @@ -10 +10 @@");
	const { gateway, reader } = setup([chatReply({ findings: [], not_checked: "" })]);
	const result = await reader.review({ issue, diff: text });
	assert.ok(JSON.parse(gateway.calls[0].body.messages[1].content).diff.includes("after @@ -10 +10 @@"));
	assert.ok(result.notChecked.includes("after @@ -10 +10 @@"));
});

test("findings come back sorted by rank in the shared shape, with no verdict", async () => {
	const { reader } = setup([
		chatReply({ findings: [finding(2), finding(1, { severity: "blocking" })], not_checked: "the tests" }),
	]);
	const result = await reader.review({ issue, diff: "d" });

	assert.deepEqual(Object.keys(result).sort(), ["findings", "notChecked"]);
	assert.deepEqual(result.findings.map((item) => item.rank), [1, 2]);
	assert.deepEqual(Object.keys(result.findings[0]), ["rank", "severity", "file", "line", "claim", "evidence", "fix"]);
	assert.equal(result.findings[0].severity, "blocking");
	assert.equal(result.notChecked, "the tests");
});

test("output with an approval phrase is asked for again once", async () => {
	for (const phrase of ["I approve this", "LGTM", "This looks good", "It is ready to merge"]) {
		const { gateway, reader } = setup([
			chatReply({ findings: [finding(1, { claim: phrase })], not_checked: "" }),
			chatReply({ findings: [finding(1, { claim: "empty input crashes" })], not_checked: "" }),
		]);
		const result = await reader.review({ issue, diff: "d" });
		assert.equal(gateway.calls.length, 2, phrase);
		assert.equal(result.findings[0].claim, "empty input crashes");
		// The second request repeats the first and adds a reminder: it does not echo the banned text.
		assert.equal(gateway.calls[1].body.messages.length, 3);
		assert.deepEqual(gateway.calls[1].body.messages.slice(0, 2), gateway.calls[0].body.messages);
	}
});

test("a second hit is stripped, and the reader is not asked a third time", async () => {
	const { gateway, reader } = setup([
		chatReply({ findings: [finding(1, { claim: "LGTM" })], not_checked: "" }),
		chatReply({ findings: [finding(1, { claim: "Ready to merge, I approve", fix: "looks good" })], not_checked: "lgtm otherwise" }),
	]);
	const result = await reader.review({ issue, diff: "d" });

	assert.equal(gateway.calls.length, 2);
	assert.equal(hasBannedWords(result), false);
	assert.equal(result.findings[0].claim, "[removed], I [removed]");
	assert.equal(result.notChecked, "[removed] otherwise");
});

test("the words guard matches whole phrases only", () => {
	assert.equal(hasBannedWords("this removes the approval step"), false);
	assert.equal(hasBannedWords("a disapproved change"), false);
	assert.equal(hasBannedWords("Approved by the bot"), true);
	assert.equal(hasBannedWords({ deep: [{ text: "ok", more: "LGTM!" }] }), true);
	assert.deepEqual(stripBannedWords({ a: ["it looks good", 3] }), { a: ["it [removed]", 3] });
	// The same regex must give the same answer on every call.
	assert.equal(hasBannedWords("LGTM"), true);
	assert.equal(hasBannedWords("LGTM"), true);
});

test("bannedRanges gives where each phrase stripBannedWords replaces starts and ends, across a line break too", () => {
	const text = "a looks\ngood b LG*TM c ready\n\nto merge";
	const ranges = bannedRanges(text);
	assert.deepEqual(ranges.map(([from, to]) => text.slice(from, to)), ["looks\ngood", "LG*TM", "ready\n\nto merge"]);
	let rebuilt = text;
	for (const [from, to] of [...ranges].reverse()) rebuilt = `${rebuilt.slice(0, from)}[removed]${rebuilt.slice(to)}`;
	assert.equal(rebuilt, stripBannedWords(text));
	assert.deepEqual(bannedRanges("nothing here"), []);
});

test("assertFamilies throws when the reader and the coder share a family", () => {
	const config = (coder, reader) => ({ coder: { kind: "claude-code", model: "m", family: coder }, reader: { model: "r", family: reader } });
	assert.throws(() => assertFamilies(config("anthropic", "anthropic")), /different model family/);
	assert.throws(() => assertFamilies(config("OpenAI", "openai")), /different model family/);
	assert.doesNotThrow(() => assertFamilies(config("anthropic", "openai")));
	assert.throws(() => assertFamilies({ coder: { family: "anthropic" } }), /family/);
});

test("an approval phrase in a field the shape drops is still asked for again", async () => {
	const { gateway, reader } = setup([
		{ ...chatReply({ findings: [finding(1)], not_checked: "", verdict: "LGTM" }) },
		chatReply({ findings: [finding(1, { claim: "empty input crashes" })], not_checked: "" }),
	]);
	const result = await reader.review({ issue, diff: "d" });
	assert.equal(gateway.calls.length, 2);
	assert.equal(result.findings[0].claim, "empty input crashes");
	assert.deepEqual(Object.keys(result).sort(), ["findings", "notChecked"]);

	// A key can say it too.
	const keyed = setup([chatReply({ findings: [], not_checked: "", "looks good": true }), chatReply({ findings: [], not_checked: "" })]);
	await keyed.reader.review({ issue, diff: "d" });
	assert.equal(keyed.gateway.calls.length, 2);
});

test("a phrase split by a line break or other whitespace is found, asked for again and stripped", async () => {
	for (const split of ["looks\ngood", "looks \r\n good", "looks good", "looks​good", "ready\tto\nmerge", "Ready to\n\nmerge"]) {
		assert.equal(hasBannedWords(split), true, JSON.stringify(split));
		assert.equal(stripBannedWords(split), "[removed]", JSON.stringify(split));
	}
	const { gateway, reader } = setup([
		chatReply({ findings: [finding(1, { claim: "it looks\ngood" })], not_checked: "" }),
		chatReply({ findings: [finding(1, { claim: "ready to\nmerge", fix: "I approve" }), finding(2, { evidence: "LGTM" })], not_checked: "looks\r\ngood" }),
	]);
	const result = await reader.review({ issue, diff: "d" });
	assert.equal(gateway.calls.length, 2);
	assert.equal(hasBannedWords(result), false);
	assert.equal(result.findings[0].claim, "[removed]");
	assert.equal(result.notChecked, "[removed]");
});

test("the words guard catches spellings with markup or punctuation inside", () => {
	for (const text of ["LG*TM", "L.G.T.M", "l_g_t_m", "app`rove", "looks*good", "ready-to-merge", "LG\u00adTM"]) {
		assert.equal(hasBannedWords(text), true, text);
		assert.equal(hasBannedWords(stripBannedWords(text)), false, text);
	}
	assert.equal(hasBannedWords("a logistics team"), false);
	assert.equal(hasBannedWords("the proof of the approach"), false);
});

// ---- redaction comes before the diff cut ----

const SECRET = Array.from({ length: 64 }, (_, i) => "0123456789abcdef"[(i * i + 3 * i + (i >> 3)) % 16]).join("");
const KEY = "sk-test-not-a-key-Q7Zk9Xw2Lp4Rt8Vb";
const pieces = (token) => Array.from({ length: token.length - 7 }, (_, i) => token.slice(i, i + 8));
const leakedPieces = (text, token) => pieces(token).filter((piece) => text.includes(piece));

for (const [name, token, redact] of [
	["a key-shaped token", KEY, undefined],
	["the webhook secret", SECRET, createRedactor({ secrets: [SECRET] })],
]) {
	for (const offset of [1, 8, 20, 32, 63]) {
		test(`${name} that the ${MAX_DIFF_BYTES} byte diff cut falls inside (offset ${offset}) is not sent to the model`, async () => {
			const at = Math.min(offset, token.length - 1);
			const diff = `${"z".repeat(MAX_DIFF_BYTES - at - 1)} ${token} ${"z".repeat(500)}`;
			const gateway = createScriptedGateway([chatReply({ findings: [], not_checked: "" })]);
			const models = createModelClient({ gateway, retryDelayMs: 0, sleep: async () => {} });
			const reader = createReader({ models, model: "test/reader", ...(redact ? { redact } : {}) });
			await reader.review({ issue: { title: `t ${token}`, body: `b ${token}` }, diff });
			const sent = JSON.stringify(gateway.calls[0].body);
			assert.deepEqual(leakedPieces(sent, token), []);
			assert.match(JSON.parse(gateway.calls[0].body.messages[1].content).diff, /cut here/);
		});
	}
}

// ---- the model's answer is redacted before the words guard rewrites it ----

test("a key that holds a banned word is redacted before the guard can rewrite it", async () => {
	const key = "sk-approve-abcd1234";
	const answer = chatReply({ findings: [{ rank: 1, severity: "nit", file: "a.js", line: 1, claim: `uses ${key} here`, evidence: "e", fix: "f" }], not_checked: "" });
	const gateway = createScriptedGateway([answer, answer]);
	const models = createModelClient({ gateway, retryDelayMs: 0, sleep: async () => {} });
	const reader = createReader({ models, model: "test/reader" });
	const result = await reader.review({ issue, diff: "+x" });
	// The guard would turn the key into sk--abcd1234, which is no longer key-shaped.
	assert.equal(result.findings[0].claim, "uses [redacted] here");
});

test("file names such as sk-SK.json reach the model in the diff unchanged", async () => {
	const gateway = createScriptedGateway([chatReply({ findings: [], not_checked: "" })]);
	const models = createModelClient({ gateway, retryDelayMs: 0, sleep: async () => {} });
	const reader = createReader({ models, model: "test/reader" });
	await reader.review({ issue, diff: "+++ b/locales/sk-SK.json\n+++ b/locales/sk-Latn-SK.json\n" });
	const sent = JSON.parse(gateway.calls[0].body.messages[1].content).diff;
	assert.ok(sent.includes("locales/sk-SK.json"));
	assert.ok(sent.includes("locales/sk-Latn-SK.json"));
});
