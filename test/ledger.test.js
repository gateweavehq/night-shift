import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import { redactingGateway } from "../src/gateway.js";
import { createGithub } from "../src/github.js";
import { POST_TOKEN, SINCE_MARGIN_MS, claimIssue, isFinal, marker, newPostToken, postStep, readLedger, sinceFor } from "../src/ledger.js";
import { createRedactor, hasKeyShape } from "../src/log.js";
import { createFakeGithub } from "./fakes/fake-github.js";

const bot = { login: "night-shift-bot" };
const comment = (id, login, body) => ({ id, user: { login }, body });
const TOKEN_A = "aaaaaaaaaaaaaaaa";
const TOKEN_B = "bbbbbbbbbbbbbbbb";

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

test("readLedger ignores a marker inside a fenced block", () => {
	const quoted = marker("merged", { pr: 1 });
	const real = marker("green", { attempt: 1 });
	const output = `Last output:\n\n\`\`\`text\n${quoted}\n\`\`\``;
	const entries = readLedger([comment(7, "night-shift-bot", `${output}\n\n${real}`)], bot);
	assert.deepEqual(entries.map((entry) => [entry.commentId, entry.step]), [[7, "green"]]);
	assert.deepEqual(readLedger([comment(8, "night-shift-bot", `\`\`\`text\n${quoted}`)], bot), []);
});

test("readLedger ignores a fenced marker inside a list item, and an unclosed list fence ends with the item", () => {
	const quoted = marker("merged", { pr: 1 });
	const real = marker("green", { attempt: 1 });
	const ordered = `10. Last output:

    \`\`\`text
    ${quoted}`;
	assert.deepEqual(readLedger([comment(12, "night-shift-bot", ordered)], bot), []);

	const bullet = `- Last output:

  \`\`\`text
  ${quoted}

${real}`;
	assert.deepEqual(readLedger([comment(13, "night-shift-bot", bullet)], bot), [{ commentId: 13, step: "green", attempt: 1 }]);
});

test("a standalone marker indented as code is not ledger state", () => {
	const real = marker("green", { attempt: 1 });
	assert.deepEqual(readLedger([comment(14, "night-shift-bot", `An example:

    ${real}`)], bot), []);
});

test("a trailing fenced block does not make an earlier line the last marker", () => {
	const early = marker("green", { attempt: 1 });
	const output = "```text\nSample output\n```";
	assert.deepEqual(readLedger([comment(9, "night-shift-bot", `${early}\n\n${output}`)], bot), []);
});

test("inline code before the final marker remains ordinary text", () => {
	const real = marker("green", { attempt: 1 });
	const output = "```npm test``` passed";
	assert.deepEqual(readLedger([comment(10, "night-shift-bot", `${output}\n\n${real}`)], bot), [
		{ commentId: 10, step: "green", attempt: 1 },
	]);
});

