import assert from "node:assert/strict";
import { test } from "node:test";
import { readLedger } from "../src/ledger.js";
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

test("a signed /merge that GitHub shows differently does not merge", async () => {
	const { gateway, build } = await asked();
	const ask = build();
	for (const event of [
		// By another login.
		commentEvent("/merge", { shown: { login: "someone-else" } }),
		// With another body, or none that parses to a command.
		commentEvent("/merge", { shown: { body: "thanks" } }),
		commentEvent("/merge", { shown: { body: "/close" } }),
		commentEvent("/close not good", { shown: { body: "/close another reason" } }),
		// Missing.
		commentEvent("/merge", { shown: null }),
		// On another pull request or issue.
		commentEvent("/merge", { shown: { number: 8 } }),
		// No id at all.
		{ ...commentEvent("/merge"), comment: { body: "/merge", user: { login: "owner" } } },
	]) {
		assert.deepEqual(await ask.onIssueComment(event), { result: "ignored", reason: "not confirmed by GitHub" });
	}
	assert.deepEqual(gateway.state.merges, []);
	assert.deepEqual(gateway.state.closed, []);
	assert.deepEqual(steps(gateway), ["asked"]);
});

test("a failed read of the comment ignores the event and never merges", async () => {
	const { gateway, build } = await asked();
	const failing = { call: (provider, method, path, ...rest) => (path.includes("/issues/comments/") ? Promise.reject(new Error("network down")) : gateway.call(provider, method, path, ...rest)) };
	const logged = [];
	const ask = build({ gateway: failing, retry: { delays: [], sleep: async () => {} }, log: { info() {}, warn() {}, error: (message) => logged.push(message) } });
	assert.equal((await ask.onIssueComment(commentEvent("/merge"))).reason, "not confirmed by GitHub");
	assert.deepEqual(gateway.state.merges, []);
	assert.equal(logged.length, 1);
	// The same event, once GitHub answers, merges.
	assert.equal((await build().onIssueComment(commentEvent("/merge"))).result, "merged");
});
