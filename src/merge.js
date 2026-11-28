// Merge and close. A merge happens only on the owner's /merge, and only for the head the owner was
// shown.

import { isFinal, postStep, readLedger } from "./ledger.js";
import { withRetry } from "./github.js";
import { redactKeyShapes } from "./log.js";
import { inert } from "./markdown.js";

const VIA = "comment";

// Every note Night Shift leaves on a pull request for a command it could not carry out ends with this line. It names
// the GitHub comment id of the command it answers, so that command is not used again, and no other command is
// hidden by it (see src/ask.js). Nothing is deduplicated: each command that fails gets its own note.
const noted = (text, commentId) => `${text}\n\n<!-- night-shift:note ${JSON.stringify({ answers: commentId })} -->`;

const short = (sha) => String(sha).slice(0, 7);

// Every line terminator counts, U+2028 and U+2029 too: whitespace matching treats them as whitespace, so splitting
// only on \n would read "/merge now" and "/merge<U+2028>now" differently.
const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/;
export function splitLines(text) {
	return String(text ?? "").split(LINE_BREAK);
}
function firstLine(text) {
	return (
		splitLines(text)
			.map((line) => line.trim())
			.find((line) => line !== "") ?? ""
	);
}

// What follows the first line, or the rest of it after the keyword, as the owner's reason.
function reasonOf(text, restOfFirstLine) {
	const lines = splitLines(text);
	const at = lines.findIndex((line) => line.trim() !== "");
	const tail = lines.slice(at + 1).filter((line) => !line.trimStart().startsWith(">"));
	return [restOfFirstLine, ...tail].join(" ").replace(/\s+/g, " ").trim();
}

/**
 * Reads a pull request comment. Only `/merge` and `/close` count, on the first line. The first line decides, and
 * whatever else the comment holds (a quoted marker, a code block) changes nothing: a command is never a note.
 *
 * The agent posts as the owner's own account, so its comments are told apart from the owner's commands by their first
 * line, which therefore must never parse as a command. Every text Night Shift writes on a pull request starts with
 * something else: the ask with a mention (`@owner`), every note with "Not merged:", "Not closed:" or "Closed this
 * pull request". Keep it so.
 *
 * A merge needs `/merge` alone on that line. `/merge` followed by whitespace and more text is still a command, so it
 * is answered and never stands in for an ask or a note, but it is not carried out: its action is "merge-with-text".
 * `/close` keeps the rest of its line, and the lines below, as the owner's reason.
 * Returns { action: "merge" | "merge-with-text" | "close", reason } or null.
 */
export function parseCommentCommand(body) {
	const match = /^\/(merge|close)(?=\s|$)(.*)$/i.exec(firstLine(body));
	if (!match) return null;
	if (match[1].toLowerCase() === "close") return { action: "close", reason: reasonOf(body, match[2]) };
	return { action: match[2].trim() === "" ? "merge" : "merge-with-text", reason: "" };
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
		// Pending asks are scoped to issues that are still open and labelled. There is no durable pull-to-issue
		// index across a restart, so the webhook hint and the periodic scan share this scope: both skip an ask
		// whose issue was closed or unlabelled until it is open and labelled again.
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
				const issue = await github.getIssue(cached);
				const labelled = (issue.labels ?? []).some((label) => (label?.name ?? label) === config.label);
				if (issue.state === "open" && labelled) {
					const ask = currentAsk(await ledger(cached));
					if (ask?.pr === pullRequest) return { issue: cached, ask };
				} else {
					issueOfPull.delete(pullRequest);
				}
			}
			return (await pending()).find((found) => found.ask.pr === pullRequest) ?? null;
		},
	};
}

// The text is redacted whole before it is cut: a cut inside the webhook secret would leave a piece of it behind.
function flatText(text, redact) {
	return redact(String(text ?? ""))
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}
const cutText = (flat, max) => (flat.length > max ? `${flat.slice(0, max - 3)}...` : flat);

// Text for a comment. The word joiners go in after the cut, so a cut cannot split one from its `<` or `@`.
function clipText(text, max, redact) {
	return inert(cutText(flatText(text, redact), max));
}

// The declined lesson in the ledger keeps the form it always had: the journal and later attempts read it.
function ledgerText(text, max, redact) {
	return cutText(flatText(text, redact).replaceAll("<", "&lt;"), max);
}

/**
 * Carries out the owner's answer. It never trusts who answered: callers check that first.
 * `journal` is optional; the lesson is also in the ledger, which rebuilds the journal after a restore.
 */
