import assert from "node:assert/strict";
import { test } from "node:test";
import { claimIssue, isFinal, marker, readLedger } from "../src/ledger.js";

const bot = { login: "night-shift-bot" };
const comment = (id, login, body) => ({ id, user: { login }, body });

test("marker is one HTML comment line that readLedger can parse", () => {
	const line = marker("claimed", { attempt: 1 });
	assert.equal(line, '<!-- night-shift:v1 {"step":"claimed","attempt":1} -->');
	const [entry] = readLedger([comment(9, "night-shift-bot", `Picked up.\n\n${line}`)], bot);
	assert.deepEqual(entry, { step: "claimed", attempt: 1, commentId: 9 });
});

test("marker survives text that would close an HTML comment", () => {
	const line = marker("attempt-failed", { lesson: "a --> b --- c" });
	assert.equal(line.split("\n").length, 1);
	assert.equal(line.slice("<!-- ".length, -" -->".length).includes("--"), false);
	const [entry] = readLedger([comment(1, "night-shift-bot", line)], bot);
	assert.equal(entry.lesson, "a --> b --- c");
});

test("marker rejects an unknown step and keeps its own step name", () => {
	assert.throws(() => marker("nonsense"), /unknown ledger step/);
	assert.equal(JSON.parse(marker("green", { step: "merged" }).slice(20, -4)).step, "green");
});

test("readLedger trusts only comments by the agent login", () => {
	const forged = marker("merged", { pr: 1 });
	const entries = readLedger(
		[
			comment(1, "someone-else", forged),
			comment(2, "Night-Shift-Bot", marker("claimed", { attempt: 1 })),
			comment(3, "night-shift-bot", "no marker here"),
			comment(4, "night-shift-bot", `${marker("green")}\nfollowed by text`),
			comment(5, "night-shift-bot", "<!-- night-shift:v1 {not json} -->"),
			comment(6, "night-shift-bot", marker("checkpoint", { id: "v12" })),
		],
		bot,
	);
	assert.deepEqual(entries.map((e) => [e.commentId, e.step]), [[2, "claimed"], [6, "checkpoint"]]);
	assert.deepEqual(readLedger([comment(1, "night-shift-bot", marker("claimed"))], { login: "" }), []);
});

test("isFinal sees merged, declined and gave-up only", () => {
	assert.equal(isFinal([{ step: "claimed" }, { step: "green" }]), false);
	for (const step of ["merged", "declined", "gave-up"]) assert.equal(isFinal([{ step: "claimed" }, { step }]), true);
});

// A GitHub whose next comment post can be made to save the comment and then fail ("lost"), or to let another
// claimant in first and then fail without saving ("race").
function claimWorld() {
	const comments = [];
	const lines = [];
	const log = { info: (message, fields) => lines.push({ message, ...fields }), warn() {}, error() {} };
	const next = { mode: null, during: null };
	const github = {
		listComments: async () => comments.map((c) => ({ ...c })),
		createComment: async (_number, body) => {
			const { mode, during } = next;
			next.mode = null;
			if (mode === "race") {
				await during();
				throw serverError();
			}
			const saved = { id: comments.length + 1, user: { login: bot.login }, body };
			comments.push(saved);
			if (mode === "lost") throw serverError();
			return saved;
		},
	};
	const retry = { delays: [0], sleep: async () => {} };
	const claim = (token) => claimIssue({ github, login: bot.login, number: 5, retry, log, token });
	return { comments, lines, next, claim };
}

const claimedLines = (lines) => lines.filter((l) => l.message === "ledger: claimed");
const serverError = () => Object.assign(new Error("GitHub POST failed with status 503"), { status: 503 });

test("a claim whose response was lost is found by its token: one comment, one log line, posted", async () => {
	const w = claimWorld();
	w.next.mode = "lost";
	const result = await w.claim("token-a");
	assert.equal(result.posted, true);
	assert.equal(w.comments.length, 1);
	assert.equal(claimedLines(w.lines).length, 1);
	assert.match(w.comments[0].body, /"claim":"token-a"/);
});

test("a claim saved by another claimant while ours failed is not adopted: one comment, one log line, not posted", async () => {
	const w = claimWorld();
	w.next.mode = "race";
	// The other claimant saves and logs its claim while our post fails without saving.
	w.next.during = async () => assert.equal((await w.claim("token-b")).posted, true);
	const result = await w.claim("token-a");
	assert.equal(result.posted, false);
	assert.equal(w.comments.length, 1);
	assert.match(w.comments[0].body, /"claim":"token-b"/);
	assert.equal(claimedLines(w.lines).length, 1);
});

test("a claim from before the token counts as somebody else's", async () => {
	const w = claimWorld();
	w.comments.push({ id: 1, user: { login: bot.login }, body: `Night Shift picked this up.

${marker("claimed", { attempt: 1 })}` });
	assert.equal((await w.claim("token-a")).posted, false);
	assert.equal(claimedLines(w.lines).length, 0);
});
