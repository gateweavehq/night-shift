import assert from "node:assert/strict";
import { test } from "node:test";
import { createGithub } from "../src/github.js";
import { readLedger } from "../src/ledger.js";
import { createRedactor } from "../src/log.js";
import { parseCommentCommand } from "../src/merge.js";
import { SHA, commentEvent, world } from "./fakes/ask-world.js";
import { HOSTILE, assertInert, assertNoMarker, withoutOwnMarker } from "./fakes/github-text.js";

async function asked() {
	const w = world();
	const ask = w.build();
	await ask.afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA });
	return { ...w, ask };
}

const steps = (gateway) => readLedger(gateway.commentsOn(5), { login: "owner" }).map((e) => e.step);
const movedNotes = (gateway) => gateway.commentsOn(7).filter((c) => /A new ask is needed/.test(c.body));

test("/merge from the owner squash-merges the asked head", async () => {
	const { gateway, build } = await asked();
	const out = await build().onIssueComment(commentEvent("/merge"));
	assert.equal(out.result, "merged");
	assert.deepEqual(gateway.state.merges, [{ number: 7, body: { merge_method: "squash", sha: SHA } }]);
	assert.deepEqual(steps(gateway), ["asked", "merged"]);
	// A second /merge finds the issue finished and does nothing.
	assert.equal((await build().onIssueComment(commentEvent("/merge"))).result, "ignored");
	assert.equal(gateway.state.merges.length, 1);
});

test("/merge from another login, with a marker, on another pull request or off a pull request does nothing", async () => {
	const { gateway, build } = await asked();
	gateway.addPull(8);
	const ask = build();
	// Whatever else it holds, a comment whose first line is a command is a command, so this one is none.
	const marked = `Merged? /merge\n\n<!-- night-shift:v1 {"step":"asked","pr":7} -->`;
	for (const event of [
		commentEvent("/merge", { login: "someone-else" }),
		commentEvent("/merge", { sender: "someone-else" }),
		{ ...commentEvent("/merge"), sender: undefined },
		commentEvent(marked),
		commentEvent("Merged? /merge\n"),
		commentEvent("/merge", { number: 8 }),
		commentEvent("/merge", { pull: false }),
		{ ...commentEvent("/merge"), action: "edited" },
		{ ...commentEvent("/merge"), repository: { full_name: "other/repo" } },
	]) {
		assert.equal((await ask.onIssueComment(event)).result, "ignored");
	}
	assert.equal(gateway.state.merges.length, 0);
});

test("the agent's own ask comment is never taken for the owner's /merge", async () => {
	const { gateway, build } = await asked();
	// The ask comment is posted under the owner's login, so only its content tells it apart.
	const own = gateway.commentsOn(7)[0];
	const out = await build().onIssueComment(commentEvent(own.body));
	assert.equal(out.result, "ignored");
	assert.equal(gateway.state.merges.length, 0);
});

test("/close closes the pull request, deletes its branch and records a lesson", async () => {
	const lessons = [];
	const { gateway, build } = await asked();
	const out = await build({ journal: { append: async (e) => lessons.push(e) } }).onIssueComment(commentEvent("/close the tests are too thin"));
	assert.equal(out.result, "closed");
	assert.deepEqual(gateway.state.closed, [7]);
	assert.deepEqual(gateway.state.deletedRefs, ["night-shift/issue-7"]);
	assert.equal(gateway.state.merges.length, 0);
	const declined = readLedger(gateway.commentsOn(5), { login: "owner" }).find((e) => e.step === "declined");
	assert.equal(declined.lesson, "The owner declined the pull request for issue #5: the tests are too thin.");
	assert.equal(lessons.length, 1);
	assert.equal(lessons[0].step, "declined");
	assert.equal(lessons[0].lesson, declined.lesson);
});

test("/close without a reason records a generic lesson", async () => {
	const { gateway, build } = await asked();
	assert.equal((await build().onIssueComment(commentEvent("/close"))).result, "closed");
	const declined = readLedger(gateway.commentsOn(5), { login: "owner" }).find((e) => e.step === "declined");
	assert.equal(declined.lesson, "The owner declined the pull request for issue #5 and gave no reason.");
});

test("/close keeps a reason's own sentence end and adds a period only when it has none", async () => {
	for (const [typed, lesson] of [
		["the demo uses fresh issues.", "The owner declined the pull request for issue #5: the demo uses fresh issues."],
		["not like this!", "The owner declined the pull request for issue #5: not like this!"],
		["why this?", "The owner declined the pull request for issue #5: why this?"],
		["too thin", "The owner declined the pull request for issue #5: too thin."],
	]) {
		const { gateway, build } = await asked();
		assert.equal((await build().onIssueComment(commentEvent(`/close ${typed}`))).result, "closed");
		const declined = readLedger(gateway.commentsOn(5), { login: "owner" }).find((e) => e.step === "declined");
		assert.equal(declined.lesson, lesson);
	}
});

