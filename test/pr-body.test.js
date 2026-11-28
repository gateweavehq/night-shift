import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDuration, renderPullRequestBody } from "../src/pr-body.js";
import { HOSTILE, assertInert, assertNoMarker } from "./fakes/github-text.js";

const run = { command: "npm test", passed: true, durationMs: 12_400, attempts: 2, checkpoints: ["v12", "v13"] };
const files = [{ path: "src/slug.js", status: "modified" }, { path: "test/slug.test.js", status: "added" }];
const reader = {
	findings: [
		{ rank: 1, severity: "blocking", file: "src/slug.js", line: 4, claim: "An empty string returns undefined.", evidence: "line 4 has no guard", fix: "Return an empty string." },
		{ rank: 2, severity: "nit", file: "", line: 0, claim: "Name is vague.", evidence: "", fix: "" },
	],
	notChecked: "How callers use the result.",
};

test("the body has the three sections, in order", () => {
	const body = renderPullRequestBody({ issueNumber: 5, summary: "Keep digits in slugs.", files, run, reader });
	const headings = body.match(/^## .*$/gm);
	assert.deepEqual(headings, ["## What changed", "## What ran", "## Second reader's findings (not an approval)"]);
});

test("What changed lists the summary and the files", () => {
	const body = renderPullRequestBody({ issueNumber: 5, summary: "Keep digits in slugs.", files, run, reader });
	assert.match(body, /Keep digits in slugs\./);
	assert.match(body, /- modified `src\/slug\.js`/);
	assert.match(body, /- added `test\/slug\.test\.js`/);
	assert.match(body, /Closes #5\./);
});

test("What ran holds the command, result, duration, attempts and checkpoint ids", () => {
	const body = renderPullRequestBody({ summary: "s", files, run, reader });
	assert.match(body, /- Command: `npm test`/);
	assert.match(body, /- Result: passed/);
	assert.match(body, /- Duration: 12 s/);
	assert.match(body, /- Attempts: 2/);
	assert.match(body, /- Checkpoints: `v12`, `v13`/);
	assert.doesNotMatch(body, /Closes/);
	assert.match(renderPullRequestBody({ summary: "s", files, run: { ...run, passed: false, checkpoints: [] }, reader }), /Result: failed[\s\S]*Checkpoints: none/);
});

test("the findings are ranked, with their evidence and fix, and what was not checked", () => {
	const body = renderPullRequestBody({ summary: "s", files, run, reader });
	assert.match(body, /1\. \*\*blocking\*\* `src\/slug\.js:4`: An empty string returns undefined\./);
	assert.match(body, /- Evidence: line 4 has no guard/);
	assert.match(body, /- Suggested fix: Return an empty string\./);
	assert.match(body, /2\. \*\*nit\*\*: Name is vague\./);
	assert.match(body, /Not checked: How callers use the result\./);
	assert.match(renderPullRequestBody({ summary: "s", files, run, reader: { findings: [], notChecked: "" } }), /listed no problems/);
});

test("finding numbers follow display order, however the reader ranked them", () => {
	const filler = Array.from({ length: 7 }, (_, index) => ({ rank: index + 1, severity: "nit", claim: `filler ${index + 1}` }));
	const weird = [
		...filler,
		{ rank: -1, severity: "blocking", claim: "negative first.", evidence: "negative evidence", fix: "negative fix" },
		{ rank: 0, severity: "should-fix", claim: "zero next.", evidence: "zero evidence", fix: "zero fix" },
		{ rank: 1_000_000_000, severity: "nit", claim: "oversized last.", evidence: "oversized evidence", fix: "oversized fix" },
	];
	const body = renderPullRequestBody({ summary: "s", files, run, reader: { findings: weird, notChecked: "" } });
	assert.match(body, /8\. \*\*blocking\*\*: negative first\./);
	assert.match(body, /9\. \*\*should-fix\*\*: zero next\./);
	assert.match(body, /10\. \*\*nit\*\*: oversized last\./);
	assert.doesNotMatch(body, /(?:^-|\n)(?:-1|0|1000000000)\. /);
	assert.match(body, /10\. \*\*nit\*\*: oversized last\.\n    - Evidence: oversized evidence\n    - Suggested fix: oversized fix/);
});

test("no text in the body says approve or LGTM, even when a finding does", () => {
	const dirty = {
		findings: [{ rank: 1, severity: "nit", file: "a.js", line: 1, claim: "LGTM, I approve", evidence: "It looks good", fix: "Ready to merge" }],
		notChecked: "approved by lgtm",
	};
	const body = renderPullRequestBody({ summary: "The reader said looks good.", files, run, reader: dirty });
	assert.doesNotMatch(body, /\bapprove[ds]?\b|\blgtm\b|looks good|ready to merge/i);
	// The one allowed word is in the heading, which says it is not an approval.
	assert.equal(body.match(/approval/gi).length, 1);
});

test("a long finding is cut, and a resolved or open mark is shown", () => {
	const long = { rank: 1, severity: "should-fix", file: "a.js", line: 2, claim: "x".repeat(5000), evidence: "", fix: "", status: "open" };
	const body = renderPullRequestBody({ summary: "s", files, run, reader: { findings: [long], notChecked: "" } });
	assert.match(body, /\*\*should-fix\*\* \(open\)/);
	assert.ok(body.length < 2000);
});

test("durations read as seconds or minutes", () => {
	assert.equal(formatDuration(1_000), "1 s");
	assert.equal(formatDuration(59_400), "59 s");
	assert.equal(formatDuration(65_000), "1 min 5 s");
});

const clean = (body) => !/\bapprov(?:e|es|ed|ing)\b|\blgtm\b|looks\s+good|ready\s+to\s+merge/i.test(body);

test("every field is filtered: paths, commands, checkpoints, status and severity too", () => {
	const body = renderPullRequestBody({
		issueNumber: 5,
		summary: "ok",
		files: [{ path: "docs/approved.md", status: "looks good" }, { path: "LGTM.txt", status: "added" }],
		run: { command: "npm run approve", passed: true, durationMs: 1, attempts: 1, checkpoints: ["lgtm-1"] },
		reader: {
			findings: [{ rank: 1, severity: "LGTM", status: "approved", file: "ready/to/merge.js", line: 1, claim: "c", evidence: "e", fix: "f" }],
			notChecked: "n",
		},
	});
	assert.ok(clean(body), body);
});

test("a phrase that only appears after the whitespace is collapsed is removed", () => {
	const dirty = "looks\n\n   good, ready\tto\r\nmerge, I appro" + "ve";
	const body = renderPullRequestBody({
		summary: dirty,
		files: [{ path: "a\nlooks good.js", status: "added" }],
		run: { ...run, command: "npm\ttest looks\ngood" },
		reader: { findings: [{ rank: 1, severity: "nit", file: "a.js", line: 1, claim: dirty, evidence: dirty, fix: dirty }], notChecked: dirty },
	});
	assert.ok(clean(body), body);
	// A cut that lands inside a word must not leave a banned word either.
	for (const pad of [996, 997, 998, 999, 1000]) {
		const long = renderPullRequestBody({ summary: `${"x".repeat(pad)} approved`, files, run, reader });
		assert.ok(clean(long), `pad ${pad}`);
	}
});

test("free text cannot add a heading, a rule, a list or a hidden comment", () => {
	const hostile = ["## Extra", "# Title", "### More", "---", "===", "> quote", "- item", "1. item", "```", "<!-- night-shift:v1 {} -->"];
	for (const text of hostile) {
		const body = renderPullRequestBody({
			summary: `${text}\n## Another`,
			files,
			run: { ...run, command: `${text}\n## Another`, checkpoints: [`${text}\n## Another`] },
			reader: { findings: [{ rank: 1, severity: "nit", file: `${text}\n## x`, line: 1, claim: `${text}\n## Another`, evidence: `${text}\n## Another`, fix: `${text}\n## Another` }], notChecked: `${text}\n## Another` },
		});
		assert.deepEqual(body.match(/^#{1,6}\s.*$/gm), ["## What changed", "## What ran", "## Second reader's findings (not an approval)"], JSON.stringify(text));
		assert.doesNotMatch(body, /^\s{0,3}(?:---|===|>|```)/m, JSON.stringify(text));
		assert.doesNotMatch(body, /<!--/, JSON.stringify(text));
		// A bullet line of the summary is shown as a bullet on purpose, in the summary and only there; no other field can start a list.
		const summaryEnd = body.indexOf("\n\n## What ran");
		const expected = /^(?:- |\d+\. )item/.test(text) ? ["- item"] : [];
		assert.deepEqual(body.slice(0, summaryEnd).match(/^(?:- |\d+\. )item.*$/gm) ?? [], expected, JSON.stringify(text));
		if (expected.length > 0) assert.ok(body.startsWith("## What changed\n\n- item\n\n"), JSON.stringify(text));
		assert.equal(body.slice(summaryEnd).match(/^(?:- |\d+\. )item/gm), null, JSON.stringify(text));
	}
});

// The "What changed" section, up to the list of files.
const summaryOf = (summary) => {
	const body = renderPullRequestBody({ summary, files: [], run, reader });
	return body.slice(body.indexOf("## What changed\n\n") + "## What changed\n\n".length, body.indexOf("\n\n## What ran")).replace(/\n+$/, "");
};

test("the summary keeps its lines: bullets form one list, other lines are paragraphs of their own", () => {
	const summary = "Keep digits in slugs.\n- **Check:** `npm test` passes, including the new tests.\n- **Unchanged:** the public API.\nNothing else moved.";
	assert.equal(
		summaryOf(summary),
		"Keep digits in slugs.\n\n- **Check:** `npm test` passes, including the new tests.\n- **Unchanged:** the public API.\n\nNothing else moved.",
	);
	assert.equal(summaryOf("1. one\n2) two\n* three\n+ four\n  - five"), "- one\n- two\n- three\n- four\n- five");
	// Two lines of prose never share a paragraph, so a code span cannot run from one into the next.
	assert.equal(summaryOf("First `half\nsecond` half"), "First `half\n\nsecond` half");
});

test("a blank line in the summary only separates and is never repeated", () => {
	assert.equal(summaryOf("a\n\n\n\nb\n \n\t\n- c\n\n\n- d"), "a\n\nb\n\n- c\n\n- d");
	// Between bullets it keeps the groups apart, once; bullets with no blank line between them stay one tight list.
	assert.equal(summaryOf("- first\n\n\n- second"), "- first\n\n- second");
	assert.equal(summaryOf("- first\n- second\n \n+ third\n1. fourth"), "- first\n- second\n\n- third\n- fourth");
	assert.equal(summaryOf("\n\n  \n"), "The coding agent did not describe its change.");
});

test("each summary line is escaped at its start, after the bullet too, and bold at the start stays bold", () => {
	const cases = [
		["# h", "\\# h"],
		["> q", "\\> q"],
		["___", "\\___"],
		["***", "\\***"],
		["_ _ _", "\\_ _ _"],
		["```js", "\\```js"],
		["~~~", "\\~~~"],
		["===", "\\==="],
		["---", "\\---"],
		["| a | b |", "\\| a | b |"],
		["[x]: https://example.com", "\\[x]: https://example.com"],
		["1.", "1\\."],
		["**Check:** passes", "**Check:** passes"],
		["1.5 seconds", "1.5 seconds"],
	];
	for (const [text, shown] of cases) {
		assert.equal(summaryOf(text), shown, JSON.stringify(text));
		assert.equal(summaryOf(`- ${text}`), `- ${shown}`, JSON.stringify(`- ${text}`));
	}
	assert.equal(summaryOf("- 1. nested"), "- 1\\. nested");
	assert.equal(summaryOf("- * nested"), "- \\* nested");
	assert.equal(summaryOf("- + nested"), "- \\+ nested");
});

test("each summary line has its control characters and whitespace collapsed, then is filtered", () => {
	assert.equal(summaryOf("a\u0001b \t  c\r\n- d\u007fe"), "a b c\n\n- d e");
	assert.ok(clean(summaryOf("one\nI appro" + "ve this")));
});

test("a cut inside a summary line is filtered again, so it cannot leave a banned word whole", () => {
	// "approvedly" is no banned word, so the guard over the whole summary and over each line finds nothing. The cut
	// that fits leaves "approved" whole, and only the line's own filter after the cut removes it.
	for (const [prefix, pad] of [["", 988], ["- ", 986]]) {
		const shown = summaryOf(`${prefix}${"x".repeat(pad)} approvedly\nsecond`);
		assert.ok(shown.length <= 1000, `${prefix}${pad}`);
		assert.ok(shown.endsWith("..."), `${prefix}${pad}`);
		assert.ok(clean(shown), shown.slice(-30));
	}
});

test("a banned phrase split across lines of the summary is still caught", () => {
	for (const text of ["looks\ngood", "looks\n- good", "looks\n+ good", "looks\n* good", "looks\n1. good", "looks\n2) good", "looks\n\n  good", "ready\nto\n- merge", "ready\n+ to\n1. merge", "looks\u0001\ngood", "looks\r\ngood"]) {
		const shown = summaryOf(`Before.\n${text}\nAfter.`);
		assert.doesNotMatch(shown.replace(/[\s\-\\]+/g, " "), /looks good|ready to merge/i, JSON.stringify(text));
		assert.match(shown, /\[removed\]/, JSON.stringify(text));
	}
	// The lines around a match keep their places: the text after it stays on its own line, its bullet too.
	assert.equal(summaryOf("Before.\nlooks\n+ good stuff\nAfter."), "Before.\n\n[removed]\n\n- stuff\n\nAfter.");
	assert.equal(summaryOf("- one\nlooks\n1. good two\n- three"), "- one\n\n[removed]\n\n- two\n- three");
	// A second phrase on the line where a split one ends stays on that line, with the text between them.
	assert.equal(summaryOf("- first ready\n- to merge and LGTM here"), "- first [removed]\n- and [removed] here");
	// Two split phrases that meet on one line: the text between them stays on that line.
	assert.equal(summaryOf("- x looks\n- good and ready\n- to merge y"), "- x [removed]\n- and [removed]\n- y");
	assert.equal(summaryOf("looks\ngood, ready\nto merge"), "[removed]\n\n, [removed]");
});

test("the summary keeps its cap: 20 lines and 1000 characters as written, cut at a whole line and marked", () => {
	const many = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
	const shownMany = summaryOf(many).split("\n\n");
	assert.equal(shownMany.length, 20);
	assert.equal(shownMany.at(-1), "line 20...");

	// Paragraphs of 100 characters take 102 each after the first, with their blank line: nine fit, the tenth would not.
	const long = Array.from({ length: 15 }, (_, i) => `${String(i).padStart(2, "0")}${"x".repeat(98)}`).join("\n");
	const shownLong = summaryOf(long);
	assert.ok(shownLong.length <= 1000);
	assert.equal(shownLong.split("\n\n").length, 9);
	assert.equal(shownLong.split("\n\n").at(-1), `08${"x".repeat(98)}...`);
	assert.ok(shownLong.split("\n\n").slice(0, -1).every((block) => block.length === 100));

	// Exactly at the cap nothing is cut, counting the blank line, the bullet's "- " and the line break between bullets.
	assert.equal(summaryOf(`${"a".repeat(499)}\n${"b".repeat(499)}`), `${"a".repeat(499)}\n\n${"b".repeat(499)}`);
	assert.equal(summaryOf(`- ${"a".repeat(497)}\n- ${"b".repeat(498)}`), `- ${"a".repeat(497)}\n- ${"b".repeat(498)}`);
	assert.equal(summaryOf("z".repeat(1000)), "z".repeat(1000));
	// One character more and the last whole line goes, with room for the mark.
	assert.equal(summaryOf(`${"a".repeat(500)}\n${"b".repeat(499)}`), `${"a".repeat(500)}...`);
	assert.equal(summaryOf(`${"a".repeat(500)}\n${"b".repeat(500)}`), `${"a".repeat(500)}...`);

	// A first line that alone is too long is cut inside it, and the mark counts.
	assert.equal(summaryOf("z".repeat(1001)), `${"z".repeat(997)}...`);
	assert.equal(summaryOf(`${"y".repeat(1500)}\nsecond`), `${"y".repeat(997)}...`);
	// A first line that fits only without the mark is cut inside too, when more follows.
	assert.equal(summaryOf(`${"y".repeat(1000)}\nsecond`), `${"y".repeat(997)}...`);
	assert.equal(summaryOf(`- ${"y".repeat(998)}\nsecond`), `- ${"y".repeat(995)}...`);
	// Escapes and word joiners count too.
	const lt = summaryOf(`${"<".repeat(600)}\nsecond`);
	assert.ok(lt.length <= 1000 && lt.length >= 997, String(lt.length));
	assert.ok(lt.endsWith("..."));
});

test("< and @ in the summary, a finding and the file list leave no live tag, comment, autolink or mention", () => {
	for (const text of HOSTILE) {
		const body = renderPullRequestBody({
			summary: `Summary ${text}\n- bullet ${text}\n${text}`,
			files: [{ path: `src/${text}.js`, status: text }],
			run: { ...run, command: `npm test ${text}`, checkpoints: [text], attempts: text },
			reader: {
				findings: [{ rank: 1, severity: text, status: text, file: text, line: 1, claim: `claim ${text}`, evidence: text, fix: text }],
				notChecked: text,
			},
		});
		assertInert(body, JSON.stringify(text));
		assertNoMarker(body, JSON.stringify(text));
	}
});

test("a code span keeps a < that GitHub shows as it is, not as an entity", () => {
	const body = renderPullRequestBody({ summary: "Fails with `got <value>` now.", files: [{ path: "a<b>.js", status: "added" }], run, reader });
	assert.ok(body.includes("Fails with `got <\u2060value>` now."), body);
	assert.ok(body.includes("`a<\u2060b>.js`"), body);
	assert.equal(body.includes("&lt;"), false);
});

// What a reader sees once Markdown marks and soft characters are ignored.
const squashedClean = (body) => !/\blgtm\b|\bapprov(?:e|es|ed|ing)\b|looks\s+good|ready\s+to\s+merge/i.test(body.replace(/[*_~`'.\-\u00ad\u200b]/g, ""));

test("a spelling with markup inside is caught in every rendered field, status and severity included", () => {
	for (const spelled of ["LG*TM", "L*G*T*M", "lg~tm", "L.G.T.M", "L_G_T_M", "app*rove", "looks*good", "ready*to*merge", "LG\u00adTM", "LG\u200bTM"]) {
		const body = renderPullRequestBody({
			summary: spelled,
			files: [{ path: `a/${spelled}.js`, status: spelled }],
			run: { ...run, command: spelled, checkpoints: [spelled] },
			reader: {
				findings: [{ rank: 1, severity: spelled, status: spelled, file: spelled, line: 1, claim: spelled, evidence: spelled, fix: spelled }],
				notChecked: spelled,
			},
		});
		assert.ok(squashedClean(body), `${JSON.stringify(spelled)}:\n${body}`);
	}
});

test("the status and severity are cleaned before they are filtered, not after", () => {
	// "LG*TM" is only "LGTM" once the asterisk is dropped: the drop must come before the filter.
	for (const text of ["LG*TM", "LG(TM", "LG)TM", "app(rove", "app*roved"]) {
		const body = renderPullRequestBody({
			summary: "s",
			files,
			run,
			reader: { findings: [{ rank: 1, severity: text, status: text, file: "a.js", line: 1, claim: "c", evidence: "e", fix: "f" }], notChecked: "n" },
		});
		assert.ok(squashedClean(body), `${JSON.stringify(text)}:\n${body}`);
		assert.doesNotMatch(body, /\bLGTM\b/i);
	}
});

test("a fix round that a restart cut short is said so in the body", () => {
	const input = {
		issueNumber: 1,
		summary: "s",
		files: [{ path: "a.js", status: "modified" }],
		run: { command: "npm test", passed: true, durationMs: 1000, attempts: 1, checkpoints: ["v0", "v1"] },
		reader: { findings: [{ rank: 1, severity: "blocking", status: "open", file: "a.js", line: 1, claim: "c", evidence: "e", fix: "f" }], notChecked: "n" },
	};
	assert.match(renderPullRequestBody({ ...input, fixInterrupted: true }), /Fix round interrupted by a restart; findings left open\./);
	assert.doesNotMatch(renderPullRequestBody(input), /interrupted/);
});

test("a language file name such as sk-SK.json is not taken for a key", () => {
	const body = renderPullRequestBody({
		issueNumber: 3,
		summary: "Added locales/sk-SK.json and locales/sk-Latn-SK.json.",
		files: [{ path: "locales/sk-SK.json", status: "added" }, { path: "locales/sk-Latn-SK.json", status: "added" }],
		run,
		reader: { findings: [], notChecked: "" },
	});
	assert.ok(body.includes("locales/sk-SK.json and locales/sk-Latn-SK.json."));
	assert.ok(body.includes("`locales/sk-SK.json`"));
	assert.ok(body.includes("`locales/sk-Latn-SK.json`"));
	assert.equal(body.includes("[redacted]"), false);
});

test("a duration under a second shows whole milliseconds, and a second or more keeps its form", () => {
	assert.equal(formatDuration(0), "0 ms");
	assert.equal(formatDuration(20), "20 ms");
	assert.equal(formatDuration(345), "345 ms");
	assert.equal(formatDuration(999), "999 ms");
	assert.equal(formatDuration(1_000), "1 s");
	assert.equal(formatDuration(61_000), "1 min 1 s");
});

test("the pull request body shows a 345 ms run as 345 ms", () => {
	const body = renderPullRequestBody({ summary: "s", files, run: { ...run, durationMs: 345 }, reader });
	assert.match(body, /- Duration: 345 ms/);
});
