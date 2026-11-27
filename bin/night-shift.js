#!/usr/bin/env node
// The night-shift command: `serve`, `doctor` and `setup`.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAskAndMerge } from "../src/ask.js";
import { configPaths, isValidWebhookSecret, loadConfig, WEBHOOK_SECRET_PROBLEM } from "../src/config.js";
import { createCoder } from "../src/coder/index.js";
import { createGateway, modelBaseUrl, redactingGateway } from "../src/gateway.js";
import { createJournal } from "../src/journal.js";
import { createLog, createRedactor, hasKeyShape } from "../src/log.js";
import { createModelClient } from "../src/models.js";
import { assertFamilies, createReader } from "../src/reader.js";
import { createRunner } from "../src/runner.js";
import { createApp } from "../src/server.js";
import { main as setupMain } from "../src/setup.js";
import { createSpriteEnv } from "../src/sprite.js";

const CREDENTIAL_FILES = {
	".claude": [".credentials.json", "credentials.json"],
	".codex": ["auth.json", "credentials.json", ".credentials.json"],
};

// Keys stay in Sprites connectors. A key on the Sprite, or a signed-in coding agent, defeats that.
// Problems name the variable or the file, never the value.
export function doctor({ env = process.env, claudeDir, codexDir, home = homedir(), secretPath } = {}) {
	const dirs = {
		".claude": claudeDir ?? env.NIGHT_SHIFT_CLAUDE_DIR ?? join(home, ".claude"),
		".codex": codexDir ?? env.NIGHT_SHIFT_CODEX_DIR ?? join(home, ".codex"),
	};
	const problems = [];
	for (const [name, value] of Object.entries(env)) {
		// The placeholder "sprites-gateway" has no key shape, so it passes.
		if (typeof value === "string" && hasKeyShape(value)) {
			problems.push(`environment variable ${name} holds a key-shaped value; use the placeholder "sprites-gateway"`);
		}
	}
	// The webhook secret file, when there is one, must hold a value the redactor can always find.
	const secretFile = secretPath ?? configPaths({ env, homedir: () => home }).secretPath;
	if (existsSync(secretFile)) {
		let value = null;
		try {
			value = readFileSync(secretFile, "utf8").trim();
		} catch {
			// An unreadable file is reported the same way as a bad one.
		}
		if (!isValidWebhookSecret(value)) problems.push(WEBHOOK_SECRET_PROBLEM);
	}
	for (const [label, dir] of Object.entries(dirs)) {
		for (const file of CREDENTIAL_FILES[label]) {
			if (existsSync(join(dir, file))) problems.push(`${join(dir, file)} is a credentials file; sign out and delete it`);
		}
	}
	return { ok: problems.length === 0, problems };
}

/**
 * `hooks` ({ afterPullRequest, onIssueComment }) replaces the ask and merge hooks; without it serve wires
 * src/ask.js in. `deps` is for tests only; each part defaults to the real one:
 * `gateway` (the raw gateway, before the secret filter is put around it), `spriteEnv`, `coder`, `coderOptions`
 * (passed to createCoder), `reader`, `runnerOptions` (passed to createRunner), `retry`, `logWrite` and
 * `onListening({ app, runner, port, close })`. With `onListening`, serve installs no signal handlers.
 */