test("a branch of a fork is left alone", async () => {
	const { gateway, build } = await asked();
	gateway.state.pulls.get(7).head.repo.full_name = "someone/fork";
	assert.equal((await build().onIssueComment(commentEvent("/close not this way"))).result, "closed");
	assert.deepEqual(gateway.state.closed, [7]);
	assert.deepEqual(gateway.state.deletedRefs, []);
	const declined = readLedger(gateway.commentsOn(5), { login: "owner" }).find((e) => e.step === "declined");
	assert.match(declined.lesson, /: not this way\.$/);
});

test("a moved head ends in a comment, not a merge", async () => {
	const { gateway, build } = await asked();
	gateway.moveHead(7, "c".repeat(40));
	const ask = build();
	assert.equal((await ask.onIssueComment(commentEvent("/merge"))).result, "head-moved");
	assert.equal(gateway.state.merges.length, 0);
	assert.equal(movedNotes(gateway).length, 1);
	assert.match(movedNotes(gateway)[0].body, /moved from aaaaaaa to ccccccc/);
	// Every /merge that cannot complete gets its own note, and each note names the command it answers.
	await ask.onIssueComment(commentEvent("/merge"));
	assert.equal(movedNotes(gateway).length, 2);
	assert.deepEqual(steps(gateway), ["asked"]);
});

test("a head that moves during the merge also ends in the comment", async () => {
	const { gateway, build } = await asked();
	gateway.state.mergeStatus = 409;
	assert.equal((await build().onIssueComment(commentEvent("/merge"))).result, "head-moved");
	assert.equal(movedNotes(gateway).length, 1);
	assert.deepEqual(steps(gateway), ["asked"]);
});

test("a refusal by GitHub is reported and the ask stays open", async () => {
	const { gateway, build } = await asked();
	gateway.state.mergeStatus = 405;
	assert.deepEqual(await build().onIssueComment(commentEvent("/merge")), { result: "refused", status: 405 });
	assert.match(gateway.commentsOn(7).at(-1).body, /refused the merge with status 405/);
	assert.deepEqual(steps(gateway), ["asked"]);
	gateway.state.mergeStatus = 200;
	assert.equal((await build().onIssueComment(commentEvent("/merge"))).result, "merged");
});

test("a merge that went through but was not recorded is recorded on the next answer", async () => {
	const { gateway, build } = await asked();
	gateway.state.pulls.get(7).merged = true;
	gateway.state.pulls.get(7).state = "closed";
	assert.equal((await build().onIssueComment(commentEvent("/merge"))).result, "already-merged");
	assert.deepEqual(steps(gateway), ["asked", "merged"]);
	assert.equal(gateway.state.merges.length, 0);
});

test("a branch that cannot be deleted keeps the decline open until it is gone", async () => {
	const { gateway, build } = await asked();
	gateway.state.deleteStatus = 422;
	assert.equal((await build().onIssueComment(commentEvent("/close"))).result, "cleanup-pending");
	assert.deepEqual(steps(gateway), ["asked"]);
	assert.deepEqual(gateway.state.closed, [7]);
	const notes = () => gateway.commentsOn(7).filter((c) => /could not be deleted/.test(c.body));
	assert.equal(notes().length, 1);
	// Answering again tries again, and the new command gets its own note.
	assert.equal((await build().onIssueComment(commentEvent("/close"))).result, "cleanup-pending");
	assert.equal(notes().length, 2);
	gateway.state.deleteStatus = null;
	assert.equal((await build().onIssueComment(commentEvent("/close"))).result, "closed");
	assert.deepEqual(gateway.state.deletedRefs, ["night-shift/issue-7"]);
	assert.deepEqual(steps(gateway), ["asked", "declined"]);
});

test("a 422 for a branch that is already gone counts as deleted", async () => {
	const { gateway, build } = await asked();
	gateway.state.refs.clear();
	assert.equal((await build().onIssueComment(commentEvent("/close"))).result, "closed");
	assert.deepEqual(steps(gateway), ["asked", "declined"]);
});

test("another failure to delete the branch is an error and records no decline", async () => {
	const { gateway, build } = await asked();
	gateway.state.deleteStatus = 403;
	await assert.rejects(build().onIssueComment(commentEvent("/close")), /status 403/);
	assert.deepEqual(steps(gateway), ["asked"]);
});

test("the parser reads only the first line", () => {
	assert.deepEqual(parseCommentCommand("/merge"), { action: "merge", reason: "" });
	assert.deepEqual(parseCommentCommand("\n  /close\nwrong approach"), { action: "close", reason: "wrong approach" });
	assert.equal(parseCommentCommand("/mergefoo"), null);
	assert.equal(parseCommentCommand("please /merge"), null);
	// The first line decides, whatever else the comment holds: a command is never a note.
	assert.deepEqual(parseCommentCommand("/merge\n<!-- night-shift:v1 {} -->"), { action: "merge", reason: "" });
	// Email replies are not answers.
	assert.equal(parseCommentCommand("YES 4f2a"), null);
	assert.equal(parseCommentCommand("NO"), null);
});

