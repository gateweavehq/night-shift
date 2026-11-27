// A local HTTP server that plays the Sprites gateway: /v1/gateway/list plus the GitHub issue and
// comment paths, backed by an in-memory repository. It records every request it sees.

import { createServer } from "node:http";

export async function startFakeGateway({ repo = "acme/widgets", agentLogin = "night-shift-bot", issues = [], comments = {} } = {}) {
	const state = {
		issues: issues.map((issue) => ({ state: "open", labels: [], ...issue })),
		comments: new Map(Object.entries(comments).map(([number, list]) => [Number(number), [...list]])),
		requests: [],
		nextCommentId: 1000,
	};
	let base = "";

	const json = (res, status, body) => {
		const text = JSON.stringify(body);
		res.writeHead(status, { "content-type": "application/json" });
		res.end(text);
	};

	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const text = Buffer.concat(chunks).toString("utf8");
		const url = new URL(req.url, "http://fake");
		state.requests.push({ method: req.method, path: url.pathname, search: url.search, headers: req.headers, body: text });

		if (req.method === "GET" && url.pathname === "/v1/gateway/list") {
			return json(res, 200, {
				connections: [
					{ provider: "github", connection_id: "conn_fake", gateway_base_url: `${base}/v1/gateway/github/conn_fake` },
					{ provider: "openrouter", connection_id: "conn_fake2", gateway_base_url: `${base}/v1/gateway/openrouter/conn_fake2/` },
				],
			});
		}

		const root = `/v1/gateway/github/conn_fake/repos/${repo}`;
		if (!url.pathname.startsWith(`${root}/`)) return json(res, 404, { message: "not found" });
		const rest = url.pathname.slice(root.length);
		const page = Number(url.searchParams.get("page") ?? 1);
		const perPage = Number(url.searchParams.get("per_page") ?? 30);
		const paginate = (list) => list.slice((page - 1) * perPage, page * perPage);

		if (req.method === "GET" && rest === "/issues") {
			const label = url.searchParams.get("labels");
			const wanted = state.issues.filter(
				(issue) => issue.state === url.searchParams.get("state") && issue.labels.some((l) => l.name === label),
			);
			return json(res, 200, paginate(wanted));
		}
		const match = /^\/issues\/(\d+)\/comments$/.exec(rest);
		if (match) {
			const number = Number(match[1]);
			if (req.method === "GET") return json(res, 200, paginate(state.comments.get(number) ?? []));
			if (req.method === "POST") {
				const comment = { id: state.nextCommentId++, user: { login: agentLogin }, body: JSON.parse(text).body };
				state.comments.set(number, [...(state.comments.get(number) ?? []), comment]);
				return json(res, 201, comment);
			}
		}
		return json(res, 404, { message: "not found" });
	});

	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	base = `http://127.0.0.1:${server.address().port}`;

	return {
		base,
		listUrl: `${base}/v1/gateway/list`,
		state,
		commentsOn: (number) => state.comments.get(number) ?? [],
		close: () => {
			server.closeAllConnections();
			return new Promise((resolve) => server.close(resolve));
		},
	};
}