async function serve({ env, stdout, hooks, deps = {} }) {
	const { config, webhookSecret } = await loadConfig({ env });
	// Before anything is built, so a bad config is reported for what it is.
	assertFamilies(config);
	const log = createLog({ secrets: [webhookSecret], write: deps.logWrite });
	// What the coder or the reader wrote is cleaned with the same secrets as the log, before any text is cut.
	const redact = createRedactor({ secrets: [webhookSecret] });
	// Every GitHub write of every module goes through this one filter, as defence in depth behind the redaction the
	// runner already does. The model calls pass through it unchanged.
	// The same filter refuses every write once a restore has returned (`runner` is set below).
	let runner;
	const gateway = redactingGateway(deps.gateway ?? createGateway(), redact, { halted: () => runner?.halted() ?? false });
	const models = createModelClient({ gateway, redact });
	const stateDir = dirname(configPaths({ env }).configPath);
	const minute = 60_000;
	const journal = createJournal({ dir: join(stateDir, "journal"), redact });
	const coder =
		deps.coder ??
		createCoder(config, {
			models,
			redact,
			// Claude Code needs the base URL; the others do not look at it.
			baseUrl: config.coder?.kind === "claude-code" ? await modelBaseUrl({ config, env, gateway }) : undefined,
			wallClockMs: (config.limits?.coderMinutes ?? 15) * minute,
			...deps.coderOptions,
		});
	// The owner's yes or no is read from the pull request. Mail is not part of the first version.
	const ask = hooks ? null : createAskAndMerge({ gateway, config, log, journal, retry: deps.retry, redact });
	// The runner checks that the reader's model family differs from the coder's, and refuses to start if not.
	runner = createRunner({
		config,
		gateway,
		spriteEnv: deps.spriteEnv ?? createSpriteEnv({ redact }),
		coder,
		reader: deps.reader ?? createReader({ models, model: config.reader?.model, redact }),
		journal,
		dataDir: join(stateDir, "runs"),
		log,
		redact,
		retry: deps.retry,
		hooks: hooks ?? { afterPullRequest: ask.afterPullRequest, onIssueComment: ask.onIssueComment },
		...deps.runnerOptions,
	});
	// The journal is rebuilt from the ledger first, because a restore rolled it back. It starts before the
	// server listens, so no job can start without it: `runner.run` waits for a recovery that has begun, and
	// a job that read the journal half-built could pick another test command. Both steps can be repeated.
	const recovery = runner.recover().catch((error) => log.error("journal rebuild failed", { error }));
	// The queue runs one job at a time, so one issue is worked at once.
	const app = createApp({
		config,
		webhookSecret,
		gateway,
		log,
		deliveriesPath: configPaths({ env }).deliveriesPath,
		retry: deps.retry,
		// After a restore returns, the restart is coming: no job starts and no delivery is taken.
		halted: () => runner.halted(),
		// An answer that came while the service was away is carried out after each reconcile.
		afterReconcile: ask ? () => ask.scan().catch((error) => log.error("scan of the asked pull requests failed", { error })) : undefined,
		onIssue: ({ number }) => runner.run({ number }),
		onComment: (event) => runner.onIssueComment(event),
	});
	const { port } = await app.listen(Number(env.PORT ?? config.port ?? 8080));
	log.info("listening", { port, repo: config.repo, label: config.label });
	stdout.write(`night-shift is listening on port ${port}\n`);

	// After listen, so a delivery that arrives while we catch up is not lost, and after the journal is rebuilt.
	recovery.then(() => app.reconcile()).catch((error) => log.error("reconcile failed", { error }));

	const close = async () => {
		app.server.closeAllConnections?.();
		await app.close();
	};
	if (deps.onListening) {
		deps.onListening({ app, runner, port, close, recovery });
		return;
	}
	const stop = () => {
		close().then(() => process.exit(0));
	};
	process.once("SIGTERM", stop);
	process.once("SIGINT", stop);
}

export async function main(argv, { env = process.env, stdout = process.stdout, stderr = process.stderr, hooks, deps } = {}) {
	const command = argv[0];
	if (command === "doctor") {
		const { ok, problems } = doctor({ env });
		if (ok) stdout.write("night-shift doctor: ok\n");
		for (const problem of problems) stderr.write(`night-shift doctor: ${problem}\n`);
		return ok ? 0 : 1;
	}
	if (command === "setup") {
		// The same code as `node src/setup.js`: it prints its own usage and returns the exit code.
		return setupMain(argv.slice(1), { env, stdout, stderr, ...deps?.setup });
	}
	if (command === "serve") {
		await serve({ env, stdout, hooks, deps });
		return null; // keeps running
	}
	stderr.write("usage: night-shift <serve|doctor|setup>\n");
	return 2;
}

const entry = process.argv[1] ? realpathSync(resolve(process.argv[1])) : "";
if (entry === realpathSync(fileURLToPath(import.meta.url))) {
	main(process.argv.slice(2)).then(
		(code) => {
			if (code !== null) process.exitCode = code;
		},
		(error) => {
			process.stderr.write(`night-shift: ${error.message}\n`);
			process.exitCode = 1;
		},
	);
}
