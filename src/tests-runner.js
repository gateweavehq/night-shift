// Picks the repository's test command and runs it with a timeout.
import { spawn as nodeSpawn } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { boundedRedacted, overlapFor } from "./log.js";

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
export const OUTPUT_TAIL_BYTES = 2048;

export class NoTestCommandError extends Error {
	constructor() {
		super("no test command found: set one in .night-shift.json, for example {\"test\": \"make check\"}");
		this.name = "NoTestCommandError";
	}
}

async function readIfExists(file) {
	try {
		return await readFile(file, "utf8");
	} catch (error) {
		if (error.code === "ENOENT" || error.code === "EISDIR") return null;
		throw error;
	}
}

async function exists(file) {
	return (await readIfExists(file)) !== null;
}

async function hasPythonTests(dir) {
	for (const name of ["tests", "test"]) {
		let entries;
		try {
			entries = await readdir(path.join(dir, name));
		} catch {
			continue;
		}
		if (entries.some((e) => /^test_.*\.py$|_test\.py$/.test(e))) return true;
	}
	return false;
}

async function detect(dir) {
	const pkgText = await readIfExists(path.join(dir, "package.json"));
	if (pkgText !== null) {
		let pkg = null;
		try {
			pkg = JSON.parse(pkgText);
		} catch {
			// A broken package.json is the coder's problem to find, not ours.
		}
		const script = pkg?.scripts?.test;
		// A declared script wins, even the failing stub `npm init` writes or a blank one: that result is
		// the repository's own answer, and quietly running another tool instead would hide it.
		if (typeof script === "string") return "npm test";
	}
	const pythonMarkers = ["pytest.ini", "conftest.py", "tox.ini", "setup.cfg", "setup.py", "pyproject.toml"];
	for (const marker of pythonMarkers) {
		if (await exists(path.join(dir, marker))) return "pytest";
	}
	if (await hasPythonTests(dir)) return "pytest";
	if (await exists(path.join(dir, "go.mod"))) return "go test ./...";
	if (await exists(path.join(dir, "Cargo.toml"))) return "cargo test";
	return null;
}

/**
 * The test command and where it came from: the journal, then `.night-shift.json`, then detection.
 *
 * @param {object} options
 * @param {string} options.dir the working copy
 * @param {{ testCommand: () => (string|null|Promise<string|null>) }} [options.journal]
 * @returns {Promise<{ command: string, source: "journal" | "config" | "detected" }>}
 */
export async function chooseTestCommand({ dir, journal }) {
	const remembered = journal ? await journal.testCommand() : null;
	if (typeof remembered === "string" && remembered.trim() !== "") return { command: remembered.trim(), source: "journal" };

	const configText = await readIfExists(path.join(dir, ".night-shift.json"));
	if (configText !== null) {
		let config;
		try {
			config = JSON.parse(configText);
		} catch (error) {
			throw new Error(`.night-shift.json is not valid JSON: ${error.message}`);
		}
		const configured = config?.test ?? config?.testCommand;
		if (typeof configured === "string" && configured.trim() !== "") return { command: configured.trim(), source: "config" };
	}

	const detected = await detect(dir);
	if (detected === null) throw new NoTestCommandError();
	return { command: detected, source: "detected" };
}

export const KILL_GRACE_MS = 2000;
const TASKKILL_TIMEOUT_MS = 10_000;

/**
 * Ends a process and everything it started, and says whether that worked: it resolves with
 * `{ confirmed: true }`, or `{ confirmed: false, detail }` when the tree may still be running.
 *
 * Windows has no process groups, so it asks taskkill and checks its exit code. The root pid is read
 * at launch (it is what taskkill walks the tree from), so this cannot find children of a root that
 * already exited: taskkill then reports "not found" and that is returned as unconfirmed.
 *
 * @param {{ pid?: number, kill: Function }} child
 * @param {{ platform?: string, spawn?: typeof nodeSpawn, taskkillTimeoutMs?: number }} [options]
 * @returns {Promise<{ confirmed: boolean, detail?: string }>}
 */
