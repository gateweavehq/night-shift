// Codex in non-interactive mode. Stdin is closed, or codex waits for more input forever.
import { constants } from "node:fs";
import { lstat as fsLstat, mkdtemp, open as fsOpen, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactKeyShapes } from "../log.js";
import { buildEnv, DEFAULT_WALL_CLOCK_MS, runProcess, tail } from "./index.js";

const NOT_REGULAR = "Codex did not leave its last message in a regular file.";
const CHECK_FAILED = "Codex's last message could not be checked.";

const output = (fields) => ({ missing: false, regular: false, text: "", problem: NOT_REGULAR, ...fields });

/** Reads Codex's last message through one opened handle, never following a link to it. */
export async function readCodexOutput(path, fs = {}) {
	const openFile = fs.open ?? fsOpen;
	const lstatFile = fs.lstat ?? fsLstat;
	const noFollow = Object.hasOwn(fs, "noFollow") ? fs.noFollow : constants.O_NOFOLLOW;
	const canRefuseLinks = typeof noFollow === "number";
	let before = null;
	if (!canRefuseLinks) {
		try {
			before = await lstatFile(path, { bigint: true });
		} catch (error) {
			if (error?.code !== "ENOENT") return output({ problem: CHECK_FAILED });
		}
		if (before !== null && !before.isFile()) return output({});
	}
	const flags = constants.O_RDONLY | (canRefuseLinks ? noFollow : 0) | (constants.O_NONBLOCK ?? 0);
	let handle;
	try {
		handle = await openFile(path, flags);
	} catch (error) {
		if (error?.code === "ENOENT") {
			try {
				await lstatFile(path, { bigint: true });
			} catch (lstatError) {
				if (lstatError?.code === "ENOENT") return output({ missing: true, problem: null });
				return output({ problem: CHECK_FAILED });
			}
			// A dangling link also answers ENOENT here, and it is still not a missing file.
			return output({});
		}
		if (error?.code === "ELOOP") return output({});
		return output({ problem: CHECK_FAILED });
	}
	try {
		const stat = await handle.stat({ bigint: true });
		if (!stat.isFile()) return output({});
		if (!canRefuseLinks && (before === null || stat.dev !== before.dev || stat.ino !== before.ino)) return output({});
		return output({ regular: true, text: await handle.readFile("utf8"), problem: null });
	} catch {
		return output({ problem: CHECK_FAILED });
	} finally {
		await handle.close().catch(() => {});
	}
}

/**
 * @param {object} options
 * @param {string} [options.model]
 * @param {Record<string, string>} [options.env] extra variables, for how codex reaches the gateway
 * @param {(text: string) => string} [options.redact] runs on every text before it is cut to length
 * @param {string} [options.baseUrl] in the sandbox, the bridge's URL
 * @param {object} [options.sandbox] from src/sandbox.js: the output directory is handed to the coder user and taken back
 */
export function createCodexCoder({ model, env: extraEnv = {}, wallClockMs, command = "codex", parentEnv = process.env, spawn, kill, platform, taskkill, maxOutputBytes, redact = redactKeyShapes, baseUrl, sandbox }) {
	// In the sandbox codex has no config of its own, so it is told to use the bridge as its provider. The proxy
	// behind the bridge drops any key, and the gateway adds the real one.
	const provider = baseUrl
		? ["-c", `model_providers.night-shift={ name = "Night Shift", base_url = "${baseUrl}/v1", wire_api = "responses" }`, "-c", 'model_provider="night-shift"']
		: [];
	return {
		async run({ prompt, workdir }) {
			// codex writes its last message to this file, which is easier to read than its event stream.
			const dir = await mkdtemp(join(tmpdir(), "night-shift-codex-"));
			const outFile = join(dir, "last-message.txt");
			try {
				if (sandbox) await sandbox.enter(dir);
				const args = ["exec", "--sandbox", "workspace-write", ...provider, "-o", outFile, ...(model ? ["--model", model] : []), prompt];
				const run = await runProcess({
					command,
					args,
					cwd: workdir,
					env: buildEnv(parentEnv, extraEnv),
					spawn,
					kill,
					platform,
					taskkill,
					redact,
					maxOutputBytes,
					wallClockMs: wallClockMs ?? DEFAULT_WALL_CLOCK_MS,
				});
				if (sandbox) await sandbox.leave(dir);
				// Open the output once without following a link, then judge and read that same handle. A
				// missing last message is only an empty summary; anything else that is not a file is refused.
				const output = await readCodexOutput(outFile);
				const outputProblem = output.missing || output.regular ? null : output.problem;
				const failed = run.timedOut || run.error !== undefined || run.exitCode !== 0 || outputProblem !== null;
				const stderr = tail(redact(run.error ?? run.stderr), outputProblem ? 2000 - outputProblem.length - 1 : 2000);
				const detail = [outputProblem, stderr].filter((part) => part).join("\n");
				return {
					ok: !failed,
					summary: tail(redact(output.text)),
					timedOut: run.timedOut,
					...(run.cleanupFailed ? { cleanupFailed: true } : {}),
					exitCode: run.exitCode,
					durationMs: run.durationMs,
					...(failed ? { detail } : {}),
				};
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		},
	};
}
