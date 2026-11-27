import assert from "node:assert/strict";
import { test } from "node:test";
import { readLedger } from "../src/ledger.js";
import { createRedactor } from "../src/log.js";
import { parseCommentCommand } from "../src/merge.js";
import { SHA, commentEvent, world } from "./fakes/ask-world.js";

async function asked() {
	const w = world();
	await w.build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA });
	return w;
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
	const marked = `/merge\n\n<!-- night-shift:v1 {"step":"asked","pr":7} -->`;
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
	// Answering again does not repeat the comment.
	await ask.onIssueComment(commentEvent("/merge"));
	assert.equal(movedNotes(gateway).length, 1);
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
	// Answering again tries again, without a second note.
	assert.equal((await build().onIssueComment(commentEvent("/close"))).result, "cleanup-pending");
	assert.equal(notes().length, 1);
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
	assert.equal(parseCommentCommand("/merge\n<!-- night-shift:v1 {} -->"), null);
	// Email replies are not answers.
	assert.equal(parseCommentCommand("YES 4f2a"), null);
	assert.equal(parseCommentCommand("NO"), null);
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

test("a failed read of the pull request's comments ignores the event and never merges", async () => {
	const { gateway, build } = await asked();
	const failing = { call: (provider, method, path, ...rest) => (path.includes("/issues/7/comments") ? Promise.reject(new Error("network down")) : gateway.call(provider, method, path, ...rest)) };
	const event = commentEvent("/merge");
	await assert.rejects(build({ gateway: failing, retry: { delays: [], sleep: async () => {} } }).onIssueComment(event), /network down/);
	assert.deepEqual(gateway.state.merges, []);
	// The same event, once GitHub answers, merges.
	assert.equal((await build().onIssueComment(event)).result, "merged");
});

// ---- an answer that came while the service was away ----

const SECRET = "9f3c1b7ad25e46808fb1c7d3e5a2940b6d18c3f7a5e2b9046c1d8f3a7e5b2c90";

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
	gateway.comment(7, "owner", `/merge\n\n<!-- night-shift:v1 {"step":"asked","pr":7} -->`);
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
	assert.match(notes()[0].body, /<!-- night-shift:note -->$/);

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
