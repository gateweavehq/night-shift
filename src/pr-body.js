// The pull request body: what changed, what ran, and what the second reader listed.
import { redactKeyShapes } from "./log.js";
import { inert } from "./markdown.js";
import { REMOVED, stripBannedWords } from "./words-guard.js";

const MAX_TEXT = 1000;
const SEVERITIES = new Set(["blocking", "should-fix", "nit"]);

/**
 * One line of safe text. Every field that reaches the body goes through here: line breaks and
 * control characters are collapsed first, then the text is cut, then banned phrases are removed from
 * what is left. Filtering last means collapsing cannot build a phrase, and the cut cannot leave a
 * half word that matches one.
 */
function line(value, max = MAX_TEXT, edit = (text) => text) {
	// `edit` is a field's own clean-up, such as dropping markup characters. It runs here, as part of
	// the normalizing, so nothing is rewritten after the filter has run and "LG*TM" cannot turn into
	// "LGTM" behind it.
	const flat = edit(
		String(value ?? "")
			.replace(/[\u0000-\u001f\u007f\u0085]/g, " ")
			.replace(/\s+/g, " ")
			.trim(),
	).trim();
	let text = flat.length > max ? flat.slice(0, max) : flat;
	for (let pass = 0; pass < 3; pass++) {
		const next = stripBannedWords(text);
		if (next === text) break;
		text = next;
	}
	return flat.length > max ? `${text}...` : text;
}

/**
 * The start of one line of text, escaped so it cannot open a block of its own: a heading, a quote, a thematic break
 * (`***`, `___`, `- - -`), a list, a code fence, a setext underline, a table or a link reference definition. Only
 * what would open a block is escaped, so `**Check:**` at the start of a line stays bold.
 */
function escapeStart(text) {
	if (/^([-*_])(?:\s*\1){2,}\s*$/.test(text)) return `\\${text}`;
	// A backslash before a digit would show, so the list marker's own `.` or `)` is escaped.
	if (/^\d+[.)](?:\s|$)/.test(text)) return text.replace(/^(\d+)/, "$1\\");
	if (/^[*+](?:\s|$)/.test(text) || /^[#>\-=|]/.test(text) || /^(?:`{3}|~{3})/.test(text)) return `\\${text}`;
	if (text.startsWith("[") && text.includes("]:")) return `\\${text}`;
	return text;
}

/**
 * Free text for a paragraph or list item. It cannot open a block at the start of a line, and it cannot open raw
 * HTML (a forged ledger marker would be one) or mention anyone (src/markdown.js).
 */
function plain(value, max) {
	return inert(escapeStart(line(value, max)));
}

// A short field inside a line: no block can start there, but HTML and mentions still could.
const field = (value, max, edit) => inert(line(value, max, edit));

// Free text could hold backticks, which would end the code span early.
function code(value) {
	// The word joiner works inside the span too, so no raw scan of the body finds a forged marker.
	const text = field(value, 300, (flat) => flat.replaceAll("`", "'"));
	return `\`${text === "" ? "(empty)" : text}\``;
}

const SUMMARY_LINES = 20;
// A bullet in the coder's summary: `-`, `*` or `+`, or a number and `.` or `)`, then a space.
const BULLET = /^(?:[-*+]|\d+[.)])\s+(?=\S)/;
const CUT = "...";

function strip(text) {
	for (let pass = 0; pass < 3; pass++) {
		const next = stripBannedWords(text);
		if (next === text) return text;
		text = next;
	}
	return text;
}

// Sixteen whitespace characters other than a space and a line feed. Each line's own whitespace is collapsed to spaces
// first, so in the joined summary these come only from the line breaks below, which they number in base 16. The guard
// reads them as the whitespace between two words, like any line break.
const DIGITS = "\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u202f\u205f\u3000";
const BREAK = new RegExp(`\\n([${DIGITS}]+)\\n`);
const breakBefore = (index) => `\n${[...index.toString(16)].map((digit) => DIGITS[Number.parseInt(digit, 16)]).join("")}\n`;
const lineAfter = (digits) => Number.parseInt([...digits].map((digit) => DIGITS.indexOf(digit).toString(16)).join(""), 16);

