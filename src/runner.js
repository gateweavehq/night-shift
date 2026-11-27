// The runner: one claimed issue, from checkpoint to pull request.
//
// Every state change is posted to the issue first (see src/ledger.js). A restore rolls the Sprite's
// disk back and, on a real Sprite, ends this process, so the runner never keeps state in memory
// across a restore: a new run reads the ledger and carries on from there.
//
// Order of work for one attempt: checkpoint (id recorded in the ledger), working copy, coder,
// tests. Red tests post `attempt-failed` and then restore, and that restore is the last call the
// process makes. Green tests take a second checkpoint, the reader looks at the diff, and a blocking
// finding starts exactly one fix round.

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { commitAndOpenPullRequest as defaultCommit } from "./commit.js";
import { createGithub, withRetry } from "./github.js";
import { isFinal, marker, readLedger } from "./ledger.js";
import { redactKeyShapes } from "./log.js";
import { renderPullRequestBody } from "./pr-body.js";
import { assertFamilies } from "./reader.js";
import { chooseTestCommand, NoTestCommandError, OUTPUT_TAIL_BYTES, runTests as defaultRunTests } from "./tests-runner.js";
import { createWorkspace as defaultCreateWorkspace } from "./workspace.js";

const LESSON_BYTES = 600;
const MAX_FINDINGS = 20;
const FIELD_BYTES = 400;
const TITLE_CHARS = 200;

const noop = async () => {};

function byteLength(text) {
	return Buffer.byteLength(text, "utf8");
}

// Keeps the end of a text, which is where a test run says what went wrong.
function tailBytes(text, limit) {
	const bytes = Buffer.from(String(text), "utf8");
	if (bytes.length <= limit) return String(text);
	return bytes.subarray(bytes.length - limit).toString("utf8").replace(/^�+/, "");
}

function headBytes(text, limit) {
	const bytes = Buffer.from(String(text), "utf8");
	if (bytes.length <= limit) return String(text);
	return `${bytes.subarray(0, Math.max(0, limit - 3)).toString("utf8").replace(/�+$/, "")}...`;
}

const oneLine = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

// Anything that reaches a public issue passes here first.
const safe = (text) => redactKeyShapes(String(text ?? ""));

