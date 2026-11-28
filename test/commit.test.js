import assert from "node:assert/strict";
import { test } from "node:test";
import { commitAndOpenPullRequest, CommitError } from "../src/commit.js";
import { createScriptedGateway } from "./fakes/scripted-gateway.js";

const ourPull = (extra = {}) => ({
	number: 7,
	head: { ref: "night-shift/issue-5", repo: { full_name: "o/r" } },
	base: { ref: "main" },
	...extra,
});

const DUPLICATE = { status: 422, data: { message: "Validation Failed", errors: [{ message: "A pull request already exists for o:night-shift/issue-5." }] } };

// A small in-memory GitHub: it numbers what it creates, and tests can leave a branch or a pull request there already.
// `refHead` is the commit the branch points at, or undefined when there is no branch. A list answers successive
// reads of the ref in order (the last one repeats), so a test can move the branch in the middle of a run.
// `headTree` is the tree of the first head.
function fakeGithub({ refHead: refHeads, headTree = "old-tree", refStatus = 201, patch = {}, pullReply, pulls } = {}) {
	let blobs = 0;
	let reads = 0;
	const heads = Array.isArray(refHeads) ? refHeads : [refHeads];
	const refHead = heads[0];
	return createScriptedGateway(({ method, path }) => {
		if (method === "GET" && path.endsWith("/git/commits/base-sha")) return { data: { sha: "base-sha", tree: { sha: "base-tree" } } };
		if (method === "GET" && refHead && path.endsWith(`/git/commits/${refHead}`)) return { data: { sha: refHead, tree: { sha: headTree }, parents: [{ sha: "base-sha" }] } };
		if (method === "GET" && path.endsWith("/git/ref/heads/night-shift/issue-5")) {
			const head = heads[Math.min(reads++, heads.length - 1)];
			return head ? { data: { object: { type: "commit", sha: head } } } : { status: 404, data: { message: "Not Found" } };
		}
		if (method === "POST" && path.endsWith("/git/blobs")) return { status: 201, data: { sha: `blob-${++blobs}` } };
		if (method === "POST" && path.endsWith("/git/trees")) return { status: 201, data: { sha: "new-tree" } };
		if (method === "POST" && path.endsWith("/git/commits")) return { status: 201, data: { sha: "new-commit" } };
		if (method === "POST" && path.endsWith("/git/refs")) return refStatus === 201 ? { status: 201, data: {} } : { status: refStatus, data: { message: "Reference already exists" } };
		if (method === "PATCH" && path.includes("/git/refs/heads/")) return patch;
		if (method === "POST" && path.endsWith("/pulls")) return pullReply ?? { status: 201, data: { number: 7, html_url: "https://github.com/o/r/pull/7" } };
		if (method === "GET" && path.includes("/pulls?")) return { data: pulls ?? [] };
		if (method === "PATCH" && path.endsWith("/pulls/7")) return { data: { number: 7, html_url: "https://github.com/o/r/pull/7" } };
		return undefined;
	});
}

const files = [
	{ path: "src/new.js", status: "added", mode: "100644", content: Buffer.from("export const a = 1;\n") },
	{ path: "scripts/run.sh", status: "modified", mode: "100755", content: Buffer.from("#!/bin/sh\necho hi\n") },
	{ path: "old.txt", status: "deleted", mode: "100644", content: null },
	{ path: "logo.bin", status: "added", mode: "100644", content: Buffer.from([0, 255, 128, 7]) },
];

const input = (gateway, extra = {}) => ({
	gateway,
	repo: "o/r",
	issueNumber: 5,
	baseSha: "base-sha",
	files,
	title: "Fix the slug",
	body: "body text",
	...extra,
});

