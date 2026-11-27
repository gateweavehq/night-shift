// An in-memory GitHub behind the `gateway.call` shape: issues, issue comments, and the Git Data and
// pull request calls that src/commit.js makes. It outlives a "restart" in a test, as GitHub does.

import { createHash } from "node:crypto";

const json = (status, data) => ({ status, data, headers: {} });

export function createFakeGithub({ repo = "acme/widgets", agentLogin = "night-shift-bot", issues = {}, label = "night-shift" } = {}) {
	const state = {
		issues: new Map(Object.entries(issues).map(([number, issue]) => [Number(number), { number: Number(number), state: "open", labels: [{ name: label }], body: "", ...issue }])),
		comments: new Map(),
		branches: new Map(), // branch -> head sha
		commits: [], // [{ sha, tree, parents, message }]
		blobs: [],
		pulls: [], // [{ number, title, body, head, base }]
		requests: [],
		nextCommentId: 1,
		onComment: () => {},
	};
	const root = `/repos/${repo}`;

	function addComment(number, body, login = agentLogin) {
		const comment = { id: state.nextCommentId++, user: { login }, body };
		state.comments.set(number, [...(state.comments.get(number) ?? []), comment]);
		const match = /<!-- night-shift:v1 (\{.*\}) -->\s*$/.exec(body);
		if (match) state.onComment(JSON.parse(match[1]).step, comment);
		return comment;
	}

	async function call(provider, method, fullPath, body) {
		state.requests.push({ provider, method, path: fullPath, body });
		const [rawPath, query = ""] = fullPath.split("?");
		const params = new URLSearchParams(query);
		if (provider !== "github" || !rawPath.startsWith(`${root}/`)) return json(404, { message: "not found" });
		const rest = rawPath.slice(root.length);
		const page = Number(params.get("page") ?? 1);
		const perPage = Number(params.get("per_page") ?? 30);
		const paginate = (list) => list.slice((page - 1) * perPage, page * perPage);

		if (method === "GET" && rest === "/issues") {
			return json(200, paginate([...state.issues.values()].filter((i) => i.state === "open")));
		}
		let match = /^\/issues\/(\d+)$/.exec(rest);
		if (match && method === "GET") {
			const issue = state.issues.get(Number(match[1]));
			return issue ? json(200, issue) : json(404, { message: "not found" });
		}
		match = /^\/issues\/(\d+)\/comments$/.exec(rest);
		if (match) {
			const number = Number(match[1]);
			if (method === "GET") return json(200, paginate(state.comments.get(number) ?? []));
			if (method === "POST") return json(201, addComment(number, body.body));
		}

		match = /^\/git\/ref\/heads\/(.+)$/.exec(rest);
		if (match && method === "GET") {
			const head = state.branches.get(match[1]);
			return head ? json(200, { object: { type: "commit", sha: head } }) : json(404, { message: "Not Found" });
		}
		match = /^\/git\/commits\/(.+)$/.exec(rest);
		if (match && method === "GET") {
			const known = state.commits.find((c) => c.sha === match[1]);
			return json(200, { sha: match[1], tree: { sha: known?.tree ?? `tree-of-${match[1]}` } });
		}
		if (method === "POST" && rest === "/git/blobs") {
			const content = Buffer.from(body.content, "base64");
			state.blobs.push(content);
			return json(201, { sha: `blob-${createHash("sha1").update(content).digest("hex").slice(0, 12)}` });
		}
		// The tree id follows what is in it, as on GitHub: the same change gives the same tree.
		if (method === "POST" && rest === "/git/trees") {
			const hash = createHash("sha1").update(JSON.stringify([body.base_tree, body.tree])).digest("hex").slice(0, 12);
			return json(201, { sha: `tree-${hash}` });
		}
		if (method === "POST" && rest === "/git/commits") {
			const sha = `commit-${state.commits.length + 1}`;
			state.commits.push({ sha, tree: body.tree, parents: body.parents, message: body.message });
			return json(201, { sha });
		}
		if (method === "POST" && rest === "/git/refs") {
			const name = body.ref.replace(/^refs\/heads\//, "");
			if (state.branches.has(name)) return json(422, { message: "Reference already exists" });
			state.branches.set(name, body.sha);
			return json(201, {});
		}
		match = /^\/git\/refs\/heads\/(.+)$/.exec(rest);
		if (match && method === "PATCH") {
			if (!state.branches.has(match[1])) return json(422, { message: "Reference does not exist" });
			state.branches.set(match[1], body.sha);
			return json(200, {});
		}
		if (method === "GET" && rest === "/pulls") {
			const head = params.get("head") ?? "";
			return json(200, state.pulls.filter((p) => `${repo.split("/")[0]}:${p.head.ref}` === head));
		}
		if (method === "POST" && rest === "/pulls") {
			const number = 100 + state.pulls.length + 1;
			const pull = {
				number,
				html_url: `https://github.com/${repo}/pull/${number}`,
				title: body.title,
				body: body.body,
				head: { ref: body.head, repo: { full_name: repo } },
				base: { ref: body.base },
			};
			state.pulls.push(pull);
			return json(201, pull);
		}
		return json(404, { message: `not found: ${method} ${rest}` });
	}

	return {
		call,
		state,
		// A comment by someone else, for tests of the trust rule.
		addComment,
		commentsOn: (number) => state.comments.get(number) ?? [],
	};
}