export function createMerger({ github, pulls, config, log, journal, retry, redact = redactKeyShapes }) {
	const busy = new Set();
	const clip = (text, max) => clipText(text, max, redact);

	async function post(number, body) {
		return withRetry(() => github.createComment(number, body), { log, what: `comment on ${number}`, ...retry });
	}

	async function postLedger(number, step, data, text) {
		return postStep({ github, log, login: config.agentLogin, number, step, data, text, retry });
	}

	async function noteMoved(ask, current, commentId) {
		const now = current ? ` to ${short(current)}` : "";
		await post(ask.pr, noted(`Not merged: the head of this pull request moved from ${short(ask.sha)}${now} after Night Shift asked. A new ask is needed.`, commentId));
	}

	async function recordMerged(issue, ask) {
		await postLedger(issue, "merged", { pr: ask.pr, sha: ask.sha, via: VIA }, `Merged on the owner's yes (${VIA}).`);
	}

	async function merge({ issue, ask, commentId }) {
		const pr = await pulls.get(ask.pr);
		if (pr.merged) {
			// A merge that went through before its record did: write the record now.
			await recordMerged(issue, ask);
			return { result: "already-merged" };
		}
		if (pr.state !== "open") {
			await post(ask.pr, noted("Not merged: this pull request is not open.", commentId));
			return { result: "not-open" };
		}
		if (pr.head?.sha !== ask.sha) {
			await noteMoved(ask, pr.head?.sha, commentId);
			return { result: "head-moved" };
		}
		const res = await pulls.merge(ask.pr, ask.sha);
		if (res.status >= 200 && res.status < 300) {
			await recordMerged(issue, ask);
			return { result: "merged" };
		}
		// GitHub refuses a merge whose head is not the one named.
		if (res.status === 409) {
			const latest = await pulls.get(ask.pr).catch(() => null);
			await noteMoved(ask, latest?.head?.sha, commentId);
			return { result: "head-moved" };
		}
		const why = clip(res.data?.message, 200);
		// Posted directly: this note is what marks the command as answered, so it must not wait for a listing.
		await post(ask.pr, noted(`Not merged: GitHub refused the merge with status ${res.status}${why ? ` (${why})` : ""}. Fix that and answer again.`, commentId));
		return { result: "refused", status: res.status };
	}

	async function close({ issue, ask, reason, commentId }) {
		const pr = await pulls.get(ask.pr);
		if (pr.merged) {
			await post(ask.pr, noted("Not closed: this pull request is already merged.", commentId));
			return { result: "already-merged" };
		}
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
				// comes again tries the deletion again.
				await post(
					ask.pr,
					noted(`Closed this pull request, but its branch ${clip(branch, 200)} could not be deleted: GitHub refused and the branch is still there. Delete it, or answer again to retry.`, commentId),
				);
				return { result: "cleanup-pending" };
			}
		}
		// A reason typed in a /close comment is already public, so the lesson may carry it.
		const lessonOf = (why) => `The owner declined the pull request for issue #${issue}${why ? `: ${why}` : " and gave no reason"}${/[.!?]$/.test(why) ? "" : "."}`;
		const lesson = lessonOf(ledgerText(reason, 200, redact));
		const entry = { pr: ask.pr, sha: ask.sha, via: VIA, lesson };
		const created = await postLedger(issue, "declined", entry, `Closed on the owner's no (${VIA}). Lesson recorded: ${lessonOf(clip(reason, 200))}`);
		if (journal && created?.id !== undefined) {
			await journal
				.append({ ...entry, step: "declined", commentId: created.id })
				.catch((error) => log?.warn("the lesson could not be added to the journal", { error }));
		}
		return { result: "closed" };
	}

	return {
		/** One answer at a time per pull request: two comments at once must not both merge. */
		async answer({ issue, ask, action, reason, commentId }) {
			const key = ask.pr;
			if (busy.has(key)) return { result: "busy" };
			busy.add(key);
			try {
				if (action === "merge-with-text") {
					// Answered and not carried out: the note names the command, so it is not used again.
					await post(ask.pr, noted("Not merged: a merge needs `/merge` alone on the first line of the comment. Nothing was done. Comment `/merge` on its own to merge.", commentId));
					return { result: "not-alone" };
				}
				return action === "merge" ? await merge({ issue, ask, commentId }) : await close({ issue, ask, reason, commentId });
			} finally {
				busy.delete(key);
			}
		},
	};
}