/**
 * The summary's lines, each without its bullet prefix and filtered. The guard runs on each line and then over all of
 * them joined, with the prefixes taken off, so a phrase split across lines is caught whatever bullet starts the next
 * line. A match keeps the lines around it: the text before it and its `[removed]` stay on the line where it started,
 * the text after it stays on the line where it ended, and only the lines inside it go.
 */
function summaryLines(value) {
	const lines = String(value ?? "")
		.replace(/[\u0000-\u0009\u000b-\u001f\u007f\u0085]/g, " ")
		.split("\n")
		.map((raw) => {
			const trimmed = raw.replace(/\s+/g, " ").trim();
			const bullet = BULLET.test(trimmed);
			return { bullet, text: strip(bullet ? trimmed.replace(BULLET, "") : trimmed) };
		});
	const parts = strip(lines.map((entry, index) => (index === 0 ? "" : breakBefore(index)) + entry.text).join("")).split(BREAK);
	let start = 0;
	for (let part = 0; part < parts.length; part += 2) {
		const end = part + 1 < parts.length ? lineAfter(parts[part + 1]) - 1 : lines.length - 1;
		const text = parts[part];
		if (end === start) lines[start].text = text;
		else {
			// Line breaks go only inside a match, and a match ends with a banned word, so the last [removed] closes one.
			const at = text.lastIndexOf(REMOVED) + REMOVED.length;
			lines[start].text = text.slice(0, at);
			for (let inside = start + 1; inside < end; inside++) lines[inside] = { gone: true };
			lines[end] = text.slice(at).trim() === "" ? { gone: true } : { ...lines[end], text: text.slice(at) };
		}
		start = end + 1;
	}
	return lines;
}

/**
 * The coder's summary, line by line. Each non-empty line is its own block: a bullet joins the list of the bullets
 * next to it, and any other line is a paragraph of its own. No two lines share a paragraph, so a code span cannot
 * run from one line into the next. A blank line between two bullets is kept once, so the groups stay apart. At most
 * 20 lines, and 1000 characters for the whole text as it is written into the body, separators, escapes and the `...`
 * that marks a cut included. The cut falls at a whole line where it can.
 */
function summaryBlocks(value) {
	const entries = [];
	let gap = false;
	for (const entry of summaryLines(value)) {
		if (entry.gone) continue;
		// Each line again on its own: collapsed, then filtered.
		const text = line(entry.text, Number.POSITIVE_INFINITY);
		if (text === "") {
			gap = true;
			continue;
		}
		entries.push({ bullet: entry.bullet, gap, raw: entry.text, text });
		gap = false;
	}
	const piece = (index, text = entries[index].text) => {
		const { bullet, gap: blank } = entries[index];
		const separator = index === 0 ? "" : bullet && entries[index - 1].bullet && !blank ? "\n" : "\n\n";
		return `${separator}${bullet ? "- " : ""}${inert(escapeStart(text))}`;
	};
	const ends = [];
	let out = "";
	for (let index = 0; index < entries.length; index++) {
		const next = index < SUMMARY_LINES ? piece(index) : null;
		if (next === null || out.length + next.length > MAX_TEXT) {
			// Whole lines go from the end until the mark fits.
			let keep = ends.length;
			while (keep > 0 && ends[keep - 1] + CUT.length > MAX_TEXT) keep--;
			if (keep > 0) return `${out.slice(0, ends[keep - 1])}${CUT}`;
			// The first line alone is too long, so it is cut inside, then filtered again by line(): the cut can leave
			// a banned word whole that was part of a longer one.
			// Escapes and word joiners make the written line longer than its text, so the longest cut that fits is searched.
			const whole = line(entries[0].raw, Number.POSITIVE_INFINITY);
			const cutAt = (max) => {
				const cut = line(entries[0].raw, max);
				return piece(0, cut === whole ? `${cut}${CUT}` : cut);
			};
			let low = 0;
			let high = MAX_TEXT - CUT.length;
			while (low < high) {
				const middle = Math.ceil((low + high) / 2);
				if (cutAt(middle).length <= MAX_TEXT) low = middle;
				else high = middle - 1;
			}
			return cutAt(low);
		}
		out += next;
		ends.push(out.length);
	}
	return out;
}

