// The ask: after the pull request is open, Night Shift asks its owner exactly once, in one comment on
// the pull request. The answer comes back as a /merge or /close comment, and src/merge.js carries it out.

import { createGithub, withRetry } from "./github.js";
import { isFinal, postStep, readLedger } from "./ledger.js";
import { redactKeyShapes } from "./log.js";
import { inert, outsideFences } from "./markdown.js";
import { formatDuration } from "./pr-body.js";
import { createAskStore, createMerger, createPulls, parseCommentCommand, splitLines } from "./merge.js";

const MAX_FINDINGS_SHOWN = 10;

// Text from a model or a repository goes into a comment. One line, no mentions of other people, no
// HTML, no key-shaped value. The cut comes before the word joiners, so it cannot split one from its `<` or `@`.
function inlineCodeEnd(text, start) {
	let marks = 0;
	while (text[start + marks] === "`") marks++;
	if (marks === 0) return -1;
	const close = text.indexOf("`".repeat(marks), start + marks);
	return close === -1 ? -1 : close + marks;
}

function inlineCodeText(token) {
	let marks = 0;
	while (token[marks] === "`") marks++;
	let inner = token.slice(marks, -marks);
	if (inner.startsWith(" ") && inner.endsWith(" ") && inner.trim() !== "") inner = inner.slice(1, -1);
	return inner;
}