test("the parser splits lines on every terminator, U+2028 and U+2029 included", () => {
	for (const text of ["/merge\r\nlater", "/merge\rlater", "/merge\u2028now please", "/merge\u2029now", "\u2028/merge\u2029"]) {
		assert.deepEqual(parseCommentCommand(text), { action: "merge", reason: "" }, JSON.stringify(text));
	}
	assert.deepEqual(parseCommentCommand("/merge now please"), { action: "merge-with-text", reason: "" });
	assert.deepEqual(parseCommentCommand("/MERGE\tnow"), { action: "merge-with-text", reason: "" });
	// Text after /close is still the reason, on its line and below it.
	assert.deepEqual(parseCommentCommand("/close too thin\u2028and slow"), { action: "close", reason: "too thin and slow" });
	assert.deepEqual(parseCommentCommand("/CLOSE\r\nwrong approach"), { action: "close", reason: "wrong approach" });
	// Anything else is no command.
	for (const text of ["/merged", "/mergefoo", "/merge.", "/merge?", "/merge ", "/closed", "merge"]) {
		const out = parseCommentCommand(text);
		assert.ok(out === null || out.action === "merge", JSON.stringify(text));
	}
	for (const text of ["/merged", "/mergefoo", "/merge.", "/merge?", "/closed", "merge"]) {
		assert.equal(parseCommentCommand(text), null, JSON.stringify(text));
	}
});

test("/merge alone on its first line merges, in any letter case and with whitespace around it", async () => {
	for (const text of ["/merge", "/MERGE", "  /merge  ", "\n\n/Merge\n", "/merge\r\nthanks, later", "/merge\u2028later"]) {
		const { gateway, build } = await asked();
		assert.equal((await build().onIssueComment(commentEvent(text))).result, "merged", JSON.stringify(text));
		assert.equal(gateway.state.merges.length, 1, JSON.stringify(text));
	}
});

const notAlone = (gateway) => gateway.commentsOn(7).filter((c) => /^Not merged: a merge needs `\/merge` alone/.test(c.body));

test("/merge with more text on its line is answered with a note and is not carried out", async () => {
	for (const text of ["/merge later", "/merge after CI", "/MERGE\tnow", "/merge now please\r\n/merge", "/merge now\u2028/merge", "  /merge   later  "]) {
		const { gateway, build } = await asked();
		const out = await build().onIssueComment(commentEvent(text));
		assert.equal(out.result, "not-alone", JSON.stringify(text));
		assert.deepEqual(gateway.state.merges, [], JSON.stringify(text));
		assert.deepEqual(gateway.state.closed, [], JSON.stringify(text));
		assert.deepEqual(steps(gateway), ["asked"], JSON.stringify(text));
		const notes = notAlone(gateway);
		assert.equal(notes.length, 1, JSON.stringify(text));
		assert.match(notes[0].body, /first line/);
		assert.match(notes[0].body, /Nothing was done/);
		assert.match(notes[0].body, /<!-- night-shift:note \{"answers":\d+\} -->$/);
	}
});

test("after the note for a hedged /merge, a plain /merge merges and the hedged one is not used again", async () => {
	const { gateway, build } = await asked();
	const hedged = gateway.comment(7, "owner", "/merge later");
	// A restart finds the command, answers it once and merges nothing.
	assert.deepEqual(await build().scan(), [{ pullRequest: 7, result: "not-alone" }]);
	assert.equal(notAlone(gateway).length, 1);
	assert.equal(JSON.parse(/night-shift:note (\{.*\})/.exec(notAlone(gateway)[0].body)[1]).answers, hedged.id);
	// The same command is not answered again, by a scan or by another hint.
	assert.deepEqual(await build().scan(), []);
	assert.equal(notAlone(gateway).length, 1);
	assert.deepEqual(gateway.state.merges, []);
	// A plain /merge after it counts.
	assert.equal((await build().onIssueComment(commentEvent("/merge"))).result, "merged");
	assert.equal(gateway.state.merges.length, 1);
	assert.deepEqual(steps(gateway), ["asked", "merged"]);
});

test("/merged, /merge? and /merge. are no command: nothing merges and nothing is posted", async () => {
	const { gateway, build } = await asked();
	const before = gateway.commentsOn(7).length;
	for (const text of ["/merged", "/merge?", "/merge.", "/mergefoo"]) {
		const out = await build().onIssueComment(commentEvent(text));
		assert.deepEqual(out, { result: "ignored", reason: "not a command" }, text);
	}
	assert.deepEqual(gateway.state.merges, []);
	// Only the four comments the events stored.
	assert.equal(gateway.commentsOn(7).length, before + 4);
	assert.equal(notAlone(gateway).length, 0);
});

