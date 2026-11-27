// A gateway double that records every call and answers from a script: either a list of replies,
// used in order, or a function that gets the call and returns a reply.

export function createScriptedGateway(script) {
	const calls = [];
	const queue = Array.isArray(script) ? [...script] : null;
	return {
		calls,
		async call(provider, method, path, body, options) {
			const call = { provider, method, path, body, options };
			calls.push(call);
			const reply = queue ? queue.shift() : await script(call);
			if (reply === undefined) throw new Error(`no scripted reply for ${method} ${path}`);
			if (reply instanceof Error) throw reply;
			return { status: 200, data: {}, headers: {}, ...reply };
		},
	};
}

/** A chat/completions reply whose message content is `value` as JSON. */
export function chatReply(value, extra = {}) {
	return { data: { choices: [{ message: { role: "assistant", content: JSON.stringify(value) } }] }, ...extra };
}
