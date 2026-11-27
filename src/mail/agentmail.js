// AgentMail through the Sprites gateway: send one email to the owner, read the replies in its
// thread. The paths follow AgentMail's REST API. Whether the gateway forwards them is checked on a
// real Sprite, so nothing else in Night Shift depends on this file's details.

// The address inside a From header, in lower case: the part in angle brackets, or the whole value.
export function addressOf(from) {
	const text = String(from ?? "");
	const angled = /<([^<>\s]+)>/.exec(text);
	return (angled ? angled[1] : text).trim().toLowerCase();
}

function must(res, what) {
	if (res.status < 200 || res.status >= 300) {
		const error = new Error(`AgentMail ${what} failed with status ${res.status}`);
		error.status = res.status;
		throw error;
	}
	return res.data;
}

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
		/** Sends one email to the owner. Resolves with the ids of the message and its thread. */
		async send({ subject, text }) {
			const data = must(
				await gateway.call("agentmail", "POST", `/v0/inboxes/${inbox}/messages/send`, { to: ownerEmail.trim(), subject, text }),
				"send",
			);
			if (typeof data?.thread_id !== "string" || data.thread_id === "") throw new Error("AgentMail send did not return a thread id");
			return { threadId: data.thread_id, messageId: typeof data.message_id === "string" ? data.message_id : null };
		},

		/** The messages other people wrote in a thread, oldest first: [{ id, from, text }]. */
		async readThread(threadId) {
			const data = must(
				await gateway.call("agentmail", "GET", `/v0/inboxes/${inbox}/threads/${encodeURIComponent(threadId)}?limit=100`),
				"read thread",
			);
			const messages = Array.isArray(data?.messages) ? data.messages : [];
			return messages
				.filter((message) => !(Array.isArray(message.labels) && message.labels.includes("sent")))
				.map((message) => ({
					id: message.message_id ?? null,
					from: String(message.from ?? message.from_ ?? ""),
					// extracted_text is the new part of a reply, without the quoted history.
					text: String(message.extracted_text || message.text || ""),
				}));
		},
	};
}
