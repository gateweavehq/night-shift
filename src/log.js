// Logging that cannot leak the webhook secret or a key. Every string is redacted as raw text,
// before JSON escaping turns a newline into "\n" and hides where a key starts. The finished line
// is checked once more for the secrets, whose escaped forms can differ from the raw ones.

// A key-shaped value, not in the middle of a word. The lengths are those of real keys, so a file name such as
// sk-SK.json is not taken for one: sk- with 12 or more characters (this covers sk-or-v1- and sk-ant- keys, and the fake keys the tests use), ghp_, gho_,
// ghu_, ghs_ and ghr_ with 36 or more, github_pat_ with 22 or more, and xox tokens.
export const KEY_SOURCE = "(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_-]{36,}|github_pat_[A-Za-z0-9_-]{22,}|xox[A-Za-z0-9_-]+)";

export function hasKeyShape(text) {
	return new RegExp(KEY_SOURCE).test(String(text));
}

export function redactKeyShapes(text) {
	return String(text).replace(new RegExp(KEY_SOURCE, "g"), "[redacted]");
}

/** A copy of a value with every string, and every object key, redacted as raw text. Use it before JSON.stringify. */
export function redactDeep(value, redact) {
	if (typeof value === "string") return redact(value);
	if (Array.isArray(value)) return value.map((item) => redactDeep(item, redact));
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), redactDeep(item, redact)]));
	}
	return value;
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

	function redactText(text) {
		let out = String(text);
		for (const needle of needles) out = out.split(needle).join("[redacted]");
		return redactKeyShapes(out);
	}
	// How far a capture window must reach past its limit; see `boundedRedacted`.
	redactText.maxSecretLength = needles.reduce((max, needle) => Math.max(max, needle.length), 0);
	// The raw secrets, for a check that a text holds one exactly. The gateway uses it to refuse file content.
	redactText.secrets = Object.freeze([...new Set(raw)]);
	return redactText;
}

export const MIN_OVERLAP = 256;

/** The overlap `boundedRedacted` needs for a redactor: its longest secret, and at least 256. */
export function overlapFor(redact) {
	const longest = Number(redact?.maxSecretLength);
	return Math.max(MIN_OVERLAP, Number.isFinite(longest) ? longest : 0);
}

/**
 * Redacts a captured window, then cuts it to `limit`. The redactor only matches whole values, so a
 * capture that stopped inside a secret leaves a fragment at its edge. The caller keeps a window that
 * is `overlap` characters longer than the limit; this redacts all of it and drops `overlap` characters
 * at the cut edge first (the start for `side: "tail"`, the end for `"head"`). A fragment at that edge
 * is shorter than `overlap`, so it is always dropped. `partial: false` says the window is the whole
 * text, with no cut edge, so nothing is dropped before the limit is applied.
 * @param {string} text
 * @param {{ limit?: number, redact: (text: string) => string, overlap?: number, side?: "tail"|"head", partial?: boolean }} options
 */
export function boundedRedacted(text, { limit = Infinity, redact, overlap = overlapFor(redact), side = "tail", partial = true }) {
	let out = String(redact(text));
	if (partial) out = side === "tail" ? out.slice(overlap) : out.slice(0, Math.max(0, out.length - overlap));
	if (out.length <= limit) return out;
	return side === "tail" ? out.slice(out.length - limit) : out.slice(0, limit);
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