test("/close with text after it still closes, with the text as the reason", async () => {
	const { gateway, build } = await asked();
	assert.equal((await build().onIssueComment(commentEvent("/close not now\u2028too risky"))).result, "closed");
	const declined = readLedger(gateway.commentsOn(5), { login: "owner" }).find((e) => e.step === "declined");
	assert.equal(declined.lesson, "The owner declined the pull request for issue #5: not now too risky.");
});

const NO_ANSWER = { result: "ignored", reason: "no new answer from the owner" };

test("a signed /merge that GitHub does not hold as the owner's command does not merge", async () => {
	const { gateway, build } = await asked();
	const ask = build();
	for (const event of [
		// GitHub holds it by another login.
		commentEvent("/merge", { shown: { login: "someone-else" } }),
		// GitHub holds a comment that is no command.
		commentEvent("/merge", { shown: { body: "thanks" } }),
		// GitHub does not hold it at all.
		commentEvent("/merge", { shown: null }),
		// GitHub holds it on another pull request.
		commentEvent("/merge", { shown: { number: 8 } }),
	]) {
		assert.deepEqual(await ask.onIssueComment(event), NO_ANSWER);
	}
	assert.deepEqual(gateway.state.merges, []);
	assert.deepEqual(gateway.state.closed, []);
	assert.deepEqual(steps(gateway), ["asked"]);
});

const FAST = { delays: [1, 1], sleep: async () => {} };
const flaky = (gateway, failures, status = 503) => {
	let left = failures;
	return { call: (provider, method, path, ...rest) => (method === "GET" && path.includes("/issues/7/comments") && left-- > 0 ? Promise.resolve({ status, data: {} }) : gateway.call(provider, method, path, ...rest)) };
};

test("a listing that fails once with a 503 is read again and the /merge goes through", async () => {
	const { gateway, build } = await asked();
	const event = commentEvent("/merge");
	assert.equal((await build({ gateway: flaky(gateway, 1), retry: FAST }).onIssueComment(event)).result, "merged");
	assert.equal(gateway.state.merges.length, 1);
});

test("a listing that fails every time leaves the command unanswered, with a warning, for the next hint or scan", async () => {
	const { gateway, build } = await asked();
	const event = commentEvent("/merge");
	const warned = [];
	const log = { info() {}, error() {}, warn: (message) => warned.push(message) };
	const out = await build({ gateway: flaky(gateway, 99), retry: FAST, log }).onIssueComment(event);
	assert.deepEqual(out, { result: "ignored", reason: "GitHub could not be read" });
	assert.equal(warned.filter((message) => /could not be read/.test(message)).length, 1);
	assert.deepEqual(gateway.state.merges, []);
	assert.deepEqual(steps(gateway), ["asked"]);
	// A 4xx is not retried, and also leaves it for later.
	assert.equal((await build({ gateway: flaky(gateway, 99, 404), retry: FAST, log }).onIssueComment(event)).result, "ignored");
	// The next hint, once GitHub answers, merges: nothing was answered.
	assert.equal((await build().onIssueComment(event)).result, "merged");
});

// ---- an answer that came while the service was away ----

const SECRET = "9f3c1b7ad25e46808fb1c7d3e5a2940b6d18c3f7a5e2b9046c1d8f3a7e5b2c90";

test("both the webhook path and the scan skip an ask on a closed or unlabelled issue", async () => {
	for (const mutate of ["closed", "unlabelled"]) {
		const { gateway, build, ask } = await asked();
		const issue = gateway.state.issues.find((entry) => entry.number === 5);
		if (mutate === "closed") issue.state = "closed";
		else issue.labels = [];
		gateway.comment(7, "owner", "/merge");
		// This is the same process that asked, so its in-memory pull-to-issue shortcut is populated.
		// It still re-checks the issue, so the shortcut cannot widen the shared scope.
		assert.equal((await ask.onIssueComment(commentEvent("/merge"))).result, "ignored");
		assert.deepEqual(await build().scan(), []);
		assert.deepEqual(gateway.state.merges, [], mutate);
		assert.deepEqual(steps(gateway), ["asked"], mutate);
	}
});

test("a /merge posted while the service was down merges after the restart, pinned to the asked head", async () => {
	const { gateway, build } = await asked();
	gateway.comment(7, "owner", "/merge");
	assert.deepEqual(await build().scan(), [{ pullRequest: 7, result: "merged" }]);
	assert.deepEqual(gateway.state.merges, [{ number: 7, body: { merge_method: "squash", sha: SHA } }]);
	assert.deepEqual(steps(gateway), ["asked", "merged"]);
});

test("the scan ignores another login, a comment older than the ask and a comment with a marker", async () => {
	const early = world();
	early.gateway.comment(7, "owner", "/merge");
	await early.build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA });
	assert.deepEqual(await early.build().scan(), []);

	const { gateway, build } = await asked();
	gateway.comment(7, "someone-else", "/merge");
	gateway.comment(7, "owner", `Merged? /merge\n\n<!-- night-shift:v1 {"step":"asked","pr":7} -->`);
	gateway.comment(7, "owner", "thanks for the work");
	assert.deepEqual(await build().scan(), []);
	assert.deepEqual(gateway.state.merges, []);
	assert.deepEqual(steps(gateway), ["asked"]);
});

