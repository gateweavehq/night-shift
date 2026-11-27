// The pull request body: what changed, what ran, and what the second reader listed.
import { redactKeyShapes } from "./log.js";
import { inert } from "./markdown.js";
import { stripBannedWords } from "./words-guard.js";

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

/**
 * The coder's summary, line by line. Each non-empty line is its own block: a bullet joins the list of the bullets
 * next to it, and any other line is a paragraph of its own. No two lines share a paragraph, so a code span cannot
 * run from one line into the next. The guard runs over the whole summary first, so a phrase split across lines is
 * caught, and then again on each line. At most 20 lines and 1000 characters in all, cut at a whole line where it can.
 */
function summaryBlocks(value) {
	let whole = String(value ?? "").replace(/[\u0000-\u0009\u000b-\u001f\u007f\u0085]/g, " ");
	for (let pass = 0; pass < 3; pass++) {
		const next = stripBannedWords(whole);
		if (next === whole) break;
		whole = next;
	}
	const shown = [];
	let used = 0;
	let cut = false;
	for (const raw of whole.split("\n")) {
		const trimmed = raw.trim();
		if (trimmed === "") continue;
		if (shown.length === SUMMARY_LINES) {
			cut = true;
			break;
		}
		const bullet = BULLET.test(trimmed);
		const rest = bullet ? trimmed.replace(BULLET, "") : trimmed;
		const text = line(rest, Number.POSITIVE_INFINITY);
		if (text === "") continue;
		if (used + text.length > MAX_TEXT) {
			// A first line that alone is too long is cut inside, and line() marks that cut.
			if (shown.length === 0) shown.push({ bullet, text: line(rest, MAX_TEXT) });
			else cut = true;
			break;
		}
		shown.push({ bullet, text });
		used += text.length;
	}
	if (cut) shown.at(-1).text += "...";
	const blocks = [];
	for (const { bullet, text } of shown) {
		const safe = inert(escapeStart(text));
		if (bullet && blocks.at(-1)?.bullet) blocks.at(-1).lines.push(`- ${safe}`);
		else blocks.push({ bullet, lines: [bullet ? `- ${safe}` : safe] });
	}
	return blocks.map((block) => block.lines.join("\n")).join("\n\n");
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