function codeSpan(text) {
	const longest = Math.max(0, ...[...String(text).matchAll(/`+/g)].map((match) => match[0].length));
	const marks = "`".repeat(longest + 1);
	const padding = /^[`\s]|[`\s]$/.test(text) ? " " : "";
	return `${marks}${padding}${text}${padding}${marks}`;
}

// Shorten the machine-written list of hidden files by naming fewer of them. The count ending is never cut,
// and a file name is either a whole inline-code span or left out.
function shortenHiddenFileList(text, max) {
	const phrase = "all of ";
	const direct = "not shown: all of ";
	const separate = text.indexOf("; all of ");
	const at = text.startsWith(direct) ? direct.length - phrase.length : separate === -1 ? -1 : separate + 2;
	if (at === -1) return null;
	let pos = at + phrase.length;
	const names = [];
	while (text[pos] === "`") {
		const end = inlineCodeEnd(text, pos);
		if (end === -1) return null;
		names.push(codeSpan(inlineCodeText(text.slice(pos, end))));
		pos = end;
		if (text.startsWith(", ", pos) && text[pos + 2] === "`") pos += 2;
		else break;
	}
	if (names.length === 0) return null;
	const counted = /^, and (\d+) more files\b/.exec(text.slice(pos));
	const total = names.length + Number(counted?.[1] ?? 0);
	const prefix = text.slice(0, at) + phrase;
	for (let shown = names.length; shown > 0; shown--) {
		const list = `${names.slice(0, shown).join(", ")}, and ${total - shown} more files`;
		const candidate = prefix + list;
		if (candidate.length <= max) return candidate;
	}
	const withoutNames = `${prefix}0 named files, and ${total} more files`;
	if (withoutNames.length <= max) return withoutNames;
	const minimal = `not shown: all of 0 named files, and ${total} more files`;
	return minimal.length <= max ? minimal : null;
}

// Where a character cut would land inside an inline-code span, move it before that span.
function outsideInlineCode(text, end) {
	for (let index = 0; index < end; index++) {
		if (text[index] !== "`") continue;
		const close = inlineCodeEnd(text, index);
		if (close === -1) return index < end ? index : end;
		if (end < close) return index;
		index = close - 1;
	}
	return end;
}

function clip(text, max = 300) {
	const flat = redactKeyShapes(String(text ?? ""))
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (flat.length <= max) return inert(flat);
	const shortened = flat.startsWith("not shown:") ? shortenHiddenFileList(flat, max) : null;
	if (shortened) return inert(shortened);
	const end = outsideInlineCode(flat, max - 3);
	return inert(`${flat.slice(0, end).trimEnd()}...`);
}

// Render the reader's structured omission once. Counts stay numeric data here; no file name is ever scanned
// out of rendered text, so punctuation in a name cannot change the count or its ending.
function renderOmission(omission, max) {
	if (!omission) return null;
	let partial = "";
	if (omission.partial) {
		const path = omission.partial.path ? codeSpan(omission.partial.path) : "one file";
		partial = `the remainder of ${path}${omission.partial.hunk ? ` after ${omission.partial.hunk}` : ""}`;
	}
	const total = Number.isInteger(omission.total) ? omission.total : 0;
	const names = Array.isArray(omission.files) ? omission.files.map((file) => codeSpan(file.path)) : [];
	const all = `all of ${plural(total, "file")}`;
	if (`not shown: ${partial}; ${all}`.length > max && partial) partial = "the remainder of one file";
	const prefix = `not shown: ${partial ? `${partial}; ` : ""}`;
	if (total === 0) return partial ? `not shown: ${partial}` : null;
	if (total === names.length) {
		const whole = `${prefix}all of ${names.join(", ")}`;
		if (whole.length <= max) return whole;
	}
	const listPrefix = `${prefix}all of `;
	for (let shown = Math.min(total - 1, names.length); shown > 0; shown--) {
		const candidate = `${listPrefix}${names.slice(0, shown).join(", ")}, and ${total - shown} more files`;
		if (candidate.length <= max) return candidate;
	}
	return `${prefix}${all}`;
}

function clipReaderNotChecked(reader, max = 300) {
	const rendered = renderOmission(reader.omission, max);
	if (!rendered) return clip(reader.notChecked, max);
	const modelNote = reader.omission.modelNote;
	if (!modelNote) return inert(rendered);
	const room = max - rendered.length - 1;
	if (room < 20) return inert(rendered);
	return inert(`${rendered} ${clip(modelNote, room)}`);
}

function plural(count, word) {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function ranLine(run, entries) {
	const failed = entries.filter((entry) => entry.step === "attempt-failed").length;
	const source = run ?? entries.findLast((entry) => entry.step === "green") ?? null;
	if (!source) return "Ran: the repository's tests. The pull request description has the result.";
	const command = clip(source.command, 100);
	const took = Number.isFinite(source.durationMs) ? ` in ${formatDuration(source.durationMs)}` : "";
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
		// The numbered list is one block, with a blank line before and after it, so the lines after it are not
		// read as part of its last item.
		const items = findings.slice(0, MAX_FINDINGS_SHOWN).map((finding, index) => {
			const where = finding.file ? ` ${clip(finding.line ? `${finding.file}:${finding.line}` : finding.file, 120)}` : "";
			return `${index + 1}. ${clip(finding.severity, 20) || "unknown"}${where}: ${clip(finding.claim)}`;
		});
		lines.push(items.join("\n"));
		if (findings.length > MAX_FINDINGS_SHOWN) {
			lines.push(`...and ${findings.length - MAX_FINDINGS_SHOWN} more in the pull request description.`);
		}
	}
	if (reader.notChecked) lines.push(`Not checked: ${clipReaderNotChecked(reader)}`);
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
	].join("\n\n");
	return { subject: `Night Shift asks once: merge PR #${pullRequest} (issue #${issue})?`, body };
}

// The hidden last line of an ask. It names the head the owner was shown, so a restart that finds an
// ask that went out before its record on the issue was written records that head, not a newer one.
function askLine(pullRequest, headSha) {
	return `<!-- night-shift:ask ${JSON.stringify({ pr: pullRequest, sha: headSha })} -->`;
}

// The last non-empty line of a comment, which is where Night Shift writes its markers. Only trailing whitespace is
// ignored: an indented line is a code example, not a marker, and a marker quoted higher up in a comment is not one.
function markerLine(body) {
	return (
		splitLines(outsideFences(body))
			.map((line) => line.trimEnd())
			.filter((line) => line !== "")
			.at(-1) ?? ""
	);
}

// The ask the agent already posted for this pull request: { sha } from its hidden line, or null.
// With `sameHead`, only an ask about that exact head counts. The same rules as for any marker apply: a comment whose
// first line is a command is never an ask, and the marker must be the exact last line.
function findAskComment(comments, login, pullRequest, headSha, sameHead) {
	const trusted = String(login ?? "").toLowerCase();
	for (const comment of comments ?? []) {
		if (String(comment?.user?.login ?? "").toLowerCase() !== trusted) continue;
		if (parseCommentCommand(comment.body)) continue;
		const found = /^<!-- night-shift:ask (\{.*\}) -->$/.exec(markerLine(comment.body));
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

	github ??= createGithub({ gateway, repo: config.repo, log });
	pulls ??= createPulls({ gateway, repo: config.repo });
	const store = createAskStore({ github, config });
	const merger = createMerger({ github, pulls, config, log, journal, retry, redact });
	const owner = String(config.ownerLogin).toLowerCase();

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
		const note = `Asked the owner on pull request #${prNumber} whether to merge it. Waiting for the answer.`;
		await postStep({ github, log, login: config.agentLogin, number: issueNumber, step: "asked", data: record, text: note, retry });
		return { asked: true };
	}

	// One thing at a time for each pull request: the ask, and every answer to it. An answer is decided inside this
	// lock from a fresh read, so two callers that read the same state cannot both act on it.
	const locks = new Map();
	function withLock(key, fn) {
		const running = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
		locks.set(key, running);
		const clear = () => locks.get(key) === running && locks.delete(key);
		running.then(clear, clear);
		return running;
	}

	const lastLine = (comment) => markerLine(comment?.body);
	const fromAgent = (comment) => String(comment?.user?.login ?? "").toLowerCase() === String(config.agentLogin).toLowerCase();

	// What Night Shift's marker line says about a comment: { ask: { pr, sha } } for an ask, { answers } for a note that
	// answers a command, or null for any other comment.
	function markerOf(comment) {
		// A comment whose first line is a command is a command, whatever its last line holds.
		if (!fromAgent(comment) || parseCommentCommand(comment?.body)) return null;
		const found = /^<!-- night-shift:(ask|note) (\{.*\}) -->$/.exec(lastLine(comment));
		if (!found) return null;
		try {
			const data = JSON.parse(found[2]);
			if (found[1] === "ask") return Number.isInteger(data?.pr) && typeof data?.sha === "string" ? { ask: data } : null;
			return Number.isInteger(data?.answers) ? { answers: data.answers } : null;
		} catch {
			return null;
		}
	}

	const read = (what, fn) => withRetry(fn, { log, what, ...retry });

	/**
	 * What GitHub says now about one pull request, and what to do about it. The caller holds the lock. It acts only if
	 * the ledger has an open ask with no final entry. Comment ids grow with time, so they order everything. A command
	 * counts only if its id is above the threshold: the id of the ask comment, or the highest id that any Night Shift
	 * note on the pull request says it answered, whichever is larger. A command Night Shift has answered (a refusal, a
	 * moved head) is therefore never used again, and a command posted while another was being answered is not hidden
	 * by the note for that one. The newest command above the threshold is carried out. It is read from GitHub, never
	 * from a webhook body, so a webhook is only a hint to run this.
	 */
	async function answerFromGithub(prNumber) {
		let found;
		let comments;
		let threshold = 0;
		let askId = 0;
		try {
			found = await read(`read the ledger for pull request ${prNumber}`, () => store.find(prNumber));
			if (!found) return { result: "ignored", reason: "no open ask for this pull request" };
			// Newest page first, as far back as the ask comment, and no further than the threshold needs.
			comments = await read(`read the comments of pull request ${prNumber}`, () => {
				askId = 0;
				let answered = 0;
				return github.listCommentsBackwards(prNumber, (page) => {
					for (const comment of page) {
						const mark = markerOf(comment);
						if (mark?.ask && mark.ask.pr === found.ask.pr && mark.ask.sha === found.ask.sha) askId = Math.max(askId, comment.id);
						if (mark && "answers" in mark) answered = Math.max(answered, mark.answers);
					}
					threshold = Math.max(askId, answered);
					return askId > 0 && page.some((comment) => comment.id <= threshold);
				});
			});
		} catch (error) {
			// The command stays unanswered: the next hint or scan reads again.
			log?.warn("GitHub could not be read, so the pull request was left as it is", { pullRequest: prNumber, error });
			return { result: "ignored", reason: "GitHub could not be read" };
		}
		if (askId === 0) {
			return { result: "ignored", reason: "no ask comment on this pull request" };
		}
		for (const comment of comments.filter((c) => c.id > threshold).reverse()) {
			if (String(comment?.user?.login ?? "").toLowerCase() !== owner) continue;
			const command = parseCommentCommand(comment.body);
			if (!command) continue;
			log?.info("the owner answered on the pull request", { pullRequest: found.ask.pr, action: command.action });
			return merger.answer({ ...found, action: command.action, reason: command.reason, commentId: comment.id });
		}
		return { result: "ignored", reason: "no new answer from the owner" };
	}

	const check = (prNumber) => withLock(prNumber, () => answerFromGithub(prNumber));

	/**
	 * Start-up and every reconcile: an answer can arrive while the service is down, or be turned away with a 503 while
	 * it restarts, and GitHub does not send it again. So each asked pull request is checked.
	 */
	async function scan() {
		const results = [];
		for (const { ask } of await store.pending()) {
			try {
				const out = await check(ask.pr);
				if (out.result !== "ignored") results.push({ pullRequest: ask.pr, ...out });
			} catch (error) {
				log?.error("could not check an asked pull request", { pullRequest: ask.pr, error });
			}
		}
		return results;
	}

	return {
		scan,
		/** Asks once for this pull request. Hook for the runner. */
		afterPullRequest(args) {
			const key = numberOf(args?.pullRequest, "pullRequest");
			return withLock(key, async () => {
				const out = await ask(args);
				// An answer may have been posted before the ask was recorded: the start-up scan could not see it then.
				if (out.asked) {
					await answerFromGithub(key).catch((error) => log?.error("could not check the pull request after the ask", { pullRequest: key, error }));
				}
				return out;
			});
		},

		/**
		 * Hook for the webhook: an issue_comment payload, which is a hint. The first filters on the signed body stay, so
		 * most comments cost no GitHub call. Then the pull request is checked against GitHub itself.
		 */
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
			if (!parseCommentCommand(event.comment?.body)) return { result: "ignored", reason: "not a command" };
			return check(event.issue.number);
		},
	};
}