test("the scan takes the newest command, and a comment that is no command does not hide an earlier one", async () => {
	const closing = await asked();
	closing.gateway.comment(7, "owner", "/merge");
	closing.gateway.comment(7, "owner", "/close not now");
	assert.deepEqual(await closing.build().scan(), [{ pullRequest: 7, result: "closed" }]);
	assert.deepEqual(closing.gateway.state.merges, []);

	const merging = await asked();
	merging.gateway.comment(7, "owner", "/close");
	merging.gateway.comment(7, "owner", "/merge");
	merging.gateway.comment(7, "owner", "thanks");
	assert.deepEqual(await merging.build().scan(), [{ pullRequest: 7, result: "merged" }]);
});

test("running the scan twice merges once, and a moved head is noted once", async () => {
	const done = await asked();
	done.gateway.comment(7, "owner", "/merge");
	assert.equal((await done.build().scan()).length, 1);
	assert.deepEqual(await done.build().scan(), []);
	assert.equal(done.gateway.state.merges.length, 1);

	const moved = await asked();
	moved.gateway.comment(7, "owner", "/merge");
	moved.gateway.moveHead(7, "c".repeat(40));
	assert.equal((await moved.build().scan())[0].result, "head-moved");
	// The note that says so is newer than the command, so the command is not used again.
	assert.deepEqual(await moved.build().scan(), []);
	assert.deepEqual(moved.gateway.state.merges, []);
	assert.equal(movedNotes(moved.gateway).length, 1);
});

test("a /close reason is redacted before it is cut to length", async () => {
	const { gateway, build } = await asked();
	const lessons = [];
	const redact = createRedactor({ secrets: [SECRET] });
	// The secret starts after 181 characters, so a cut at 200 would leave 16 characters of it.
	await build({ redact, journal: { append: async (e) => lessons.push(e) } }).onIssueComment(commentEvent(`/close ${"x".repeat(180)} ${SECRET}`));
	// The owner's own comment is on GitHub as they typed it. What Night Shift wrote is checked.
	const text = JSON.stringify([gateway.commentsOn(5), gateway.commentsOn(7).filter((c) => !c.body.startsWith("/close")), lessons]);
	for (let i = 0; i + 8 <= SECRET.length; i++) assert.equal(text.includes(SECRET.slice(i, i + 8)), false, `piece at ${i}`);
	assert.match(text, /\[redacted\]/);
});

// ---- the decision is made from a fresh read, inside the lock ----

test("a /merge posted between the ask comment and the asked entry merges once asked is recorded", async () => {
	const { gateway, build } = world();
	// The service stops after the ask comment went out and before the record on the issue was written.
	gateway.state.failIssueComments = 1;
	await assert.rejects(build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA }), /status 422/);
	assert.equal(gateway.commentsOn(7).length, 1);
	assert.deepEqual(steps(gateway), []);

	gateway.comment(7, "owner", "/merge");
	// The start-up scan cannot see an ask that is not recorded yet.
	assert.deepEqual(await build().scan(), []);
	assert.deepEqual(gateway.state.merges, []);

	// The job that records it again checks the pull request right after, once.
	assert.deepEqual(await build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA }), { asked: true });
	assert.deepEqual(gateway.state.merges, [{ number: 7, body: { merge_method: "squash", sha: SHA } }]);
	assert.deepEqual(steps(gateway), ["asked", "merged"]);
	assert.equal(gateway.commentsOn(7).filter((c) => /asks once/.test(c.body)).length, 1);
});

test("an answered command is never used again: a refused /merge is not retried by a restart, and a new /merge after the note merges", async () => {
	const { gateway, build } = await asked();
	gateway.state.mergeStatus = 405;
	gateway.comment(7, "owner", "/merge");
	assert.deepEqual(await build().scan(), [{ pullRequest: 7, result: "refused", status: 405 }]);
	const notes = () => gateway.commentsOn(7).filter((c) => /Not merged: GitHub refused/.test(c.body));
	assert.equal(notes().length, 1);
	assert.match(notes()[0].body, /<!-- night-shift:note \{"answers":\d+\} -->$/);

	// A restart, with GitHub willing now: the old /merge was answered, so nothing happens.
	gateway.state.mergeStatus = 200;
	assert.deepEqual(await build().scan(), []);
	assert.deepEqual(await build().onIssueComment(commentEvent("/merge", { shown: null })), NO_ANSWER);
	assert.equal(gateway.state.merges.length, 1, "only the refused attempt");
	assert.deepEqual(steps(gateway), ["asked"]);

	// A new /merge, newer than the note, is acted on.
	gateway.comment(7, "owner", "/merge");
	assert.deepEqual(await build().scan(), [{ pullRequest: 7, result: "merged" }]);
	assert.equal(gateway.state.merges.length, 2);
	assert.deepEqual(steps(gateway), ["asked", "merged"]);
});

