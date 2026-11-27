// Logging that cannot leak the webhook secret or a key. Every string is redacted as raw text,
// before JSON escaping turns a newline into "\n" and hides where a key starts. The finished line
// is checked once more for the secrets, whose escaped forms can differ from the raw ones.

// A key-shaped value: sk-, ghp_, gho_, github_pat_ or xox, not in the middle of a word.
export const KEY_SOURCE = "(?<![A-Za-z0-9])(?:sk-|ghp_|gho_|github_pat_|xox)[A-Za-z0-9_-]+";

export function hasKeyShape(text) {
	return new RegExp(KEY_SOURCE).test(String(text));
}

export function redactKeyShapes(text) {
	return String(text).replace(new RegExp(KEY_SOURCE, "g"), "[redacted]");
}

/**
 * The redactor the log uses, for anything else that must not carry a secret: the given secrets and
 * every key-shaped value become "[redacted]". Run it before a text is cut to length, so a cut can
 * never leave the start or the end of a secret behind.
 * @param {{ secrets?: string[] }} [options]
 * @returns {(text: unknown) => string}
 */
export function createRedactor({ secrets = [] } = {}) {
	// Longest first, so a secret that contains another one is removed whole.
	const raw = secrets.filter((secret) => typeof secret === "string" && secret.length > 0);
	const escaped = raw.map((secret) => JSON.stringify(secret).slice(1, -1));
	const needles = [...new Set([...raw, ...escaped])].sort((a, b) => b.length - a.length);

	return function redactText(text) {
		let out = String(text);
		for (const needle of needles) out = out.split(needle).join("[redacted]");
		return redactKeyShapes(out);
	};
}

export function createLog({ secrets = [], write = (line) => process.stderr.write(line), now = () => new Date() } = {}) {
	const redactText = createRedactor({ secrets });

	// Copies a value with every string (and every object key) redacted. Errors become plain
	// objects, including their cause, because JSON.stringify would drop their message.
	function clean(value, seen = new WeakSet()) {
		if (typeof value === "string" || typeof value === "bigint") return redactText(value);
		if (value === null || typeof value !== "object") return value;
		if (seen.has(value)) return "[circular]";
		seen.add(value);
		try {
			if (value instanceof Error) {
				const out = { name: redactText(value.name), message: redactText(value.message) };
				if (value.cause !== undefined) out.cause = clean(value.cause, seen);
				if (value.errors !== undefined) out.errors = clean(value.errors, seen);
				return out;
			}
			if (Array.isArray(value)) return value.map((item) => clean(item, seen));
			if (typeof value.toJSON === "function") return clean(value.toJSON(), seen);
			const out = {};
			for (const [key, item] of Object.entries(value)) out[redactText(key)] = clean(item, seen);
			return out;
		} finally {
			seen.delete(value);
		}
	}

	function emit(level, message, fields) {
		// The fixed fields come last so a caller's field cannot overwrite them.
		const entry = { ...clean(fields ?? {}), time: now().toISOString(), level, message: redactText(message) };
		write(`${redactText(JSON.stringify(entry))}\n`);
	}

	return {
		info: (message, fields) => emit("info", message, fields),
		warn: (message, fields) => emit("warn", message, fields),
		error: (message, fields) => emit("error", message, fields),
	};
}
