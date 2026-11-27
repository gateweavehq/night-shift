import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { readLedger } from "../src/ledger.js";
import { askCode, parseCommentCommand, parseMailReply } from "../src/merge.js";
import { SECRET, SHA, world } from "./fakes/ask-world.js";
import { address } from "./fakes/fake-ask-gateway.js";

async function asked(options) {
	const w = world(options);
	await w.build().afterPullRequest({ issue: 5, pullRequest: 7, headSha: SHA });
	return w;
}

const commentEvent = (body, { login = "owner", number = 7, pull = true } = {}) => ({
	action: "created",
	issue: { number, ...(pull ? { pull_request: {} } : {}) },
	comment: { body, user: { login } },
	repository: { full_name: "acme/widgets" },
});

const steps = (gateway) => readLedger(gateway.commentsOn(5), { login: "owner" }).map((e) => e.step);
const codeOf = () => createHmac("sha256", SECRET).update(`5|7|${SHA}`).digest("hex").slice(0, 4);
const movedNotes = (gateway) => gateway.commentsOn(7).filter((c) => /A new ask is needed/.test(c.body));

test("the code is the first 4 characters of the HMAC over issue|pull request|head SHA", () => {
	assert.equal(askCode(SECRET, 5, 7, SHA), codeOf());
	assert.match(askCode(SECRET, 5, 7, SHA), /^[0-9a-f]{4}$/);
	assert.notEqual(askCode(SECRET, 5, 8, SHA), askCode(SECRET, 5, 7, SHA));
});

test("/merge from the owner squash-merges the asked head", async () => {
	const { gateway, build } = await asked({ mail: false });
	const out = await build().onIssueComment(commentEvent("/merge"));
	assert.equal(out.result, "merged");
	assert.deepEqual(gateway.state.merges, [{ number: 7, body: { merge_method: "squash", sha: SHA } }]);
	assert.deepEqual(steps(gateway), ["asked", "merged"]);
	// A second /merge finds the issue finished and does nothing.
	assert.equal((await build().onIssueComment(commentEvent("/merge"))).result, "ignored");
	assert.equal(gateway.state.merges.length, 1);
});