test("the refusal note is posted even when the listing of comments fails", async () => {
	const { gateway, build } = await asked();
	gateway.state.mergeStatus = 405;
	gateway.comment(7, "owner", "/merge");
	let listings = 0;
	// The first listing is the check's own read. Every later one fails.
	const flaky = {
		call: (provider, method, path, ...rest) =>
			method === "GET" && path.includes("/issues/7/comments") && ++listings > 1 ? Promise.resolve({ status: 503, data: {} }) : gateway.call(provider, method, path, ...rest),
	};
	assert.deepEqual(await build({ gateway: flaky, retry: { delays: [], sleep: async () => {} } }).scan(), [{ pullRequest: 7, result: "refused", status: 405 }]);
	assert.equal(gateway.commentsOn(7).filter((c) => /Not merged: GitHub refused/.test(c.body)).length, 1);
});

test("two scans interleaved so that the first read before the second merged make one merge and one merged entry", async () => {
	const { gateway, build } = await asked();
	gateway.comment(7, "owner", "/merge");
	// The first scan has read the ledger of the issue, and is held back there.
	let release;
	const gate = new Promise((resolve) => (release = resolve));
	let held = false;
	const slow = {
		call: async (provider, method, path, ...rest) => {
			const res = await gateway.call(provider, method, path, ...rest);
			if (method === "GET" && path.includes("/issues/5/comments") && !held) {
				held = true;
				await gate;
			}
			return res;
		},
	};
	const first = build({ gateway: slow }).scan();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(held, true);
	assert.deepEqual(await build().scan(), [{ pullRequest: 7, result: "merged" }]);
	release();
	assert.deepEqual(await first, []);
	assert.equal(gateway.state.merges.length, 1);
	assert.deepEqual(steps(gateway), ["asked", "merged"]);
});

// ---- a note names the command it answers ----

test("each /merge on a moved head gets its own note, and when the head returns an answered command merges nothing", async () => {
	const { gateway, build } = await asked();
	gateway.moveHead(7, "c".repeat(40));
	gateway.comment(7, "owner", "/merge");
	assert.deepEqual(await build().scan(), [{ pullRequest: 7, result: "head-moved" }]);
	gateway.comment(7, "owner", "/merge");
	assert.deepEqual(await build().scan(), [{ pullRequest: 7, result: "head-moved" }]);
	assert.equal(movedNotes(gateway).length, 2);
	const answered = movedNotes(gateway).map((c) => JSON.parse(/night-shift:note (\{.*\})/.exec(c.body)[1]).answers);
	assert.equal(new Set(answered).size, 2, "each note answers its own command");

	// The branch returns to the asked head. Both /merge comments were answered, so nothing is merged.
	gateway.moveHead(7, SHA);
	assert.deepEqual(await build().scan(), []);
	assert.deepEqual(gateway.state.merges, []);
	// A new /merge is acted on.
	gateway.comment(7, "owner", "/merge");
	assert.deepEqual(await build().scan(), [{ pullRequest: 7, result: "merged" }]);
});

test("a /close posted while a /merge is being refused is not hidden by the refusal note", async () => {
	const { gateway, build } = await asked();
	gateway.state.mergeStatus = 405;
	const merging = commentEvent("/merge");
	// The owner changes their mind while GitHub is still answering the merge.
	const during = {
		call: async (provider, method, path, ...rest) => {
			if (method === "PUT" && path.endsWith("/merge")) gateway.comment(7, "owner", "/close not now");
			return gateway.call(provider, method, path, ...rest);
		},
	};
	assert.equal((await build({ gateway: during }).onIssueComment(merging)).result, "refused");
	assert.deepEqual(gateway.state.closed, []);
	// The note answers the /merge only, so the /close above it is acted on.
	assert.deepEqual(await build().scan(), [{ pullRequest: 7, result: "closed" }]);
	assert.deepEqual(gateway.state.closed, [7]);
	assert.deepEqual(steps(gateway), ["asked", "declined"]);
});

test("a marker quoted inside the owner's comment does not hide the owner's /merge", async () => {
	const { gateway, build } = await asked();
	gateway.comment(7, "owner", "/merge");
	gateway.comment(7, "owner", 'I tried this:\n```\n<!-- night-shift:note {"answers":999999} -->\n```\nand it did nothing');
	assert.deepEqual(await build().scan(), [{ pullRequest: 7, result: "merged" }]);
});

test("a marker inside an unclosed fence does not hide the owner's /merge", async () => {
	const { gateway, build } = await asked();
	gateway.comment(7, "owner", "/merge");
	gateway.comment(7, "owner", 'The output ended here:\n```text\n<!-- night-shift:note {"answers":999999} -->');
	assert.deepEqual(await build().scan(), [{ pullRequest: 7, result: "merged" }]);
});

