// An in-memory `gateway` for the ask and merge tests. It answers the GitHub paths those modules use
// (issue comments, the open labelled issues, pull requests, the merge, the branch refs). It keeps what
// was done, so a test can count it.

import { pageOfList } from "./paginate.js";

export function createFakeAskGateway({ repo = "acme/widgets", agentLogin = "night-shift-bot" } = {}) {
	const state = {
		issues: [], // { number, labels: [{ name }], state }
		comments: new Map(), // number -> [{ id, user, body }]
		pulls: new Map(), // number -> pull request
		merges: [], // { number, body }
		closed: [],
		deletedRefs: [],
		refs: new Set(), // branches that exist
		deleteStatus: null, // when set, every branch delete answers with this status
		mergeStatus: 200,
		failIssueComments: 0, // the next comment posts on an issue fail with a 422, which is not retried
		nextId: 1,
		omitLast: false, // leave `last` out of the Link header
		listings: [], // [{ number, page }] for every read of a comment list
		afterListing: [], // [{ number, run }]: run once, after the next read of that comment list, to change it between page reads
	};
	const root = `/repos/${repo}`;

	function addComment(number, login, body) {
		const id = state.nextId++;
		// Time follows the id, as on GitHub.
		const created_at = new Date(Date.UTC(2026, 0, 1, 0, 0, id)).toISOString();
		const comment = { id, user: { login }, body, created_at, issue_url: `https://api.github.com/repos/${repo}/issues/${number}` };
		state.comments.set(number, [...(state.comments.get(number) ?? []), comment]);
		return comment;
	}

	async function call(provider, method, path, body, options) {
		const url = new URL(path, "http://fake");
		const route = url.pathname;
		if (provider === "github") {
			if (!route.startsWith(`${root}/`)) return { status: 404, data: { message: "not found" } };
			const rest = route.slice(root.length);
			if (method === "GET" && rest === "/issues") {
				const open = state.issues.filter((issue) => issue.state === "open" && issue.labels.some((l) => l.name === url.searchParams.get("labels")));
				return { status: 200, data: Number(url.searchParams.get("page") ?? 1) === 1 ? open : [] };
			}
			if (method === "GET" && /^\/issues\/\d+$/.test(rest)) {
				const issue = state.issues.find((entry) => entry.number === Number(rest.split("/").at(-1)));
				return issue ? { status: 200, data: structuredClone(issue) } : { status: 404, data: { message: "not found" } };
			}
			let match = /^\/issues\/(\d+)\/comments$/.exec(rest);
			if (match) {
				const number = Number(match[1]);
				if (method === "GET") {
					state.listings.push({ number, page: Number(url.searchParams.get("page") ?? 1) });
					const { data, headers } = pageOfList(state.comments.get(number) ?? [], new URLSearchParams(url.searchParams.has("per_page") ? url.searchParams : { per_page: "1000" }), route, { omitLast: state.omitLast });
					// A test can delete a comment between two page reads.
					const at = state.afterListing.findIndex((entry) => entry.number === number);
					if (at >= 0) state.afterListing.splice(at, 1)[0].run();
					return { status: 200, data, headers };
				}
				if (method === "POST") {
					if (state.failIssueComments > 0 && state.issues.some((issue) => issue.number === number)) {
						state.failIssueComments--;
						return { status: 422, data: { message: "Validation failed" } };
					}
					return { status: 201, data: addComment(number, agentLogin, body.body) };
				}
			}
			match = /^\/pulls\/(\d+)$/.exec(rest);
			if (match) {
				const pr = state.pulls.get(Number(match[1]));
				if (!pr) return { status: 404, data: { message: "not found" } };
				if (method === "GET") return { status: 200, data: structuredClone(pr) };
				if (method === "PATCH") {
					pr.state = body.state;
					state.closed.push(pr.number);
					return { status: 200, data: structuredClone(pr) };
				}
			}
			match = /^\/pulls\/(\d+)\/merge$/.exec(rest);
			if (match && method === "PUT") {
				const pr = state.pulls.get(Number(match[1]));
				state.merges.push({ number: pr.number, body });
				if (state.mergeStatus !== 200) return { status: state.mergeStatus, data: { message: "Base branch was modified" } };
				if (body.sha !== pr.head.sha) return { status: 409, data: { message: "Head branch was modified" } };
				pr.state = "closed";
				pr.merged = true;
				return { status: 200, data: { merged: true } };
			}
			match = /^\/git\/refs\/heads\/(.+)$/.exec(rest);
			if (match && method === "DELETE") {
				const branch = decodeURIComponent(match[1]);
				if (state.deleteStatus) return { status: state.deleteStatus, data: { message: "Reference cannot be deleted" } };
				// GitHub answers 422 for a ref that does not exist.
				if (!state.refs.has(branch)) return { status: 422, data: { message: "Reference does not exist" } };
				state.refs.delete(branch);
				state.deletedRefs.push(branch);
				return { status: 204, data: "" };
			}
			match = /^\/git\/ref\/heads\/(.+)$/.exec(rest);
			if (match && method === "GET") {
				const branch = decodeURIComponent(match[1]);
				return state.refs.has(branch) ? { status: 200, data: { ref: `refs/heads/${branch}` } } : { status: 404, data: { message: "Not Found" } };
			}
			return { status: 404, data: { message: "not found" } };
		}
		return { status: 404, data: { message: "not found" } };
	}

	return {
		state,
		call,
		// Test helpers.
		addIssue(number, { labelled = true } = {}) {
			state.issues.push({ number, state: "open", labels: labelled ? [{ name: "night-shift" }] : [] });
		},
		addPull(number, { sha = "a".repeat(40), branch = `night-shift/issue-${number}`, headRepo = repo } = {}) {
			state.refs.add(branch);
			state.pulls.set(number, {
				number,
				state: "open",
				merged: false,
				title: "Fix slugify digits",
				html_url: `https://github.com/${repo}/pull/${number}`,
				changed_files: 3,
				additions: 41,
				deletions: 6,
				head: { sha, ref: branch, repo: { full_name: headRepo } },
				base: { ref: "main" },
			});
		},
		moveHead(number, sha) {
			state.pulls.get(number).head.sha = sha;
		},
		comment: addComment,
		commentsOn: (number) => state.comments.get(number) ?? [],
	};
}
