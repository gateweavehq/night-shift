// An in-memory GitHub behind the `gateway.call` shape: issues, issue comments, and the Git Data and
// pull request calls that src/commit.js makes. It outlives a "restart" in a test, as GitHub does.

import { createHash } from "node:crypto";
import { pageOfList } from "./paginate.js";

const json = (status, data) => ({ status, data, headers: {} });

export function createFakeGithub({ repo = "acme/widgets", agentLogin = "night-shift-bot", issues = {}, label = "night-shift", hexShas = false } = {}) {
	const state = {
		issues: new Map(Object.entries(issues).map(([number, issue]) => [Number(number), { number: Number(number), state: "open", labels: [{ name: label }], body: "", ...issue }])),
		comments: new Map(),
		branches: new Map(), // branch -> head sha
		commits: [], // [{ sha, tree, parents, message }]
		blobs: [],
		merges: [], // [{ number, sha }]
		pulls: [], // [{ number, title, body, head, base, state, merged }]
		requests: [],
		nextCommentId: 1,
		// What GitHub stamps as `updated_at` on a new comment. A test sets it to move time.
		clock: () => new Date().toISOString(),
		onComment: () => {},
	};
	const root = `/repos/${repo}`;

	// `updatedAt` stamps the comment, for tests of the `since` query; by default it is the clock's time.
	function addComment(number, body, login = agentLogin, { updatedAt } = {}) {
		const id = state.nextCommentId++;
		const created_at = new Date(Date.UTC(2026, 0, 1, 0, 0, id)).toISOString();
		const comment = { id, user: { login }, body, created_at, updated_at: updatedAt ?? state.clock(), issue_url: `https://api.github.com/repos/${repo}/issues/${number}` };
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
			const wanted = params.get("labels");
			const listed = [...state.issues.values()].filter((i) => i.state === "open" && (!wanted || i.labels.some((l) => l.name === wanted)));
			return json(200, paginate(listed));
		}
		let match = /^\/issues\/comments\/(\d+)$/.exec(rest);
		if (match && method === "GET") {
			const found = [...state.comments.values()].flat().find((c) => c.id === Number(match[1]));
			return found ? json(200, found) : json(404, { message: "Not Found" });
		}
		match = /^\/issues\/(\d+)$/.exec(rest);
		if (match && method === "GET") {
			const issue = state.issues.get(Number(match[1]));
			return issue ? json(200, issue) : json(404, { message: "not found" });
		}
		match = /^\/issues\/(\d+)\/comments$/.exec(rest);
		if (match) {
			const number = Number(match[1]);
			if (method === "GET") {
				// `since` keeps the comments updated at or after it, as GitHub does.
				const since = params.get("since");
				const listed = (state.comments.get(number) ?? []).filter((c) => !since || Date.parse(c.updated_at) >= Date.parse(since));
				const { data, headers } = pageOfList(listed, params.has("per_page") ? params : new URLSearchParams({ per_page: "1000" }), rawPath);
				return { status: 200, data, headers };
			}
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
		match = /^\/compare\/([^/]+)\.\.\.([^/]+)$/.exec(rest);
		if (match && method === "GET") {
			const [, base, head] = match;
			const parents = new Map(state.commits.map((commit) => [commit.sha, commit.parents ?? []]));
			const contains = (start, target) => {
				const seen = new Set();
				const stack = [start];
				while (stack.length > 0) {
					const sha = stack.pop();
					if (sha === target) return true;
					if (sha === undefined || seen.has(sha)) continue;
					seen.add(sha);
					stack.push(...(parents.get(sha) ?? []));
				}
				return false;
			};
			const status = base === head ? "identical" : contains(head, base) ? "ahead" : contains(base, head) ? "behind" : "diverged";
			return json(200, { status });
		}
		if (method === "POST" && rest === "/git/commits") {
			// The ask only takes real-looking commit ids, so a test that goes through it asks for them.
			const sha = hexShas ? createHash("sha1").update(`commit-${state.commits.length + 1}`).digest("hex") : `commit-${state.commits.length + 1}`;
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
		if (match && method === "DELETE") {
			return state.branches.delete(decodeURIComponent(match[1])) ? json(204, "") : json(422, { message: "Reference does not exist" });
		}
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
				state: "open",
				merged: false,
				head: { ref: body.head, sha: state.branches.get(body.head), repo: { full_name: repo } },
				base: { ref: body.base },
			};
			state.pulls.push(pull);
			return json(201, pull);
		}
		match = /^\/pulls\/(\d+)$/.exec(rest);
		if (match && method === "GET") {
			const pull = state.pulls.find((p) => p.number === Number(match[1]));
			return pull ? json(200, pull) : json(404, { message: "Not Found" });
		}
		if (match && method === "PATCH") {
			const pull = state.pulls.find((p) => p.number === Number(match[1]));
			if (!pull) return json(404, { message: "Not Found" });
			Object.assign(pull, body);
			return json(200, pull);
		}
		match = /^\/pulls\/(\d+)\/merge$/.exec(rest);
		if (match && method === "PUT") {
			const pull = state.pulls.find((p) => p.number === Number(match[1]));
			if (!pull) return json(404, { message: "Not Found" });
			if (body.sha !== pull.head.sha) return json(409, { message: "Head branch was modified" });
			state.merges.push({ number: pull.number, sha: body.sha });
			pull.state = "closed";
			pull.merged = true;
			return json(200, { merged: true });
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
