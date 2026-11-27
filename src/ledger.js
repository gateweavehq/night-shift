// The ledger: every state change is posted to the issue first, as a comment whose last line is
// a hidden marker. GitHub outlives a Sprite restore, so the issue thread is the source of truth.

import { withRetry } from "./github.js";

export const STEPS = [
	"claimed",
	"checkpoint",
	"attempt-failed",
	"green",
	"review",
	"fix-started",
	"publishing",
	"pull-request",
	"asked",
	"merged",
	"declined",
	"gave-up",
];
export const FINAL_STEPS = ["merged", "declined", "gave-up"];

const PREFIX = "<!-- night-shift:v1 ";
const SUFFIX = " -->";

export function marker(step, data = {}) {
	if (!STEPS.includes(step)) throw new Error(`unknown ledger step "${step}"`);
	const { step: _ignored, ...rest } = data;
	// "--" inside a JSON string could close the HTML comment early, so write it as escapes.
	const json = JSON.stringify({ step, ...rest }).replaceAll("--", "\\u002d\\u002d");
	return `${PREFIX}${json}${SUFFIX}`;
}

function parseMarker(body) {
	if (typeof body !== "string") return null;
	const lines = body.trimEnd().split(/\r?\n/);
	const last = lines[lines.length - 1].trim();
	if (!last.startsWith(PREFIX) || !last.endsWith(SUFFIX)) return null;
	try {
		const entry = JSON.parse(last.slice(PREFIX.length, last.length - SUFFIX.length));
		if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
		return STEPS.includes(entry.step) ? entry : null;
	} catch {
		return null;
	}
}

// Only comments by the agent's own login count: anyone can type a marker into an issue.
export function readLedger(comments, { login }) {
	const trusted = String(login ?? "").toLowerCase();
	const entries = [];
	if (!trusted) return entries;
	for (const comment of comments ?? []) {
		if (String(comment?.user?.login ?? "").toLowerCase() !== trusted) continue;
		const entry = parseMarker(comment.body);
		if (entry) entries.push({ ...entry, commentId: comment.id, step: entry.step });
	}
	return entries;
}

// The short fields of an entry, for the log line. Long text (lessons, output, the summary, the findings'
// text) stays in the ledger comment. The names each step uses for the same thing are mapped to one set.
function shortFields(step, data) {
	const fields = {};
	const count = (value) => (Number.isInteger(value) && value >= 0 ? value : undefined);
	const put = (name, value) => {
		if (value !== undefined && value !== null && value !== "") fields[name] = value;
	};
	put("attempt", count(data.attempt));
	put("round", count(data.round));
	if (typeof data.phase === "string") put("phase", data.phase);
	put("checkpoint", typeof data.checkpoint === "string" ? data.checkpoint : step === "checkpoint" ? data.id : undefined);
	put("durationMs", Number.isFinite(data.durationMs) ? data.durationMs : undefined);
	if (Array.isArray(data.findings)) put("findings", data.findings.length + (count(data.omitted) ?? 0));
	put("blocking", count(data.blocking));
	put("pullRequest", count(step === "pull-request" ? data.number : data.pr));
	return fields;
}

/**
 * The one log line for a ledger step: the issue number, the step and its short fields. Every ledger
 * comment goes through `postStep`, which calls this, so no step is missed. The log redacts it.
 */
export function logStep(log, number, step, data = {}) {
	log?.info(`ledger: ${step}`, { issue: number, step, ...shortFields(step, data) });
}

/**
 * Posts one ledger comment (the text, then the marker line) and logs the step. This is the only code
 * that posts ledger comments. `existing` is a comment a retry found already posted: nothing is posted again.
 */
export async function postStep({ github, log, number, step, data = {}, text, existing }) {
	const created = existing ?? (await github.createComment(number, `${text}\n\n${marker(step, data)}`));
	logStep(log, number, step, data);
	return created;
}

export function isFinal(entries) {
	return entries.some((entry) => FINAL_STEPS.includes(entry.step));
}

const CLAIM_TEXT = "Night Shift picked this up.";

export function claimBody() {
	return `${CLAIM_TEXT}\n\n${marker("claimed", { attempt: 1 })}`;
}

// Posts the "picked up" comment unless the ledger already shows this issue was finished or
// claimed. The ledger is read again on every attempt: a failed post may still have gone through,
// and a second claim comment would break the one-claim rule.
export async function claimIssue({ github, login, number, retry, log }) {
	return withRetry(
		async () => {
			const entries = readLedger(await github.listComments(number), { login });
			if (isFinal(entries)) return { posted: false, entries };
			if (entries.some((entry) => entry.step === "claimed")) return { posted: false, entries };
			await postStep({ github, log, number, step: "claimed", data: { attempt: 1 }, text: CLAIM_TEXT });
			return { posted: true, entries };
		},
		{ what: `claim issue ${number}`, ...retry },
	);
}
