// The ask: after the pull request is open, Night Shift asks its owner exactly once. The answer comes
// back as a /merge comment or an email reply, and src/merge.js carries it out.

import { readFile as nodeReadFile } from "node:fs/promises";
import { configPaths } from "./config.js";
import { createGithub, withRetry } from "./github.js";
import { isFinal, marker, readLedger } from "./ledger.js";
import { redactKeyShapes } from "./log.js";
import {
	askCode,
	createAskStore,
	createMerger,
	createPulls,
	handledIds,
	isOwnerAddress,
	parseCommentCommand,
	parseMailReply,
	sameCode,
} from "./merge.js";

const MAX_FINDINGS_SHOWN = 10;

// Text from a model or a repository goes into an email and a comment. One line, no mentions of
// other people, no HTML, no key-shaped value.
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
 * The words of the ask. `channel` is "mail" or "comment"; they differ only in how to answer.
 * Returns { subject, body }. The comment form is meant to follow a mention of the owner.
 */
export function renderAsk({ channel, issue, pullRequest, url, title, stats, run, entries = [], reader, code }) {
	const changed = stats
		? `Changed ${plural(stats.files, "file")} (+${stats.additions} -${stats.deletions})${title ? `: ${clip(title, 120)}` : ""}.`
		: `Changed files: see the pull request${title ? ` "${clip(title, 120)}"` : ""}.`;
	const answer =
		channel === "mail"
			? `Reply YES ${code} to merge, or NO to close. Or comment /merge or /close on the pull request.`
			: "Comment /merge on the pull request to merge it, or /close to close it.";
	const body = [
		changed,
		ranLine(run, entries),
		...readerLines(reader),
		`Please read the diff before you answer: ${url}`,
		answer,
		"Night Shift asks once and merges only the head it asked about.",
	].join("\n");
	return { subject: `Night Shift asks once: merge PR #${pullRequest} (issue #${issue})?`, body };
}

// The hidden last line of an ask posted as a comment. It lets a restart find an ask that went out
// before its record on the issue was written.
function askLine(pullRequest, headSha) {
	return `<!-- night-shift:ask ${JSON.stringify({ pr: pullRequest, sha: headSha })} -->`;
}

function findAskComment(comments, login, pullRequest, headSha, sameHead) {
	const trusted = String(login ?? "").toLowerCase();
	return (comments ?? []).find((comment) => {
		if (String(comment?.user?.login ?? "").toLowerCase() !== trusted) return false;
		const last = String(comment.body ?? "").trimEnd().split(/\r?\n/).at(-1).trim();
		const found = /^<!-- night-shift:ask (\{.*\}) -->$/.exec(last);
		if (!found) return false;
		try {
			const data = JSON.parse(found[1]);
			return data.pr === pullRequest && (!sameHead || data.sha === headSha);
		} catch {
			return false;
		}
	});
}

// The same ask sent again gets the same key, so AgentMail answers with the first send. A deliberate
// re-ask for a new head has its own key.
function idempotencyKey(repo, pullRequest, headSha, reask) {
	return `night-shift-ask-${String(repo).replace(/[^A-Za-z0-9._~-]/g, "-")}-pr${pullRequest}${reask ? `-${headSha.slice(0, 12)}` : ""}`;
}

async function readSecretFile(env = process.env) {
	return (await nodeReadFile(configPaths({ env }).secretPath, "utf8")).trim();
}

function numberOf(value, name) {
	const number = typeof value === "object" && value !== null ? value.number : value;
	if (!Number.isInteger(number) || number < 1) throw new Error(`${name} must be a number or an object with a number`);
	return number;
}

/**
 * @param {object} deps
 * @param {{ call: Function }} deps.gateway
 * @param {object} deps.config parsed config; ownerLogin is needed, ownerEmail when mail is used
 * @param {object} deps.log
 * @param {{ send: Function, readThread: Function } | null} [deps.mail] the AgentMail adapter, or none
 * @param {string} [deps.webhookSecret] the secret the ask code is made from. Only the mail path needs
 *   it. When it is not given, it is read from the Sprite's secret file the first time it is used, so
 *   it never has to be in the config.
 * @param {() => Promise<string>} [deps.readSecret] how to read that file (for tests)
 * @param {{ append: Function }} [deps.journal] optional: where a lesson is also written at once
 */
