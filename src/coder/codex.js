// Codex in non-interactive mode. Stdin is closed, or codex waits for more input forever.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactKeyShapes } from "../log.js";
import { buildEnv, DEFAULT_WALL_CLOCK_MS, runProcess, tail } from "./index.js";

/**
 * @param {object} options
 * @param {string} [options.model]
 * @param {Record<string, string>} [options.env] extra variables, for how codex reaches the gateway
 * @param {(text: string) => string} [options.redact] runs on every text before it is cut to length
 */
export function createCodexCoder({ model, env: extraEnv = {}, wallClockMs, command = "codex", parentEnv = process.env, spawn, platform, taskkill, maxOutputBytes, redact = redactKeyShapes }) {
	return {
		async run({ prompt, workdir }) {
			// codex writes its last message to this file, which is easier to read than its event stream.
			const dir = await mkdtemp(join(tmpdir(), "night-shift-codex-"));
			const outFile = join(dir, "last-message.txt");
			try {
				const args = ["exec", "--sandbox", "workspace-write", "-o", outFile, ...(model ? ["--model", model] : []), prompt];
				const run = await runProcess({
					command,
					args,
					cwd: workdir,
					env: buildEnv(parentEnv, extraEnv),
					spawn,
					platform,
					taskkill,
					redact,
					maxOutputBytes,
					wallClockMs: wallClockMs ?? DEFAULT_WALL_CLOCK_MS,
				});
				const summary = await readFile(outFile, "utf8").catch(() => "");
				const failed = run.timedOut || run.error !== undefined || run.exitCode !== 0;
				return {
					ok: !failed,
					summary: tail(redact(summary)),
					timedOut: run.timedOut,
				...(run.cleanupFailed ? { cleanupFailed: true } : {}),
					exitCode: run.exitCode,
					durationMs: run.durationMs,
					...(failed ? { detail: tail(redact(run.error ?? run.stderr)) } : {}),
				};
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		},
	};
}
