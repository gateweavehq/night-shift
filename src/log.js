// Logging that cannot leak the webhook secret or a key. Everything is redacted after it is
// serialised, so a secret hidden in a nested field or an error message is caught too.

// A key-shaped value: sk-, ghp_, gho_, github_pat_ or xox, not in the middle of a word.
export const KEY_SOURCE = "(?<![A-Za-z0-9])(?:sk-|ghp_|gho_|github_pat_|xox)[A-Za-z0-9_-]+";

export function hasKeyShape(text) {
	return new RegExp(KEY_SOURCE).test(String(text));
}

export function redactKeyShapes(text) {
	return String(text).replace(new RegExp(KEY_SOURCE, "g"), "[redacted]");
}

export function createLog({ secrets = [], write = (line) => process.stderr.write(line), now = () => new Date() } = {}) {
	// Longest first, so a secret that contains another one is removed whole.
	const needles = [];
	for (const secret of secrets) {
		if (typeof secret !== "string" || secret.length === 0) continue;
		needles.push(secret, JSON.stringify(secret).slice(1, -1));
	}
	needles.sort((a, b) => b.length - a.length);

	function redact(text) {
		let out = text;
		for (const needle of needles) out = out.split(needle).join("[redacted]");
		return redactKeyShapes(out);
	}

	function emit(level, message, fields) {
		const entry = { time: now().toISOString(), level, message: String(message), ...fields };
		const line = JSON.stringify(entry, (_key, value) =>
			value instanceof Error ? { name: value.name, message: value.message } : value,
		);
		write(`${redact(line)}\n`);
	}

	return {
		info: (message, fields) => emit("info", message, fields),
		warn: (message, fields) => emit("warn", message, fields),
		error: (message, fields) => emit("error", message, fields),
	};
}