// ---- the comments are read from the last page backwards ----

test("a comment deleted between two page reads does not hide the note, and a /merge it answered is not merged", async () => {
	const w = world();
	const { gateway } = w;
	gateway.comment(7, "someone-else", "hello");
	await w.build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA });
	const command = gateway.comment(7, "owner", "/merge");
	gateway.comment(7, "owner", `Not merged: GitHub refused the merge.

<!-- night-shift:note ${JSON.stringify({ answers: command.id })} -->`);
	gateway.comment(7, "someone-else", "x");
	gateway.comment(7, "someone-else", "y");
	// Three comments a page: [hello, ask, /merge] [note, x, y]. After the first page is read, the oldest one is deleted,
	// which moves the note onto the page that was already read.
	gateway.state.afterListing.push({ number: 7, run: () => gateway.state.comments.set(7, gateway.state.comments.get(7).filter((c) => c.body !== "hello")) });
	const github = createGithub({ gateway, repo: "acme/widgets", perPage: 3 });
	assert.deepEqual(await w.build({ github }).scan(), []);
	assert.deepEqual(gateway.state.merges, []);
	assert.equal(gateway.state.afterListing.length, 0, "the deletion did happen between page reads");
});

test("a list over several pages finds the newest command, and stops at the ask", async () => {
	const w = world();
	const { gateway } = w;
	for (let i = 0; i < 6; i++) gateway.comment(7, "someone-else", `old ${i}`);
	await w.build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA });
	gateway.comment(7, "owner", "/merge");
	const github = createGithub({ gateway, repo: "acme/widgets", perPage: 2 });
	gateway.state.listings.length = 0;
	assert.deepEqual(await w.build({ github }).scan(), [{ pullRequest: 7, result: "merged" }]);
	// 8 comments, 2 a page: the first page tells where the last is, the last page holds the ask and the command.
	assert.deepEqual(gateway.state.listings.filter((l) => l.number === 7).map((l) => l.page), [1, 4]);
});

// ---- a command is never a note, and a marker must be the exact last line ----

test("a Link header with next and no last is followed to the end, so a newer /close is seen", async () => {
	const w = world();
	const { gateway } = w;
	await w.build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA });
	gateway.comment(7, "owner", "/merge");
	gateway.comment(7, "owner", "/close not now");
	// Two a page: [ask, /merge] [/close]. The header of the first page has `next` and no `last`.
	gateway.state.omitLast = true;
	const github = createGithub({ gateway, repo: "acme/widgets", perPage: 2 });
	gateway.state.listings.length = 0;
	assert.deepEqual(await w.build({ github }).scan(), [{ pullRequest: 7, result: "closed" }]);
	assert.deepEqual(gateway.state.merges, []);
	assert.deepEqual(gateway.state.listings.filter((l) => l.number === 7).map((l) => l.page).slice(0, 2), [1, 2]);
});

test("a /close that quotes a marker is still the owner's command, so it closes instead of letting the /merge before it merge", async () => {
	const fenced = await asked();
	fenced.gateway.comment(7, "owner", "/merge");
	fenced.gateway.comment(7, "owner", '/close not this way\n```\n<!-- night-shift:note {"answers":999999} -->\n```');
	assert.deepEqual(await fenced.build().scan(), [{ pullRequest: 7, result: "closed" }]);
	assert.deepEqual(fenced.gateway.state.merges, []);

	// Even when the marker is the last line of the comment.
	const last = await asked();
	last.gateway.comment(7, "owner", "/merge");
	last.gateway.comment(7, "owner", '/close\n<!-- night-shift:note {"answers":999999} -->');
	assert.deepEqual(await last.build().scan(), [{ pullRequest: 7, result: "closed" }]);
	assert.deepEqual(last.gateway.state.merges, []);
});

test("every ask and note Night Shift writes starts with text that is not a command", async () => {
	const { gateway, build } = await asked();
	gateway.moveHead(7, "c".repeat(40));
	gateway.comment(7, "owner", "/merge");
	await build().scan();
	gateway.moveHead(7, SHA);
	gateway.state.mergeStatus = 405;
	gateway.comment(7, "owner", "/merge");
	await build().scan();
	gateway.state.mergeStatus = 200;
	gateway.state.deleteStatus = 422;
	gateway.comment(7, "owner", "/close");
	await build().scan();
	const written = gateway.commentsOn(7).filter((c) => /<!-- night-shift:/.test(c.body));
	assert.ok(written.length >= 4, "the ask and three notes");
	for (const comment of written) assert.equal(parseCommentCommand(comment.body), null, comment.body.split("\n")[0]);
});


