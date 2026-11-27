// A small chat client for the model connector. It speaks OpenAI-style chat/completions through the
// injected gateway, so it holds no key and needs no network in tests.

import { boundedRedacted, redactKeyShapes } from "./log.js";

export class ModelError extends Error {
	constructor(message, { status } = {}) {
		super(message);
		this.name = "ModelError";
		this.status = status;
	}
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isRetryable(status) {
	return status === 429 || (status >= 500 && status <= 599);
}

function describeFailure(res, redact) {
	const message = res.data?.error?.message;
	// Redacted whole before the cut, so the cut cannot leave the start of a secret.
	const detail = typeof message === "string" ? `: ${boundedRedacted(message, { limit: 200, redact, side: "head", partial: false })}` : "";
	return `model call failed with status ${res.status}${detail}`;
}

/**
 * @param {object} options
 * @param {{ call: Function }} options.gateway
 * @param {number} [options.timeoutMs] per request, default 60 seconds
 * @param {(text: string) => string} [options.redact] cleans an error message from the model before it is cut
 * @param {number} [options.retryDelayMs] pause before the one retry
 * @param {(ms: number) => Promise<void>} [options.sleep]
 */
export function createModelClient({ gateway, timeoutMs = 60_000, retryDelayMs = 1000, sleep = defaultSleep, redact = redactKeyShapes } = {}) {
	if (!gateway) throw new TypeError("createModelClient needs a gateway");

	// The gateway gets the timeout too, but a stuck gateway must not hang the run, so we also race it.
	async function post(body) {
		let timer;
		const timeout = new Promise((_, reject) => {
			timer = setTimeout(() => reject(new ModelError(`model call timed out after ${timeoutMs} ms`)), timeoutMs);
		});
		try {
			// The gateway maps <base>/X to openrouter.ai/api/X, so the path keeps OpenRouter's /v1.
			return await Promise.race([gateway.call("openrouter", "POST", "/v1/chat/completions", body, { timeoutMs }), timeout]);
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * One chat turn that must answer in JSON matching `schema`. Retries once on 429 or 5xx.
	 * @returns {Promise<{ content: string, json: any, usage: any }>}
	 */
	async function chat({ model, messages, schema, schemaName = "result" }) {
		if (!model) throw new TypeError("chat needs a model");
		if (!Array.isArray(messages) || messages.length === 0) throw new TypeError("chat needs messages");
		if (!schema) throw new TypeError("chat needs a JSON schema");
		const body = {
			model,
			messages,
			temperature: 0,
			response_format: { type: "json_schema", json_schema: { name: schemaName, strict: true, schema } },
		};
		let res = await post(body);
		if (isRetryable(res.status)) {
			await sleep(retryDelayMs);
			res = await post(body);
		}
		if (res.status < 200 || res.status > 299) throw new ModelError(describeFailure(res, redact), { status: res.status });
		const content = res.data?.choices?.[0]?.message?.content;
		if (typeof content !== "string") throw new ModelError("model reply had no message content", { status: res.status });
		let json;
		try {
			json = JSON.parse(content);
		} catch {
			throw new ModelError("model reply was not valid JSON", { status: res.status });
		}
		return { content, json, usage: res.data.usage };
	}

	return { chat };
}
