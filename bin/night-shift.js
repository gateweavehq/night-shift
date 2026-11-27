#!/usr/bin/env node
// The night-shift command: `serve` and `doctor`.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configPaths, isValidWebhookSecret, loadConfig, WEBHOOK_SECRET_PROBLEM } from "../src/config.js";
import { createCoder } from "../src/coder/index.js";
import { createGateway } from "../src/gateway.js";
import { createJournal } from "../src/journal.js";
import { createLog, createRedactor, hasKeyShape } from "../src/log.js";
import { createModelClient } from "../src/models.js";
import { createReader } from "../src/reader.js";
import { createRunner } from "../src/runner.js";
import { createApp } from "../src/server.js";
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

// `hooks` ({ afterPullRequest, onIssueComment }) is how later slices plug in; see AGENTS.md.
async function serve({ env, stdout, hooks }) {
	const { config, webhookSecret } = await loadConfig({ env });
	const log = createLog({ secrets: [webhookSecret] });
	// What the coder or the reader wrote is cleaned with the same secrets as the log, before any text is cut.
	const redact = createRedactor({ secrets: [webhookSecret] });
	const gateway = createGateway();
	const models = createModelClient({ gateway, redact });
	const stateDir = dirname(configPaths({ env }).configPath);
	const minute = 60_000;
	// The runner checks that the reader's model family differs from the coder's, and refuses to start if not.
	const runner = createRunner({
		config,
		gateway,
		spriteEnv: createSpriteEnv({ redact }),
		coder: createCoder(config, {
			models,
			redact,
			baseUrl: config.coder?.baseUrl ?? env.NIGHT_SHIFT_MODEL_BASE_URL,
			wallClockMs: (config.limits?.coderMinutes ?? 15) * minute,
		}),
		reader: createReader({ models, model: config.reader?.model, redact }),
		journal: createJournal({ dir: join(stateDir, "journal"), redact }),
		dataDir: join(stateDir, "runs"),
		log,
		redact,
		hooks,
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
		onIssue: ({ number }) => runner.run({ number }),
		onComment: (event) => runner.onIssueComment(event),
	});
	const port = Number(env.PORT ?? config.port ?? 8080);
	await app.listen(port);
	log.info("listening", { port, repo: config.repo, label: config.label });
	stdout.write(`night-shift is listening on port ${port}\n`);

	// After listen, so a delivery that arrives while we catch up is not lost, and after the journal is rebuilt.
	recovery.then(() => app.reconcile()).catch((error) => log.error("reconcile failed", { error }));

	const stop = () => {
		app.server.closeAllConnections?.();
		app.close().then(() => process.exit(0));
	};
	process.once("SIGTERM", stop);
	process.once("SIGINT", stop);
}

export async function main(argv, { env = process.env, stdout = process.stdout, stderr = process.stderr, hooks } = {}) {
	const command = argv[0];
	if (command === "doctor") {
		const { ok, problems } = doctor({ env });
		if (ok) stdout.write("night-shift doctor: ok\n");
		for (const problem of problems) stderr.write(`night-shift doctor: ${problem}\n`);
		return ok ? 0 : 1;
	}
	if (command === "serve") {
		await serve({ env, stdout, hooks });
		return null; // keeps running
	}
	stderr.write("usage: night-shift <serve|doctor>\n");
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