test("it makes one blob per kept file, a tree on the base tree, one commit on the base SHA, the ref and the pull request", async () => {
	const gateway = fakeGithub();
	const result = await commitAndOpenPullRequest(input(gateway));

	assert.deepEqual(result, {
		branch: "night-shift/issue-5",
		commitSha: "new-commit",
		treeSha: "new-tree",
		pullNumber: 7,
		pullUrl: "https://github.com/o/r/pull/7",
	});
	assert.ok(gateway.calls.every((call) => call.provider === "github" && call.path.startsWith("/repos/o/r/")));
	assert.deepEqual(
		gateway.calls.map((call) => `${call.method} ${call.path.replace("/repos/o/r", "")}`),
		[
			"GET /git/ref/heads/night-shift/issue-5",
			"GET /git/commits/base-sha",
			"POST /git/blobs",
			"POST /git/blobs",
			"POST /git/blobs",
			"POST /git/trees",
			"POST /git/commits",
			"POST /git/refs",
			"POST /pulls",
		],
		"three blobs: the deleted file has none",
	);

	const body = (path) => gateway.calls.find((call) => call.path.endsWith(path)).body;
	assert.deepEqual(gateway.calls.filter((call) => call.path.endsWith("/git/blobs")).map((call) => call.body.encoding), ["base64", "base64", "base64"]);
	assert.equal(Buffer.from(gateway.calls[2].body.content, "base64").toString(), "export const a = 1;\n");
	assert.deepEqual([...Buffer.from(gateway.calls[4].body.content, "base64")], [0, 255, 128, 7]);

	assert.equal(body("/git/trees").base_tree, "base-tree");
	assert.deepEqual(body("/git/trees").tree, [
		{ path: "src/new.js", mode: "100644", type: "blob", sha: "blob-1" },
		{ path: "scripts/run.sh", mode: "100755", type: "blob", sha: "blob-2" },
		{ path: "old.txt", mode: "100644", type: "blob", sha: null },
		{ path: "logo.bin", mode: "100644", type: "blob", sha: "blob-3" },
	]);
	assert.deepEqual(body("/git/commits").parents, ["base-sha"]);
	assert.equal(body("/git/commits").tree, "new-tree");
	assert.deepEqual(body("/git/refs"), { ref: "refs/heads/night-shift/issue-5", sha: "new-commit" });
	assert.deepEqual(body("/pulls"), { title: "Fix the slug", head: "night-shift/issue-5", base: "main", body: "body text" });
});

test("a given base tree saves the lookup", async () => {
	const gateway = fakeGithub();
	await commitAndOpenPullRequest(input(gateway, { baseTree: "given-tree" }));
	assert.equal(gateway.calls[1].path, "/repos/o/r/git/blobs");
	assert.equal(gateway.calls.find((call) => call.path.endsWith("/git/trees")).body.base_tree, "given-tree");
});

const noWrites = (gateway) => {
	const writes = gateway.calls.filter((call) => call.method !== "GET");
	assert.deepEqual(writes, [], "nothing was written to GitHub");
};

test("a branch whose head this run recorded is moved with a fast-forward update on a commit whose parent is that head", async () => {
	const gateway = fakeGithub({ refHead: "old-head", pulls: [ourPull()] });
	const result = await commitAndOpenPullRequest(input(gateway, { ownedCommits: ["old-head"], baseTree: "base-tree" }));
	const patch = gateway.calls.find((call) => call.method === "PATCH" && call.path.includes("/git/refs/"));
	assert.equal(patch.path, "/repos/o/r/git/refs/heads/night-shift/issue-5");
	assert.deepEqual(patch.body, { sha: "new-commit", force: false });
	// The update commit descends from the recorded head, which lets GitHub reject it atomically if the ref moved.
	assert.deepEqual(gateway.calls.find((call) => call.path.endsWith("/git/commits") && call.method === "POST").body.parents, ["old-head"]);
	assert.equal(gateway.calls.some((call) => call.path.endsWith("/git/refs") && call.method === "POST"), false);
	// The ref is read again right before the update.
	const order = gateway.calls.map((call) => `${call.method} ${call.path.replace("/repos/o/r", "")}`);
	const commitAt = order.indexOf("POST /git/commits");
	const secondRead = order.indexOf("GET /git/ref/heads/night-shift/issue-5", 1);
	assert.ok(commitAt !== -1 && secondRead > commitAt && secondRead < order.findIndex((call) => call.startsWith("PATCH /git/refs/")));
	assert.equal(result.commitSha, "new-commit");
});

