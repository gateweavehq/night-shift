// The second reader lists problems and never approves. Its output must not sound like an approval,
// so these phrases are asked for again once and then stripped.

// A fresh regex per call: a shared /g regex keeps state between .test() calls.
const pattern = () => /\bapprov(?:e|es|ed|ing)\b|\blgtm\b|\blooks good\b|\bready to merge\b/gi;

export const REMOVED = "[removed]";

/** True when any string inside `value` (a string, array or plain object) holds a banned phrase. */
export function hasBannedWords(value) {
	if (typeof value === "string") return pattern().test(value);
	if (Array.isArray(value)) return value.some(hasBannedWords);
	if (value && typeof value === "object") return Object.values(value).some(hasBannedWords);
	return false;
}

/** A copy of `value` with every banned phrase replaced. Non-string leaves are kept as they are. */
export function stripBannedWords(value) {
	if (typeof value === "string") return value.replace(pattern(), REMOVED);
	if (Array.isArray(value)) return value.map(stripBannedWords);
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, stripBannedWords(inner)]));
	}
	return value;
}
