#!/usr/bin/env node
// The night-shift command. This slice owns `serve` and `doctor`.

import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configPaths, loadConfig } from "../src/config.js";
import { createGateway } from "../src/gateway.js";
import { createLog, hasKeyShape } from "../src/log.js";
import { createApp } from "../src/server.js";

const CREDENTIAL_FILES = {
	".claude": [".credentials.json", "credentials.json"],
	".codex": ["auth.json", "credentials.json", ".credentials.json"],
};

// Keys stay in Sprites connectors. A key on the Sprite, or a signed-in coding agent, defeats that.
// Problems name the variable or the file, never the value.
export function doctor({ env = process.env, claudeDir, codexDir, home = homedir() } = {}) {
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
	for (const [label, dir] of Object.entries(dirs)) {
		for (const file of CREDENTIAL_FILES[label]) {
			if (existsSync(join(dir, file))) problems.push(`${join(dir, file)} is a credentials file; sign out and delete it`);
		}
	}
	return { ok: problems.length === 0, problems };
}

async function serve({ env, stdout }) {
	const { config, webhookSecret } = await loadConfig({ env });
	const log = createLog({ secrets: [webhookSecret] });
	const app = createApp({
		config,
		webhookSecret,
		gateway: createGateway(),
		log,
		deliveriesPath: configPaths({ env }).deliveriesPath,
	});
	const port = Number(env.PORT ?? config.port ?? 8080);
	await app.listen(port);
	log.info("listening", { port, repo: config.repo, label: config.label });
	stdout.write(`night-shift is listening on port ${port}\n`);

	// After listen, so a delivery that arrives while we catch up is not lost.
	app.reconcile().catch((error) => log.error("reconcile failed", { error }));

	const stop = () => {
		app.server.closeAllConnections?.();
		app.close().then(() => process.exit(0));
	};
	process.once("SIGTERM", stop);
	process.once("SIGINT", stop);
}

export async function main(argv, { env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
	const command = argv[0];
	if (command === "doctor") {
		const { ok, problems } = doctor({ env });
		if (ok) stdout.write("night-shift doctor: ok\n");
		for (const problem of problems) stderr.write(`night-shift doctor: ${problem}\n`);
		return ok ? 0 : 1;
	}
	if (command === "serve") {
		await serve({ env, stdout });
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