export function createAskAndMerge({ gateway, config, log, mail = null, webhookSecret, readSecret = readSecretFile, journal, github, pulls }) {
	if (!config?.ownerLogin) throw new Error('ask: config needs "ownerLogin"');
	if (mail && !config.ownerEmail) throw new Error('ask: config needs "ownerEmail" when mail is used');

	github ??= createGithub({ gateway, repo: config.repo });
	pulls ??= createPulls({ gateway, repo: config.repo });
	const store = createAskStore({ github, config });
	const merger = createMerger({ github, pulls, config, log, journal });
	const owner = String(config.ownerLogin).toLowerCase();
	const asking = new Map(); // pull request -> promise, so two calls cannot both send

	let secret = null;
	async function signingSecret() {
		if (webhookSecret) return webhookSecret;
		secret ??= Promise.resolve()
			.then(readSecret)
			.then((value) => {
				if (typeof value !== "string" || value.trim() === "") throw new Error("the webhook secret file is empty");
				return value.trim();
			})
			.catch((error) => {
				secret = null; // try again next time
				throw new Error(`ask: the email code needs the webhook secret, which could not be read: ${error.message}`);
			});
		return secret;
	}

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
		const channel = mail ? "mail" : "comment";
		const text = renderAsk({
			channel,
			issue: issueNumber,
			pullRequest: prNumber,
			url,
			title: pr?.title,
			stats,
			run,
			entries,
			reader: reader ?? entries.findLast((entry) => entry.step === "review"),
			code: mail ? askCode(await signingSecret(), issueNumber, prNumber, headSha) : undefined,
		});

		// The ask goes out before its record, so a crash between the two never leaves the owner
		// unasked. It must not go out twice either, so a retry first finds the delivery that already
		// happened: the mail by its idempotency key, the comment by its hidden line.
		const record = { pr: prNumber, issue: issueNumber, sha: headSha, channel };
		let note;
		if (mail) {
			const sent = await mail.send({
				subject: text.subject,
				text: text.body,
				idempotencyKey: idempotencyKey(config.repo, prNumber, headSha, reask),
			});
			record.thread = sent.threadId;
			note = `Asked the owner by email whether to merge pull request #${prNumber}. Waiting for the answer.`;
		} else {
			const posted = findAskComment(await github.listComments(prNumber), config.agentLogin, prNumber, headSha, reask);
			if (!posted) {
				await withRetry(
					() => github.createComment(prNumber, `@${config.ownerLogin}\n\n${text.subject}\n\n${text.body}\n\n${askLine(prNumber, headSha)}`),
					{ log, what: `ask on pull request ${prNumber}` },
				);
			}
			note = `Asked the owner on pull request #${prNumber} whether to merge it. Waiting for the answer.`;
		}
		await withRetry(() => github.createComment(issueNumber, `${note}\n\n${marker("asked", record)}`), {
			log,
			what: `record the ask for issue ${issueNumber}`,
		});
		log?.info("asked the owner", { issue: issueNumber, pullRequest: prNumber, channel });
		return { asked: true, channel };
	}

	return {
		/** Asks once for this pull request and head. Hook for the runner. */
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
			// comments are told apart by their marker.
			if (String(event.comment?.user?.login ?? "").toLowerCase() !== owner) return { result: "ignored", reason: "not the owner" };
			const command = parseCommentCommand(event.comment?.body);
			if (!command) return { result: "ignored", reason: "not a command" };
			const found = await store.find(event.issue.number);
			if (!found) return { result: "ignored", reason: "no open ask for this pull request" };
			log?.info("the owner answered on the pull request", { pullRequest: found.ask.pr, action: command.action });
			return merger.answer({ ...found, action: command.action, via: "comment", reason: command.reason });
		},

		/** Reads the mail thread of every open ask. Call it on each wake and while waiting. */
		async pollMail() {
			if (!mail) return { checked: 0, answers: [] };
			const asks = (await store.pending()).filter(({ ask }) => ask.channel === "mail" && typeof ask.thread === "string");
			const answers = [];
			for (const found of asks) {
				const code = askCode(await signingSecret(), found.issue, found.ask.pr, found.ask.sha);
				const messages = await mail.readThread(found.ask.thread);
				// A reply Night Shift has answered is not looked at again, and neither is anything before
				// it: a newer reply is the owner's later word.
				const answered = handledIds(await github.listComments(found.ask.pr), config.agentLogin);
				const from = messages.findLastIndex((message) => message.id && answered.has(message.id)) + 1;
				// Newest first. Only a message AgentMail authenticated, from exactly the owner's mailbox.
				for (const message of messages.slice(from).reverse()) {
					if (!message.id || !message.authenticated || !isOwnerAddress(message.from, config.ownerEmail)) continue;
					const reply = parseMailReply(message.text);
					if (!reply) continue;
					if (reply.action === "merge" && !sameCode(reply.code, code)) continue;
					log?.info("the owner answered by email", { pullRequest: found.ask.pr, action: reply.action });
					const answer = await merger.answer({ ...found, action: reply.action, via: "mail", reason: reply.reason, messageId: message.id });
					answers.push(answer);
					break;
				}
			}
			return { checked: asks.length, answers };
		},
	};
}