test("a note marker is found across every line terminator", async () => {
	for (const terminator of ["\r\n", "\n", "\r", "\u2028", "\u2029"]) {
		const { gateway, build } = await asked();
		const command = gateway.comment(7, "owner", "/merge");
		const note = `<!-- night-shift:note ${JSON.stringify({ answers: command.id })} -->`;
		gateway.comment(7, "owner", `Not merged: already answered${terminator}${note}${terminator}   `);
		await build().scan();
		assert.deepEqual(gateway.state.merges, [], JSON.stringify(terminator));
	}
});

test("a marker line that is indented is a code example, not a note", async () => {
	const { gateway, build } = await asked();
	const command = gateway.comment(7, "owner", "/merge");
	gateway.comment(7, "owner", `An example of a note:\n\n    <!-- night-shift:note ${JSON.stringify({ answers: command.id })} -->`);
	assert.deepEqual(await build().scan(), [{ pullRequest: 7, result: "merged" }]);
});

test("the owner's yes and no each leave one log line with the issue, the step and the pull request", async () => {
	for (const [command, step] of [["/merge", "merged"], ["/close too thin", "declined"]]) {
		const lines = [];
		const { build } = await asked();
		const log = { info: (message, fields) => lines.push({ message, ...fields }), warn() {}, error() {} };
		await build({ log }).onIssueComment(commentEvent(command));
		const ledgerLog = lines.filter((l) => l.message.startsWith("ledger: "));
		assert.deepEqual(ledgerLog, [{ message: `ledger: ${step}`, issue: 5, step, pullRequest: 7 }]);
		assert.equal(JSON.stringify(ledgerLog).includes("too thin"), false);
	}
});

test("a log writer that throws never makes the merge or the decline post its record twice", async () => {
	for (const [command, step] of [["/merge", "merged"], ["/close too thin", "declined"]]) {
		const { gateway, build } = await asked();
		const log = { info(message) { if (message.startsWith("ledger: ")) throw new Error("log is broken"); }, warn() {}, error() {} };
		await build({ log }).onIssueComment(commentEvent(command));
		assert.deepEqual(steps(gateway), ["asked", step]);
		assert.equal(gateway.commentsOn(5).filter((c) => c.body.includes(`"step":"${step}"`)).length, 1);
	}
});

test("a 503 after GitHub saved the merged or declined record is retried with the default delays, and logged once", async () => {
	for (const [command, step] of [["/merge", "merged"], ["/close too thin", "declined"]]) {
		const { gateway, build } = await asked();
		const lines = [];
		const log = { info: (message, fields) => lines.push({ message, ...fields }), warn() {}, error() {} };
		const call = gateway.call;
		let lost = true;
		gateway.call = async (provider, method, route, body, ...rest) => {
			const res = await call(provider, method, route, body, ...rest);
			if (lost && method === "POST" && route.endsWith("/issues/5/comments") && String(body?.body).includes(`"step":"${step}"`)) {
				lost = false;
				return { status: 503, data: "lost" };
			}
			return res;
		};
		await build({ log }).onIssueComment(commentEvent(command));
		assert.deepEqual(steps(gateway), ["asked", step]);
		assert.equal(lines.filter((l) => l.message === `ledger: ${step}`).length, 1);
	}
});

test("< and @ in a merge note leave no live tag, comment, autolink or mention, and no marker", async () => {
	for (const text of HOSTILE) {
		const { gateway, build } = await asked();
		const call = gateway.call;
		gateway.call = async (provider, method, path, ...rest) =>
			method === "PUT" && path.endsWith("/pulls/7/merge") ? { status: 405, data: { message: `Refused ${text}` } } : call(provider, method, path, ...rest);
		assert.equal((await build().onIssueComment(commentEvent("/merge"))).result, "refused");
		const note = gateway.commentsOn(7).at(-1).body;
		assert.match(note, /^Not merged: GitHub refused the merge with status 405 \(Refused /);
		const shown = withoutOwnMarker(note);
		assertInert(shown, JSON.stringify(text));
		assertNoMarker(shown, JSON.stringify(text));
		assert.equal(shown.includes("&lt;"), false);
	}
});

test("a /close reason is shown with word joiners, and the lesson in the ledger keeps its old form", async () => {
	for (const text of HOSTILE) {
		const { gateway, build } = await asked();
		assert.equal((await build().onIssueComment(commentEvent(`/close because ${text}`))).result, "closed");
		const comment = gateway.commentsOn(5).at(-1).body;
		const shown = withoutOwnMarker(comment);
		assert.match(shown, /^Closed on the owner's no \(comment\)\. Lesson recorded: The owner declined the pull request for issue #5: because /);
		assertInert(shown, JSON.stringify(text));
		assertNoMarker(shown, JSON.stringify(text));
		const declined = readLedger(gateway.commentsOn(5), { login: "owner" }).find((e) => e.step === "declined");
		assert.equal(declined.lesson, `The owner declined the pull request for issue #5: because ${text.replaceAll("<", "&lt;")}${/[.!?]$/.test(text) ? "" : "."}`);
	}
});