test("a ref that moves after the last read is not overwritten", async () => {
	let head = "old-head";
	const concurrent = "someone-elses-commit";
	const gateway = createScriptedGateway(({ method, path, body }) => {
		if (method === "GET" && path.endsWith("/git/commits/base-sha")) return { data: { sha: "base-sha", tree: { sha: "base-tree" } } };
		if (method === "GET" && path.endsWith("/git/commits/old-head")) return { data: { sha: "old-head", tree: { sha: "old-tree" }, parents: [{ sha: "base-sha" }] } };
		if (method === "GET" && path.endsWith("/git/ref/heads/night-shift/issue-5")) return { data: { object: { type: "commit", sha: head } } };
		if (method === "POST" && path.endsWith("/git/blobs")) return { status: 201, data: { sha: `blob-${path.length}` } };
		if (method === "POST" && path.endsWith("/git/trees")) return { status: 201, data: { sha: "new-tree" } };
		if (method === "POST" && path.endsWith("/git/commits")) return { status: 201, data: { sha: "new-commit" } };
		if (method === "PATCH" && path.includes("/git/refs/heads/")) {
			// The concurrent writer wins the race inside GitHub, after our last read but before the update.
			head = concurrent;
			if (body.force === true) {
				head = body.sha;
				return { data: { object: { sha: body.sha } } };
			}
			return { status: 422, data: { message: "Update is not a fast forward" } };
		}
		if (method === "GET" && path.includes("/pulls?")) return { data: [ourPull()] };
		if (method === "POST" && path.endsWith("/pulls")) return { status: 201, data: { number: 7, html_url: "https://github.com/o/r/pull/7" } };
	});

	await assert.rejects(commitAndOpenPullRequest(input(gateway, { ownedCommits: ["old-head"] })), (error) => {
		assert.ok(error instanceof CommitError);
		assert.equal(error.status, 409);
		assert.match(error.message, /moved while Night Shift worked/);
		return true;
	});
	assert.equal(head, concurrent, "the concurrent commit is still the branch head");
});

test("a branch that moved before the update is left untouched and reported as a conflict", async () => {
	for (const second of ["someone-elses-commit", undefined]) {
		const gateway = fakeGithub({ refHead: ["old-head", second], pulls: [ourPull()] });
		await assert.rejects(commitAndOpenPullRequest(input(gateway, { ownedCommits: ["old-head"], baseTree: "base-tree" })), (error) => {
			assert.ok(error instanceof CommitError);
			assert.equal(error.status, 409);
			assert.match(error.message, /moved while Night Shift worked/);
			return true;
		});
		assert.equal(gateway.calls.some((call) => call.method === "PATCH"), false, "the ref was not touched");
		assert.equal(gateway.calls.some((call) => call.path.endsWith("/pulls") && call.method === "POST"), false);
	}
});

test("a branch that already holds the same work is left where it is", async () => {
	const gateway = fakeGithub({ refHead: "old-head", headTree: "new-tree", pulls: [ourPull()], pullReply: DUPLICATE });
	const result = await commitAndOpenPullRequest(input(gateway, { ownedCommits: ["old-head"], baseTree: "base-tree" }));
	assert.equal(result.commitSha, "old-head");
	assert.equal(gateway.calls.some((call) => call.path.includes("/git/refs") && call.method !== "GET"), false);
	assert.equal(gateway.calls.some((call) => call.path.endsWith("/git/commits") && call.method === "POST"), false);
	assert.equal(gateway.calls.some((call) => call.method === "PATCH" && call.path.includes("/git/refs/")), false);
	assert.equal(gateway.calls.filter((call) => call.path.endsWith("/git/ref/heads/night-shift/issue-5")).length, 1, "no update, so no second read");
});

test("a branch whose head this run did not make is refused and left alone, whatever its parent is", async () => {
	// The fake's head commit has the base as its parent: a shared parent proves nothing.
	for (const ownedCommits of [undefined, [], ["some-other-commit"]]) {
		const gateway = fakeGithub({ refHead: "old-head" });
		await assert.rejects(commitAndOpenPullRequest(input(gateway, { ownedCommits })), (error) => {
			assert.ok(error instanceof CommitError);
			assert.match(error.message, /old-head is not a commit this run made, so it is not moved/);
			return true;
		});
		noWrites(gateway);
	}
});

test("a branch that appears between the check and the create is left as it is", async () => {
	const gateway = fakeGithub({ refStatus: 422 });
	await assert.rejects(commitAndOpenPullRequest(input(gateway)), (error) => {
		assert.ok(error instanceof CommitError);
		assert.equal(error.status, 422);
		assert.match(error.message, /Reference already exists/);
		return true;
	});
	assert.equal(gateway.calls.some((call) => call.method === "PATCH"), false);
});

