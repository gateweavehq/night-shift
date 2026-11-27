// A local HTTP server that plays the Sprites gateway: /v1/gateway/list plus the GitHub issue and
// comment paths, backed by an in-memory repository. It records every request it sees.

import { createServer } from "node:http";

export async function startFakeGateway({ repo = "acme/widgets", agentLogin = "night-shift-bot", issues = [], comments = {} } = {}) {
	const state = {
		issues: issues.map((issue) => ({ state: "open", labels: [], ...issue })),
		comments: new Map(Object.entries(comments).map(([number, list]) => [Number(number), [...list]])),
		requests: [],
		// Injected faults: { method, path (RegExp), status, times, commit }. A fault with commit set
		// still stores the posted comment, then answers with the error: a post that went through.
		failures: [],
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
		const fault = state.failures.find((f) => f.times > 0 && f.method === req.method && f.path.test(rest));
		if (fault) {
			fault.times--;
			if (fault.commit) {
				const posted = /^\/issues\/(\d+)\/comments$/.exec(rest);
				const comment = { id: state.nextCommentId++, user: { login: agentLogin }, body: JSON.parse(text).body };
				state.comments.set(Number(posted[1]), [...(state.comments.get(Number(posted[1])) ?? []), comment]);
			}
			return json(res, fault.status, { message: "injected failure" });
		}
		if (req.method === "GET" && rest === "/mixed-case-json") {
			res.writeHead(200, { "content-type": "Application/JSON; Charset=UTF-8" });
			return res.end(JSON.stringify({ ok: true }));
		}
		if (req.method === "GET" && rest === "/plain-text") {
			res.writeHead(200, { "content-type": "text/plain" });
			return res.end("just text");
		}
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
		const one = /^\/issues\/(\d+)$/.exec(rest);
		if (req.method === "GET" && one) {
			const issue = state.issues.find((i) => i.number === Number(one[1]));
			return issue ? json(res, 200, issue) : json(res, 404, { message: "not found" });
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
		// Makes the next `times` requests that match answer with `status`.
		fail(method, path, status = 503, { times = 1, commit = false } = {}) {
			state.failures.push({ method, path, status, times, commit });
		},
		listUrl: `${base}/v1/gateway/list`,
		state,
		commentsOn: (number) => state.comments.get(number) ?? [],
		close: () => {
			server.closeAllConnections();
			return new Promise((resolve) => server.close(resolve));
		},
	};
}
