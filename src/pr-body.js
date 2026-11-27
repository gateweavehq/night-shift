// The pull request body: what changed, what ran, and what the second reader listed.
import { stripBannedWords } from "./words-guard.js";

const MAX_TEXT = 1000;

function clip(value) {
	const text = stripBannedWords(String(value ?? "")).replace(/\s+/g, " ").trim();
	return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}...` : text;
}

/** 12000 -> "12 s", 65000 -> "1 min 5 s". */
export function formatDuration(ms) {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds} s`;
	const minutes = Math.floor(seconds / 60);
	return `${minutes} min ${seconds % 60} s`;
}

// Free text could hold backticks, which would end the code span early.
const code = (value) => `\`${String(value).replaceAll("`", "'")}\``;

function renderFinding(finding) {
	const where = finding.file ? ` ${code(finding.line ? `${finding.file}:${finding.line}` : finding.file)}` : "";
	const state = finding.status ? ` (${finding.status})` : "";
	const lines = [`${finding.rank}. **${finding.severity}**${state}${where}: ${clip(finding.claim)}`];
	if (finding.evidence) lines.push(`   - Evidence: ${clip(finding.evidence)}`);
	if (finding.fix) lines.push(`   - Suggested fix: ${clip(finding.fix)}`);
	return lines.join("\n");
}

/**
 * @param {object} input
 * @param {number} [input.issueNumber]
 * @param {string} input.summary what the coder says it did
 * @param {Array<{ path: string, status: string }>} input.files
 * @param {{ command: string, passed: boolean, durationMs: number, attempts: number, checkpoints: string[] }} input.run
 * @param {{ findings: object[], notChecked: string }} input.reader findings as src/reader.js returns them
 */
export function renderPullRequestBody({ issueNumber, summary, files, run, reader }) {
	const changed = files.map((file) => `- ${file.status} ${code(file.path)}`);
	const checkpoints = run.checkpoints?.length ? run.checkpoints.map(code).join(", ") : "none";
	const findings = reader.findings.length > 0 ? reader.findings.map(renderFinding) : ["The second reader listed no problems."];
	return [
		"## What changed",
		"",
		summary ? clip(summary) : "The coding agent did not describe its change.",
		"",
		...changed,
		...(issueNumber === undefined ? [] : ["", `Closes #${issueNumber}.`]),
		"",
		"## What ran",
		"",
		`- Command: ${code(run.command)}`,
		`- Result: ${run.passed ? "passed" : "failed"}`,
		`- Duration: ${formatDuration(run.durationMs)}`,
		`- Attempts: ${run.attempts}`,
		`- Checkpoints: ${checkpoints}`,
		"",
		"## Second reader's findings (not an approval)",
		"",
		"A model of another family read the issue and the diff. It lists problems. It does not decide anything: please read the diff yourself.",
		"",
		...findings,
		"",
		`Not checked: ${reader.notChecked ? clip(reader.notChecked) : "nothing stated."}`,
		"",
	].join("\n");
}