test("a failed branch lookup stops the run before anything is uploaded", async () => {
	const gateway = createScriptedGateway(({ method, path }) => (method === "GET" && path.includes("/git/ref/") ? { status: 500, data: { message: "boom" } } : undefined));
	await assert.rejects(commitAndOpenPullRequest(input(gateway)), /500.*boom/);
	assert.equal(gateway.calls.length, 1);
});

test("a 422 is answered from the list of open pull requests, not from its message", async () => {
	const messages = [
		DUPLICATE,
		{ status: 422, data: { message: "Validation Failed", errors: [{ message: "something else is wrong" }] } },
		{ status: 422, data: { message: "Validation Failed" } },
	];
	for (const pullReply of messages) {
		const gateway = fakeGithub({ pullReply, pulls: [ourPull()] });
		const result = await commitAndOpenPullRequest(input(gateway));
		assert.equal(result.pullNumber, 7);
		assert.deepEqual(gateway.calls.at(-1).body, { title: "Fix the slug", body: "body text" });
	}
});

test("working on issue 5 while a pull request exists for issue 50 surfaces the 422", async () => {
	// The message of the 422 for issue 50 starts with the text for issue 5.
	const pullReply = { status: 422, data: { message: "Validation Failed", errors: [{ message: "A pull request already exists for o:night-shift/issue-50." }] } };
	const gateway = fakeGithub({ pullReply, pulls: [ourPull({ head: { ref: "night-shift/issue-50", repo: { full_name: "o/r" } } })] });
	await assert.rejects(commitAndOpenPullRequest(input(gateway)), (error) => {
		assert.equal(error.status, 422);
		assert.match(error.message, /POST \/pulls failed with status 422/);
		return true;
	});
	assert.equal(gateway.calls.some((call) => call.method === "PATCH"), false);
});

test("a failing list of open pull requests still surfaces the original 422", async () => {
	const gateway = createScriptedGateway(({ method, path }) => {
		if (method === "GET" && path.includes("/git/ref/")) return { status: 404, data: {} };
		if (method === "POST" && path.endsWith("/git/blobs")) return { status: 201, data: { sha: "b" } };
		if (method === "POST" && path.endsWith("/git/trees")) return { status: 201, data: { sha: "t" } };
		if (method === "POST" && path.endsWith("/git/commits")) return { status: 201, data: { sha: "c" } };
		if (method === "POST" && path.endsWith("/git/refs")) return { status: 201, data: {} };
		if (method === "POST" && path.endsWith("/pulls")) return { status: 422, data: { message: "Validation Failed" } };
		return { status: 500, data: { message: "boom" } };
	});
	await assert.rejects(commitAndOpenPullRequest(input(gateway, { baseTree: "t" })), /POST \/pulls failed with status 422/);
});

test("generic 422 answers from every call end in an error, with no force update and no pull request edit", async () => {
	const gateway = createScriptedGateway(({ method, path }) => {
		if (method === "GET" && path.includes("/git/ref/")) return { status: 404, data: {} };
		if (method === "POST" && path.endsWith("/git/blobs")) return { status: 201, data: { sha: "b" } };
		if (method === "POST" && path.endsWith("/git/trees")) return { status: 201, data: { sha: "t" } };
		if (method === "POST" && path.endsWith("/git/commits")) return { status: 201, data: { sha: "c" } };
		return { status: 422, data: { message: "Validation Failed", errors: [{ message: "something else is wrong" }] } };
	});
	await assert.rejects(commitAndOpenPullRequest(input(gateway, { baseTree: "t" })), /refused to create.*Validation Failed/);
	assert.equal(gateway.calls.some((call) => call.method === "PATCH"), false);
});

test("an open pull request into another base keeps the branch where it is and is not edited", async () => {
	// The branch is ours, but a pull request from it targets another base.
	const gateway = fakeGithub({ refHead: "old-head", pulls: [ourPull({ base: { ref: "release" } })] });
	await assert.rejects(commitAndOpenPullRequest(input(gateway, { ownedCommits: ["old-head"] })), CommitError);
	noWrites(gateway);

	const duplicate = fakeGithub({ pullReply: DUPLICATE, pulls: [ourPull({ base: { ref: "release" } })] });
	await assert.rejects(commitAndOpenPullRequest(input(duplicate)), CommitError);
	assert.equal(duplicate.calls.some((call) => call.method === "PATCH"), false);
});

