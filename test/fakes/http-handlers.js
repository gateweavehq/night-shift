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
