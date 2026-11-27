// GitHub webhook handling: check the signature, then decide what a delivery means. It answers
// fast and leaves the work to the queue, because GitHub gives up on a slow delivery.

import { createHmac, timingSafeEqual } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// GitHub only lets a delivery be redelivered for a few days. Ids are kept well past that, by age
// and not by count, so a burst of other deliveries cannot push an id out early.
const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

// The delivery ids already handled. With a path they are also kept in a file (one JSON line per
// id), so a restart does not forget them. A file that cannot be read or written costs only the
// memory of the restart: the store keeps working in memory and reports the problem through onError.
export function createDeliveryStore({ path, now = () => Date.now(), retentionMs = RETENTION_MS, onError = () => {} } = {}) {
	const seen = new Map(); // id -> time; insertion order is time order

	function prune() {
		const cutoff = now() - retentionMs;
		let pruned = false;
		for (const [id, time] of seen) {
			if (time >= cutoff) break;
			seen.delete(id);
			pruned = true;
		}
		return pruned;
	}

	if (path) {
		try {
			const text = readFileSync(path, "utf8");
			// A crash in the middle of an append leaves a last line with no newline. Appending to it
			// would glue the next id onto the fragment and lose both, so the file is rewritten whole.
			const torn = text.length > 0 && !text.endsWith("\n");
			for (const line of text.split("\n")) {
				try {
					const { id, time } = JSON.parse(line);
					if (typeof id === "string" && Number.isFinite(time)) seen.set(id, time);
				} catch {
					// A torn or blank line, for example from a crash in the middle of a write.
				}
			}
			if (prune() || torn) {
				const lines = [...seen].map(([id, time]) => JSON.stringify({ id, time }));
				writeFileSync(`${path}.tmp`, lines.length ? `${lines.join("\n")}\n` : "");
				renameSync(`${path}.tmp`, path);
			}
		} catch (error) {
			if (error?.code !== "ENOENT") onError(error);
		}
	}

	return {
		has(id) {
			const time = seen.get(id);
			return time !== undefined && time >= now() - retentionMs;
		},
		add(id) {
			const time = now();
			seen.delete(id);
			seen.set(id, time);
			prune();
			if (!path) return;
			try {
				mkdirSync(dirname(path), { recursive: true });
				appendFileSync(path, `${JSON.stringify({ id, time })}\n`);
			} catch (error) {
				onError(error);
			}
		},
		size: () => seen.size,
	};
}