test("a pull request from another repository or branch with the same name is not reused", async () => {
	const others = [
		{ head: { ref: "night-shift/issue-5", repo: { full_name: "fork/r" } } },
		{ head: { ref: "night-shift/issue-6", repo: { full_name: "o/r" } } },
		{ head: { ref: "night-shift/issue-5", repo: null } },
	];
	for (const other of others) {
		const gateway = fakeGithub({ pullReply: DUPLICATE, pulls: [ourPull(other)] });
		await assert.rejects(commitAndOpenPullRequest(input(gateway)), /POST \/pulls failed with status 422.*already exists/);
		assert.equal(gateway.calls.some((call) => call.method === "PATCH"), false);
	}
});

test("a pull request that is already open gets the new text, when GitHub says it exists for this head", async () => {
	const gateway = fakeGithub({ pullReply: DUPLICATE, pulls: [ourPull()] });
	const result = await commitAndOpenPullRequest(input(gateway));
	assert.equal(result.pullNumber, 7);
	assert.ok(gateway.calls.some((call) => call.method === "GET" && call.path.includes("/pulls?state=open&head=o:night-shift/issue-5")));
	assert.deepEqual(gateway.calls.at(-1).body, { title: "Fix the slug", body: "body text" });
});

test("a GitHub failure stops the run with the status", async () => {
	const gateway = createScriptedGateway([{ status: 404, data: {} }, { status: 201, data: { sha: "b" } }, { status: 403, data: { message: "Resource not accessible" } }]);
	await assert.rejects(commitAndOpenPullRequest(input(gateway, { baseTree: "t", files: [files[0]] })), (error) => {
		assert.ok(error instanceof CommitError);
		assert.equal(error.status, 403);
		assert.match(error.message, /trees.*403.*Resource not accessible/);
		return true;
	});
});

test("it refuses bad input before it calls GitHub", async () => {
	const gateway = fakeGithub();
	await assert.rejects(commitAndOpenPullRequest(input(gateway, { files: [] })), /no changed files/);
	await assert.rejects(commitAndOpenPullRequest(input(gateway, { repo: "not a repo" })), /owner\/name/);
	await assert.rejects(commitAndOpenPullRequest(input(gateway, { files: [{ path: "../x", status: "added", content: Buffer.from("x") }] })), /refusing to commit the path/);
	await assert.rejects(commitAndOpenPullRequest(input(gateway, { files: [{ path: ".git/config", status: "added", content: Buffer.from("x") }] })), /refusing/);
	await assert.rejects(commitAndOpenPullRequest(input(gateway, { files: [{ path: "a", status: "added", mode: "160000", content: Buffer.from("x") }] })), /mode/);
	await assert.rejects(commitAndOpenPullRequest(input(gateway, { files: [{ path: "a", status: "added", content: null }] })), /no content/);
	assert.equal(gateway.calls.length, 0);
});

test("a backslash in a file name stays a backslash in the tree", async () => {
	const gateway = fakeGithub();
	await commitAndOpenPullRequest(input(gateway, { files: [{ path: "dir/a\\b.txt", status: "added", content: Buffer.from("x") }] }));
	const tree = gateway.calls.find((call) => call.path.endsWith("/git/trees")).body.tree;
	assert.deepEqual(tree.map((entry) => entry.path), ["dir/a\\b.txt"]);
});

test("names the API cannot represent are refused before anything is uploaded", async () => {
	const names = ["a//b", "a/", "/a", "./a", "a/./b", "a/../b", "a\0b", "a/\ud800.txt", "A/.GIT/x", ".git.", ".git /x", "GIT~1/x"];
	for (const path of names) {
		const gateway = fakeGithub();
		await assert.rejects(commitAndOpenPullRequest(input(gateway, { files: [{ path, status: "added", content: Buffer.from("x") }] })), /refusing to commit the path/, JSON.stringify(path));
		assert.equal(gateway.calls.length, 0, JSON.stringify(path));
	}
	const twice = [{ path: "a", status: "added", content: Buffer.from("x") }, { path: "a", status: "modified", content: Buffer.from("y") }];
	await assert.rejects(commitAndOpenPullRequest(input(fakeGithub(), { files: twice })), /twice/);
	// A name that only looks odd is fine.
	const fine = [".github/x.yml", "a\\.git", "a\\b/.gitx", "..a", "a..", ".gitignore"].map((path) => ({ path, status: "added", content: Buffer.from("x") }));
	await assert.doesNotReject(commitAndOpenPullRequest(input(fakeGithub(), { files: fine })));
});

