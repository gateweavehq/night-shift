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
	// Only the rest of the first line: what follows is often a signature, and this text stays private.
	if (no) return { action: "close", reason: no[1].replace(/^[\s.,:;!-]+/, "").replace(/\s+/g, " ").trim() };
	return null;
}

// The hidden line of a comment that answers a mail reply, so a poll does not answer it twice.
export function handledMarker(messageId) {
	const json = JSON.stringify({ message: String(messageId) }).replaceAll("--", "\\u002d\\u002d");
	return `<!-- night-shift:mail ${json} -->`;
}

/** The ids of the mail replies the agent has already answered, from its comments on the pull request. */
export function handledIds(comments, login) {
	const trusted = String(login ?? "").toLowerCase();
	const ids = new Set();
	if (!trusted) return ids;
	for (const comment of comments ?? []) {
		if (String(comment?.user?.login ?? "").toLowerCase() !== trusted) continue;
		const last = String(comment.body ?? "").trimEnd().split(/\r?\n/).at(-1).trim();
		const found = /^<!-- night-shift:mail (\{.*\}) -->$/.exec(last);
		if (!found) continue;
		try {
			const id = JSON.parse(found[1]).message;
			if (typeof id === "string" && id !== "") ids.add(id);
		} catch {
			// Not ours: ignore it.
		}
	}
	return ids;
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
		// A branch that is already gone is not an error. GitHub answers 422 for a ref it cannot delete
		// and also for one that does not exist, so only a look at the ref tells which it was.
		async deleteBranch(branch) {
			const path = branch.split("/").map(encodeURIComponent).join("/");
			const res = await call("DELETE", `/git/refs/heads/${path}`);
			if ((res.status >= 200 && res.status < 300) || res.status === 404) return;
			if (res.status !== 422) must(res, `delete branch ${branch}`);
			const look = await call("GET", `/git/ref/heads/${path}`);
			if (look.status === 404) return;
			if (look.status >= 200 && look.status < 300) {
				const error = new Error(`GitHub did not delete branch ${branch}: it answered 422 and the branch is still there`);
				error.refRemains = true;
				throw error;
			}
			must(look, `look up branch ${branch}`);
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

	// Text first, then the hidden line that names the mail reply it answers.
	const withHandled = (body, messageId) => (messageId ? `${body}\n\n${handledMarker(messageId)}` : body);
	const textOf = (body) => String(body ?? "").split("\n\n<!-- night-shift:mail ")[0];

	// One comment per distinct text: a repeated /merge or a repeated poll must not repeat it.
	async function postOnce(number, body, messageId) {
		const seen = (await github.listComments(number)).some((comment) => textOf(comment.body) === body);
		if (!seen) await post(number, withHandled(body, messageId));
		return !seen;
	}

	async function noteMoved(ask, current, messageId) {
		const now = current ? ` to ${short(current)}` : "";
		await postOnce(
			ask.pr,
			`Not merged: the head of this pull request moved from ${short(ask.sha)}${now} after Night Shift asked. A new ask is needed.`,
			messageId,
		);
	}

	async function recordMerged(issue, ask, via) {
		await post(issue, `Merged on the owner's yes (${via}).\n\n${marker("merged", { pr: ask.pr, sha: ask.sha, via })}`);
	}

	async function merge({ issue, ask, via, messageId }) {
		const pr = await pulls.get(ask.pr);
		if (pr.merged) {
			// A merge that went through before its record did: write the record now.
			await recordMerged(issue, ask, via);
			return { result: "already-merged" };
		}
		if (pr.state !== "open") return { result: "not-open" };
		if (pr.head?.sha !== ask.sha) {
			await noteMoved(ask, pr.head?.sha, messageId);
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
			await noteMoved(ask, latest?.head?.sha, messageId);
			return { result: "head-moved" };
		}
		const why = clip(res.data?.message, 200);
		// Posted once for each reply: the same comment marks the reply as answered.
		await post(
			ask.pr,
			withHandled(`Not merged: GitHub refused the merge with status ${res.status}${why ? ` (${why})` : ""}. Fix that and answer again.`, messageId),
		);
		return { result: "refused", status: res.status };
	}

	async function close({ issue, ask, via, reason }) {
		const pr = await pulls.get(ask.pr);
		if (pr.merged) return { result: "already-merged" };
		if (pr.state === "open") await pulls.close(ask.pr);
		const branch = pr.head?.ref;
		const sameRepo = String(pr.head?.repo?.full_name ?? "").toLowerCase() === config.repo.toLowerCase();
		// Never the base branch, and never a branch of a fork.
		if (branch && sameRepo && branch !== pr.base?.ref) {
			try {
				await pulls.deleteBranch(branch);
			} catch (error) {
				if (!error?.refRemains) throw error;
				// Not final: the decline is recorded only once the branch is gone, so an answer that
				// comes again (or the next poll) tries the deletion again.
				await postOnce(
					ask.pr,
					`Closed this pull request, but its branch ${clip(branch, 200)} could not be deleted: GitHub refused and the branch is still there. Delete it, or answer again to retry.`,
				);
				return { result: "cleanup-pending" };
			}
		}
		// What goes on the issue is generic for mail: that reply was private, so its text stays out of
		// the public ledger. A reason typed in a public comment is already public.
		const why = clip(reason, 200);
		const publicWhy = via === "comment" ? why : "";
		const lesson = `The owner declined the pull request for issue #${issue}${publicWhy ? `: ${publicWhy}` : via === "comment" ? " and gave no reason" : ""}.`;
		const entry = { pr: ask.pr, sha: ask.sha, via, lesson };
		const created = await post(issue, `Closed on the owner's no (${via}). Lesson recorded: ${lesson}\n\n${marker("declined", entry)}`);
		if (journal && created?.id !== undefined) {
			// The journal stays on the Sprite, so it may hold the private reason.
			const privateLesson = via === "comment" || !why ? lesson : `The owner declined the pull request for issue #${issue}: ${why}.`;
			await journal
				.append({ ...entry, lesson: privateLesson, step: "declined", commentId: created.id })
				.catch((error) => log?.warn("the lesson could not be added to the journal", { error }));
		}
		return { result: "closed" };
	}

	return {
		/** One answer at a time per pull request: a /merge and a mail reply must not both merge. */
		async answer({ issue, ask, action, via, reason, messageId }) {
			const key = ask.pr;
			if (busy.has(key)) return { result: "busy" };
			busy.add(key);
			try {
				return action === "merge" ? await merge({ issue, ask, via, messageId }) : await close({ issue, ask, via, reason });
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
