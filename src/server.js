// The HTTP side: one route, POST /webhook. createApp wires the pieces of this slice together.

import { createServer as createHttpServer } from "node:http";
import { createGithub, withRetry } from "./github.js";
import { claimIssue, isFinal } from "./ledger.js";
import { createQueue, reconcile } from "./queue.js";
import { createDeliveryStore, createWebhookHandler } from "./webhook.js";

const MAX_BODY_BYTES = 5 * 1024 * 1024;
const BODY_TIMEOUT_MS = 300_000;
const DELIVERY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createServer({
	handler,
	log,
	maxBodyBytes = MAX_BODY_BYTES,
	bodyTimeoutMs = BODY_TIMEOUT_MS,
}) {
	function reply(res, status, body, { close = false } = {}) {
		const bytes = Buffer.from(JSON.stringify(body), "utf8");
		res.writeHead(status, {
			"content-type": "application/json",
			"content-length": bytes.length,
			...(close ? { connection: "close" } : {}),
		});
		const step = 64 * 1024;
		if (bytes.length <= step) {
			res.end(bytes);
			return undefined;
		}
		return (async () => {
			const unblocked = () => new Promise((resolve) => {
				const done = () => {
					res.off("drain", done);
					res.off("close", done);
					resolve();
				};
				res.once("drain", done);
				res.once("close", done);
			});
			for (let at = 0; at < bytes.length; at += step) {
				if (res.destroyed) return;
				try {
					if (!res.write(bytes.subarray(at, at + step))) await unblocked();
				} catch {
					return;
				}
			}
			if (!res.destroyed) res.end();
		})();
	}

	const server = createHttpServer(async (req, res) => {
		const path = (req.url ?? "").split("?")[0];
		const deliveryHeader = Array.isArray(req.headers["x-github-delivery"])
			? req.headers["x-github-delivery"][0]
			: req.headers["x-github-delivery"];
		const delivery = typeof deliveryHeader === "string" && DELIVERY_ID.test(deliveryHeader)
			? deliveryHeader
			: undefined;
		const request = { method: req.method, path, ...(delivery ? { delivery } : {}) };
		let readingBody = false;
		let bodyTimedOut = false;
		let serverClosing = false;
		let abortLogged = false;
		// A rejected upload is not drained: the bytes that follow it are ambiguous, so the answer is a close.
		// Ending the socket after `finish` lets a response queued behind an earlier one reach the wire first.
		const closeAfterResponse = () => {
			serverClosing = true;
			req.pause();
			res.once("finish", () => {
				if (res.socket && !res.socket.destroyed) res.socket.end();
			});
		};
		const logAbort = () => {
			if (abortLogged || bodyTimedOut) return;
			abortLogged = true;
			log.info("request aborted by the client", request);
		};
		res.on("close", () => {
			if (!serverClosing && !res.writableFinished) logAbort();
		});
		try {
			const stopBodyTimer = () => clearTimeout(bodyTimer);
			const bodyTimer = bodyTimeoutMs > 0
				? setTimeout(() => {
						bodyTimedOut = true;
						log.info("request body timed out", request);
						closeAfterResponse();
						if (!res.headersSent) void reply(res, 408, { error: "request body timed out" }, { close: true });
					}, bodyTimeoutMs)
				: null;
			req.once("end", stopBodyTimer);
			req.once("close", stopBodyTimer);

			if (path !== "/webhook") {
				closeAfterResponse();
				await reply(res, 404, { error: "not found" }, { close: true });
				return;
			}
			if (req.method !== "POST") {
				closeAfterResponse();
				await reply(res, 405, { error: "use POST" }, { close: true });
				return;
			}

			const chunks = [];
			let size = 0;
			readingBody = true;
			try {
				for await (const chunk of req) {
					size += chunk.length;
					if (size > maxBodyBytes) {
						void reply(res, 413, { error: "body too large" });
						serverClosing = true;
						req.destroy();
						return;
					}
					chunks.push(chunk);
				}
			} catch (error) {
				stopBodyTimer();
				throw error;
			}
			readingBody = false;
			if (bodyTimedOut) return;
			const { status, body } = await handler.handle({ headers: req.headers, rawBody: Buffer.concat(chunks) });
			await reply(res, status, body);
		} catch (error) {
			if (bodyTimedOut) return;
			if (readingBody && (error?.message === "aborted" || error?.code === "ECONNRESET")) {
				logAbort();
				return;
			}
			log.error("request failed", { ...request, error });
			if (!res.headersSent) void reply(res, 500, { error: "internal error" });
		}
	});
	// The timer above keeps Node's request deadline even for an upload answered before its body is read.
	server.requestTimeout = 0;
	return server;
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