test("a symbolic link is one blob holding the target bytes and a tree entry with mode 120000", async () => {
	const gateway = fakeGithub();
	const link = { path: "docs/latest", status: "added", mode: "120000", content: Buffer.from("../releases/v2") };
	await commitAndOpenPullRequest(input(gateway, { files: [link], baseTree: "base-tree" }));
	const blobs = gateway.calls.filter((call) => call.path.endsWith("/git/blobs"));
	assert.equal(blobs.length, 1);
	assert.equal(Buffer.from(blobs[0].body.content, "base64").toString(), "../releases/v2");
	assert.deepEqual(gateway.calls.find((call) => call.path.endsWith("/git/trees")).body.tree, [{ path: "docs/latest", mode: "120000", type: "blob", sha: "blob-1" }]);
});

test("owner and repository names are compared without regard to case, ref names exactly", async () => {
	const mixed = ourPull({ head: { ref: "night-shift/issue-5", repo: { full_name: "O/R" } } });
	// A pull request that reports the repository in another case is ours: the branch may move and the pull request is reused.
	const moved = fakeGithub({ refHead: "old-head", pulls: [mixed] });
	await assert.doesNotReject(commitAndOpenPullRequest(input(moved, { ownedCommits: ["old-head"], baseTree: "base-tree" })));
	assert.ok(moved.calls.some((call) => call.method === "PATCH" && call.path.includes("/git/refs/")));

	const reused = fakeGithub({ pullReply: DUPLICATE, pulls: [mixed] });
	assert.equal((await commitAndOpenPullRequest(input(reused))).pullNumber, 7);

	// Ref names stay case-sensitive.
	for (const other of [{ head: { ref: "Night-Shift/issue-5", repo: { full_name: "o/r" } } }, { base: { ref: "Main" } }]) {
		const gateway = fakeGithub({ pullReply: DUPLICATE, pulls: [ourPull(other)] });
		await assert.rejects(commitAndOpenPullRequest(input(gateway)), /POST \/pulls failed with status 422/);
	}
});

test("onCommit gets a new commit after it exists and before the branch is created", async () => {
	const gateway = fakeGithub();
	const seen = [];
	await commitAndOpenPullRequest(
		input(gateway, {
			onCommit: async (sha) => {
				seen.push({ sha, calls: gateway.calls.map((call) => `${call.method} ${call.path.replace("/repos/o/r", "")}`) });
			},
		}),
	);
	assert.equal(seen.length, 1);
	assert.equal(seen[0].sha, "new-commit");
	assert.ok(seen[0].calls.includes("POST /git/commits"));
	assert.equal(seen[0].calls.some((call) => call.startsWith("POST /git/refs")), false, "the branch does not exist yet");
	assert.equal(seen[0].calls.includes("POST /pulls"), false);
});

test("onCommit also runs before an owned branch is moved, and not for a branch that already holds the same work", async () => {
	const moved = fakeGithub({ refHead: "old-head", pulls: [ourPull()] });
	const seen = [];
	await commitAndOpenPullRequest(
		input(moved, {
			ownedCommits: ["old-head"],
			baseTree: "base-tree",
			onCommit: async (sha) => {
				seen.push([sha, moved.calls.some((call) => call.method === "PATCH" && call.path.includes("/git/refs/"))]);
			},
		}),
	);
	assert.deepEqual(seen, [["new-commit", false]]);

	const same = fakeGithub({ refHead: "old-head", headTree: "new-tree", pulls: [ourPull()] });
	const none = [];
	await commitAndOpenPullRequest(input(same, { ownedCommits: ["old-head"], onCommit: async (sha) => none.push(sha) }));
	assert.deepEqual(none, []);
});

test("when onCommit fails the branch is not created", async () => {
	const gateway = fakeGithub();
	await assert.rejects(
		() => commitAndOpenPullRequest(input(gateway, { onCommit: async () => { throw new Error("could not record it"); } })),
		/could not record it/,
	);
	assert.equal(gateway.calls.some((call) => call.method === "POST" && call.path.endsWith("/git/refs")), false);
	assert.equal(gateway.calls.some((call) => call.path.endsWith("/pulls") && call.method === "POST"), false);
});
