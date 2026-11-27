// AgentMail through the Sprites gateway: send one email to the owner, read the replies in its
// thread. The paths follow AgentMail's REST API. Whether the gateway forwards them is checked on a
// real Sprite, so nothing else in Night Shift depends on this file's details.

const ADDRESS = /[^\s<>,;"'()[\]]+@[^\s<>,;"'()[\]]+/g;

/**
 * The one address inside a From header, in lower case, or "" when there is not exactly one.
 * "Name <a@b>" and "a@b" give "a@b". Two mailboxes, or a display name that looks like an address
 * next to the real one, give "": a sender we cannot name with certainty is not accepted.
 */
export function addressOf(from) {
	const found = String(from ?? "").match(ADDRESS) ?? [];
	return found.length === 1 ? found[0].toLowerCase() : "";
}

/**
 * True when AgentMail vouches for the sender. It delivers mail it could not authenticate with the
 * label `unauthenticated`, and `authentication_results` keeps a verdict only when it speaks for the
 * From domain. So both must agree: no such label, and at least one aligned pass. A message without
 * the field (older than the field, or from another provider) is not accepted.
 */
export function isAuthenticated(message) {
	const labels = Array.isArray(message?.labels) ? message.labels : [];
	if (labels.some((label) => String(label).toLowerCase() === "unauthenticated")) return false;
	const results = message?.authentication_results;
	if (results === null || typeof results !== "object") return false;
	return ["dmarc", "dkim", "spf"].some((key) => String(results[key] ?? "").toLowerCase() === "pass");
}

function must(res, what) {
	if (res.status < 200 || res.status >= 300) {
		const error = new Error(`AgentMail ${what} failed with status ${res.status}`);
		error.status = res.status;
		throw error;
	}
	return res.data;
}

const MAX_PAGES = 20;

/**
 * @param {object} options
 * @param {{ call: Function }} options.gateway
 * @param {string} options.inboxId the AgentMail inbox Night Shift sends from
 * @param {string} options.ownerEmail the only recipient
 */
export function createAgentMail({ gateway, inboxId, ownerEmail }) {
	if (typeof inboxId !== "string" || inboxId.trim() === "") throw new Error("mail: an inbox id is required");
	if (typeof ownerEmail !== "string" || ownerEmail.trim() === "") throw new Error("mail: the owner's address is required");
	const inbox = encodeURIComponent(inboxId.trim());

	return {
		/**
		 * Sends one email to the owner. Resolves with the ids of the message and its thread.
		 * `idempotencyKey` makes a retried send return the first one instead of sending again.
		 */
		async send({ subject, text, idempotencyKey }) {
			if (idempotencyKey !== undefined && !/^[A-Za-z0-9._~-]{1,256}$/.test(idempotencyKey)) {
				throw new Error("mail: the idempotency key must be 1 to 256 characters of A-Z a-z 0-9 . _ ~ -");
			}
			const options = idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : undefined;
			const data = must(
				await gateway.call("agentmail", "POST", `/v0/inboxes/${inbox}/messages/send`, { to: ownerEmail.trim(), subject, text }, options),
				"send",
			);
			if (typeof data?.thread_id !== "string" || data.thread_id === "") throw new Error("AgentMail send did not return a thread id");
			return { threadId: data.thread_id, messageId: typeof data.message_id === "string" ? data.message_id : null };
		},

		/**
		 * The messages other people wrote in a thread, oldest first:
		 * [{ id, from, text, authenticated }]. `authenticated` says AgentMail vouches for the sender.
		 */
		async readThread(threadId) {
			// The first page holds the newest messages; the token leads to older ones.
			const pages = [];
			let token = null;
			for (let page = 0; page < MAX_PAGES; page++) {
				const query = `limit=100${token ? `&page_token=${encodeURIComponent(token)}` : ""}`;
				const data = must(
					await gateway.call("agentmail", "GET", `/v0/inboxes/${inbox}/threads/${encodeURIComponent(threadId)}?${query}`),
					"read thread",
				);
				pages.unshift(Array.isArray(data?.messages) ? data.messages : []);
				token = typeof data?.next_page_token === "string" && data.next_page_token !== "" ? data.next_page_token : null;
				if (!token) break;
			}
			if (token) throw new Error("AgentMail thread has more pages than this adapter reads");
			return pages
				.flat()
				.filter((message) => !(Array.isArray(message.labels) && message.labels.includes("sent")))
				.map((message) => ({
					id: message.message_id ?? null,
					from: String(message.from ?? message.from_ ?? ""),
					// extracted_text is the new part of a reply, without the quoted history.
					text: String(message.extracted_text || message.text || ""),
					authenticated: isAuthenticated(message),
				}));
		},
	};
}
