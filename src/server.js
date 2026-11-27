// The HTTP side: one route, POST /webhook. createApp wires the pieces of this slice together.

import { createServer as createHttpServer } from "node:http";
import { createGithub } from "./github.js";
import { claimIssue, isFinal } from "./ledger.js";
import { createQueue, reconcile } from "./queue.js";
import { createDeliveryStore, createWebhookHandler } from "./webhook.js";

const MAX_BODY_BYTES = 5 * 1024 * 1024;

export function createServer({ handler, log, maxBodyBytes = MAX_BODY_BYTES }) {
	function reply(res, status, body) {
		const text = JSON.stringify(body);
		res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
		res.end(text);
	}

	return createHttpServer(async (req, res) => {
		try {
			const path = (req.url ?? "").split("?")[0];
			if (path !== "/webhook") return reply(res, 404, { error: "not found" });
			if (req.method !== "POST") return reply(res, 405, { error: "use POST" });

			const chunks = [];
			let size = 0;
			for await (const chunk of req) {
				size += chunk.length;
				if (size > maxBodyBytes) {
					reply(res, 413, { error: "body too large" });
					req.destroy();
					return;
				}
				chunks.push(chunk);
			}
			const { status, body } = handler.handle({ headers: req.headers, rawBody: Buffer.concat(chunks) });
			reply(res, status, body);
		} catch (error) {
			log.error("request failed", { error });
			if (!res.headersSent) reply(res, 500, { error: "internal error" });
		}
	});
}

// onIssue runs after an issue is claimed; slice 2 fills it in. onComment gets issue_comment.created.
// deliveriesPath keeps handled delivery ids across restarts. retry ({ delays, sleep }) tunes backoff.
export function createApp({ config, webhookSecret, gateway, log, onIssue = async () => {}, onComment, deliveriesPath, retry }) {
	const github = createGithub({ gateway, repo: config.repo });

	async function work(number) {
		const { entries } = await claimIssue({ github, login: config.agentLogin, number, retry: { log, ...retry } });
		if (isFinal(entries)) return;
		await onIssue({ number, entries });
	}

	const queue = createQueue({ process: work, log });
	const deliveries = createDeliveryStore({
		path: deliveriesPath,
		onError: (error) => log.warn("delivery ids could not be saved", { error }),
	});
	const handler = createWebhookHandler({
		secret: webhookSecret,
		label: config.label,
		repo: config.repo,
		queue,
		onComment,
		log,
		deliveries,
	});
	const server = createServer({ handler, log });

	return {
		server,
		queue,
		github,
		reconcile: () => reconcile({ github, queue, label: config.label, login: config.agentLogin, log, retry }),
		listen: (port, host) =>
			new Promise((resolve, reject) => {
				server.once("error", reject);
				server.listen(port, host, () => {
					server.off("error", reject);
					resolve(server.address());
				});
			}),
		close: () => new Promise((resolve) => server.close(() => resolve())),
	};
}