export function defaultKillTree(child, { platform = process.platform, spawn = nodeSpawn, taskkillTimeoutMs = TASKKILL_TIMEOUT_MS, redact = (text) => text } = {}) {
	const pid = child.pid;
	if (pid === undefined) return Promise.resolve({ confirmed: false, detail: "the process never started, so there is no process id to stop" });
	if (platform === "win32") {
		return new Promise((resolve) => {
			let done = false;
			let timer;
			let output = "";
			const settle = (result) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				// Whatever taskkill did, stop the shell itself too. Cleanup stays unconfirmed unless taskkill said so.
				if (!result.confirmed) {
					try {
						child.kill();
					} catch {
						// Already gone.
					}
				}
				resolve(result);
			};
			let killer;
			try {
				killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
			} catch (error) {
				settle({ confirmed: false, detail: `taskkill could not start: ${error.message}` });
				return;
			}
			// The head is kept, so the capture keeps `overlap` more characters than it shows. When it stopped early, the
			// last `overlap` characters of the redacted text are dropped, because a secret the stop went through leaves a
			// fragment there.
			const overlap = overlapFor(redact);
			const keepChars = 2000 + overlap;
			let cut = false;
			const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
			// One buffer in arrival order. It is filled to exactly `keepChars`, so the last `overlap` characters it holds
			// are the ones dropped when the capture was cut.
			const collect = (name) => (chunk) => {
				const text = decoders[name].write(chunk);
				const room = keepChars - output.length;
				if (text.length > room) cut = true;
				if (room > 0) output += text.slice(0, room);
			};
			killer.stdout?.on("data", collect("stdout"));
			killer.stderr?.on("data", collect("stderr"));
			killer.on("error", (error) => settle({ confirmed: false, detail: `taskkill could not start: ${error.message}` }));
			killer.on("close", (code) => {
				if (code === 0) {
					settle({ confirmed: true });
					return;
				}
				// Redact the raw text first and flatten it after: collapsing whitespace first could join or split a secret.
				const clean = boundedRedacted(output, { redact, overlap, side: "head", partial: cut });
				const text = clean.replace(/\s+/g, " ").trim();
				const shown = boundedRedacted(text, { limit: 200, redact, side: "head", partial: false });
				settle({ confirmed: false, detail: `taskkill exited with code ${code}${shown ? `: ${shown}` : ""}` });
			});
			timer = setTimeout(() => {
				try {
					killer.kill();
				} catch {
					// Nothing more to do.
				}
				settle({ confirmed: false, detail: `taskkill did not finish within ${taskkillTimeoutMs} ms` });
			}, taskkillTimeoutMs);
		});
	}
	try {
		// The child leads its own process group (see `detached` below), so a negative pid reaches all of it.
		process.kill(-pid, "SIGKILL");
		return Promise.resolve({ confirmed: true });
	} catch (error) {
		// No such group: it is already gone.
		if (error.code === "ESRCH") return Promise.resolve({ confirmed: true });
		try {
			child.kill("SIGKILL");
		} catch {
			// Already gone.
		}
		return Promise.resolve({ confirmed: false, detail: `could not signal the process group: ${error.message}` });
	}
}

/**
 * Runs the repository's tests. Resolves with the exit code, the duration and the last 2 KB of
 * output. After a timeout `exitCode` is null and `timedOut` is true, and `cleanup` says whether the
 * process tree was confirmed stopped: `{ confirmed: true }`, or `{ confirmed: false, detail }`, in
 * which case the output also says so. Without a timeout `cleanup` is null. `signal` is the signal the child closed with, or null. `started` is true once the
 * child process was created (its "spawn" event), whatever came after: a signal, a timeout or a bad exit.
 * A command that never started has `started: false`.
 *
 * @param {object} options
 * @param {string} options.dir
 * @param {object} [options.journal]
 * @param {number} [options.timeoutMs]
 * @param {string} [options.command] skips the choice when given
 * @param {typeof nodeSpawn} [options.spawn]
 * @param {(child: object) => (void | { confirmed: boolean, detail?: string } | Promise<void | { confirmed: boolean, detail?: string }>)} [options.killTree]
 *   stops the tree. A result of `{ confirmed: false }`, or a throw, is reported as a cleanup failure.
 * @param {number} [options.graceMs] how long to wait for the child to close after the kill
 * @param {() => number} [options.now] milliseconds
 * @param {(text: string) => string} [options.redact] cleans the output before it is cut to its last 2 KB
 * @param {NodeJS.ProcessEnv} [options.env]
 */
