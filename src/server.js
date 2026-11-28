// The HTTP side: one route, POST /webhook. createApp wires the pieces of this slice together.

import { createServer as createHttpServer } from "node:http";
import { createGithub, withRetry } from "./github.js";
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
		const path = (req.url ?? "").split("?")[0];
		const delivery = Array.isArray(req.headers["x-github-delivery"]) ? req.headers["x-github-delivery"][0] : req.headers["x-github-delivery"];
		const request = { method: req.method, path, ...(delivery ? { delivery } : {}) };
		let readingBody = false;
		try {
			if (path !== "/webhook") return reply(res, 404, { error: "not found" });
			if (req.method !== "POST") return reply(res, 405, { error: "use POST" });

			const chunks = [];
			let size = 0;
			readingBody = true;
			for await (const chunk of req) {
				size += chunk.length;
				if (size > maxBodyBytes) {
					reply(res, 413, { error: "body too large" });
					req.destroy();
					return;
				}
				chunks.push(chunk);
			}
			readingBody = false;
			const { status, body } = await handler.handle({ headers: req.headers, rawBody: Buffer.concat(chunks) });
			reply(res, status, body);
		} catch (error) {
			if (readingBody && (error?.message === "aborted" || error?.code === "ECONNRESET")) {
				log.info("request aborted by the client", request);
				return;
			}
			log.error("request failed", { ...request, error });
			if (!res.headersSent) reply(res, 500, { error: "internal error" });
		}
	});
}

// onIssue runs after an issue is claimed; slice 2 fills it in. onComment gets issue_comment.created.
// deliveriesPath keeps handled delivery ids across restarts. retry ({ delays, sleep }) tunes backoff.
// halted() says a checkpoint was restored: no job starts and no delivery is taken until the restart.
// afterReconcile runs after every reconcile (start-up included), for work that GitHub will not send again.
// wake (src/wake.js) keeps the Sprite awake from a webhook's answer to the end of the work it starts.
export function createApp({ config, webhookSecret, gateway, log, onIssue = async () => {}, onComment, deliveriesPath, retry, halted = () => false, afterReconcile, wake }) {
	const github = createGithub({ gateway, repo: config.repo, log });
	const wanted = String(config.label).toLowerCase();

	// A signed webhook body is a hint and GitHub is the truth: the issue is read again before it is claimed. It must
	// be open, carry the label now, and not be a pull request. A read that fails ignores the event: nothing is claimed
	// on a guess, and the next start-up finds the issue again from GitHub's own list.
	async function confirmed(number) {
		let issue;
		try {
			issue = await withRetry(() => github.getIssue(number), { what: `confirm issue ${number}`, log, ...retry });
		} catch (error) {
			log.error("issue ignored: GitHub could not confirm it", { issue: number, reason: "not confirmed by GitHub", error });
			return false;
		}
		const labelled = (Array.isArray(issue?.labels) ? issue.labels : []).some(
			(label) => String(typeof label === "string" ? label : (label?.name ?? "")).toLowerCase() === wanted,
		);
		const ok = issue?.number === number && issue.state === "open" && labelled && !issue.pull_request;
		if (!ok) log.info("issue ignored", { issue: number, reason: "not confirmed by GitHub" });
		return ok;
	}

	async function work(number) {
		if (!(await confirmed(number))) return;
		const { entries } = await claimIssue({ github, login: config.agentLogin, number, retry: { log, ...retry }, log });
		if (isFinal(entries)) return;
		await onIssue({ number, entries });
	}

	const queue = createQueue({ process: work, log, halted });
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
		halted,
		wake,
	});
	const server = createServer({ handler, log });

	return {
		server,
		queue,
		github,
		reconcile: async () => {
			const queued = await reconcile({ github, queue, label: config.label, login: config.agentLogin, log, retry });
			if (afterReconcile && !halted()) await afterReconcile();
			return queued;
		},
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
