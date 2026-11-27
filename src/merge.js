// Merge and close. A merge happens only on the owner's yes, and only for the head the owner was
// shown. Both ways of saying yes (a /merge comment, an email reply) end in the same step here.

import { createHmac, timingSafeEqual } from "node:crypto";
import { isFinal, marker, readLedger } from "./ledger.js";
import { withRetry } from "./github.js";
import { redactKeyShapes } from "./log.js";
import { addressOf } from "./mail/agentmail.js";

const NIGHT_SHIFT_MARKER = /<!--\s*night-shift:/i;

/** The code in the ask: the first 4 hex characters of HMAC(secret, "issue|pull request|head SHA"). */
export function askCode(secret, issue, pullRequest, headSha) {
	return createHmac("sha256", secret).update(`${issue}|${pullRequest}|${headSha}`).digest("hex").slice(0, 4);
}

function sameCode(a, b) {
	const x = Buffer.from(String(a).toLowerCase());
	const y = Buffer.from(String(b).toLowerCase());
	return x.length === y.length && timingSafeEqual(x, y);
}

const short = (sha) => String(sha).slice(0, 7);

function firstLine(text) {
	return (
		String(text ?? "")
			.split(/\r?\n/)
			.map((line) => line.trim())
			.find((line) => line !== "") ?? ""
	);
}

// What follows the first line, or the rest of it after the keyword, as the owner's reason.
function reasonOf(text, restOfFirstLine) {
	const lines = String(text ?? "").split(/\r?\n/);
	const at = lines.findIndex((line) => line.trim() !== "");
	const tail = lines.slice(at + 1).filter((line) => !line.trimStart().startsWith(">"));
	return [restOfFirstLine, ...tail].join(" ").replace(/\s+/g, " ").trim();
}

/**
 * Reads a pull request comment. Only `/merge` and `/close` count, on the first line.
 * Returns { action: "merge" | "close", reason } or null.
 */
export function parseCommentCommand(body) {
	if (NIGHT_SHIFT_MARKER.test(String(body ?? ""))) return null;
	const match = /^\/(merge|close)(?=\s|$)(.*)$/i.exec(firstLine(body));
	if (!match) return null;
	const action = match[1].toLowerCase();
	return { action, reason: action === "close" ? reasonOf(body, match[2]) : "" };
}

/**
 * Reads an email reply. `YES <code>` merges, `NO` or `/close` closes.
 * Returns { action: "merge", code } or { action: "close", reason } or null.
 */
export function parseMailReply(text) {
	const line = firstLine(text);
	const yes = /^yes\s+([a-z0-9]{4})(?![a-z0-9])/i.exec(line);
	if (yes) return { action: "merge", code: yes[1] };
	const no = /^(?:no|\/close)(?![a-z0-9])(.*)$/i.exec(line);
	if (no) return { action: "close", reason: reasonOf(text, no[1].replace(/^[\s.,:;!-]+/, "")) };
	return null;
}

function must(res, what) {
	if (res.status < 200 || res.status >= 300) {
		const error = new Error(`GitHub ${what} failed with status ${res.status}`);
		error.status = res.status;
		throw error;
	}
	return res.data;
}

/** The pull request calls this slice needs. `merge` hands back the raw answer: its refusals matter. */
export function createPulls({ gateway, repo }) {
	const call = (method, path, body) => gateway.call("github", method, `/repos/${repo}${path}`, body);
	return {
		async get(number) {
			return must(await call("GET", `/pulls/${number}`), `get pull request ${number}`);
		},
		merge: (number, sha) => call("PUT", `/pulls/${number}/merge`, { merge_method: "squash", sha }),
		async close(number) {
			must(await call("PATCH", `/pulls/${number}`, { state: "closed" }), `close pull request ${number}`);
		},
		// A branch that is already gone is not an error.
		async deleteBranch(branch) {
			const path = branch.split("/").map(encodeURIComponent).join("/");
			const res = await call("DELETE", `/git/refs/heads/${path}`);
			if (res.status !== 404 && res.status !== 422) must(res, `delete branch ${branch}`);
		},
	};
}

function currentAsk(entries) {
	if (isFinal(entries)) return null;
	const ask = entries.findLast(
		(entry) => entry.step === "asked" && Number.isInteger(entry.pr) && typeof entry.sha === "string" && entry.sha !== "",
	);
	return ask ?? null;
}