/** 12000 -> "12 s", 345 -> "345 ms", 65000 -> "1 min 5 s". The one place a duration becomes text. */
export function formatDuration(ms) {
	// Under a second the whole milliseconds are shown, so a fast run is neither "0 s" nor rounded up to "1 s".
	if (ms < 1000) return `${Math.round(Math.max(0, ms))} ms`;
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds} s`;
	const minutes = Math.floor(seconds / 60);
	return `${minutes} min ${seconds % 60} s`;
}

function renderFinding(finding) {
	const where = finding.file ? ` ${code(finding.line ? `${finding.file}:${finding.line}` : finding.file)}` : "";
	const bare = (flat) => flat.replace(/[()*]/g, "");
	const severity = SEVERITIES.has(finding.severity) ? finding.severity : field(finding.severity, 40, bare) || "unknown";
	const status = finding.status ? field(finding.status, 40, bare) : "";
	const state = status ? ` (${status})` : "";
	const rank = Number.isFinite(finding.rank) ? finding.rank : line(finding.rank, 10, (flat) => flat.replace(/\D/g, ""));
	const lines = [`${rank}. **${severity}**${state}${where}: ${plain(finding.claim)}`];
	if (finding.evidence) lines.push(`   - Evidence: ${plain(finding.evidence)}`);
	if (finding.fix) lines.push(`   - Suggested fix: ${plain(finding.fix)}`);
	return lines.join("\n");
}

/**
 * @param {object} input
 * @param {number} [input.issueNumber]
 * @param {string} input.summary what the coder says it did
 * @param {Array<{ path: string, status: string }>} input.files
 * @param {{ command: string, passed: boolean, durationMs: number, attempts: number, checkpoints: string[] }} input.run
 * @param {{ findings: object[], notChecked: string }} input.reader findings as src/reader.js returns them
 * @param {boolean} [input.fixInterrupted] a restart cut the fix round short, so the findings are left open
 * @param {{ blocking: number, finalRead: boolean }|null} [input.fixRound] a fix round ran for that many blocking findings of the first
 *   read. `finalRead: false` means the second reader could not read the final version, so `reader` holds the first read
 * @param {(text: string) => string} [input.redact] runs over every text field whole, before any field is cut to length
 */
export function renderPullRequestBody({ issueNumber, summary: rawSummary, files: rawFiles, run: rawRun, reader: rawReader, fixInterrupted = false, fixRound = null, redact = redactKeyShapes }) {
	const clean = (value) =>
		typeof value === "string"
			? redact(value)
			: Array.isArray(value)
				? value.map(clean)
				: value !== null && typeof value === "object"
					? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clean(item)]))
					: value;
	const summary = clean(rawSummary);
	const files = clean(rawFiles);
	const run = clean(rawRun);
	const reader = clean(rawReader);
	const changed = files.map((file) => `- ${field(file.status, 40)} ${code(file.path)}`);
	const checkpoints = run.checkpoints?.length ? run.checkpoints.map(code).join(", ") : "none";
	const findings = reader.findings.length > 0 ? reader.findings.map(renderFinding) : ["The second reader listed no problems."];
	const summaryText = summaryBlocks(summary);
	const notChecked = plain(reader.notChecked);
	return [
		"## What changed",
		"",
		summaryText || "The coding agent did not describe its change.",
		"",
		...changed,
		...(Number.isInteger(issueNumber) ? ["", `Closes #${issueNumber}.`] : []),
		"",
		"## What ran",
		"",
		`- Command: ${code(run.command)}`,
		`- Result: ${run.passed ? "passed" : "failed"}`,
		`- Duration: ${formatDuration(run.durationMs)}`,
		`- Attempts: ${Number.isInteger(run.attempts) ? run.attempts : field(run.attempts, 10)}`,
		`- Checkpoints: ${checkpoints}`,
		...(fixInterrupted ? ["- Fix round interrupted by a restart; findings left open."] : []),
		...(fixRound ? [`- A fix round ran for ${fixRound.blocking} blocking finding${fixRound.blocking === 1 ? "" : "s"} of the first read.`] : []),
		"",
		"## Second reader's findings (not an approval)",
		"",
		"A model of another family read the issue and the diff. It lists problems. It does not decide anything: please read the diff yourself.",
		"",
		...(fixRound && !fixRound.finalRead ? ["The second reader could not read the final version. The findings below are about the first version.", ""] : []),
		...findings,
		"",
		`Not checked: ${notChecked || "nothing stated."}`,
		"",
	].join("\n");
}