test("/merge from another login, with a marker, on another pull request or off a pull request does nothing", async () => {
	const { gateway, build } = await asked({ mail: false });
	gateway.addPull(8);
	const ask = build();
	const marked = `/merge\n\n<!-- night-shift:v1 {"step":"asked","pr":7} -->`;
	for (const event of [
		commentEvent("/merge", { login: "someone-else" }),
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
	const { gateway, build } = await asked({ mail: false });
	// The ask comment is posted under the owner's login, so only its content tells it apart.
	const own = gateway.commentsOn(5)[0];
	const out = await build().onIssueComment(commentEvent(own.body));
	assert.equal(out.result, "ignored");
	assert.equal(gateway.state.merges.length, 0);
});

test("a YES with the right code in the ask's thread from the owner merges", async () => {
	const { gateway, build } = await asked();
	gateway.reply("thread-1", `Owner <${address("owner").toUpperCase()}>`, `yes ${codeOf().toUpperCase()}\n\n> quoted`);
	const out = await build().pollMail();
	assert.deepEqual(out.answers.map((a) => a.result), ["merged"]);
	assert.deepEqual(gateway.state.merges[0].body, { merge_method: "squash", sha: SHA });
	assert.deepEqual(steps(gateway), ["asked", "merged"]);
});

test("a wrong code, a wrong sender or a wrong thread does nothing", async () => {
	const { gateway, build } = await asked();
	gateway.reply("thread-1", address("owner"), `YES ${codeOf() === "0000" ? "1111" : "0000"}`);
	gateway.reply("thread-1", address("stranger"), `YES ${codeOf()}`);
	// A thread the ask never started.
	gateway.state.threads.set("thread-other", []);
	gateway.reply("thread-other", address("owner"), `YES ${codeOf()}`);
	const out = await build().pollMail();
	assert.deepEqual(out, { checked: 1, answers: [] });
	assert.equal(gateway.state.merges.length, 0);
});

test("only a YES in the first line counts", async () => {
	const { gateway, build } = await asked();
	gateway.reply("thread-1", address("owner"), `Thanks, but not now.\nYES ${codeOf()}`);
	assert.deepEqual((await build().pollMail()).answers, []);
});

test("NO by email closes the pull request, deletes its branch and records a lesson", async () => {
	const lessons = [];
	const { gateway, build } = await asked();
	gateway.reply("thread-1", address("owner"), "NO, the tests are too thin");
	const out = await build({ journal: { append: async (e) => lessons.push(e) } }).pollMail();
	assert.deepEqual(out.answers.map((a) => a.result), ["closed"]);
	assert.deepEqual(gateway.state.closed, [7]);
	assert.deepEqual(gateway.state.deletedRefs, ["night-shift/issue-7"]);
	assert.equal(gateway.state.merges.length, 0);
	const declined = readLedger(gateway.commentsOn(5), { login: "owner" }).find((e) => e.step === "declined");
	// The reply was private: the public ledger gets a generic lesson, the journal the reason.
	assert.equal(declined.lesson, "The owner declined the pull request for issue #5.");
	assert.equal(lessons.length, 1);
	assert.equal(lessons[0].lesson, "The owner declined the pull request for issue #5: the tests are too thin.");
	assert.equal(lessons[0].step, "declined");
});

test("/close closes too, and a branch of a fork is left alone", async () => {
	const { gateway, build } = await asked({ mail: false });
	gateway.state.pulls.get(7).head.repo.full_name = "someone/fork";
	assert.equal((await build().onIssueComment(commentEvent("/close not this way"))).result, "closed");
	assert.deepEqual(gateway.state.closed, [7]);
	assert.deepEqual(gateway.state.deletedRefs, []);
	const declined = readLedger(gateway.commentsOn(5), { login: "owner" }).find((e) => e.step === "declined");
	assert.match(declined.lesson, /: not this way\.$/);
});

test("a moved head ends in a comment, not a merge, by comment and by mail", async () => {
	for (const via of ["comment", "mail"]) {
		const { gateway, build } = await asked({ mail: via === "mail" });
		gateway.moveHead(7, "c".repeat(40));
		const ask = build();
		const answer = async () => {
			if (via === "mail") {
				gateway.reply("thread-1", address("owner"), `YES ${codeOf()}`);
				return (await ask.pollMail()).answers[0];
			}
			return ask.onIssueComment(commentEvent("/merge"));
		};
		assert.equal((await answer()).result, "head-moved");
		assert.equal(gateway.state.merges.length, 0);
		assert.equal(movedNotes(gateway).length, 1);
		assert.match(movedNotes(gateway)[0].body, /moved from aaaaaaa to ccccccc/);
		// Answering again does not repeat the comment.
		await answer();
		assert.equal(movedNotes(gateway).length, 1);
		assert.deepEqual(steps(gateway), ["asked"]);
	}
});

test("a head that moves during the merge also ends in the comment", async () => {
	const { gateway, build } = await asked({ mail: false });
	gateway.state.mergeStatus = 409;
	assert.equal((await build().onIssueComment(commentEvent("/merge"))).result, "head-moved");
	assert.equal(movedNotes(gateway).length, 1);
	assert.deepEqual(steps(gateway), ["asked"]);
});

test("a refusal by GitHub is reported and the ask stays open", async () => {
	const { gateway, build } = await asked({ mail: false });
	gateway.state.mergeStatus = 405;
	assert.deepEqual(await build().onIssueComment(commentEvent("/merge")), { result: "refused", status: 405 });
	assert.match(gateway.commentsOn(7).at(-1).body, /refused the merge with status 405/);
	assert.deepEqual(steps(gateway), ["asked"]);
	gateway.state.mergeStatus = 200;
	assert.equal((await build().onIssueComment(commentEvent("/merge"))).result, "merged");
});

test("a merge that went through but was not recorded is recorded on the next answer", async () => {
	const { gateway, build } = await asked({ mail: false });
	gateway.state.pulls.get(7).merged = true;
	gateway.state.pulls.get(7).state = "closed";
	assert.equal((await build().onIssueComment(commentEvent("/merge"))).result, "already-merged");
	assert.deepEqual(steps(gateway), ["asked", "merged"]);
	assert.equal(gateway.state.merges.length, 0);
});

test("a reply AgentMail did not authenticate, or from more than one mailbox, does nothing", async () => {
	const { gateway, build } = await asked();
	gateway.reply("thread-1", address("owner"), `YES ${codeOf()}`, { authenticated: false });
	gateway.reply("thread-1", `Owner <${address("owner")}>, Other <${address("other")}>`, `YES ${codeOf()}`);
	gateway.reply("thread-1", `"${address("owner")}" <${address("stranger")}>`, `YES ${codeOf()}`);
	// The label alone is enough to refuse, even with a passing verdict next to it.
	gateway.state.threads.get("thread-1").push({
		message_id: "r-label",
		from: address("owner"),
		text: `YES ${codeOf()}`,
		labels: ["received", "unauthenticated"],
		authentication_results: { dmarc: "pass" },
	});
	// And a message with no verdicts at all is not vouched for.
	gateway.state.threads.get("thread-1").push({ message_id: "r-bare", from: address("owner"), text: `YES ${codeOf()}`, labels: ["received"] });
	assert.deepEqual(await build().pollMail(), { checked: 1, answers: [] });
	assert.equal(gateway.state.merges.length, 0);
	gateway.reply("thread-1", address("owner"), `YES ${codeOf()}`);
	assert.deepEqual((await build().pollMail()).answers.map((a) => a.result), ["merged"]);
});

test("a refused YES is reported once and a later NO still takes effect", async () => {
	const { gateway, build } = await asked();
	gateway.state.mergeStatus = 405;
	gateway.reply("thread-1", address("owner"), `YES ${codeOf()}`);
	const refusals = () => gateway.commentsOn(7).filter((c) => /refused the merge/.test(c.body));
	assert.deepEqual((await build().pollMail()).answers.map((a) => a.result), ["refused"]);
	// Every later poll leaves the same reply alone: no second request, no second comment.
	for (let i = 0; i < 3; i++) assert.deepEqual(await build().pollMail(), { checked: 1, answers: [] });
	assert.equal(refusals().length, 1);
	assert.equal(gateway.state.merges.length, 1);
	// The owner changes their mind: the newer reply is read.
	gateway.reply("thread-1", address("owner"), "NO");
	assert.deepEqual((await build().pollMail()).answers.map((a) => a.result), ["closed"]);
	assert.deepEqual(gateway.state.closed, [7]);
	assert.equal(gateway.state.merges.length, 1);
});

test("with a YES and a NO waiting, the newer one wins", async () => {
	const { gateway, build } = await asked();
	gateway.reply("thread-1", address("owner"), `YES ${codeOf()}`);
	gateway.reply("thread-1", address("owner"), "NO");
	assert.deepEqual((await build().pollMail()).answers.map((a) => a.result), ["closed"]);
	assert.equal(gateway.state.merges.length, 0);
});

test("a reply is also marked as answered when the head had moved", async () => {
	const { gateway, build } = await asked();
	gateway.moveHead(7, "c".repeat(40));
	gateway.reply("thread-1", address("owner"), `YES ${codeOf()}`);
	await build().pollMail();
	const marked = gateway.commentsOn(7).filter((c) => /night-shift:mail/.test(c.body));
	assert.equal(marked.length, 1);
	assert.deepEqual(await build().pollMail(), { checked: 1, answers: [] });
});

test("only the agent's own comments mark a reply as answered", async () => {
	const { gateway, build } = await asked();
	gateway.state.mergeStatus = 405;
	gateway.reply("thread-1", address("owner"), `YES ${codeOf()}`);
	const id = gateway.state.threads.get("thread-1").at(-1).message_id;
	gateway.comment(7, "someone-else", `x\n\n<!-- night-shift:mail {"message":"${id}"} -->`);
	assert.deepEqual((await build().pollMail()).answers.map((a) => a.result), ["refused"]);
});

test("a branch that cannot be deleted keeps the decline open until it is gone", async () => {
	const { gateway, build } = await asked();
	gateway.state.deleteStatus = 422;
	gateway.reply("thread-1", address("owner"), "NO");
	const out = await build().pollMail();
	assert.deepEqual(out.answers.map((a) => a.result), ["cleanup-pending"]);
	assert.deepEqual(steps(gateway), ["asked"]);
	assert.deepEqual(gateway.state.closed, [7]);
	const notes = () => gateway.commentsOn(7).filter((c) => /could not be deleted/.test(c.body));
	assert.equal(notes().length, 1);
	// The next poll tries again, without a second note.
	assert.deepEqual((await build().pollMail()).answers.map((a) => a.result), ["cleanup-pending"]);
	assert.equal(notes().length, 1);
	gateway.state.deleteStatus = null;
	assert.deepEqual((await build().pollMail()).answers.map((a) => a.result), ["closed"]);
	assert.deepEqual(gateway.state.deletedRefs, ["night-shift/issue-7"]);
	assert.deepEqual(steps(gateway), ["asked", "declined"]);
});

test("a 422 for a branch that is already gone counts as deleted", async () => {
	const { gateway, build } = await asked({ mail: false });
	gateway.state.refs.clear();
	assert.equal((await build().onIssueComment(commentEvent("/close"))).result, "closed");
	assert.deepEqual(steps(gateway), ["asked", "declined"]);
});

test("another failure to delete the branch is an error and records no decline", async () => {
	const { gateway, build } = await asked({ mail: false });
	gateway.state.deleteStatus = 403;
	await assert.rejects(build().onIssueComment(commentEvent("/close")), /status 403/);
	assert.deepEqual(steps(gateway), ["asked"]);
});

test("a decline by email keeps its reason and signature off GitHub and in the journal", async () => {
	const lessons = [];
	const { gateway, build } = await asked();
	gateway.reply("thread-1", address("owner"), `NO, too risky for the billing code\n\nBest,\nA. Owner\n+00 000 000 000`);
	await build({ journal: { append: async (e) => lessons.push(e) } }).pollMail();
	const declined = readLedger(gateway.commentsOn(5), { login: "owner" }).find((e) => e.step === "declined");
	assert.equal(declined.lesson, "The owner declined the pull request for issue #5.");
	for (const text of gateway.commentsOn(5).map((c) => c.body).concat(gateway.commentsOn(7).map((c) => c.body))) {
		assert.equal(/too risky|Owner|000/.test(text), false);
	}
	assert.equal(lessons.length, 1);
	assert.equal(lessons[0].lesson, "The owner declined the pull request for issue #5: too risky for the billing code.");
});

test("pollMail with no mail configured does nothing", async () => {
	const { build } = world({ mail: false });
	assert.deepEqual(await build().pollMail(), { checked: 0, answers: [] });
});

test("the parsers read only the first line", () => {
	assert.deepEqual(parseCommentCommand("/merge"), { action: "merge", reason: "" });
	assert.deepEqual(parseCommentCommand("\n  /close\nwrong approach"), { action: "close", reason: "wrong approach" });
	assert.equal(parseCommentCommand("/mergefoo"), null);
	assert.equal(parseCommentCommand("please /merge"), null);
	assert.equal(parseCommentCommand("/merge\n<!-- night-shift:v1 {} -->"), null);
	assert.deepEqual(parseMailReply("YES 4f2a thanks"), { action: "merge", code: "4f2a" });
	assert.equal(parseMailReply("YES"), null);
	assert.equal(parseMailReply("YES 4f2a5"), null);
	assert.equal(parseMailReply("yesterday"), null);
	assert.equal(parseMailReply("NOPE"), null);
	assert.deepEqual(parseMailReply("No."), { action: "close", reason: "" });
	assert.deepEqual(parseMailReply("/close"), { action: "close", reason: "" });
});
