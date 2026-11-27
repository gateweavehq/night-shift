import assert from "node:assert/strict";
import { test } from "node:test";
import { commitAndOpenPullRequest, CommitError } from "../src/commit.js";
import { createScriptedGateway } from "./fakes/scripted-gateway.js";

// A small in-memory GitHub: it numbers what it creates, and tests can make the ref or the pull exist already.
function fakeGithub({ refExists = false, pullExists = false } = {}) {
	let blobs = 0;
	return createScriptedGateway(({ method, path }) => {
		if (method === "GET" && path.endsWith("/git/commits/base-sha")) return { data: { sha: "base-sha", tree: { sha: "base-tree" } } };
		if (method === "POST" && path.endsWith("/git/blobs")) return { status: 201, data: { sha: `blob-${++blobs}` } };
		if (method === "POST" && path.endsWith("/git/trees")) return { status: 201, data: { sha: "new-tree" } };
		if (method === "POST" && path.endsWith("/git/commits")) return { status: 201, data: { sha: "new-commit" } };
		if (method === "POST" && path.endsWith("/git/refs")) return refExists ? { status: 422, data: { message: "Reference already exists" } } : { status: 201, data: {} };
		if (method === "PATCH" && path.includes("/git/refs/heads/")) return { data: {} };
		if (method === "POST" && path.endsWith("/pulls")) {
			return pullExists
				? { status: 422, data: { message: "A pull request already exists" } }
				: { status: 201, data: { number: 7, html_url: "https://github.com/o/r/pull/7" } };
		}
		if (method === "GET" && path.includes("/pulls?")) return { data: [{ number: 7 }] };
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
	assert.equal(Buffer.from(gateway.calls[1].body.content, "base64").toString(), "export const a = 1;\n");
	assert.deepEqual([...Buffer.from(gateway.calls[3].body.content, "base64")], [0, 255, 128, 7]);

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
	assert.equal(gateway.calls[0].path, "/repos/o/r/git/blobs");
	assert.equal(gateway.calls.find((call) => call.path.endsWith("/git/trees")).body.base_tree, "given-tree");
});

test("a branch left by an earlier run is moved to the new commit instead of failing", async () => {
	const gateway = fakeGithub({ refExists: true });
	const result = await commitAndOpenPullRequest(input(gateway));
	const patch = gateway.calls.find((call) => call.method === "PATCH");
	assert.equal(patch.path, "/repos/o/r/git/refs/heads/night-shift/issue-5");
	assert.deepEqual(patch.body, { sha: "new-commit", force: true });
	assert.equal(result.pullNumber, 7);
});

test("a pull request that is already open gets the new text", async () => {
	const gateway = fakeGithub({ pullExists: true });
	const result = await commitAndOpenPullRequest(input(gateway));
	assert.equal(result.pullNumber, 7);
	assert.ok(gateway.calls.some((call) => call.method === "GET" && call.path.includes("head=o%3Anight-shift%2Fissue-5")));
	assert.deepEqual(gateway.calls.at(-1).body, { title: "Fix the slug", body: "body text" });
});

test("a GitHub failure stops the run with the status", async () => {
	const gateway = createScriptedGateway([{ status: 201, data: { sha: "b" } }, { status: 403, data: { message: "Resource not accessible" } }]);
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
	await assert.rejects(commitAndOpenPullRequest(input(gateway, { files: [{ path: "a", status: "added", mode: "120000", content: Buffer.from("x") }] })), /mode/);
	await assert.rejects(commitAndOpenPullRequest(input(gateway, { files: [{ path: "a", status: "added", content: null }] })), /no content/);
	assert.equal(gateway.calls.length, 0);
});