export async function runTests({
	dir,
	journal,
	timeoutMs = DEFAULT_TIMEOUT_MS,
	command,
	spawn = nodeSpawn,
	killTree = defaultKillTree,
	graceMs = KILL_GRACE_MS,
	now = Date.now,
	env = process.env,
	redact = (text) => text,
}) {
	const chosen = command ? { command, source: "given" } : await chooseTestCommand({ dir, journal });
	const startedAt = now();

	return await new Promise((resolve) => {
		// One tail, in the order the chunks arrive, so a secret printed in pieces stays in one piece. Each stream has its
		// own decoder, so a character split across two chunks stays whole.
		// The tail keeps `overlap` more characters than the 2 KB limit. Its first `overlap` characters are dropped
		// after redaction once the front was cut, because a secret the cut went through leaves a fragment there.
		const overlap = overlapFor(redact);
		const keepChars = OUTPUT_TAIL_BYTES + overlap;
		let tail = "";
		let trimmed = false;
		const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
		let timedOut = false;
		let settled = false;
		let closed = false;
		let cleanup = null;
		let started = false;
		let closeSignal = null;
		let timer;
		let onClosed = () => {};

		const finish = (exitCode, extra = "") => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (timedOut) {
				exitCode = null;
				extra = `timed out after ${timeoutMs} ms`;
				if (cleanup && !cleanup.confirmed) extra += `\ncould not confirm that the test processes ended: ${cleanup.detail}`;
			}
			// Everything is redacted before any cut: the captured tail first (without its cut edge), then the
			// whole text with the diagnostics appended, and only then the 2 KB limit.
			let output = redact(tail + decoders.stdout.end() + decoders.stderr.end());
			if (trimmed) output = output.slice(overlap);
			if (extra) output = `${output}${output.endsWith("\n") || output === "" ? "" : "\n"}${extra}`;
			output = redact(output);
			resolve({
				command: chosen.command,
				source: chosen.source,
				exitCode,
				timedOut,
				started,
				signal: closeSignal,
				cleanup,
				durationMs: Math.max(0, now() - startedAt),
				output: Buffer.from(output, "utf8").subarray(-OUTPUT_TAIL_BYTES).toString("utf8").replace(/^�+/, ""),
			});
		};

		const collect = (name) => (chunk) => {
			tail += decoders[name].write(chunk);
			if (tail.length > keepChars * 2) {
				tail = tail.slice(-keepChars);
				trimmed = true;
			}
		};

		let child;
		try {
			child = spawn(chosen.command, { cwd: dir, shell: true, env, detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
		} catch (error) {
			finish(null, `could not start the tests: ${error.message}`);
			return;
		}
		child.stdout?.on("data", collect("stdout"));
		child.stderr?.on("data", collect("stderr"));
		child.on("spawn", () => {
			started = true;
		});
		child.on("error", (error) => {
			if (!timedOut) finish(null, started ? `the running tests errored: ${error.message}` : `could not start the tests: ${error.message}`);
		});
		child.on("close", (code, signal) => {
			closed = true;
			closeSignal = signal ?? null;
			onClosed();
			// After a timeout the result waits for the kill to be confirmed.
			if (!timedOut) finish(code);
		});

		const expire = async () => {
			timedOut = true;
			let killed;
			try {
				killed = (await killTree(child, { redact })) ?? { confirmed: true };
			} catch (error) {
				killed = { confirmed: false, detail: `the kill failed: ${error.message}` };
			}
			// A grandchild may hold the pipes open, so wait for "close" only for a while.
			if (!closed) {
				await new Promise((done) => {
					const wait = setTimeout(done, graceMs);
					onClosed = () => {
						clearTimeout(wait);
						done();
					};
				});
			}
			if (!killed.confirmed) cleanup = { confirmed: false, detail: killed.detail ?? "the kill was not confirmed" };
			else if (!closed) cleanup = { confirmed: false, detail: `the process was still open ${graceMs} ms after the kill` };
			else cleanup = { confirmed: true };
			finish(null);
		};
		timer = setTimeout(() => void expire(), timeoutMs);
	});
}
