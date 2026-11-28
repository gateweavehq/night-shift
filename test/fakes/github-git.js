import { createScriptedGateway } from "./scripted-gateway.js";

// A small in-memory GitHub: it numbers what it creates, and tests can leave a branch or a pull request there already.
// `refHead` is the commit the branch points at, or undefined when there is no branch. A list answers successive
// reads of the ref in order (the last one repeats), so a test can move the branch in the middle of a run.
// `headTree` is the tree of the first head.
export function fakeGithub({ refHead: refHeads, headTree = "old-tree", refStatus = 201, patch = {}, pullReply, pulls, compareStatus = "ahead" } = {}) {
	let blobs = 0;
	let reads = 0;
	const heads = Array.isArray(refHeads) ? refHeads : [refHeads];
	const refHead = heads[0];
	return createScriptedGateway(({ method, path }) => {
		if (method === "GET" && path.endsWith("/git/commits/base-sha")) return { data: { sha: "base-sha", tree: { sha: "base-tree" } } };
		if (method === "GET" && refHead && path.endsWith(`/git/commits/${refHead}`)) return { data: { sha: refHead, tree: { sha: headTree }, parents: [{ sha: "base-sha" }] } };
		if (method === "GET" && path.includes("/compare/")) return { data: { status: compareStatus } };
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


// A stateful GitHub for the update race: the concurrent writer wins inside GitHub after the last read.
export function fakeMovedRefGithub({ pull }) {
	let head = "old-head";
	const concurrent = "someone-elses-commit";
	const gateway = createScriptedGateway(({ method, path, body }) => {
		if (method === "GET" && path.endsWith("/git/commits/base-sha")) return { data: { sha: "base-sha", tree: { sha: "base-tree" } } };
		if (method === "GET" && path.endsWith("/git/commits/old-head")) return { data: { sha: "old-head", tree: { sha: "old-tree" }, parents: [{ sha: "base-sha" }] } };
		if (method === "GET" && path.endsWith("/git/ref/heads/night-shift/issue-5")) return { data: { object: { type: "commit", sha: head } } };
		if (method === "GET" && path.includes("/compare/")) return { data: { status: "ahead" } };
		if (method === "POST" && path.endsWith("/git/blobs")) return { status: 201, data: { sha: `blob-${path.length}` } };
		if (method === "POST" && path.endsWith("/git/trees")) return { status: 201, data: { sha: "new-tree" } };
		if (method === "POST" && path.endsWith("/git/commits")) return { status: 201, data: { sha: "new-commit" } };
		if (method === "PATCH" && path.includes("/git/refs/heads/")) {
			head = concurrent;
			if (body.force === true) {
				head = body.sha;
				return { data: { object: { sha: body.sha } } };
			}
			return { status: 422, data: { message: "Update is not a fast forward" } };
		}
		if (method === "GET" && path.includes("/pulls?")) return { data: [pull] };
		if (method === "POST" && path.endsWith("/pulls")) return { status: 201, data: { number: 7, html_url: "https://github.com/o/r/pull/7" } };
	});
	return { gateway, head: () => head, concurrent };
}
