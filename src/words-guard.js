// The second reader lists problems and never approves. Its output must not sound like an approval,
// so these phrases are asked for again once and then stripped.

// Characters that can sit inside a word without changing how it reads: Markdown marks ("LG*TM"),
// dots and hyphens ("L.G.T.M"), a soft hyphen and zero-width characters.
const DECOR = "*_~`'\\-.\\u00ad\\u200b-\\u200d\\u2060\\ufeff";
// Words inside a phrase may be split by any run of whitespace or such characters, including a line
// break, so "looks\ngood" and "looks*good" are the same phrase as "looks good".
const GAP = `[\\s${DECOR}]+`;
const INNER = `[${DECOR}]*`;

// "lgtm" becomes l, g, t, m with optional decoration between the letters.
const word = (text) => [...text].join(INNER);
const phrase = (...words) => words.map(word).join(GAP);

// A fresh regex per call: a shared /g regex keeps state between .test() calls.
const pattern = () =>
	new RegExp(
		[
			`\\b(?:${["approves", "approved", "approving", "approve"].map(word).join("|")})\\b`,
			`\\b${word("lgtm")}\\b`,
			`\\b${phrase("looks", "good")}\\b`,
			`\\b${phrase("ready", "to", "merge")}\\b`,
		].join("|"),
		"gi",
	);

export const REMOVED = "[removed]";

/** True when any string inside `value` (a string, array or plain object, keys included) holds a banned phrase. */
export function hasBannedWords(value) {
	if (typeof value === "string") return pattern().test(value);
	if (Array.isArray(value)) return value.some(hasBannedWords);
	if (value && typeof value === "object") return Object.entries(value).some(([key, inner]) => hasBannedWords(key) || hasBannedWords(inner));
	return false;
}

/** Where each banned phrase in `text` starts and ends, as `[start, end]` offsets in order, the matches `stripBannedWords` replaces. */
export function bannedRanges(text) {
	return [...String(text).matchAll(pattern())].map((match) => [match.index, match.index + match[0].length]);
}

/** A copy of `value` with every banned phrase replaced. Non-string leaves are kept as they are. */
export function stripBannedWords(value) {
	if (typeof value === "string") return value.replace(pattern(), REMOVED);
	if (Array.isArray(value)) return value.map(stripBannedWords);
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([key, inner]) => [stripBannedWords(key), stripBannedWords(inner)]));
	}
	return value;
}
