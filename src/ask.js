// The ask: after the pull request is open, Night Shift asks its owner exactly once, in one comment on
// the pull request. The answer comes back as a /merge or /close comment, and src/merge.js carries it out.

import { createGithub, withRetry } from "./github.js";
import { isFinal, marker, readLedger } from "./ledger.js";
import { redactKeyShapes } from "./log.js";
import { createAskStore, createMerger, createPulls, parseCommentCommand } from "./merge.js";

const MAX_FINDINGS_SHOWN = 10;

// Text from a model or a repository goes into a comment. One line, no mentions of other people, no
// HTML, no key-shaped value.
function clip(text, max = 300) {
	const flat = redactKeyShapes(String(text ?? ""))
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.replaceAll("<", "&lt;")
		.replaceAll("@", "(at)")
		.trim();
	return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

function duration(ms) {
	const seconds = Math.max(0, Math.round(ms / 1000));
	return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

function plural(count, word) {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function ranLine(run, entries) {
	const failed = entries.filter((entry) => entry.step === "attempt-failed").length;
	const source = run ?? entries.findLast((entry) => entry.step === "green") ?? null;
	if (!source) return "Ran: the repository's tests. The pull request description has the result.";
	const command = clip(source.command, 100);
	const took = Number.isFinite(source.durationMs) ? ` in ${duration(source.durationMs)}` : "";
	const attempt = source.attempts ?? source.attempt ?? failed + 1;
	const rolledBack = failed > 0 ? `; ${plural(failed, "earlier attempt")} failed and ${failed === 1 ? "was" : "were"} rolled back` : "";
	return `Ran: ${command ? `\`${command}\`` : "the repository's tests"}, ${source.passed === false ? "red" : "green"}${took} (attempt ${attempt}${rolledBack}).`;
}

function readerLines(reader) {
	if (!reader || !Array.isArray(reader.findings)) {
		return ["The second reader's findings are in the pull request description. This is not an approval."];
	}
	const findings = reader.findings;
	const lines = [];
	if (findings.length === 0) {
		lines.push("The second reader, a model of another family, listed no findings. This is not an approval.");
	} else {
		const count = (severity) => findings.filter((finding) => finding.severity === severity).length;
		lines.push(
			`The second reader, a model of another family, listed ${plural(findings.length, "finding")} ` +
				`(${count("blocking")} blocking, ${count("should-fix")} should-fix, ${count("nit")} nit). This is not an approval.`,
		);
		findings.slice(0, MAX_FINDINGS_SHOWN).forEach((finding, index) => {
			const where = finding.file ? ` ${clip(finding.line ? `${finding.file}:${finding.line}` : finding.file, 120)}` : "";
			lines.push(`${finding.rank ?? index + 1}. ${clip(finding.severity, 20) || "unknown"}${where}: ${clip(finding.claim)}`);
		});
		if (findings.length > MAX_FINDINGS_SHOWN) {
			lines.push(`...and ${findings.length - MAX_FINDINGS_SHOWN} more in the pull request description.`);
		}
	}
	if (reader.notChecked) lines.push(`Not checked: ${clip(reader.notChecked)}`);
	return lines;
}

/**
 * The words of the ask, for one comment on the pull request. Returns { subject, body }. The body is
 * meant to follow a mention of the owner.
 */
export function renderAsk({ issue, pullRequest, url, title, stats, run, entries = [], reader }) {
	const changed = stats
		? `Changed ${plural(stats.files, "file")} (+${stats.additions} -${stats.deletions})${title ? `: ${clip(title, 120)}` : ""}.`
		: `Changed files: see the pull request${title ? ` "${clip(title, 120)}"` : ""}.`;
	const body = [
		changed,
		ranLine(run, entries),
		...readerLines(reader),
		`Please read the diff before you answer: ${url}`,
		"Comment /merge on the pull request to merge it, or /close to close it.",
		"Night Shift asks once and merges only the head it asked about.",
	].join("\n");
	return { subject: `Night Shift asks once: merge PR #${pullRequest} (issue #${issue})?`, body };
}

// The hidden last line of an ask. It names the head the owner was shown, so a restart that finds an
// ask that went out before its record on the issue was written records that head, not a newer one.
function askLine(pullRequest, headSha) {
	return `<!-- night-shift:ask ${JSON.stringify({ pr: pullRequest, sha: headSha })} -->`;
}

// The ask the agent already posted for this pull request: { sha } from its hidden line, or null.
// With `sameHead`, only an ask about that exact head counts.
function findAskComment(comments, login, pullRequest, headSha, sameHead) {
	const trusted = String(login ?? "").toLowerCase();
	for (const comment of comments ?? []) {
		if (String(comment?.user?.login ?? "").toLowerCase() !== trusted) continue;
		const last = String(comment.body ?? "").trimEnd().split(/\r?\n/).at(-1).trim();
		const found = /^<!-- night-shift:ask (\{.*\}) -->$/.exec(last);
		if (!found) continue;
		try {
			const data = JSON.parse(found[1]);
			const valid = data.pr === pullRequest && typeof data.sha === "string" && /^[0-9a-f]{7,64}$/i.test(data.sha);
			if (valid && (!sameHead || data.sha === headSha)) return { sha: data.sha };
		} catch {
			// Not ours: ignore it.
		}
	}
	return null;
}

function numberOf(value, name) {
	const number = typeof value === "object" && value !== null ? value.number : value;
	if (!Number.isInteger(number) || number < 1) throw new Error(`${name} must be a number or an object with a number`);
	return number;
}

/**
 * @param {object} deps
 * @param {{ call: Function }} deps.gateway
 * @param {object} deps.config parsed config; ownerLogin is needed
 * @param {object} deps.log
 * @param {{ append: Function }} [deps.journal] optional: where a lesson is also written at once
 * @param {object} [deps.retry] `{ delays, sleep }` for the GitHub reads and writes
 * @param {(text: string) => string} [deps.redact] cleans the owner's text before it is cut to length
 */
export function createAskAndMerge({ gateway, config, log, journal, github, pulls, retry, redact }) {
	if (!config?.ownerLogin) throw new Error('ask: config needs "ownerLogin"');

	github ??= createGithub({ gateway, repo: config.repo });
	pulls ??= createPulls({ gateway, repo: config.repo });
	const store = createAskStore({ github, config });
	const merger = createMerger({ github, pulls, config, log, journal, retry, redact });
	const owner = String(config.ownerLogin).toLowerCase();
	const asking = new Map(); // pull request -> promise, so two calls cannot both send

	async function ask({ issue, pullRequest, headSha, run, reader, reask = false }) {
		const issueNumber = numberOf(issue, "issue");
		const prNumber = numberOf(pullRequest, "pullRequest");
		if (typeof headSha !== "string" || !/^[0-9a-f]{7,64}$/i.test(headSha)) throw new Error("headSha must be a commit SHA");

		// The ledger first. A restart, a retried call or a second wake all stop here. One ask goes out
		// for each pull request, whatever its head is by then. Only an explicit `reask` asks again
		// about a head that has no ask yet: the owner answers for the head they saw.
		const entries = readLedger(await github.listComments(issueNumber), { login: config.agentLogin });
		if (isFinal(entries)) return { asked: false, reason: "finished" };
		if (entries.some((entry) => entry.step === "asked" && entry.pr === prNumber && (!reask || entry.sha === headSha))) {
			return { asked: false, reason: "already asked" };
		}

		const pr = typeof pullRequest === "object" ? pullRequest : await pulls.get(prNumber).catch(() => null);
		const url = pr?.html_url ?? `https://github.com/${config.repo}/pull/${prNumber}`;
		const stats = Number.isInteger(pr?.changed_files)
			? { files: pr.changed_files, additions: pr.additions ?? 0, deletions: pr.deletions ?? 0 }
			: null;
		const text = renderAsk({
			issue: issueNumber,
			pullRequest: prNumber,
			url,
			title: pr?.title,
			stats,
			run,
			entries,
			reader: reader ?? entries.findLast((entry) => entry.step === "review"),
		});

		// The ask goes out before its record, so a crash between the two never leaves the owner
		// unasked. It must not go out twice either, so a retry first finds the comment that already
		// went out, by its hidden line. The record then names the head that comment asked about, never
		// the head the retry was called with: the owner answers for what they were shown, and a head
		// that moved since is caught when they answer.
		const posted = findAskComment(await github.listComments(prNumber), config.agentLogin, prNumber, headSha, reask);
		let askedSha = headSha;
		if (posted) {
			askedSha = posted.sha;
		} else {
			const comment = [`@${config.ownerLogin}`, text.subject, text.body, askLine(prNumber, headSha)].join("\n\n");
			await withRetry(() => github.createComment(prNumber, comment), { log, what: `ask on pull request ${prNumber}`, ...retry });
		}
		const record = { pr: prNumber, issue: issueNumber, sha: askedSha };
		const note = `Asked the owner on pull request #${prNumber} whether to merge it. Waiting for the answer.\n\n${marker("asked", record)}`;
		await withRetry(() => github.createComment(issueNumber, note), { log, what: `record the ask for issue ${issueNumber}`, ...retry });
		log?.info("asked the owner", { issue: issueNumber, pullRequest: prNumber });
		return { asked: true };
	}

	// A signed webhook body is a hint. Before anything is merged or closed, GitHub is asked what the comment really
	// is: its author must be the owner, its body must be the same command, and it must sit on this pull request.
	// A read that fails ignores the event and never acts.
	async function confirmed(event, command) {
		const id = event.comment?.id;
		if (!Number.isInteger(id)) return false;
		let real;
		try {
			real = await withRetry(() => github.getComment(id), { log, what: `confirm comment ${id}`, ...retry });
		} catch (error) {
			log?.error("comment ignored: GitHub could not confirm it", { pullRequest: event.issue.number, reason: "not confirmed by GitHub", error });
			return false;
		}
		const again = parseCommentCommand(real?.body);
		// The whole address: /repos/{owner}/{repo}/issues/{n}. A comment on another repository's issue of the same
		// number must not count. Owner and repository names are case-insensitive on GitHub.
		const issueUrl = /^\/?(?:.*?)\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/?$/.exec(String(real?.issue_url ?? ""));
		return (
			String(real?.user?.login ?? "").toLowerCase() === owner &&
			again !== null &&
			again.action === command.action &&
			again.reason === command.reason &&
			issueUrl !== null &&
			`${issueUrl[1]}/${issueUrl[2]}`.toLowerCase() === config.repo.toLowerCase() &&
			Number(issueUrl[3]) === event.issue.number
		);
	}

	// The newest ask comment of the agent for this pull request and head. Its hidden last line names both.
	function askCommentOf(comments, pullRequest, sha) {
		const trusted = String(config.agentLogin).toLowerCase();
		for (const comment of [...comments].reverse()) {
			if (String(comment?.user?.login ?? "").toLowerCase() !== trusted) continue;
			const last = String(comment.body ?? "").trimEnd().split(/\r?\n/).at(-1).trim();
			const found = /^<!-- night-shift:ask (\{.*\}) -->$/.exec(last);
			if (!found) continue;
			try {
				const data = JSON.parse(found[1]);
				if (data.pr === pullRequest && data.sha === sha) return comment;
			} catch {
				// Not ours.
			}
		}
		return null;
	}

	const timeOf = (comment) => Date.parse(comment?.created_at ?? "");

	/**
	 * Start-up and every reconcile: an answer can arrive while the service is down, or be turned away with a 503 while
	 * it restarts, and GitHub does not send it again. So each asked pull request that has no final entry is read: the
	 * newest owner comment after its ask that parses to /merge or /close is carried out, through the same checks as a
	 * webhook (the ask's own head, the lock per pull request). These comments come straight from GitHub, so no second
	 * read is needed. Repeating it is safe: a finished ask is skipped, and a note is posted once per text.
	 */
	async function scan() {
		const results = [];
		for (const { issue, ask } of await store.pending()) {
			try {
				const comments = await github.listComments(ask.pr);
				const asked = askCommentOf(comments, ask.pr, ask.sha);
				if (!asked) continue;
				const later = comments.filter((c) => c.id > asked.id && !(timeOf(c) < timeOf(asked)));
				for (const comment of later.reverse()) {
					if (String(comment?.user?.login ?? "").toLowerCase() !== owner) continue;
					const command = parseCommentCommand(comment.body);
					if (!command) continue;
					log?.info("acting on an answer that came while the service was away", { pullRequest: ask.pr, action: command.action });
					results.push({ pullRequest: ask.pr, ...(await merger.answer({ issue, ask, action: command.action, reason: command.reason })) });
					break;
				}
			} catch (error) {
				log?.error("could not act on an answer found at start-up", { pullRequest: ask.pr, error });
			}
		}
		return results;
	}

	return {
		scan,
		/** Asks once for this pull request. Hook for the runner. */
		afterPullRequest(args) {
			const key = numberOf(args?.pullRequest, "pullRequest");
			const running = (asking.get(key) ?? Promise.resolve()).catch(() => {}).then(() => ask(args));
			asking.set(key, running);
			const clear = () => asking.get(key) === running && asking.delete(key);
			running.then(clear, clear);
			return running;
		},

		/** Hook for the webhook: an issue_comment payload. Acts only on the owner's /merge and /close. */
		async onIssueComment(event) {
			if (event?.action !== "created") return { result: "ignored", reason: "not a new comment" };
			if (!event.issue?.pull_request) return { result: "ignored", reason: "not a pull request" };
			const from = String(event.repository?.full_name ?? config.repo).toLowerCase();
			if (from !== config.repo.toLowerCase()) return { result: "ignored", reason: "other repository" };
			// The agent posts as the owner's own account, so the login alone proves nothing: its own
			// comments are told apart by their marker. The comment's author and the signed event's sender
			// must both be the owner.
			const author = String(event.comment?.user?.login ?? "").toLowerCase();
			const sender = String(event.sender?.login ?? "").toLowerCase();
			if (author !== owner || sender !== owner) return { result: "ignored", reason: "not the owner" };
			const command = parseCommentCommand(event.comment?.body);
			if (!command) return { result: "ignored", reason: "not a command" };
			if (!(await confirmed(event, command))) return { result: "ignored", reason: "not confirmed by GitHub" };
			const found = await store.find(event.issue.number);
			if (!found) return { result: "ignored", reason: "no open ask for this pull request" };
			log?.info("the owner answered on the pull request", { pullRequest: found.ask.pr, action: command.action });
			return merger.answer({ ...found, action: command.action, reason: command.reason });
		},
	};
}
