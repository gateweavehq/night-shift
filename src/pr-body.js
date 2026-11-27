// The pull request body: what changed, what ran, and what the second reader listed.
import { redactKeyShapes } from "./log.js";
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
 * Free text for a paragraph or list item. It cannot open a heading, list, quote, rule or code fence
 * at the start of a line, and it cannot open an HTML comment (a forged ledger marker would be one).
 */
function plain(value, max) {
	return line(value, max)
		.replace(/^(?=[#>+\-*=|~]|\d+[.)]|`{3})/, "\\")
		.replaceAll("<", "&lt;");
}

// Free text could hold backticks, which would end the code span early.
function code(value) {
	// A comment opener is neutralised even inside the span, so no raw scan of the body finds a forged marker.
	const text = line(value, 300, (flat) => flat.replaceAll("`", "'").replaceAll("<!", "&lt;!"));
	return `\`${text === "" ? "(empty)" : text}\``;
}

/** 12000 -> "12 s", 345 -> "0.3 s", 65000 -> "1 min 5 s". The one place a duration becomes text. */
export function formatDuration(ms) {
	// Under a second one decimal shows the time was not zero. One that rounds up to a whole second reads as one.
	const tenths = Math.round(Math.max(0, ms) / 100);
	if (tenths > 0 && tenths < 10) return `0.${tenths} s`;
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds} s`;
	const minutes = Math.floor(seconds / 60);
	return `${minutes} min ${seconds % 60} s`;
}

function renderFinding(finding) {
	const where = finding.file ? ` ${code(finding.line ? `${finding.file}:${finding.line}` : finding.file)}` : "";
	const bare = (flat) => flat.replace(/[()*]/g, "");
	const severity = SEVERITIES.has(finding.severity) ? finding.severity : line(finding.severity, 40, bare) || "unknown";
	const status = finding.status ? line(finding.status, 40, bare) : "";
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
	const changed = files.map((file) => `- ${line(file.status, 40)} ${code(file.path)}`);
	const checkpoints = run.checkpoints?.length ? run.checkpoints.map(code).join(", ") : "none";
	const findings = reader.findings.length > 0 ? reader.findings.map(renderFinding) : ["The second reader listed no problems."];
	const summaryText = plain(summary);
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
		`- Attempts: ${Number.isInteger(run.attempts) ? run.attempts : line(run.attempts, 10)}`,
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