export function sign(secret, rawBody) {
	return `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

// HMAC-SHA256 over the raw bytes, compared in constant time.
export function verifySignature(secret, rawBody, header) {
	if (typeof header !== "string") return false;
	const expected = Buffer.from(sign(secret, rawBody));
	const given = Buffer.from(header);
	return given.length === expected.length && timingSafeEqual(given, expected);
}

const NO_WAKE = { hold: async () => () => {} };

function first(value) {
	return Array.isArray(value) ? value[0] : value;
}

// `halted` says a checkpoint was restored and this process is about to be replaced. Until then a delivery gets
// a 503 and starts nothing, and is not recorded as handled: GitHub or the owner can send it again.
// `wake` (src/wake.js) keeps the Sprite awake: a Sprite sleeps once no request is open, so a delivery that starts
// work takes a hold before it is answered and gives it back when that work is done. A restore that returns while the
// hold is taken gets the same 503: the hold is given back and the delivery is neither started nor recorded.
export function createWebhookHandler({ secret, label, repo, queue, onComment = async () => {}, log, deliveries, halted = () => false, wake = NO_WAKE }) {
	if (!secret) throw new Error("a webhook secret is required");
	if (!repo) throw new Error("the repository is required");
	const wanted = String(label).toLowerCase();
	const wantedRepo = String(repo).toLowerCase();
	const seen =
		deliveries ?? createDeliveryStore({ onError: (error) => log.warn("delivery ids could not be saved", { error }) });
	// Deliveries waiting for their hold. They are not recorded yet, so a restore in the meantime leaves them free to
	// come again, and a copy that arrives while they wait is still a repeat.
	const taking = new Set();

	// Takes the hold, then looks at `halted` again: a restore may have returned while the hold was taken. Gives
	// the release, or null after a restore, with the hold given back and the delivery left unrecorded.
	async function holdFor(deliveryId) {
		if (deliveryId) taking.add(deliveryId);
		let release;
		try {
			release = await wake.hold();
		} finally {
			if (deliveryId) taking.delete(deliveryId);
		}
		if (halted()) {
			await release();
			log.info("webhook not taken: this process is about to restart", { delivery: deliveryId });
			return null;
		}
		if (deliveryId) seen.add(deliveryId);
		return release;
	}

	// headers: lower-case names, as node:http gives them. rawBody: the Buffer as it arrived.
	async function handle({ headers, rawBody }) {
		if (!verifySignature(secret, rawBody, first(headers["x-hub-signature-256"]))) {
			log.warn("webhook rejected: bad signature");
			return { status: 401, body: { error: "bad signature" } };
		}
		const event = first(headers["x-github-event"]);
		const deliveryId = first(headers["x-github-delivery"]);

		if (halted()) {
			log.info("webhook not taken: this process is about to restart", { event, delivery: deliveryId });
			return { status: 503, body: { error: "restarting" } };
		}

		// Before any event is dispatched, a ping included: a redelivery must never do the work twice.
		if (deliveryId && (seen.has(deliveryId) || taking.has(deliveryId))) {
			log.info("webhook ignored: repeated delivery", { delivery: deliveryId });
			return { status: 202, body: { ignored: "repeated delivery" } };
		}
		// Everything up to the work itself is decided at once, so a copy of this delivery cannot slip in between.
		const { response, start } = route(event, deliveryId, rawBody);
		if (!start) {
			if (deliveryId) seen.add(deliveryId);
			return response;
		}
		const release = await holdFor(deliveryId);
		if (!release) return { status: 503, body: { error: "restarting" } };
		start(release);
		return response;
	}

	// Gives { response } for a delivery that starts nothing, or { response, start(release) } for one that starts work.
	function route(event, deliveryId, rawBody) {
		if (event === "ping") return { response: { status: 200, body: { ok: true, pong: true } } };

		let payload;
		try {
			payload = JSON.parse(rawBody.toString("utf8"));
		} catch {
			return { response: { status: 400, body: { error: "body is not JSON" } } };
		}

		// Issue numbers repeat across repositories, so only this service's own repository counts.
		if (event === "issues" || event === "issue_comment") {
			const from = String(payload?.repository?.full_name ?? "").toLowerCase();
			if (from !== wantedRepo) {
				log.warn("webhook ignored: other repository", { event, delivery: deliveryId, repository: from });
				return { response: { status: 202, body: { ignored: "other repository" } } };
			}
		}

		if (event === "issues" && payload.action === "labeled") {
			const number = payload.issue?.number;
			if (String(payload.label?.name ?? "").toLowerCase() !== wanted || !Number.isInteger(number)) {
				return { response: { status: 202, body: { ignored: "other label" } } };
			}
			const response = { status: 202, body: { queued: true } };
			return {
				response,
				start(release) {
					const added = queue.enqueue(number);
					response.body.queued = added;
					log.info("issue queued", { issue: number, delivery: deliveryId, alreadyQueued: !added });
					// The queue goes on to the next waiting issue before it is idle, so back-to-back issues share one task.
					Promise.resolve(queue.idle()).finally(release);
				},
			};
		}

		if (event === "issue_comment" && payload.action === "created") {
			return {
				response: { status: 202, body: { handed: "comment" } },
				start(release) {
					// Later slices decide what a comment means. A failing hook must not fail the delivery.
					Promise.resolve()
						.then(() => onComment(payload, { deliveryId }))
						.catch((error) => log.error("comment hook failed", { error }))
						.finally(release);
				},
			};
		}

		log.info("webhook ignored", { event, action: payload.action, delivery: deliveryId });
		return { response: { status: 202, body: { ignored: "event" } } };
	}

	return { handle };
}
