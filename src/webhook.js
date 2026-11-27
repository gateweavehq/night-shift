// GitHub webhook handling: check the signature, then decide what a delivery means. It answers
// fast and leaves the work to the queue, because GitHub gives up on a slow delivery.

import { createHmac, timingSafeEqual } from "node:crypto";

const MAX_SEEN = 2048;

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

function first(value) {
	return Array.isArray(value) ? value[0] : value;
}

export function createWebhookHandler({ secret, label, queue, onComment = async () => {}, log }) {
	if (!secret) throw new Error("a webhook secret is required");
	const wanted = String(label).toLowerCase();
	const seen = new Set();

	function remember(id) {
		seen.add(id);
		if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value);
	}

	// headers: lower-case names, as node:http gives them. rawBody: the Buffer as it arrived.
	function handle({ headers, rawBody }) {
		if (!verifySignature(secret, rawBody, first(headers["x-hub-signature-256"]))) {
			log.warn("webhook rejected: bad signature");
			return { status: 401, body: { error: "bad signature" } };
		}
		const event = first(headers["x-github-event"]);
		const deliveryId = first(headers["x-github-delivery"]);

		if (event === "ping") return { status: 200, body: { ok: true, pong: true } };

		if (deliveryId) {
			if (seen.has(deliveryId)) {
				log.info("webhook ignored: repeated delivery", { delivery: deliveryId });
				return { status: 202, body: { ignored: "repeated delivery" } };
			}
			remember(deliveryId);
		}

		let payload;
		try {
			payload = JSON.parse(rawBody.toString("utf8"));
		} catch {
			return { status: 400, body: { error: "body is not JSON" } };
		}

		if (event === "issues" && payload.action === "labeled") {
			const number = payload.issue?.number;
			if (String(payload.label?.name ?? "").toLowerCase() !== wanted || !Number.isInteger(number)) {
				return { status: 202, body: { ignored: "other label" } };
			}
			const added = queue.enqueue(number);
			log.info("issue queued", { issue: number, delivery: deliveryId, alreadyQueued: !added });
			return { status: 202, body: { queued: added } };
		}

		if (event === "issue_comment" && payload.action === "created") {
			// Later slices decide what a comment means. A failing hook must not fail the delivery.
			Promise.resolve()
				.then(() => onComment(payload, { deliveryId }))
				.catch((error) => log.error("comment hook failed", { error }));
			return { status: 202, body: { handed: "comment" } };
		}

		log.info("webhook ignored", { event, action: payload.action, delivery: deliveryId });
		return { status: 202, body: { ignored: "event" } };
	}

	return { handle };
}
