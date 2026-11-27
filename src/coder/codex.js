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