// A code fence that the text inside cannot close.
function fenced(text) {
	const longest = Math.max(0, ...[...String(text).matchAll(/`+/g)].map((m) => m[0].length));
	const fence = "`".repeat(Math.max(3, longest + 1));
	return `${fence}text\n${text}\n${fence}`;
}

/** What a run needs from the ledger to decide where to go on. Pure. */
export function planFromLedger(entries, { maxAttempts }) {
	if (isFinal(entries)) return { kind: "final" };
	let current = null;
	let failedAttempts = 0;
	let pullRequest = null;
	let asked = false;
	for (const entry of entries) {
		if (entry.step === "checkpoint") {
			current = { attempt: entry.attempt, checkpoint: entry.id, green: null, review: null, fixFailed: false, fixed: false };
		} else if (entry.step === "attempt-failed") {
			// A failed fix round does not use up an attempt: the green work is kept.
			if (entry.phase === "fix") {
				if (current) current.fixFailed = true;
			} else {
				failedAttempts++;
				current = null;
			}
		} else if (entry.step === "green") {
			if (current) current.green = entry;
		} else if (entry.step === "review") {
			if (current) {
				if (entry.round === 2) current.fixed = true;
				else current.review = entry;
			}
		} else if (entry.step === "pull-request") {
			pullRequest = entry;
		} else if (entry.step === "asked") {
			asked = true;
		}
	}
	if (pullRequest) return { kind: "pull-request", pullRequest, asked };
	if (failedAttempts >= maxAttempts) return { kind: "give-up", failedAttempts };
	if (current) return { kind: "unfinished", current, failedAttempts };
	return { kind: "fresh", attempt: failedAttempts + 1, failedAttempts };
}

// The Sprite is kept awake by a task: started with the work, refreshed while it runs, ended with it.
function createHeartbeat({ spriteEnv, name, expire, everyMs, log }) {
	let timer = null;
	let started = false;
	let stopped = false;
	let inflight = Promise.resolve();

	function beat() {
		if (!started || stopped) return inflight;
		inflight = inflight
			.then(() => spriteEnv.task.refresh(name))
			.catch((error) => log.warn("heartbeat refresh failed", { error }));
		return inflight;
	}

	return {
		beat,
		async start() {
			try {
				await spriteEnv.task.start(name, expire);
				started = true;
			} catch (error) {
				log.warn("heartbeat could not start", { error });
				return;
			}
			timer = setInterval(beat, everyMs);
			timer.unref?.();
		},
		// Safe to call twice. It is called before a restore, so nothing is left to do after one.
		async stop() {
			if (stopped) return;
			stopped = true;
			clearInterval(timer);
			await inflight;
			if (!started) return;
			try {
				await spriteEnv.task.end(name);
			} catch (error) {
				log.warn("heartbeat could not end", { error });
			}
		},
	};
}

async function readIfExists(file) {
	try {
		return await readFile(file);
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw error;
	}
}

// The change that goes into the pull request is saved to disk before the green checkpoint is taken,
// so a restore of that checkpoint brings it back and a new process can open the pull request.
async function saveSnapshot(dir, { files, summary, baseSha, command, durationMs }) {
	await rm(dir, { recursive: true, force: true });
	await mkdir(path.join(dir, "blobs"), { recursive: true });
	const listed = [];
	for (const [index, file] of files.entries()) {
		if (file.content !== null && file.content !== undefined) await writeFile(path.join(dir, "blobs", String(index)), file.content);
		listed.push({ path: file.path, status: file.status, mode: file.mode, blob: file.content == null ? null : index });
	}
	const manifest = path.join(dir, "manifest.json");
	await writeFile(`${manifest}.tmp`, JSON.stringify({ baseSha, summary, command, durationMs, files: listed }), "utf8");
	await rename(`${manifest}.tmp`, manifest);
}

async function loadSnapshot(dir) {
	const text = await readIfExists(path.join(dir, "manifest.json"));
	if (text === null) return null;
	const manifest = JSON.parse(text.toString("utf8"));
	const files = [];
	for (const file of manifest.files) {
		let content = null;
		if (file.blob !== null) {
			content = await readIfExists(path.join(dir, "blobs", String(file.blob)));
			if (content === null) return null;
		}
		files.push({ path: file.path, status: file.status, mode: file.mode, content });
	}
	return { ...manifest, files };
}

// What goes into the ledger about a finding: enough to write the pull request body later.
function compactFindings(findings) {
	return findings.slice(0, MAX_FINDINGS).map((f) => ({
		rank: f.rank,
		severity: f.severity,
		file: headBytes(f.file, 200),
		line: f.line,
		claim: headBytes(f.claim, FIELD_BYTES),
		evidence: headBytes(f.evidence, FIELD_BYTES),
		fix: headBytes(f.fix, FIELD_BYTES),
	}));
}

/**
 * @param {object} deps
 * @param {object} deps.config the parsed config (repo, agentLogin, coder.family, reader.family, limits)
 * @param {{ call: Function }} deps.gateway
 * @param {object} deps.spriteEnv from src/sprite.js
 * @param {{ run: Function }} deps.coder from src/coder/index.js
 * @param {{ review: Function }} deps.reader from src/reader.js
 * @param {object} deps.journal from src/journal.js
 * @param {{ info: Function, warn: Function, error: Function }} deps.log
 * @param {string} deps.dataDir where the working copies and saved changes live; it must be on the
 *   disk a checkpoint covers
 * @param {{ afterPullRequest?: Function, onIssueComment?: Function }} [deps.hooks] see AGENTS.md
 * @param {object} [deps.retry] `{ delays, sleep }` for GitHub calls
 * @param {number} [deps.heartbeatMs]
 * @param {string} [deps.heartbeatExpire]
 * The rest are for tests: `runTests`, `createWorkspace` and `commitAndOpenPullRequest` default to
 * the real ones.
 */
export function createRunner({
	config,
	gateway,
	spriteEnv,
	coder,
	reader,
	journal,
	log,
	dataDir,
	hooks = {},
	retry,
	heartbeatMs = 60_000,
	heartbeatExpire = "5m",
	runTests = defaultRunTests,
	createWorkspace = defaultCreateWorkspace,
	commitAndOpenPullRequest = defaultCommit,
}) {
	assertFamilies(config);
	for (const [name, value] of Object.entries({ gateway, spriteEnv, coder, reader, journal, log, dataDir })) {
		if (!value) throw new TypeError(`createRunner needs ${name}`);
	}
	const resolvedHooks = { afterPullRequest: hooks.afterPullRequest ?? noop, onIssueComment: hooks.onIssueComment ?? noop };
	const github = createGithub({ gateway, repo: config.repo });
	const limits = { maxAttempts: 2, coderMinutes: 15, testMinutes: 10, ...config.limits };
	const base = config.baseBranch ?? "main";
	const login = config.agentLogin;
	const testTimeoutMs = limits.testMinutes * 60_000;

	const read = (what, fn) => withRetry(fn, { what, log, ...retry });

	async function getIssue(number) {
		const data = await read(`read issue ${number}`, async () => {
			const res = await gateway.call("github", "GET", `/repos/${config.repo}/issues/${number}`);
			if (res.status !== 200) {
				const error = new Error(`GitHub GET issue ${number} failed with status ${res.status}`);
				error.status = res.status;
				throw error;
			}
			return res.data;
		});
		return { number, title: String(data?.title ?? ""), body: String(data?.body ?? "") };
	}

	const readEntries = async (number) =>
		readLedger(await read(`read comments of issue ${number}`, () => github.listComments(number)), { login });

	// A failed post may still have gone through, so a retry looks for the same comment first.
	async function post(number, step, data, text) {
		const body = `${text}\n\n${marker(step, data)}`;
		return withRetry(
			async (attempt) => {
				if (attempt > 1) {
					const found = (await github.listComments(number)).find(
						(c) => String(c?.user?.login ?? "").toLowerCase() === login.toLowerCase() && c.body === body,
					);
					if (found) return found;
				}
				return github.createComment(number, body);
			},
			{ what: `post ${step}`, log, ...retry },
		);
	}

	// A restore rolls the journal back, so it is rebuilt from the ledger. The journal skips ids it has.
	async function syncJournal(entries) {
		const wanted = entries
			.filter((e) => typeof e.lesson === "string" || typeof e.testCommand === "string")
			.map((e) => ({
				commentId: e.commentId,
				step: e.step,
				attempt: e.attempt,
				...(typeof e.lesson === "string" ? { lesson: e.lesson } : {}),
				...(typeof e.testCommand === "string" ? { testCommand: e.testCommand } : {}),
			}));
		if (wanted.length > 0) await journal.replay(wanted);
	}

	const issueDir = (number) => path.join(dataDir, `issue-${number}`);
	const snapshotDir = (number, round) => path.join(issueDir(number), `change-${round}`);

	async function runInner({ issue, entries, plan, heartbeat }) {
		const number = issue.number;

		// The heartbeat ends before a restore: nothing may follow it.
		async function restoreLast(id) {
			await heartbeat.stop();
			await spriteEnv.restore(id);
			return { status: "restored", checkpoint: id };
		}

		async function failAttempt({ attempt, checkpoint, phase, lesson, output = "", testCommand }) {
			const cleanLesson = headBytes(oneLine(safe(lesson)), LESSON_BYTES);
			const cleanOutput = tailBytes(safe(output), OUTPUT_TAIL_BYTES);
			const what = phase === "fix" ? `The fix round of attempt ${attempt}` : `Attempt ${attempt} of ${limits.maxAttempts}`;
			const text = [
				`${what} failed. Night Shift is going back to checkpoint ${checkpoint}.`,
				"",
				`Lesson: ${cleanLesson}`,
				...(cleanOutput === "" ? [] : ["", "Last output:", "", fenced(cleanOutput)]),
			].join("\n");
			await post(
				number,
				"attempt-failed",
				{
					attempt,
					...(phase ? { phase } : {}),
					checkpoint,
					lesson: cleanLesson,
					output: cleanOutput,
					...(testCommand ? { testCommand } : {}),
				},
				text,
			);
			return restoreLast(checkpoint);
		}

		function testLesson(attempt, result) {
			const how = result.timedOut ? "timed out" : result.exitCode === null ? "could not run" : `failed with exit code ${result.exitCode}`;
			const tail = oneLine(tailBytes(safe(result.output), 300));
			return `Attempt ${attempt}: \`${result.command}\` ${how}.${tail ? ` It ended with: ${tail}` : ""}`;
		}

		// The coder's own failure, or a change that did nothing, is a failed attempt like red tests.
		function coderLesson(attempt, result) {
			if (result.timedOut) return `Attempt ${attempt}: the coding agent ran out of time.`;
			const detail = oneLine(safe(result.detail ?? result.error ?? ""));
			return `Attempt ${attempt}: the coding agent stopped without finishing.${detail ? ` ${detail}` : ""}`;
		}

		async function closeWithGaveUp(why) {
			const lessons = (await readEntries(number)).filter((e) => typeof e.lesson === "string").map((e) => `- ${e.lesson}`);
			await post(
				number,
				"gave-up",
				{ reason: why },
				[`Night Shift gave up: ${why}`, ...(lessons.length > 0 ? ["", "What it learned:", "", ...lessons] : [])].join("\n"),
			);
			await rm(issueDir(number), { recursive: true, force: true });
			return { status: "gave-up" };
		}

		// The pull request, from the change saved on disk. Used by every route that ends in one.
		async function openPullRequest({ current, review }) {
			const round = current.fixed ? 2 : 1;
			const snapshot = await loadSnapshot(snapshotDir(number, round));
			if (!snapshot) {
				return failAttempt({
					attempt: current.attempt,
					checkpoint: current.checkpoint,
					lesson: `Attempt ${current.attempt}: the saved change for the pull request was missing.`,
				});
			}
			const status = (finding) => {
				if (current.fixFailed) return "open";
				if (current.fixed && finding.severity === "blocking") return "fix attempted";
				return undefined;
			};
			const findings = review.findings.map((f) => ({ ...f, ...(status(f) ? { status: status(f) } : {}) }));
			const title = oneLine(issue.title).slice(0, TITLE_CHARS) || `Issue ${number}`;
			const prBody = renderPullRequestBody({
				issueNumber: number,
				summary: snapshot.summary,
				files: snapshot.files,
				run: {
					command: snapshot.command,
					passed: true,
					durationMs: snapshot.durationMs,
					attempts: current.attempt,
					checkpoints: [current.checkpoint, current.green.checkpoint],
				},
				reader: { findings, notChecked: review.notChecked },
			});
			// Every commit an earlier call returned, so the branch is recognised as ours.
			const ownedCommits = entries.flatMap((e) => (e.step === "pull-request" ? (e.commits ?? []) : []));
			await heartbeat.beat();
			const result = await commitAndOpenPullRequest({
				gateway,
				repo: config.repo,
				issueNumber: number,
				baseSha: snapshot.baseSha,
				files: snapshot.files,
				title,
				body: prBody,
				base,
				ownedCommits,
			});
			const commits = [...new Set([...ownedCommits, result.commitSha])];
			await post(
				number,
				"pull-request",
				{ attempt: current.attempt, number: result.pullNumber, url: result.pullUrl, branch: result.branch, headSha: result.commitSha, commits },
				`Night Shift opened pull request #${result.pullNumber}: ${result.pullUrl}`,
			);
			await rm(issueDir(number), { recursive: true, force: true });
			await heartbeat.stop();
			const pullRequest = { number: result.pullNumber, url: result.pullUrl, branch: result.branch };
			await resolvedHooks.afterPullRequest({ issue, pullRequest, headSha: result.commitSha });
			return { status: "pull-request", pullRequest, headSha: result.commitSha };
		}

		// ---- the routes ----

		if (plan.kind === "give-up") return closeWithGaveUp(`${plan.failedAttempts} attempts ended with red tests.`);

		if (plan.kind === "unfinished") {
			const { current } = plan;
			const review = current.review;
			const decided = current.fixFailed || current.fixed || (review && !review.findings.some((f) => f.severity === "blocking"));
			if (review && decided) return openPullRequest({ current, review });
			if (review) {
				// The run stopped during the fix round. Its changes are not trusted: go back to the green work.
				return failAttempt({
					attempt: current.attempt,
					checkpoint: current.green.checkpoint,
					phase: "fix",
					lesson: `Attempt ${current.attempt}: the run stopped during the fix round, so its changes were undone.`,
				});
			}
			return failAttempt({
				attempt: current.attempt,
				checkpoint: current.checkpoint,
				lesson: `Attempt ${current.attempt}: the run stopped before the tests and the review were done, so its changes were undone.`,
			});
		}

		// A fresh attempt.
		const attempt = plan.attempt;
		await heartbeat.beat();
		const startId = await spriteEnv.checkpoint(`night-shift issue ${number} attempt ${attempt}`);
		await post(number, "checkpoint", { attempt, id: startId }, `Night Shift took checkpoint ${startId} before attempt ${attempt}.`);

		await rm(issueDir(number), { recursive: true, force: true });
		const workDir = path.join(issueDir(number), "work");
		await mkdir(issueDir(number), { recursive: true });
		await heartbeat.beat();
		const workspace = await createWorkspace({ gateway, repo: config.repo, dir: workDir, branch: base });

		let chosen;
		try {
			chosen = await chooseTestCommand({ dir: workspace.dir, journal });
		} catch (error) {
			if (error instanceof NoTestCommandError) return closeWithGaveUp(safe(error.message));
			throw error;
		}
		const learned = chosen.source === "journal" ? {} : { testCommand: chosen.command };

		async function runCoder(task) {
			await heartbeat.beat();
			try {
				return await coder.run({ ...task, lessons: await journal.lessons(), testCommand: chosen.command, workdir: workspace.dir });
			} catch (error) {
				return { ok: false, error: `the coding agent could not run: ${error.message}` };
			}
		}

		async function testChange() {
			await heartbeat.beat();
			const result = await runTests({ dir: workspace.dir, command: chosen.command, timeoutMs: testTimeoutMs });
			await heartbeat.beat();
			return { ...result, command: chosen.command };
		}

		const first = await runCoder({ issue });
		if (!first.ok) return failAttempt({ attempt, checkpoint: startId, lesson: coderLesson(attempt, first) });
		const files = await workspace.changedFiles();
		if (files.length === 0) {
			return failAttempt({ attempt, checkpoint: startId, lesson: `Attempt ${attempt}: the coding agent changed no file.` });
		}

		const tested = await testChange();
		// The command is learned once: only a run that really started it counts.
		const record = tested.exitCode === null ? {} : learned;
		if (tested.exitCode !== 0) {
			return failAttempt({ attempt, checkpoint: startId, lesson: testLesson(attempt, tested), output: tested.output, ...record });
		}

		// Green. The change is saved first so the green checkpoint holds it.
		const common = { baseSha: workspace.commitSha, command: chosen.command, durationMs: tested.durationMs };
		await saveSnapshot(snapshotDir(number, 1), { ...common, files, summary: first.summary ?? "" });
		const greenId = await spriteEnv.checkpoint(`night-shift issue ${number} attempt ${attempt} green`);
		const greenEntry = { attempt, checkpoint: greenId, durationMs: tested.durationMs, ...record };
		const postedGreen = await post(number, "green", greenEntry, `The tests passed. Night Shift took checkpoint ${greenId}.`);
		// The command is remembered now, so the next issue uses it without waiting for a restart.
		if (record.testCommand && postedGreen?.id !== undefined) {
			await journal.replay([{ commentId: postedGreen.id, step: "green", attempt, testCommand: record.testCommand }]);
		}

		await heartbeat.beat();
		const found = await reader.review({ issue: { title: issue.title, body: issue.body }, diff: await workspace.diff() });
		await heartbeat.beat();
		const findings = compactFindings(found.findings);
		const notChecked = headBytes(found.notChecked ?? "", 600);
		const blocking = findings.filter((f) => f.severity === "blocking");
		await post(
			number,
			"review",
			{ attempt, round: 1, findings, notChecked, blocking: blocking.length },
			`The second reader listed ${findings.length} problem${findings.length === 1 ? "" : "s"}, ${blocking.length} of them blocking. It does not approve anything.`,
		);
		const current = {
			attempt,
			checkpoint: startId,
			green: { ...greenEntry, step: "green" },
			review: { findings, notChecked },
			fixFailed: false,
			fixed: false,
		};
		if (blocking.length === 0) return openPullRequest({ current, review: current.review });

		// Exactly one fix round.
		const problems = blocking.map((f) => `- ${f.file}:${f.line} ${f.claim} Suggested fix: ${f.fix}`).join("\n");
		const fixIssue = {
			...issue,
			body: `${issue.body}\n\nA reader found these blocking problems in your change. Fix them:\n${problems}`,
		};
		const fix = await runCoder({ issue: fixIssue });
		const fixLesson = (text) => `Fix round of attempt ${attempt}: ${text}`;
		if (!fix.ok) {
			return failAttempt({ attempt, checkpoint: greenId, phase: "fix", lesson: fixLesson(coderLesson(attempt, fix)), ...record });
		}
		const fixedFiles = await workspace.changedFiles();
		const retested = fixedFiles.length === 0 ? null : await testChange();
		if (retested === null || retested.exitCode !== 0) {
			const lesson = retested === null ? fixLesson("the coding agent left no change.") : fixLesson(testLesson(attempt, retested));
			return failAttempt({ attempt, checkpoint: greenId, phase: "fix", lesson, output: retested?.output ?? "", ...record });
		}
		await saveSnapshot(snapshotDir(number, 2), { ...common, durationMs: retested.durationMs, files: fixedFiles, summary: fix.summary || first.summary || "" });
		await post(
			number,
			"review",
			{ attempt, round: 2, outcome: "fixed" },
			"The fix round ran and the tests still pass. The reader did not look at the fixed change.",
		);
		return openPullRequest({ current: { ...current, fixed: true }, review: current.review });
	}

	/**
	 * Works one issue. The queue calls it after the issue is claimed. A run that restores a
	 * checkpoint returns (or, in tests, throws) and does nothing more.
	 * @param {{ number: number }} input
	 */
	async function run({ number }) {
		const entries = await readEntries(number);
		await syncJournal(entries);
		const plan = planFromLedger(entries, limits);
		if (plan.kind === "final") return { status: "final" };

		const issue = await getIssue(number);
		if (plan.kind === "pull-request") {
			// The run ended before its hook did. A hook must tolerate this: it is told once more.
			if (plan.asked) return { status: "pull-request" };
			const { pullRequest: pr } = plan;
			await resolvedHooks.afterPullRequest({
				issue,
				pullRequest: { number: pr.number, url: pr.url, branch: pr.branch },
				headSha: pr.headSha,
			});
			return { status: "pull-request" };
		}

		const heartbeat = createHeartbeat({
			spriteEnv,
			name: `night-shift-issue-${number}`,
			expire: heartbeatExpire,
			everyMs: heartbeatMs,
			log,
		});
		await heartbeat.start();
		try {
			return await runInner({ issue, entries, plan, heartbeat });
		} finally {
			await heartbeat.stop();
		}
	}

	/**
	 * Start-up: rebuilds the journal from the ledger of every open labelled issue. Safe to repeat.
	 * A restore rolls the journal back, and an issue that already ended is not queued again.
	 */
	async function recover() {
		const issues = await read("list open issues", () => github.listOpenLabeledIssues(config.label));
		let failed = 0;
		for (const issue of issues) {
			try {
				await syncJournal(await readEntries(issue.number));
			} catch (error) {
				failed++;
				log.error("could not rebuild the journal from an issue", { issue: issue.number, error });
			}
		}
		log.info("journal rebuilt from the ledger", { issues: issues.length, failed });
	}

	return {
		run,
		recover,
		hooks: resolvedHooks,
		onIssueComment: (event) => resolvedHooks.onIssueComment(event),
	};
}
