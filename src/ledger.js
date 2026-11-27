// The ledger: every state change is posted to the issue first, as a comment whose last line is
// a hidden marker. GitHub outlives a Sprite restore, so the issue thread is the source of truth.

import { randomBytes } from "node:crypto";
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

// How far before its first try a post looks for its own earlier save. A margin for clock skew between this
// machine and GitHub, which stamps the comments.
export const SINCE_MARGIN_MS = 10 * 60 * 1000;

// The token of one post: 16 lowercase hex characters, as `post` in its marker. Hex can never take a key shape
// (`sk-`, `gh?_`, `github_pat_`, `xox` all need characters outside 0-9a-f) and 16 characters can never hold the
// webhook secret (32 or more), so a gateway that redacts the body leaves the token whole.
export const POST_TOKEN = /^[0-9a-f]{16}$/;
export const newPostToken = () => randomBytes(8).toString("hex");

// The `since` value for a call that starts now: GitHub's `since` query takes whole seconds, and the margin comes off.
export const sinceFor = (startedAt) => new Date(Math.floor((startedAt - SINCE_MARGIN_MS) / 1000) * 1000).toISOString().replace(".000Z", "Z");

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
	try {
		log?.info(`ledger: ${step}`, { issue: number, step, ...shortFields(step, data) });
	} catch {
		// A log that cannot write must never undo, or repeat, a state change that is already on GitHub.
	}
}

// The comment the agent saved for one post: its own login, the marker's step and its `post` token. The body text
// is never compared, because the gateway may have redacted it.
function findOwnPost(comments, { login, step, token }) {
	const trusted = String(login ?? "").toLowerCase();
	if (!trusted) return undefined;
	return (comments ?? []).find((comment) => {
		if (String(comment?.user?.login ?? "").toLowerCase() !== trusted) return false;
		const entry = parseMarker(comment.body);
		return entry?.step === step && entry.post === token;
	});
}

/**
 * Posts one ledger comment (the text, then the marker line), then logs the step once. This is the only
 * code that posts ledger comments. Its marker carries a random `post` token. The post is retried on a transient
 * failure with the default delays; `retry` ({ delays, sleep }) changes them, and `retry: false` means one try (for a
 * caller that retries the whole read-then-post itself). A retry first looks for the comment an earlier try already
 * saved, so a lost response never posts it twice: it reads only the comments updated since this call began (less a
 * 10 minute margin) and matches the agent's login, the step and the token, never the body text. The log line is
 * written after the post, outside the retry, and cannot throw.
 */
export async function postStep({ github, log, login, number, step, data = {}, text, retry, now = Date.now, token = newPostToken() }) {
	const since = sinceFor(now());
	const body = `${text}\n\n${marker(step, { ...data, post: token })}`;
	const post = async (attempt) => {
		if (attempt > 1) {
			const found = findOwnPost(await github.listComments(number, { since }), { login, step, token });
			if (found) return found;
		}
		return github.createComment(number, body);
	};
	const created = retry === false ? await post(1) : await withRetry(post, { log, what: `post ${step}`, ...retry });
	logStep(log, number, step, data);
	return created;
}

export function isFinal(entries) {
	return entries.some((entry) => FINAL_STEPS.includes(entry.step));
}

const CLAIM_TEXT = "Night Shift picked this up.";

// Posts the "picked up" comment unless the ledger already shows this issue was finished or
// claimed. The ledger is read again on every attempt: a failed post may still have gone through,
// and a second claim comment would break the one-claim rule. Every claim body is the same for
// everyone, so the marker carries the `post` token of this call: a claim with our token was saved by a try
// of ours whose response was lost, and any other claim is somebody else's. A retry looks for our token first,
// among the comments updated since the call began, so a page shift during the full ledger read cannot hide
// our claim. Claims from before the token have none, so they count as somebody else's.
export async function claimIssue({ github, login, number, retry, log, token = newPostToken(), now = Date.now }) {
	const since = sinceFor(now());
	return withRetry(
		async (attempt) => {
			if (attempt > 1) {
				const window = await github.listComments(number, { since });
				if (findOwnPost(window, { login, step: "claimed", token })) {
					// Saved by an earlier try of this call. The window only deduplicates: the entries returned are the
					// whole ledger, as on a first try, and the final-state check runs on that full read. A page shift can
					// hide our claim from the full read: then only the claim with our token is restored from the window,
					// in comment order. No other window entry is copied.
					const entries = readLedger(await github.listComments(number), { login });
					const ours = readLedger(window, { login }).find((entry) => entry.step === "claimed" && entry.post === token);
					if (ours && !entries.some((known) => known.commentId === ours.commentId)) {
						const at = entries.findIndex((known) => known.commentId > ours.commentId);
						entries.splice(at === -1 ? entries.length : at, 0, ours);
					}
					if (isFinal(entries)) return { posted: false, entries };
					// Its failure kept the log line from being written.
					logStep(log, number, "claimed", { attempt: 1 });
					return { posted: true, entries };
				}
			}
			const entries = readLedger(await github.listComments(number), { login });
			if (isFinal(entries)) return { posted: false, entries };
			if (entries.some((entry) => entry.step === "claimed")) return { posted: false, entries };
			await postStep({ github, log, login, number, step: "claimed", data: { attempt: 1 }, text: CLAIM_TEXT, retry: false, now, token });
			return { posted: true, entries };
		},
		{ what: `claim issue ${number}`, ...retry },
	);
}
