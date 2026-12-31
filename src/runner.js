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
//
// A restore can be interrupted, and the ledger has already moved on by then. So a rollback marker is
// written to the disk before the failure is posted. The restore brings back a disk from before the
// marker, which is how the marker disappears. A run that finds one restores first and works after.

import { chmod, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { commitAndOpenPullRequest as defaultCommit } from "./commit.js";
import { createGithub, withRetry } from "./github.js";
import { isFinal, postStep, readLedger } from "./ledger.js";
import { redactDeep, redactKeyShapes } from "./log.js";
import { inert } from "./markdown.js";
import { formatDuration, renderPullRequestBody } from "./pr-body.js";
import { assertFamilies } from "./reader.js";
import { chooseTestCommand, NoTestCommandError, OUTPUT_TAIL_BYTES, runTests as defaultRunTests } from "./tests-runner.js";
import { createWorkspace as defaultCreateWorkspace, openWorkspace as defaultOpenWorkspace } from "./workspace.js";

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

// The machine-written omission note is never cut: it is already redacted, and clipping it would hide exactly what the
// reader did not see. Any model text after it uses the room that remains.
function clipNotChecked(text, limit) {
	const value = String(text);
	if (!value.startsWith("not shown:")) return headBytes(value, limit);
	const newline = value.indexOf("\n");
	const omission = newline === -1 ? value : value.slice(0, newline);
	const rest = newline === -1 ? "" : value.slice(newline + 1);
	const room = limit - Buffer.byteLength(omission, "utf8") - 1;
	if (room <= 0 || rest === "") return omission;
	return `${omission}\n${headBytes(rest, room)}`;
}

function reviewNotes(found, safe) {
	const notChecked = clipNotChecked(safe(found?.notChecked ?? ""), 600);
	if (!found?.omission) return { notChecked };
	const omission = redactDeep(found.omission, safe);
	return { notChecked, omission: { ...omission, modelNote: headBytes(omission.modelNote ?? "", 600) } };
}

const oneLine = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

// A code fence that the text inside cannot close.
function fenced(text) {
	const longest = Math.max(0, ...[...String(text).matchAll(/`+/g)].map((m) => m[0].length));
	const fence = "`".repeat(Math.max(3, longest + 1));
	return `${fence}text\n${text}\n${fence}`;
}

/** How many blocking findings the reader listed. The ledger keeps up to MAX_FINDINGS of them, but counts all. */
export function blockingCount(review) {
	if (Number.isInteger(review?.blocking)) return review.blocking;
	return (review?.findings ?? []).filter((f) => f.severity === "blocking").length;
}

/** The commits this run has put on the pull request's branch, as the ledger recorded them. */
function ownedFromLedger(entries) {
	return entries.flatMap((e) => {
		if (e.step === "pull-request") return Array.isArray(e.commits) ? e.commits.filter((c) => typeof c === "string") : [];
		if (e.step === "publishing" && typeof e.commit === "string") return [e.commit];
		return [];
	});
}

/**
 * Why a run gave up, told from the attempts the ledger holds. Pure.
 * An entry names its own kind ("no-change", "red-tests", "launch"), written before the lesson was cut.
 * An older entry has none, and its kind is read from the start of its lesson.
 */
export function giveUpReason(entries, failedAttempts) {
	const kindOf = (e) => {
		if (typeof e.kind === "string") return e.kind;
		const lesson = String(e.lesson ?? "");
		if (/^Attempt \d+: the coding agent changed no file\b/.test(lesson)) return "no-change";
		if (/^Attempt \d+: `[^`]*` could not run\./.test(lesson)) return "launch";
		if (/^Attempt \d+: `.*` (failed with exit code|timed out)\b/.test(lesson)) return "red-tests";
		return "other";
	};
	const kinds = entries.filter((e) => e.step === "attempt-failed" && e.phase !== "fix").map(kindOf);
	const n = failedAttempts;
	const attempts = `${n} attempt${n === 1 ? "" : "s"}`;
	if (kinds.length > 0 && kinds.every((k) => k === "no-change")) return `the coding agent changed no file in ${attempts}.`;
	if (kinds.length > 0 && kinds.every((k) => k === "red-tests")) return `${attempts} ended with red tests.`;
	return `${attempts} failed.`;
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
			current = { attempt: entry.attempt, checkpoint: entry.id, green: null, review: null, fixStarted: false, fixFailed: false, fixInterrupted: false, fixed: false };
		} else if (entry.step === "attempt-failed") {
			// A failed fix round does not use up an attempt: the green work is kept.
			if (entry.phase === "fix") {
				if (current) {
					current.fixFailed = true;
					if (entry.interrupted === true) current.fixInterrupted = true;
				}
			} else {
				failedAttempts++;
				current = null;
			}
		} else if (entry.step === "green") {
			if (current) current.green = entry;
		} else if (entry.step === "review") {
			if (current) {
				if (entry.round === 2) {
					current.fixed = true;
					current.final = entry;
				}
				else current.review = entry;
			}
		} else if (entry.step === "fix-started") {
			if (current) current.fixStarted = true;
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
			timer = setInterval(() => void beat(), everyMs);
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
async function saveSnapshot(dir, { files, summary, baseSha, workspaceBase, command, durationMs }) {
	await rm(dir, { recursive: true, force: true });
	await mkdir(path.join(dir, "blobs"), { recursive: true });
	const listed = [];
	for (const [index, file] of files.entries()) {
		if (file.content !== null && file.content !== undefined) await writeFile(path.join(dir, "blobs", String(index)), file.content);
		listed.push({ path: file.path, status: file.status, mode: file.mode, blob: file.content == null ? null : index });
	}
	const manifest = path.join(dir, "manifest.json");
	await writeFile(`${manifest}.tmp`, JSON.stringify({ baseSha, workspaceBase, summary, command, durationMs, files: listed }), "utf8");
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

// What goes into the ledger about a finding: enough to write the pull request body and the fix prompt
// later. Every text is redacted before it is cut, so a cut cannot leave half a key behind. Blocking
// findings are kept first, so the cap never drops one, and the reader's order is kept.
function compactFindings(findings, safe) {
	const clean = findings.map((f, index) => ({
		index,
		blocking: f.severity === "blocking",
		finding: {
			rank: f.rank,
			severity: f.severity,
			file: headBytes(safe(f.file), 200),
			line: f.line,
			claim: headBytes(safe(f.claim), FIELD_BYTES),
			evidence: headBytes(safe(f.evidence), FIELD_BYTES),
			fix: headBytes(safe(f.fix), FIELD_BYTES),
		},
	}));
	return [...clean]
		.sort((a, b) => Number(b.blocking) - Number(a.blocking) || a.index - b.index)
		.slice(0, MAX_FINDINGS)
		.sort((a, b) => a.index - b.index)
		.map((item) => item.finding);
}

// The paths whose bytes, mode or status differ between two lists of changed files.
function changedPaths(before, after) {
	const same = (a, b) => (a == null || b == null ? a == b : Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0);
	const known = new Map(before.map((f) => [f.path, f]));
	const out = new Set();
	for (const file of after) {
		const old = known.get(file.path);
		if (!old || old.status !== file.status || old.mode !== file.mode || !same(old.content, file.content)) out.add(file.path);
		known.delete(file.path);
	}
	for (const missing of known.keys()) out.add(missing);
	return [...out].sort();
}

// The test runner says whether the child process was created. A child that was created and then died on a
// signal, or timed out, has still run the command.
const startedCommand = (result) => result.started === true;

// A log line is never worth a failed run: a log that throws is ignored, as in src/ledger.js.
function quietly(write) {
	try {
		write();
	} catch {
		// Nothing to do: logging is never retried.
	}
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
 * @param {{ afterPullRequest?: Function, onIssueComment?: Function }} [deps.hooks] see docs/design.md
 * @param {(text: string) => string} [deps.redact] cleans every text that reaches the ledger or a pull request, before
 *   it is cut to length: the webhook secret and key shapes (from `createRedactor` in src/log.js). Key shapes only by default.
 * @param {object} [deps.retry] `{ delays, sleep }` for GitHub calls
 * @param {number} [deps.heartbeatMs]
 * @param {string} [deps.heartbeatExpire]
 * @param {object} [deps.sandbox] from src/sandbox.js. With it, the coder and every test run go through the sandbox:
 *   the working copy is handed to the coder user before each run and taken back after it.
 * @param {string} [deps.workspaceRoot] where the working copies live, outside the service user's home. Without it,
 *   each lives in `dataDir`.
 * The rest are for tests: `runTests`, `createWorkspace`, `openWorkspace` and `commitAndOpenPullRequest`
 * default to the real ones.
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
	redact = redactKeyShapes,
	retry,
	heartbeatMs = 60_000,
	heartbeatExpire = "5m",
	sandbox = null,
	workspaceRoot,
	runTests = defaultRunTests,
	createWorkspace = defaultCreateWorkspace,
	openWorkspace = defaultOpenWorkspace,
	commitAndOpenPullRequest = defaultCommit,
}) {
	assertFamilies(config);
	for (const [name, value] of Object.entries({ gateway, spriteEnv, coder, reader, journal, log, dataDir })) {
		if (!value) throw new TypeError(`createRunner needs ${name}`);
	}
	// Anything that reaches a public issue passes here first.
	const safe = (text) => redact(String(text ?? ""));
	const resolvedHooks = { afterPullRequest: hooks.afterPullRequest ?? noop, onIssueComment: hooks.onIssueComment ?? noop };
	// On a real Sprite a restore answers at once and the whole environment restarts a moment later. Between the two
	// this process must take no new work and write nothing, so once a restore has returned this stays true.
	let restored = false;
	const github = createGithub({ gateway, repo: config.repo, log });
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
		return postStep({ github, log, login, number, step, data, text, retry });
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
	// The working copy. The saved changes and the rollback marker stay in `dataDir`, out of the coder's reach.
	const workDirOf = (number) => (workspaceRoot ? path.join(workspaceRoot, `issue-${number}`) : path.join(issueDir(number), "work"));

	// Removes an issue's files. A working copy the sandbox may still hold is taken back first, so it can be removed.
	async function removeIssue(number) {
		if (workspaceRoot) {
			if (sandbox) await sandbox.leave(workDirOf(number));
			await rm(workDirOf(number), { recursive: true, force: true });
		}
		await rm(issueDir(number), { recursive: true, force: true });
	}

	// Runs `fn` while the coder user holds the working copy. It is taken back even when `fn` fails, and before any
	// git command of the service reads it again.
	async function sandboxed(dir, fn) {
		if (!sandbox) return fn();
		await sandbox.enter(dir);
		try {
			return await fn();
		} finally {
			await sandbox.leave(dir);
		}
	}
	// The tests get no bridge and no variable of the service's.
	const testOptions = sandbox ? { spawn: sandbox.spawnFor({ bridge: false }), killTree: (child) => sandbox.killTree(child), env: {} } : {};

	// The rollback marker lives on the disk a checkpoint covers. It is written after the checkpoint it names
	// was taken, so restoring that checkpoint removes it. It is what a restore that never finished leaves.
	const rollbackFile = path.join(dataDir, "rollback.json");

	async function writeRollback(data) {
		await mkdir(dataDir, { recursive: true });
		await writeFile(`${rollbackFile}.tmp`, JSON.stringify(data), "utf8");
		await rename(`${rollbackFile}.tmp`, rollbackFile);
	}

	async function readRollback() {
		const text = await readIfExists(rollbackFile);
		if (text === null) return null;
		let data = null;
		try {
			data = JSON.parse(text.toString("utf8"));
		} catch {
			// Reported below.
		}
		if (typeof data?.checkpoint !== "string") throw new Error("the rollback marker cannot be read, so no run can tell which checkpoint to go back to");
		return data;
	}

	async function runInner({ issue, entries, plan, heartbeat }) {
		const number = issue.number;

		// The heartbeat ends before a restore: nothing may follow it.
		async function restoreLast(id) {
			await heartbeat.stop();
			quietly(() => log.info("restoring checkpoint", { issue: number, checkpoint: id }));
			await spriteEnv.restore(id);
			restored = true;
			return { status: "restored", checkpoint: id };
		}

		// Order matters: the marker first (it is on the disk the restore rolls back), then the ledger, then the
		// restore as the last call. A restore that fails leaves the marker, and the next run does it again.
		//
		// `interrupted` is a fix round that a restart cut short. It is not a failure and teaches nothing, so it
		// carries a reason instead of a lesson, and the journal never sees it.
		async function failAttempt({ attempt, checkpoint, phase, lesson, kind, output = "", testCommand, interrupted = false, reason = "" }) {
			const cleanLesson = interrupted ? "" : headBytes(oneLine(safe(lesson)), LESSON_BYTES);
			const cleanReason = headBytes(oneLine(safe(reason)), LESSON_BYTES);
			const cleanOutput = tailBytes(safe(output), OUTPUT_TAIL_BYTES);
			const what = phase === "fix" ? `The fix round of attempt ${attempt}` : `Attempt ${attempt} of ${limits.maxAttempts}`;
			// The comment's text gets word joiners (src/markdown.js); the marker data below keeps the lesson as it is.
			const text = interrupted
				? [
						`Fix round of attempt ${attempt} interrupted by a restart; findings left open. Night Shift is going back to checkpoint ${checkpoint}.`,
						...(cleanReason === "" ? [] : ["", `Reason: ${inert(cleanReason)}`]),
					].join("\n")
				: [
						`${what} failed. Night Shift is going back to checkpoint ${checkpoint}.`,
						"",
						`Lesson: ${inert(cleanLesson)}`,
						...(cleanOutput === "" ? [] : ["", "Last output:", "", fenced(cleanOutput)]),
					].join("\n");
			await writeRollback({ issue: number, checkpoint });
			await post(
				number,
				"attempt-failed",
				{
					attempt,
					...(phase ? { phase } : {}),
					checkpoint,
					...(interrupted ? { interrupted: true, reason: cleanReason } : { lesson: cleanLesson }),
					...(kind ? { kind } : {}),
					output: cleanOutput,
					...(testCommand ? { testCommand } : {}),
				},
				text,
			);
			return restoreLast(checkpoint);
		}

		function testLesson(attempt, result) {
			const ended = result.signal ? `was killed by ${result.signal}` : result.started === false ? "could not run" : "ended without an exit code";
			const how = result.timedOut ? "timed out" : result.exitCode === null ? ended : `failed with exit code ${result.exitCode}`;
			const tail = oneLine(tailBytes(safe(result.output), 300));
			return `Attempt ${attempt}: \`${result.command}\` ${how}.${tail ? ` It ended with: ${tail}` : ""}`;
		}

		// Tests that pass but touch a file of the change would make the reviewed bytes differ from the published ones.
		function touchedLesson(attempt, paths) {
			const shown = paths.slice(0, 5).map((p) => `\`${p}\``).join(", ");
			return `Attempt ${attempt}: the tests passed but changed ${shown}${paths.length > 5 ? " and more" : ""} in the working copy. Tests must leave the files of the change as they are.`;
		}

		// The coder's own failure, or a change that did nothing, is a failed attempt like red tests.
		function coderLesson(attempt, result) {
			if (result.timedOut) return `Attempt ${attempt}: the coding agent ran out of time.`;
			const detail = oneLine(safe(result.detail ?? result.error ?? ""));
			return `Attempt ${attempt}: the coding agent stopped without finishing.${detail ? ` ${detail}` : ""}`;
		}

		async function closeWithGaveUp(why) {
			const lessons = (await readEntries(number)).filter((e) => typeof e.lesson === "string").map((e) => `- ${inert(e.lesson)}`);
			await post(
				number,
				"gave-up",
				{ reason: why },
				[`Night Shift gave up: ${inert(why)}`, ...(lessons.length > 0 ? ["", "What it learned:", "", ...lessons] : [])].join("\n"),
			);
			await removeIssue(number);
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
			// After a fix round the reader read the final version once more (round 2). When that read failed, the
			// findings shown are the first read's and say so.
			const final = current.fixed ? current.final : undefined;
			const finalRead = final !== undefined && final.readFailed !== true && Array.isArray(final.findings);
			const shown = finalRead ? { findings: final.findings, notChecked: final.notChecked ?? "", omission: final.omission } : review;
			const status = (finding) => {
				if (current.fixFailed) return "open";
				if (finalRead) return undefined;
				if (current.fixed && final !== undefined) return finding.severity === "blocking" ? "first version, fix attempted" : "first version";
				if (current.fixed && finding.severity === "blocking") return "fix attempted";
				return undefined;
			};
			const findings = shown.findings.map((f) => ({ ...f, ...(status(f) ? { status: status(f) } : {}) }));
			const title = oneLine(safe(issue.title)).slice(0, TITLE_CHARS) || `Issue ${number}`;
			// What the coder wrote (the summary and the file names) is private until it is redacted here.
			const prBody = renderPullRequestBody({
				issueNumber: number,
				summary: safe(snapshot.summary),
				files: snapshot.files.map((f) => ({ path: safe(f.path), status: f.status })),
				run: {
					command: safe(snapshot.command),
					passed: true,
					durationMs: snapshot.durationMs,
					attempts: current.attempt,
					checkpoints: [current.checkpoint, current.green.checkpoint],
				},
				reader: { findings, notChecked: shown.notChecked, omission: shown.omission },
				fixInterrupted: current.fixInterrupted === true,
				redact,
				...(final !== undefined ? { fixRound: { blocking: blockingCount(review), finalRead } } : {}),
			});
			// Every commit a run put on the branch, so the branch is recognised as ours. A commit is written to the
			// ledger before the branch points at it: if the pull request call fails after that, the next run can still
			// take the branch back and finish the pull request.
			const owned = new Set(ownedFromLedger(entries));
			await heartbeat.beat();
			let result;
			try {
				result = await commitAndOpenPullRequest({
					gateway,
					repo: config.repo,
					issueNumber: number,
					baseSha: snapshot.baseSha,
					files: snapshot.files,
					title,
					body: prBody,
					base,
					redact,
					ownedCommits: [...owned],
					onCommit: async (sha) => {
						if (owned.has(sha)) return;
						await post(number, "publishing", { attempt: current.attempt, commit: sha }, `Night Shift is about to publish commit ${sha} for attempt ${current.attempt}.`);
						owned.add(sha);
					},
				});
			} catch (error) {
				// The gateway refused a file that holds the webhook secret. Nothing was published, and the attempt is undone.
				if (error?.code !== "secret-in-content") throw error;
				return failAttempt({
					attempt: current.attempt,
					checkpoint: current.checkpoint,
					lesson: `Attempt ${current.attempt}: a file of the change held the webhook secret in its content or its name, so it was not published. Never read or copy ~/.night-shift.`,
				});
			}
			const commits = [...new Set([...owned, result.commitSha])];
			await post(
				number,
				"pull-request",
				{ attempt: current.attempt, number: result.pullNumber, url: result.pullUrl, branch: result.branch, headSha: result.commitSha, commits },
				`Night Shift opened pull request #${result.pullNumber}: ${result.pullUrl}`,
			);
			await removeIssue(number);
			// The heartbeat stays until the hook has returned: the caller of the run ends it.
			const pullRequest = { number: result.pullNumber, url: result.pullUrl, branch: result.branch };
			await resolvedHooks.afterPullRequest({ issue, pullRequest, headSha: result.commitSha });
			return { status: "pull-request", pullRequest, headSha: result.commitSha };
		}

		// Two log lines frame the run, because the coder is silent for as long as it works. They carry only the short
		// fields (no summary, no error, no model text): the ledger holds what the coder said. The start line and the
		// clock come right before `coder.run`, after the lessons are read and the sandbox is entered, and the clock
		// stops when `coder.run` settles: a run that fails before that writes neither line, and the scan of the changed
		// files is not part of the duration.
		// Returns `{ result, changed }`. `changed` is the one read of the changed files made afterwards, `{ files }` or
		// `{ error }`, or null when the coder never ran: the caller uses it instead of reading the working copy again.
		async function runCoder(workspace, command, task, { attempt, phase }) {
			await heartbeat.beat();
			const where = { issue: number, attempt, ...(phase ? { phase } : {}) };
			let started = false;
			let startedAt = 0;
			let endedAt = 0;
			let result;
			try {
				const lessons = await journal.lessons();
				result = await sandboxed(workspace.dir, async () => {
					started = true;
					quietly(() => log.info("coding agent started", { ...where, kind: config.coder.kind }));
					startedAt = Date.now();
					try {
						return await coder.run({ ...task, lessons, testCommand: command, workdir: workspace.dir });
					} finally {
						endedAt = Date.now();
					}
				});
			} catch (error) {
				result = { ok: false, error: `the coding agent could not run: ${error.message}` };
			}
			if (!started) return { result, changed: null };
			let changed;
			try {
				changed = { files: await workspace.changedFiles() };
			} catch (error) {
				changed = { error };
			}
			// The count is of changed paths and does not depend on reading blobs or on a supported mode, so a change the
			// full read refuses is still counted. A count that cannot be made is null, never 0.
			let count = changed.files ? changed.files.length : null;
			if (count === null) {
				try {
					count = await workspace.changedPathCount();
				} catch {
					// Left null: the line says the count could not be made.
				}
			}
			quietly(() => log.info("coding agent finished", { ...where, durationMs: endedAt - startedAt, files: Number.isInteger(count) ? count : null, ok: result?.ok === true }));
			return { result, changed };
		}

		// The changed files runCoder read, or the same read made now when it made none. A read that failed fails here,
		// with the same error, where the caller used to read the files itself.
		async function changedAfter(workspace, changed) {
			if (!changed) return workspace.changedFiles();
			if (changed.error) throw changed.error;
			return changed.files;
		}

		// Runs the tests, then looks again at the change: a test that rewrites a file of it is reported in `touched`.
		// `before` is the verified change. Whatever is saved and reviewed afterwards is that list, not a new read.
		async function testChange(workspace, command, before) {
			await heartbeat.beat();
			const result = await sandboxed(workspace.dir, () => runTests({ dir: workspace.dir, command, timeoutMs: testTimeoutMs, redact, ...testOptions }));
			await heartbeat.beat();
			const touched = result.exitCode === 0 ? changedPaths(before, await workspace.changedFiles()) : [];
			return { ...result, command, touched };
		}

		// The one fix round. Its start is its own ledger entry, so a run that stopped before the coder ran can be
		// told from one that stopped in the middle of it. It never records a test command: the green entry did.
		async function fixRound({ workspace, current, command, base: snap, firstSummary }) {
			const { attempt } = current;
			const greenId = current.green.checkpoint;
			const fixLesson = (text) => `Fix round of attempt ${attempt}: ${text}`;
			const blockers = current.review.findings.filter((f) => f.severity === "blocking");
			await post(number, "fix-started", { attempt }, `Night Shift is starting the fix round of attempt ${attempt}.`);
			const problems = blockers.map((f) => `- ${f.file}:${f.line} ${f.claim} Suggested fix: ${f.fix}`).join("\n");
			const fixIssue = {
				...issue,
				body: `${issue.body}\n\nA reader found these blocking problems in your change. Fix them:\n${problems}`,
			};
			const { result: fix, changed: fixChanged } = await runCoder(workspace, command, { issue: fixIssue }, { attempt, phase: "fix" });
			if (!fix.ok) {
				return failAttempt({ attempt, checkpoint: greenId, phase: "fix", lesson: fixLesson(coderLesson(attempt, fix)) });
			}
			const fixedFiles = await changedAfter(workspace, fixChanged);
			const retested = fixedFiles.length === 0 ? null : await testChange(workspace, command, fixedFiles);
			if (retested === null || retested.exitCode !== 0 || retested.touched.length > 0) {
				const lesson =
					retested === null
						? fixLesson("the coding agent left no change.")
						: retested.exitCode !== 0
							? fixLesson(testLesson(attempt, retested))
							: fixLesson(touchedLesson(attempt, retested.touched));
				return failAttempt({ attempt, checkpoint: greenId, phase: "fix", lesson, output: retested?.output ?? "" });
			}
			await saveSnapshot(snapshotDir(number, 2), {
				...snap,
				durationMs: retested.durationMs,
				files: fixedFiles,
				summary: fix.summary || firstSummary,
			});
			// The reader sees exactly the saved bytes that will be published, once. Whatever it finds, no further fix
			// round follows. A reader that fails does not stop the pull request: the body says so.
			const savedFix = await loadSnapshot(snapshotDir(number, 2));
			if (!savedFix) throw new Error("the saved fix could not be read back, so there is nothing to show the reader");
			let final;
			try {
				await heartbeat.beat();
				const found = await reader.review({ issue: { title: issue.title, body: issue.body }, diff: await workspace.diffOf(savedFix.files) });
				const listed = Array.isArray(found?.findings) ? found.findings : [];
				const blockingTotal = listed.filter((f) => f.severity === "blocking").length;
				const findings = compactFindings(listed, safe);
				final = {
					attempt,
					round: 2,
					outcome: "fixed",
					findings,
					...reviewNotes(found, safe),
					blocking: blockingTotal,
					...(listed.length > findings.length ? { omitted: listed.length - findings.length } : {}),
				};
			} catch (error) {
				log.warn("the second reader could not read the fixed change", { error });
				final = { attempt, round: 2, outcome: "fixed", readFailed: true };
			}
			await heartbeat.beat();
			await post(
				number,
				"review",
				final,
				final.readFailed
					? "The fix round ran and the tests still pass. The second reader could not read the final version."
					: `The fix round ran and the tests still pass. The second reader read the final version: ${final.findings.length} problem${final.findings.length === 1 ? "" : "s"}, ${final.blocking} of them blocking. It does not approve anything.`,
			);
			return openPullRequest({ current: { ...current, fixed: true, final }, review: current.review });
		}

		// A working copy built again from the saved change: the commit it was made on, then the saved bytes, modes and
		// deletions. Used when the copy cannot be opened where it is looked for, such as after an upgrade that moved
		// working copies out of the data directory.
		async function rebuildWorkspace(snapshot) {
			const dir = workDirOf(number);
			if (sandbox) await sandbox.leave(dir);
			await rm(dir, { recursive: true, force: true });
			await heartbeat.beat();
			const rebuilt = await createWorkspace({ gateway, repo: config.repo, dir, branch: base, commit: snapshot.baseSha, redact });
			if (rebuilt.commitSha !== snapshot.baseSha) throw new Error(`the copy was built on ${rebuilt.commitSha}, not on ${snapshot.baseSha}`);
			for (const file of snapshot.files) {
				const parts = String(file.path).split("/");
				if (parts.some((part) => part === "" || part === "." || part === ".." || part === ".git")) throw new Error(`the saved path ${file.path} is not safe to write`);
				const target = path.join(rebuilt.dir, ...parts);
				await rm(target, { force: true });
				if (file.status === "deleted") continue;
				await mkdir(path.dirname(target), { recursive: true });
				// A link target is bytes, not text: the saved blob goes to the disk as a Buffer, so a target that is not
				// UTF-8 comes back unchanged and the check below compares the very same bytes.
				if (file.mode === "120000" && process.platform !== "win32") await symlink(file.content, target);
				else await writeFile(target, file.content);
				if (file.mode === "100755") await chmod(target, 0o755);
			}
			return rebuilt;
		}

		// The review is saved but the fix round never began. The working copy is opened again from the disk, and
		// the fix round runs only if it still holds exactly the saved change. A copy that cannot be opened is built
		// again from the saved change and checked the same way. Otherwise the green work goes ahead with its findings
		// marked open.
		async function resumeFix({ current }) {
			const snapshot = await loadSnapshot(snapshotDir(number, 1));
			let workspace = null;
			let why = "its working copy could not be opened again";
			if (snapshot?.workspaceBase) {
				let opened = null;
				try {
					opened = await openWorkspace({ dir: workDirOf(number), baseSha: snapshot.workspaceBase, commitSha: snapshot.baseSha, redact });
					if (changedPaths(snapshot.files, await opened.changedFiles()).length === 0) workspace = opened;
					else why = "its working copy no longer matched the saved change";
				} catch (error) {
					opened = null;
					log.warn("could not open the working copy again; building it again from the saved change", { issue: number, error });
				}
				if (opened === null) {
					try {
						const rebuilt = await rebuildWorkspace(snapshot);
						if (changedPaths(snapshot.files, await rebuilt.changedFiles()).length === 0) workspace = rebuilt;
						else why = "its working copy, built again, did not match the saved change";
					} catch (error) {
						why = "its working copy could not be opened or built again";
						log.warn("could not build the working copy again", { issue: number, error });
					}
				}
			}
			if (!workspace) {
				return failAttempt({
					attempt: current.attempt,
					checkpoint: current.green.checkpoint,
					phase: "fix",
					interrupted: true,
					reason: `the run stopped before the fix round began and ${why}, so the fix round was skipped`,
				});
			}
			return fixRound({
				workspace,
				current,
				command: snapshot.command,
				base: { baseSha: snapshot.baseSha, workspaceBase: workspace.baseSha, command: snapshot.command, durationMs: snapshot.durationMs },
				firstSummary: snapshot.summary ?? "",
			});
		}

		// ---- the routes ----

		if (plan.kind === "give-up") return closeWithGaveUp(giveUpReason(entries, plan.failedAttempts));

		if (plan.kind === "unfinished") {
			const { current } = plan;
			const review = current.review;
			if (review && (current.fixFailed || current.fixed || blockingCount(review) === 0)) return openPullRequest({ current, review });
			if (review && !current.fixStarted) return resumeFix({ current });
			if (review) {
				// The run stopped during the fix round. Its changes are not trusted: go back to the green work.
				return failAttempt({
					attempt: current.attempt,
					checkpoint: current.green.checkpoint,
					phase: "fix",
					interrupted: true,
					reason: "the run stopped during the fix round, so its changes were undone",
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

		await removeIssue(number);
		const workDir = workDirOf(number);
		await mkdir(issueDir(number), { recursive: true });
		await heartbeat.beat();
		const workspace = await createWorkspace({ gateway, repo: config.repo, dir: workDir, branch: base, redact });

		let chosen;
		try {
			chosen = await chooseTestCommand({ dir: workspace.dir, journal });
		} catch (error) {
			if (error instanceof NoTestCommandError) return closeWithGaveUp(safe(error.message));
			throw error;
		}
		// A command with a key-shaped value stays off the ledger: it is chosen again from the repository next time.
		const learned = chosen.source === "journal" || safe(chosen.command) !== chosen.command ? {} : { testCommand: chosen.command };

		const { result: first, changed: firstChanged } = await runCoder(workspace, chosen.command, { issue }, { attempt });
		// A coder that says outright it made no edit (the edit loop: `ok: false`, `files: []`, no error) changed no file.
		const noEdit = !first.ok && !first.timedOut && !first.error && Array.isArray(first.files) && first.files.length === 0;
		if (!first.ok && !noEdit) return failAttempt({ attempt, checkpoint: startId, lesson: coderLesson(attempt, first) });
		const files = noEdit ? [] : await changedAfter(workspace, firstChanged);
		if (files.length === 0) {
			// The coder's own words say why it changed nothing, and the next attempt can use them. They are untrusted
			// text: redacted before the cut, and they reach the next attempt only through the lessons digest.
			const said = headBytes(oneLine(safe(first.summary)), 300);
			const lesson = `Attempt ${attempt}: the coding agent changed no file.${said ? ` It said: ${said}` : ""}`;
			return failAttempt({ attempt, checkpoint: startId, lesson, kind: "no-change" });
		}

		const tested = await testChange(workspace, chosen.command, files);
		// The command is learned once, on this first run, and only when it really started.
		const record = startedCommand(tested) ? learned : {};
		if (tested.exitCode !== 0) {
			return failAttempt({ attempt, checkpoint: startId, lesson: testLesson(attempt, tested), kind: tested.started === false ? "launch" : "red-tests", output: tested.output, ...record });
		}
		if (tested.touched.length > 0) {
			return failAttempt({ attempt, checkpoint: startId, lesson: touchedLesson(attempt, tested.touched), output: tested.output, ...record });
		}

		// Green. `files` is now the verified change: it is saved first so the green checkpoint holds it, and the
		// reader and the pull request both come from it.
		const snap = { baseSha: workspace.commitSha, workspaceBase: workspace.baseSha, command: chosen.command, durationMs: tested.durationMs };
		await saveSnapshot(snapshotDir(number, 1), { ...snap, files, summary: first.summary ?? "" });
		const greenId = await spriteEnv.checkpoint(`night-shift issue ${number} attempt ${attempt} green`);
		const greenEntry = { attempt, checkpoint: greenId, durationMs: tested.durationMs, ...record };
		const postedGreen = await post(number, "green", greenEntry, `The tests passed${Number.isFinite(tested.durationMs) ? ` in ${formatDuration(tested.durationMs)}` : ""}. Night Shift took checkpoint ${greenId}.`);
		// The command is remembered now, so the next issue uses it without waiting for a restart.
		if (record.testCommand && postedGreen?.id !== undefined) {
			await journal.replay([{ commentId: postedGreen.id, step: "green", attempt, testCommand: record.testCommand }]);
		}

		await heartbeat.beat();
		// The reader's diff is built from the bytes that were verified and saved, read back from the disk. The working
		// copy is not looked at again: a write to it after the check cannot reach the reader or the pull request.
		const saved = await loadSnapshot(snapshotDir(number, 1));
		if (!saved) throw new Error("the saved change could not be read back, so there is nothing to show the reader");
		const found = await reader.review({ issue: { title: issue.title, body: issue.body }, diff: await workspace.diffOf(saved.files) });
		await heartbeat.beat();
		// Blockers are counted on the whole answer, before the list is cut down for the ledger.
		const listed = Array.isArray(found?.findings) ? found.findings : [];
		const blockingTotal = listed.filter((f) => f.severity === "blocking").length;
		const findings = compactFindings(listed, safe);
		const notes = reviewNotes(found, safe);
		await post(
			number,
			"review",
			{ attempt, round: 1, findings, ...notes, blocking: blockingTotal, ...(listed.length > findings.length ? { omitted: listed.length - findings.length } : {}) },
			`The second reader listed ${listed.length} problem${listed.length === 1 ? "" : "s"}, ${blockingTotal} of them blocking. It does not approve anything.`,
		);
		const current = {
			attempt,
			checkpoint: startId,
			green: { ...greenEntry, step: "green" },
			review: { findings, ...notes, blocking: blockingTotal },
			fixStarted: false,
			fixFailed: false,
			fixed: false,
		};
		if (blockingTotal === 0) return openPullRequest({ current, review: current.review });

		// Exactly one fix round.
		return fixRound({ workspace, current, command: chosen.command, base: snap, firstSummary: first.summary ?? "" });
	}

	// Start-up recovery, if any is running. A job waits for it: the journal it reads must be complete.
	let recovering = Promise.resolve();

	/**
	 * Works one issue. The queue calls it after the issue is claimed. A run that restores a
	 * checkpoint returns (or, in tests, throws) and does nothing more.
	 * @param {{ number: number }} input
	 */
	async function run({ number }) {
		// A restore has returned: the restart is coming, so no new work starts.
		if (restored) return { status: "halted" };
		await recovering;
		if (restored) return { status: "halted" };
		// A restore that did not finish comes first: new work on a disk that still holds the old attempt would
		// be checkpointed with it.
		const pending = await restorePending();
		if (pending) return { status: "restored", checkpoint: pending.checkpoint };

		const entries = await readEntries(number);
		await syncJournal(entries);
		const plan = planFromLedger(entries, limits);
		if (plan.kind === "final") return { status: "final" };
		// The hook has been told already.
		if (plan.kind === "pull-request" && plan.asked) return { status: "pull-request" };

		const issue = await getIssue(number);
		// The Sprite stays awake for the whole run, the hook included.
		const heartbeat = createHeartbeat({
			spriteEnv,
			name: `night-shift-issue-${number}`,
			expire: heartbeatExpire,
			everyMs: heartbeatMs,
			log,
		});
		await heartbeat.start();
		try {
			if (plan.kind === "pull-request") {
				// The run ended before its hook did. A hook must tolerate this: it is told once more.
				const { pullRequest: pr } = plan;
				await resolvedHooks.afterPullRequest({
					issue,
					pullRequest: { number: pr.number, url: pr.url, branch: pr.branch },
					headSha: pr.headSha,
				});
				return { status: "pull-request" };
			}
			return await runInner({ issue, entries, plan, heartbeat });
		} finally {
			await heartbeat.stop();
		}
	}

	async function restorePending(pending) {
		if (pending === undefined) pending = await readRollback();
		if (!pending) return null;
		log.warn("an earlier restore did not finish, so it is done again first", { issue: pending.issue, checkpoint: pending.checkpoint });
		quietly(() => log.info("restoring checkpoint", { issue: pending.issue, checkpoint: pending.checkpoint }));
		await spriteEnv.restore(pending.checkpoint);
		restored = true;
		return pending;
	}

	async function recoverNow() {
		// A rollback marker predates every journal entry and does not depend on GitHub: restore it before the
		// issue list or the journal is touched. When restore returns, recovery stops for the restart.
		const pending = await readRollback();
		if (await restorePending(pending)) return;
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

	/**
	 * Start-up: rebuilds the journal from the ledger of every open labelled issue. Safe to repeat.
	 * A restore rolls the journal back, and an issue that already ended is not queued again.
	 * `run` waits for any recovery that has started, so call this before the first job can run.
	 */
	function recover() {
		const job = recoverNow();
		recovering = Promise.allSettled([recovering, job]);
		return job;
	}

	return {
		run,
		recover,
		hooks: resolvedHooks,
		/** True once a restore has returned: this process takes no new work and writes nothing until it is replaced. */
		halted: () => restored,
		onIssueComment: async (event) => {
			if (restored) return;
			return resolvedHooks.onIssueComment(event);
		},
	};
}