/** Finds the asks that wait for an answer. The ledger is the only place they are kept. */
export function createAskStore({ github, config }) {
	const issueOfPull = new Map(); // a shortcut only: the ledger is read again every time

	async function ledger(issue) {
		return readLedger(await github.listComments(issue), { login: config.agentLogin });
	}

	async function pending() {
		const found = [];
		for (const issue of await github.listOpenLabeledIssues(config.label)) {
			const ask = currentAsk(await ledger(issue.number));
			if (ask) found.push({ issue: issue.number, ask });
		}
		for (const { issue, ask } of found) issueOfPull.set(ask.pr, issue);
		return found;
	}

	return {
		ledger,
		pending,
		async find(pullRequest) {
			const cached = issueOfPull.get(pullRequest);
			if (cached !== undefined) {
				const ask = currentAsk(await ledger(cached));
				if (ask?.pr === pullRequest) return { issue: cached, ask };
			}
			return (await pending()).find((found) => found.ask.pr === pullRequest) ?? null;
		},
	};
}

function clip(text, max) {
	const flat = redactKeyShapes(String(text ?? ""))
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.replaceAll("<", "&lt;")
		.trim();
	return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

/**
 * Carries out the owner's answer. It never trusts who answered: callers check that first.
 * `journal` is optional; the lesson is also in the ledger, which rebuilds the journal after a restore.
 */
export function createMerger({ github, pulls, config, log, journal }) {
	const busy = new Set();

	async function post(number, body) {
		return withRetry(() => github.createComment(number, body), { log, what: `comment on ${number}` });
	}

	async function noteMoved(ask, current) {
		const now = current ? ` to ${short(current)}` : "";
		const body = `Not merged: the head of this pull request moved from ${short(ask.sha)}${now} after Night Shift asked. A new ask is needed.`;
		// The same answer twice (a repeated /merge, a repeated poll) needs one comment, not two.
		const seen = (await github.listComments(ask.pr)).some((comment) => comment.body === body);
		if (!seen) await post(ask.pr, body);
	}

	async function recordMerged(issue, ask, via) {
		await post(issue, `Merged on the owner's yes (${via}).\n\n${marker("merged", { pr: ask.pr, sha: ask.sha, via })}`);
	}

	async function merge({ issue, ask, via }) {
		const pr = await pulls.get(ask.pr);
		if (pr.merged) {
			// A merge that went through before its record did: write the record now.
			await recordMerged(issue, ask, via);
			return { result: "already-merged" };
		}
		if (pr.state !== "open") return { result: "closed" };
		if (pr.head?.sha !== ask.sha) {
			await noteMoved(ask, pr.head?.sha);
			return { result: "head-moved" };
		}
		const res = await pulls.merge(ask.pr, ask.sha);
		if (res.status >= 200 && res.status < 300) {
			await recordMerged(issue, ask, via);
			return { result: "merged" };
		}
		// GitHub refuses a merge whose head is not the one named.
		if (res.status === 409) {
			const latest = await pulls.get(ask.pr).catch(() => null);
			await noteMoved(ask, latest?.head?.sha);
			return { result: "head-moved" };
		}
		const why = clip(res.data?.message, 200);
		await post(ask.pr, `Not merged: GitHub refused the merge with status ${res.status}${why ? ` (${why})` : ""}. Fix that and answer again.`);
		return { result: "refused", status: res.status };
	}

	async function close({ issue, ask, via, reason }) {
		const pr = await pulls.get(ask.pr);
		if (pr.merged) return { result: "already-merged" };
		if (pr.state === "open") await pulls.close(ask.pr);
		const branch = pr.head?.ref;
		const sameRepo = String(pr.head?.repo?.full_name ?? "").toLowerCase() === config.repo.toLowerCase();
		// Never the base branch, and never a branch of a fork.
		if (branch && sameRepo && branch !== pr.base?.ref) await pulls.deleteBranch(branch);
		const why = clip(reason, 200);
		const lesson = `The owner declined the pull request for issue #${issue}${why ? `: ${why}` : " and gave no reason"}.`;
		const entry = { pr: ask.pr, sha: ask.sha, via, lesson };
		const created = await post(issue, `Closed on the owner's no (${via}). Lesson recorded: ${lesson}\n\n${marker("declined", entry)}`);
		if (journal && created?.id !== undefined) {
			await journal
				.append({ ...entry, step: "declined", commentId: created.id })
				.catch((error) => log?.warn("the lesson could not be added to the journal", { error }));
		}
		return { result: "closed" };
	}

	return {
		/** One answer at a time per pull request: a /merge and a mail reply must not both merge. */
		async answer({ issue, ask, action, via, reason }) {
			const key = ask.pr;
			if (busy.has(key)) return { result: "busy" };
			busy.add(key);
			try {
				return action === "merge" ? await merge({ issue, ask, via }) : await close({ issue, ask, via, reason });
			} finally {
				busy.delete(key);
			}
		},
	};
}

/** True when `from` is the owner's address. */
export function isOwnerAddress(from, ownerEmail) {
	return typeof ownerEmail === "string" && ownerEmail.trim() !== "" && addressOf(from) === ownerEmail.trim().toLowerCase();
}

export { sameCode };
