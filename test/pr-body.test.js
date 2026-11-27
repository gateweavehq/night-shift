import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDuration, renderPullRequestBody } from "../src/pr-body.js";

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
		assert.doesNotMatch(body, /^(?:- |\d+\. )item/m, JSON.stringify(text));
	}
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