test("Unicode separators in a marker's data survive reading it", () => {
	const lesson = "First\u2028second\u2029third";
	const real = marker("attempt-failed", { attempt: 1, lesson });
	assert.deepEqual(readLedger([comment(11, "night-shift-bot", real)], bot), [
		{ commentId: 11, step: "attempt-failed", attempt: 1, lesson },
	]);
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
	return { comments, lines, next, claim, github, log };
}

const claimedLines = (lines) => lines.filter((l) => l.message === "ledger: claimed");
const serverError = () => Object.assign(new Error("GitHub POST failed with status 503"), { status: 503 });

test("a claim whose response was lost is found by its token: one comment, one log line, posted", async () => {
	const w = claimWorld();
	w.next.mode = "lost";
	const result = await w.claim(TOKEN_A);
	assert.equal(result.posted, true);
	assert.equal(w.comments.length, 1);
	assert.equal(claimedLines(w.lines).length, 1);
	assert.match(w.comments[0].body, /"post":"aaaaaaaaaaaaaaaa"/);
});

test("a recovered claim returns the whole ledger, not only the window: an older entry stays in entries", async () => {
	const w = claimWorld();
	w.comments.push({ id: 1, user: { login: bot.login }, body: `Old.

${marker("green", { attempt: 1 })}` });
	w.next.mode = "lost";
	// A window read serves only the recent comments (here: all but the old one), as GitHub's `since` does.
	const github = { ...w.github, listComments: async (number, options) => (await w.github.listComments(number)).filter((c) => !options?.since || c.id > 1) };
	const result = await claimIssue({ github, login: bot.login, number: 5, retry: { delays: [0], sleep: async () => {} }, log: w.log, token: TOKEN_A });
	assert.equal(result.posted, true);
	assert.deepEqual(result.entries.map((entry) => entry.step), ["green", "claimed"]);
	assert.equal(claimedLines(w.lines).length, 1);
});

test("a recovered claim on an issue that is final by then is not logged and not posted", async () => {
	const w = claimWorld();
	w.next.mode = "lost";
	// While the claim post is retried, the issue is finished.
	const retry = { delays: [0], sleep: async () => w.comments.push({ id: 9, user: { login: bot.login }, body: `Done.

${marker("merged", { pr: 1 })}` }) };
	const github = { listComments: async () => w.comments.map((c) => ({ ...c })), createComment: async (...args) => (await w.claim.github.createComment(...args)) };
	void github;
	const result = await claimIssue({ github: w.github, login: bot.login, number: 5, retry, log: w.log, token: TOKEN_A });
	assert.equal(result.posted, false);
	assert.ok(result.entries.some((entry) => entry.step === "merged"));
	assert.equal(claimedLines(w.lines).length, 0);
});

// A GitHub whose window read (the `since` query) serves the recent comments, and after which `afterWindow` runs.
function windowWorld() {
	const w = claimWorld();
	const github = {
		...w.github,
		createComment: async (...args) => {
			try {
				return await w.github.createComment(...args);
			} finally {
				w.afterCreate?.();
			}
		},
		listComments: async (number, options) => {
			const all = await w.github.listComments(number);
			if (!options?.since) return all;
			const recent = all.filter((c) => c.id > 1);
			w.afterWindow?.();
			return recent;
		},
	};
	const claim = () => claimIssue({ github, login: bot.login, number: 5, retry: { delays: [0], sleep: async () => {} }, log: w.log, token: TOKEN_A });
	return { ...w, claim, hide: (fn) => { w.afterWindow = fn; }, afterSave: (fn) => { w.afterCreate = fn; } };
}

const oldGreen = { id: 1, user: { login: bot.login }, body: `Old.

${marker("green", { attempt: 1 })}` };
const finalMarker = (id) => ({ id, user: { login: bot.login }, body: `Gave up.

${marker("gave-up", {})}` });

test("a final marker removed between the window read and the full read is not carried over: the claim is logged, the ledger is the full read", async () => {
	const w = windowWorld();
	w.comments.push(oldGreen);
	w.next.mode = "lost";
	// The window read sees the final marker; it is deleted before the full read.
	w.hide(() => {
		const at = w.comments.findIndex((c) => c.id === 3);
		if (at !== -1) w.comments.splice(at, 1);
	});
	// Someone's final marker lands right after our claim is saved.
	w.afterSave(() => w.comments.push(finalMarker(3)));
	const result = await w.claim();
	assert.equal(result.posted, true);
	assert.deepEqual(result.entries.map((entry) => entry.step), ["green", "claimed"]);
	assert.equal(claimedLines(w.lines).length, 1);
});

test("a claim hidden from the full read is restored from the window in comment order, and nothing else is", async () => {
	const w = windowWorld();
	w.comments.push(oldGreen);
	w.next.mode = "lost";
	const origList = w.github.listComments;
	const github = {
		...w.github,
		listComments: async (number, options) => {
			const all = await origList(number, options);
			if (options?.since) return [...all, { id: 7, user: { login: bot.login }, body: `Other.

${marker("checkpoint", { id: "x" })}` }];
			return all.filter((c) => !/"claimed"/.test(c.body));
		},
	};
	const result = await claimIssue({ github, login: bot.login, number: 5, retry: { delays: [0], sleep: async () => {} }, log: w.log, token: TOKEN_A });
	assert.equal(result.posted, true);
	assert.deepEqual(result.entries.map((entry) => entry.step), ["green", "claimed"]);
	assert.equal(claimedLines(w.lines).length, 1);
});

test("a claim saved by another claimant while ours failed is not adopted: one comment, one log line, not posted", async () => {
	const w = claimWorld();
	w.next.mode = "race";
	// The other claimant saves and logs its claim while our post fails without saving.
	w.next.during = async () => assert.equal((await w.claim(TOKEN_B)).posted, true);
	const result = await w.claim(TOKEN_A);
	assert.equal(result.posted, false);
	assert.equal(w.comments.length, 1);
	assert.match(w.comments[0].body, /"post":"bbbbbbbbbbbbbbbb"/);
	assert.equal(claimedLines(w.lines).length, 1);
});

test("a claim from before the token counts as somebody else's", async () => {
	const w = claimWorld();
	w.comments.push({ id: 1, user: { login: bot.login }, body: `Night Shift picked this up.

${marker("claimed", { attempt: 1 })}` });
	assert.equal((await w.claim(TOKEN_A)).posted, false);
	assert.equal(claimedLines(w.lines).length, 0);
});

// ---- the post token, and how a retry finds its earlier save ----

const SECRET = randomBytes(24).toString("hex"); // 48 characters, like a webhook secret (at least 32)
const serverError503 = () => Object.assign(new Error("GitHub POST failed with status 503"), { status: 503 });

// What a token must be, checked for one token. It throws when the token is wrong, so the break check can use it.
function assertTokenFits(token, secret) {
	assert.match(token, POST_TOKEN);
	assert.equal(token.length, 16);
	assert.ok(token.length < 32, "shorter than any webhook secret");
	assert.equal(secret.includes(token), false);
	const line = marker("green", { post: token });
	assert.equal(hasKeyShape(token), false);
	assert.equal(hasKeyShape(line), false);
	// The gateway's redactor leaves the whole marker line as it was.
	assert.equal(createRedactor({ secrets: [secret] })(line), line);
}

test("a post token is 16 lowercase hex characters, never key-shaped, never able to hold the secret", () => {
	const seen = new Set();
	for (let i = 0; i < 2000; i++) {
		const token = newPostToken();
		assertTokenFits(token, SECRET);
		seen.add(token);
	}
	assert.equal(seen.size, 2000);
});

test("break check: the token check rejects key shapes, long tokens and other characters", () => {
	for (const bad of ["sk-test-not-a-key", `ghp_${"a".repeat(12)}`, "xoxb-123456789012", "AAAAAAAAAAAAAAAA", "0123456789abcdef0123456789abcdef", "0123456789abcde", "0123456789abcdeg"]) {
		assert.throws(() => assertTokenFits(bad, SECRET), undefined, `${bad} must not pass`);
	}
	// A token that a secret holds is refused too.
	assert.throws(() => assertTokenFits("0123456789abcdef", `x0123456789abcdef${"y".repeat(30)}`));
});

test("a marker with a token reads back with it, and one without reads as before", () => {
	const [withToken] = readLedger([comment(3, "night-shift-bot", marker("green", { attempt: 1, post: TOKEN_A }))], bot);
	assert.deepEqual(withToken, { step: "green", attempt: 1, post: TOKEN_A, commentId: 3 });
	const [old] = readLedger([comment(4, "night-shift-bot", marker("green", { attempt: 1 }))], bot);
	assert.deepEqual(old, { step: "green", attempt: 1, commentId: 4 });
});

test("sinceFor starts ten minutes before the first try, in whole seconds", () => {
	assert.equal(SINCE_MARGIN_MS, 600_000);
	assert.equal(sinceFor(Date.UTC(2026, 10, 27, 12, 0, 30, 999)), "2026-11-27T11:50:30Z");
});

// A repository with earlier comments (100 of them make the saved comment the 101st), a redacting gateway as serve
// wires it, and a post whose response is lost after GitHub saved it. `deleteDuringList` deletes the oldest comment
// right after the first full page of a comment list is served once the post was lost: the shift that hides a saved comment from a forward read.
function retryWorld({ earlier = 100, deleteDuringList = false } = {}) {
	const fake = createFakeGithub({ agentLogin: bot.login, issues: { 5: {} } });
	for (let i = 0; i < earlier; i++) fake.addComment(5, `earlier ${i}`, "someone", { updatedAt: "2026-01-01T00:00:00Z" });
	const control = { lose: true, deleteDuringList, lists: [] };
	const redacting = redactingGateway(fake, createRedactor({ secrets: [SECRET] }));
	const gateway = {
		call: async (provider, method, path, body, options) => {
			const res = await redacting.call(provider, method, path, body, options);
			if (method === "POST" && /\/comments$/.test(path) && control.lose) {
				control.lose = false;
				throw serverError503();
			}
			if (method === "GET" && /\/issues\/5\/comments\?/.test(path)) {
				control.lists.push(path);
				if (control.deleteDuringList && !control.lose && /[?&]page=1(&|$)/.test(path) && res.data.length === 100) {
					control.deleteDuringList = false;
					fake.state.comments.get(5).shift();
				}
			}
			return res;
		},
	};
	const lines = [];
	const log = { info: (message, fields) => lines.push({ message, ...fields }), warn() {}, error() {} };
	const github = createGithub({ gateway, repo: "acme/widgets" });
	const retry = { delays: [0], sleep: async () => {} };
	const mine = () => fake.commentsOn(5).filter((c) => c.user.login === bot.login);
	return { fake, gateway, github, log, lines, retry, control, mine, stepLines: () => lines.filter((l) => l.message === "ledger: green") };
}

const post = (w, extra = {}) =>
	postStep({ github: w.github, log: w.log, login: bot.login, number: 5, step: "green", data: { attempt: 1 }, text: "The tests pass in acme/sk-test-not-a-key.", retry: w.retry, ...extra });

// The forward page order main used before the backwards read. Break checks use it to prove the deletion test would
// catch a regression, without depending on the implementation under test.
async function listCommentsForward(gateway, number, { since } = {}) {
	const base = `/repos/acme/widgets/issues/${number}/comments${since ? `?since=${encodeURIComponent(since)}` : ""}`;
	const joiner = base.includes("?") ? "&" : "?";
	const items = new Map();
	for (let page = 1; page <= 20; page++) {
		const res = await gateway.call("github", "GET", `${base}${joiner}per_page=100&page=${page}`);
		if (res.status !== 200) throw Object.assign(new Error(`status ${res.status}`), { status: res.status });
		for (const item of res.data) items.set(item.id, item);
		if (res.data.length < 100) return [...items.values()];
	}
	throw new Error("too many pages");
}

test("a retry finds its save by the token when the gateway redacted the body: one comment, one log line", async () => {
	const w = retryWorld({ earlier: 0 });
	await post(w);
	assert.equal(w.mine().length, 1);
	assert.equal(w.stepLines().length, 1);
	// The saved body differs from the one the code built: the key-shaped repository name is gone.
	assert.match(w.mine()[0].body, /\[redacted\]/);
	assert.doesNotMatch(w.mine()[0].body, /sk-test-not-a-key/);
	assert.match(w.mine()[0].body, /"post":"[0-9a-f]{16}"/);
});

test("break check: finding the save by its exact body posts twice when the body was redacted", async () => {
	const w = retryWorld({ earlier: 0 });
	// The lookup main had before the token.
	const body = `The tests pass in acme/sk-test-not-a-key.\n\n${marker("green", { attempt: 1 })}`;
	for (let attempt = 1; attempt <= 2; attempt++) {
		if (attempt > 1) {
			const found = (await w.github.listComments(5)).find((c) => c.user.login === bot.login && c.body === body);
			if (found) break;
		}
		try {
			await w.github.createComment(5, body);
		} catch {
			// the response was lost
		}
	}
	assert.equal(w.mine().length, 2);
});

test("a comment deleted between page reads, with 100 earlier comments: one comment, one log line", async () => {
	const w = retryWorld({ earlier: 100, deleteDuringList: true });
	await post(w);
	assert.equal(w.mine().length, 1);
	assert.equal(w.stepLines().length, 1);
	// The retry asked for the window, so the earlier comments were never listed.
	assert.ok(w.control.lists.length > 0 && w.control.lists.every((path) => path.includes("since=")));
});

test("a comment deleted between page reads, with a multi-page recent window: one comment, one log line", async () => {
	const w = retryWorld({ earlier: 100, deleteDuringList: true });
	// Unlike the earlier-comments test, all 100 filler comments are inside the `since` window here.
	for (const c of w.fake.state.comments.get(5)) c.updated_at = new Date().toISOString();
	await post(w);
	assert.equal(w.mine().length, 1);
	assert.equal(w.stepLines().length, 1);
	assert.ok(w.control.lists.some((path) => /[?&]page=2(&|$)/.test(path)), w.control.lists.join("\n"));
});

test("break check: reading the window forwards posts twice when a comment is deleted between pages", async () => {
	const w = retryWorld({ earlier: 100, deleteDuringList: true });
	for (const c of w.fake.state.comments.get(5)) c.updated_at = new Date().toISOString();
	const github = { ...w.github, listComments: (number, options) => listCommentsForward(w.gateway, number, options) };
	await post(w, { github });
	assert.equal(w.mine().length, 2);
});

test("break check: reading the whole thread forwards posts twice when a comment is deleted between pages", async () => {
	const w = retryWorld({ earlier: 100, deleteDuringList: true });
	const github = { ...w.github, listComments: (number) => listCommentsForward(w.gateway, number) };
	await post(w, { github });
	assert.equal(w.mine().length, 2);
});

test("the claim is found by its token through the window: a page shift cannot make a second claim", async () => {
	const w = retryWorld({ earlier: 100, deleteDuringList: true });
	const result = await claimIssue({ github: w.github, login: bot.login, number: 5, retry: w.retry, log: w.log });
	assert.equal(result.posted, true);
	assert.equal(w.mine().length, 1);
	assert.equal(w.lines.filter((l) => l.message === "ledger: claimed").length, 1);
});

test("break check: a claim that reads the whole thread posts a second claim after a page shift", async () => {
	const w = retryWorld({ earlier: 100, deleteDuringList: true });
	// Without the window lookup, the full read is the only way to find our claim, and the shift hides it.
	const github = { ...w.github, listComments: async (number, options) => (options?.since ? [] : listCommentsForward(w.gateway, number)) };
	await claimIssue({ github, login: bot.login, number: 5, retry: w.retry, log: w.log });
	assert.equal(w.mine().length, 2);
});

test("a retry does not adopt another post's comment: same step, other token", async () => {
	const w = retryWorld({ earlier: 0 });
	w.fake.addComment(5, `Other.\n\n${marker("green", { attempt: 1, post: TOKEN_B })}`, bot.login);
	await post(w);
	assert.equal(w.mine().length, 2);
});

test("the window is the first try minus ten minutes: a save stamped before it is out of reach", async () => {
	const w = retryWorld({ earlier: 0 });
	const now = Date.UTC(2026, 10, 27, 12, 0, 0);
	w.fake.state.clock = () => new Date(now - SINCE_MARGIN_MS - 5000).toISOString();
	await post(w, { now: () => now });
	assert.ok(w.control.lists[0].includes(`since=${encodeURIComponent("2026-11-27T11:50:00Z")}`));
	// Stamped just inside the margin, the same retry finds it.
	const inside = retryWorld({ earlier: 0 });
	inside.fake.state.clock = () => new Date(now - SINCE_MARGIN_MS + 5000).toISOString();
	await post(inside, { now: () => now });
	assert.equal(inside.mine().length, 1);
});
