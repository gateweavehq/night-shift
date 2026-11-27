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

export function isFinal(entries) {
	return entries.some((entry) => FINAL_STEPS.includes(entry.step));
}

export function claimBody() {
	return `Night Shift picked this up.\n\n${marker("claimed", { attempt: 1 })}`;
}

// Posts the "picked up" comment unless the ledger already shows this issue was finished or
// claimed. The ledger is read again on every attempt: a failed post may still have gone through,
// and a second claim comment would break the one-claim rule.
export async function claimIssue({ github, login, number, retry }) {
	return withRetry(
		async () => {
			const entries = readLedger(await github.listComments(number), { login });
			if (isFinal(entries)) return { posted: false, entries };
			if (entries.some((entry) => entry.step === "claimed")) return { posted: false, entries };
			await github.createComment(number, claimBody());
			return { posted: true, entries };
		},
		{ what: `claim issue ${number}`, ...retry },
	);
}
