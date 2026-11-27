// An in-memory `gateway` for the ask and merge tests. It answers the GitHub paths those modules use
// (issue comments, the open labelled issues, pull requests, the merge, the branch refs) and the
// AgentMail paths (send, read a thread). It keeps every call, so a test can count what went out.

// Built at run time so no address is written out in the repository.
export const address = (name) => `${name}${String.fromCharCode(64)}mail.test`;

export function createFakeAskGateway({ repo = "acme/widgets", agentLogin = "night-shift-bot" } = {}) {
	const state = {
		issues: [], // { number, labels: [{ name }], state }
		comments: new Map(), // number -> [{ id, user, body }]
		pulls: new Map(), // number -> pull request
		merges: [], // { number, body }
		closed: [],
		deletedRefs: [],
		sent: [], // { inbox, to, subject, text }
		threads: new Map(), // thread id -> [{ message_id, from, text, labels }]
		mergeStatus: 200,
		nextId: 1,
	};
	const root = `/repos/${repo}`;

	function addComment(number, login, body) {
		const comment = { id: state.nextId++, user: { login }, body };
		state.comments.set(number, [...(state.comments.get(number) ?? []), comment]);
		return comment;
	}

	async function call(provider, method, path, body) {
		const url = new URL(path, "http://fake");
		const route = url.pathname;
		if (provider === "github") {
			if (!route.startsWith(`${root}/`)) return { status: 404, data: { message: "not found" } };
			const rest = route.slice(root.length);
			if (method === "GET" && rest === "/issues") {
				const open = state.issues.filter((issue) => issue.state === "open" && issue.labels.some((l) => l.name === url.searchParams.get("labels")));
				return { status: 200, data: Number(url.searchParams.get("page") ?? 1) === 1 ? open : [] };
			}
			let match = /^\/issues\/(\d+)\/comments$/.exec(rest);
			if (match) {
				const number = Number(match[1]);
				if (method === "GET") {
					return { status: 200, data: Number(url.searchParams.get("page") ?? 1) === 1 ? (state.comments.get(number) ?? []) : [] };
				}
				if (method === "POST") return { status: 201, data: addComment(number, agentLogin, body.body) };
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
				state.deletedRefs.push(decodeURIComponent(match[1]));
				return { status: 204, data: "" };
			}
			return { status: 404, data: { message: "not found" } };
		}
		if (provider === "agentmail") {
			let match = /^\/v0\/inboxes\/([^/]+)\/messages\/send$/.exec(route);
			if (match && method === "POST") {
				const thread = `thread-${state.sent.length + 1}`;
				state.sent.push({ inbox: decodeURIComponent(match[1]), ...body });
				state.threads.set(thread, [{ message_id: `m-${thread}`, from: "sender", text: body.text, labels: ["sent"] }]);
				return { status: 200, data: { message_id: `m-${thread}`, thread_id: thread } };
			}
			match = /^\/v0\/inboxes\/([^/]+)\/threads\/([^/]+)$/.exec(route);
			if (match && method === "GET") {
				const messages = state.threads.get(decodeURIComponent(match[2]));
				if (!messages) return { status: 404, data: { name: "NotFoundError" } };
				return { status: 200, data: { thread_id: match[2], messages } };
			}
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
		reply(thread, from, text) {
			state.threads.get(thread).push({ message_id: `r-${state.nextId++}`, from, text, labels: ["received"] });
		},
	};
}
