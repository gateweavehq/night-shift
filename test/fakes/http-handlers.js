// Handler doubles for the HTTP server tests.
export function okHandler(body = {}) {
	return {
		handle: async () => ({ status: 200, body }),
	};
}

export function throwingHandler(error = new Error("handler broke")) {
	return {
		handle: async () => {
			throw error;
		},
	};
}

// A handler whose first call waits, for pipelined requests whose answers queue behind it.
export function blockingFirstHandler() {
	let releaseFirst;
	const firstAnswered = new Promise((resolve) => {
		releaseFirst = resolve;
	});
	const calls = [];
	const handler = {
		handle: async () => {
			calls.push(true);
			if (calls.length === 1) await firstAnswered;
			return { status: 200, body: { first: calls.length === 1 } };
		},
	};
	return { handler, calls, releaseFirst };
}
