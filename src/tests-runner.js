// Picks the repository's test command and runs it with a timeout.
import { spawn as nodeSpawn } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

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
		// `npm init` writes a stub that always fails. It is not a real test script.
		if (typeof script === "string" && script.trim() !== "" && !/no test specified/.test(script)) return "npm test";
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

/** Ends a process and everything it started. Windows has no process groups, so it asks taskkill. */
export function defaultKillTree(child, { platform = process.platform, spawn = nodeSpawn } = {}) {
	if (child.pid === undefined) return;
	if (platform === "win32") {
		const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
		killer.on("error", () => child.kill());
		return;
	}
	try {
		// The child leads its own process group (see `detached` below), so a negative pid reaches all of it.
		process.kill(-child.pid, "SIGKILL");
	} catch {
		child.kill("SIGKILL");
	}
}

/**
 * Runs the repository's tests. Resolves with the exit code, the duration and the last 2 KB of
 * output. After a timeout `exitCode` is null and `timedOut` is true.
 *
 * @param {object} options
 * @param {string} options.dir
 * @param {object} [options.journal]
 * @param {number} [options.timeoutMs]
 * @param {string} [options.command] skips the choice when given
 * @param {typeof nodeSpawn} [options.spawn]
 * @param {(child: object) => void} [options.killTree]
 * @param {() => number} [options.now] milliseconds
 * @param {NodeJS.ProcessEnv} [options.env]
 */
export async function runTests({
	dir,
	journal,
	timeoutMs = DEFAULT_TIMEOUT_MS,
	command,
	spawn = nodeSpawn,
	killTree = defaultKillTree,
	now = Date.now,
	env = process.env,
}) {
	const chosen = command ? { command, source: "given" } : await chooseTestCommand({ dir, journal });
	const startedAt = now();

	return await new Promise((resolve) => {
		let tail = Buffer.alloc(0);
		let timedOut = false;
		let settled = false;
		let timer;
		let grace;

		const finish = (exitCode, extra = "") => {
			if (settled) return;
			settled = true;
			if (timedOut) {
				exitCode = null;
				extra = `timed out after ${timeoutMs} ms`;
			}
			clearTimeout(timer);
			clearTimeout(grace);
			let output = tail.toString("utf8").replace(/^�+/, "");
			if (extra) output = `${output}${output.endsWith("\n") || output === "" ? "" : "\n"}${extra}`;
			resolve({
				command: chosen.command,
				source: chosen.source,
				exitCode,
				timedOut,
				durationMs: Math.max(0, now() - startedAt),
				output: Buffer.from(output, "utf8").subarray(-OUTPUT_TAIL_BYTES).toString("utf8").replace(/^�+/, ""),
			});
		};

		const collect = (chunk) => {
			tail = Buffer.concat([tail, Buffer.from(chunk)]);
			if (tail.length > OUTPUT_TAIL_BYTES * 2) tail = tail.subarray(-OUTPUT_TAIL_BYTES);
		};

		let child;
		try {
			child = spawn(chosen.command, { cwd: dir, shell: true, env, detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
		} catch (error) {
			finish(null, `could not start the tests: ${error.message}`);
			return;
		}
		child.stdout?.on("data", collect);
		child.stderr?.on("data", collect);
		child.on("error", (error) => finish(null, `could not start the tests: ${error.message}`));
		child.on("close", (code, signal) => finish(code ?? (signal ? null : 1)));

		timer = setTimeout(() => {
			timedOut = true;
			killTree(child);
			// A grandchild may hold the pipes open, so do not wait for "close" forever.
			grace = setTimeout(() => finish(null, `timed out after ${timeoutMs} ms`), 2000);
		}, timeoutMs);
	});
}
