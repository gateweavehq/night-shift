// Claude Code in headless mode, pointed at the model gateway with a placeholder token.
import { redactKeyShapes } from "../log.js";
import { buildEnv, DEFAULT_WALL_CLOCK_MS, runProcess, tail } from "./index.js";

const NOT_JSON = "the coder's reply was not complete JSON";
const BASE_TOOLS = ["Read", "Edit", "Write", "Glob", "Grep"];

/**
 * @param {object} options
 * @param {string} options.model
 * @param {string} options.baseUrl the model gateway's base URL, without /v1
 * @param {number} [options.maxTurns]
 * @param {number} [options.wallClockMs]
 * @param {string} [options.command]
 * @param {(text: string) => string} [options.redact] runs on every text before it is cut to length, so a cut
 *   cannot leave a piece of a secret behind
 */
export function createClaudeCodeCoder({ model, baseUrl, maxTurns = 40, wallClockMs, command = "claude", parentEnv = process.env, spawn, kill, platform, taskkill, maxOutputBytes, redact = redactKeyShapes, sandboxed = false }) {
	if (!model) throw new TypeError("the Claude Code coder needs a model");
	if (!baseUrl) throw new TypeError("the Claude Code coder needs the gateway baseUrl");

	// Only the test command and read-only git may run in the shell.
	const allowedTools = (testCommand) =>
		[...BASE_TOOLS, ...(testCommand ? [`Bash(${testCommand}:*)`] : []), "Bash(git diff:*)", "Bash(git status:*)"].join(",");

	return {
		async run({ prompt, workdir, testCommand }) {
			const args = [
				"-p", prompt,
				"--output-format", "json",
				"--model", model,
				"--max-turns", String(maxTurns),
				"--permission-mode", "acceptEdits",
				"--allowedTools", allowedTools(testCommand),
			];
			// The token is a placeholder: the gateway adds the real credential.
			// In the sandbox no route leads anywhere but the model, so the updater and other traffic would only wait on timeouts.
			const sandboxEnv = sandboxed ? { DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } : {};
			const env = buildEnv(parentEnv, { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: "sprites-gateway", ANTHROPIC_API_KEY: "", ...sandboxEnv });
			const run = await runProcess({ command, args, cwd: workdir, env, spawn, kill, platform, taskkill, redact, maxOutputBytes, wallClockMs: wallClockMs ?? DEFAULT_WALL_CLOCK_MS });

			let reply = null;
			try {
				reply = JSON.parse(run.stdout);
			} catch {
				// Not JSON: the process failed or was killed before it printed its result.
			}
			// A reply that is cut off or is not one JSON object is a failure even when the exit code says 0.
			const incomplete = reply === null || typeof reply !== "object" || Array.isArray(reply);
			if (incomplete) reply = null;
			const failed = run.timedOut || run.error !== undefined || run.exitCode !== 0 || incomplete || reply?.is_error === true;
			const quiet = run.error === undefined && run.exitCode === 0 && !run.timedOut;
			const summary = typeof reply?.result === "string" ? reply.result : "";
			return {
				ok: !failed,
				summary: tail(redact(summary)),
				timedOut: run.timedOut,
				...(run.cleanupFailed ? { cleanupFailed: true } : {}),
				exitCode: run.exitCode,
				durationMs: run.durationMs,
				...(failed ? { detail: incomplete && quiet ? NOT_JSON : tail(redact(run.error ?? run.stderr)) } : {}),
			};
		},
	};
}
