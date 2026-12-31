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
import { outputMode } from "../src/no-dna.js";
import { createModelProxy } from "../src/model-proxy.js";
import { createPeriodicScan } from "../src/periodic.js";
import { createModelClient } from "../src/models.js";
import { assertFamilies, createReader } from "../src/reader.js";
import { createRunner } from "../src/runner.js";
import { binaryStatus, createSandbox, findExecutable, resolveSandboxSetting } from "../src/sandbox.js";
import { createApp } from "../src/server.js";
import { SANDBOX_RECORD, main as setupMain } from "../src/setup.js";
import { createSpriteEnv } from "../src/sprite.js";
import { createWake } from "../src/wake.js";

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
 * Starts the model proxy and runs the self-test through the launcher. Fails closed: unless every check holds,
 * it logs which failed and throws, so `serve` never takes work with a sandbox that leaks.
 * @returns {Promise<{ sandbox: object, proxy: { close: () => Promise<void> } }>}
 */
export async function startSandbox({ sandbox, modelBase, log, configPath, secretPath, socketPath, createProxy = createModelProxy, refuse = true }) {
	try {
		await sandbox.init();
	} catch (error) {
		log.error("sandbox could not start: refusing to start", { error });
		throw error;
	}
	const proxy = createProxy({ baseUrl: modelBase, socketPath: socketPath ?? sandbox.paths.proxySocket, log });
	await proxy.listen();
	let result;
	try {
		result = await sandbox.selfTest({ secretPath: resolve(secretPath), configPath: resolve(configPath), socketPath: socketPath ?? sandbox.paths.proxySocket });
	} catch (error) {
		result = { ok: false, checks: [{ name: "the self-test ran", ok: false, detail: error.message }] };
	}
	for (const check of result.checks) {
		if (check.ok) log.info(`sandbox self-test: ${check.name}`, { ok: true, detail: check.detail });
		else log.error(`sandbox self-test: ${check.name}`, { ok: false, detail: check.detail });
	}
	// doctor shows every check and closes the proxy itself.
	if (!refuse) return { sandbox, proxy, result };
	if (!result.ok) {
		await proxy.close();
		const failed = result.checks.filter((check) => !check.ok).map((check) => check.name);
		log.error("sandbox self-test failed: refusing to start", { failed });
		throw new Error(`the sandbox self-test failed (${failed.join("; ")}), so serve refuses to start; run night-shift doctor`);
	}
	log.info("sandbox self-test passed", { checks: result.checks.length });
	return { sandbox, proxy, result };
}

/**
 * The sandbox part of doctor: each self-test check with its result, and whether the copied coder binary is
 * older than the service user's. It uses a proxy socket of its own, so a running service keeps its own.
 * `deps` is for tests: `platform`, `sandbox`, `gateway`, `createProxy`, `run`, `find`.
 * @returns {Promise<boolean>}
 */
async function doctorSandbox({ env, stdout, stderr, deps = {}, json = false }) {
	// In JSON mode nothing is written here: the checks are returned for the one object doctor prints.
	const checks = [];
	const say = (text) => {
		if (!json) stdout.write(`night-shift doctor: ${text}\n`);
	};
	const fail = (text) => {
		if (!json) stderr.write(`night-shift doctor: ${text}\n`);
	};
	const skip = (text) => {
		say(text);
		return { ok: true, sandbox: { skipped: text } };
	};
	const broke = (name, text) => {
		fail(text);
		checks.push({ name, ok: false, detail: text });
		return { ok: false, sandbox: { ok: false, checks } };
	};
	const platform = deps.platform ?? process.platform;
	let loaded;
	try {
		loaded = await loadConfig({ env });
	} catch (error) {
		if (platform !== "linux") return skip(`sandbox off on ${platform}, for development only`);
		// Before setup there is no service to protect yet.
		if (error?.code === "ENOENT") return skip(`sandbox self-test not run: no config yet (${error.path ?? "config"}); run setup, then doctor again`);
		return broke("config read", `sandbox self-test not run: the config could not be read (${error.message})`);
	}
	let setting;
	try {
		setting = resolveSandboxSetting({ config: loaded.config, platform });
	} catch (error) {
		return broke("sandbox setting", error.message);
	}
	if (!setting.enabled) return skip(setting.warning);
	const paths = configPaths({ env });
	const stateDir = dirname(resolve(paths.configPath));
	const sandbox = deps.sandbox ?? createSandbox();
	const socketPath = join(sandbox.paths.socketDir, `doctor-${process.pid}.sock`);
	const log = createLog({ secrets: [loaded.webhookSecret], write: () => {} });
	let ok = true;
	try {
		const gateway = deps.gateway ?? createGateway();
		const modelBase = await modelBaseUrl({ config: loaded.config, env, gateway });
		const { proxy, result } = await startSandbox({ sandbox, modelBase, log, ...paths, socketPath, createProxy: deps.createProxy, refuse: false });
		await proxy.close();
		for (const check of result.checks) {
			(check.ok ? say : fail)(`sandbox ${check.ok ? "ok  " : "FAIL"} ${check.name} (${check.detail})`);
			checks.push({ name: check.name, ok: check.ok, detail: check.detail });
		}
		ok = result.ok;
	} catch (error) {
		ok = false;
		fail(`sandbox self-test not run: ${error.message}`);
		checks.push({ name: "the self-test ran", ok: false, detail: error.message });
	}
	const status = await binaryStatus({
		coderKind: loaded.config.coder?.kind,
		recordPath: join(stateDir, SANDBOX_RECORD),
		run: deps.run,
		find: deps.find ?? ((name) => findExecutable(name, { env, home: homedir(), binDir: sandbox.paths.binDir })),
	});
	if (status) {
		(status.ok ? say : fail)(status.line);
		checks.push({ name: "coder binary", ok: status.ok, detail: status.line });
		ok = ok && status.ok;
	}
	return { ok, sandbox: { ok, checks } };
}

/**
 * `hooks` ({ afterPullRequest, onIssueComment }) replaces the ask and merge hooks; without it serve wires
 * src/ask.js in. `deps` is for tests only; each part defaults to the real one:
 * `gateway` (the raw gateway, before the secret filter is put around it), `spriteEnv`, `coder`, `coderOptions`
 * (passed to createCoder), `reader`, `runnerOptions` (passed to createRunner), `retry`, `logWrite`, `wakeOptions`
 * (passed to createWake), `scanIntervalMs` (the periodic owner-command scan's wait), `scanTimer` and
 * `onListening({ app, runner, port, close, recovery, startup })`. With `onListening`, serve
 * installs no signal handlers.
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
	// `deps.sandbox` is for tests: a fake sandbox, or null for none.
	const platform = deps.platform ?? process.platform;
	const setting = deps.sandbox !== undefined ? { enabled: deps.sandbox !== null } : resolveSandboxSetting({ config, platform });
	if (!setting.enabled) log.warn("sandbox is off", { platform, reason: setting.warning ?? "turned off for a test" });
	// Claude Code needs the base URL, and so does the model proxy; the others do not look at it.
	const modelBase = config.coder?.kind === "claude-code" || setting.enabled ? await modelBaseUrl({ config, env, gateway }) : undefined;
	const { sandbox, proxy } = setting.enabled
		? await startSandbox({ sandbox: deps.sandbox ?? createSandbox(), modelBase, log, ...configPaths({ env }), createProxy: deps.createProxy })
		: { sandbox: null, proxy: null };
	// From here on the proxy is listening: any failure before serve is up (a webhook port that is taken, a bad
	// coder setting) closes it again, so the process can end and a later start finds no live socket of ours.
	let app;
	let recovery;
	let port;
	let startupRelease;
	let askAndMerge;
	const spriteEnv = deps.spriteEnv ?? createSpriteEnv({ redact });
	// A Sprite sleeps once no request is open. After a restore nothing holds it between the start and the runner's own
	// heartbeat, so the start-up work holds it too.
	const wake = createWake({ spriteEnv, log, halted: () => runner?.halted() ?? false, ...deps.wakeOptions });
	try {
		const coder =
			deps.coder ??
			createCoder(config, {
				models,
				redact,
				// In the sandbox the coder reaches the model only through the bridge, and the bridge only reaches the proxy.
				baseUrl: sandbox ? sandbox.bridgeUrl : modelBase,
				sandbox,
				wallClockMs: (config.limits?.coderMinutes ?? 15) * minute,
				...deps.coderOptions,
			});
		// The owner's yes or no is read from the pull request. Mail is not part of the first version.
		askAndMerge = hooks ? null : createAskAndMerge({ gateway, config, log, journal, retry: deps.retry, redact });
		const ask = askAndMerge;
		// The runner checks that the reader's model family differs from the coder's, and refuses to start if not.
		runner = createRunner({
			config,
			gateway,
			spriteEnv,
			coder,
			reader: deps.reader ?? createReader({ models, model: config.reader?.model, redact }),
			journal,
			dataDir: join(stateDir, "runs"),
			log,
			redact,
			retry: deps.retry,
			hooks: hooks ?? { afterPullRequest: ask.afterPullRequest, onIssueComment: ask.onIssueComment },
			sandbox,
			workspaceRoot: sandbox?.paths.workspaceRoot,
			...deps.runnerOptions,
		});
		// The journal is rebuilt from the ledger first, because a restore rolled it back. It starts before the
		// server listens, so no job can start without it: `runner.run` waits for a recovery that has begun, and
		// a job that read the journal half-built could pick another test command. Both steps can be repeated.
		startupRelease = await wake.hold();
		recovery = runner.recover().catch((error) => log.error("journal rebuild failed", { error }));
		// The queue runs one job at a time, so one issue is worked at once.
		app = createApp({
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
			wake,
		});
		({ port } = await app.listen(Number(env.PORT ?? config.port ?? 8080)));
		log.info("listening", { port, repo: config.repo, label: config.label });
		stdout.write(`night-shift is listening on port ${port}\n`);
	} catch (error) {
		await startupRelease?.();
		await proxy?.close();
		throw error;
	}

	// After listen, so a delivery that arrives while we catch up is not lost, and after the journal is rebuilt.
	// The start-up hold ends once the queue is idle and the scan of asked pull requests (in reconcile) is done.
	const startupScan = recovery.then(() => app.reconcile()).catch((error) => log.error("reconcile failed", { error }));
	const startup = startupScan.then(() => app.queue.idle()).finally(startupRelease);

	// A lost webhook leaves an owner command unseen until the next start. The scan is chained rather than
	// interval-driven: one timer is outstanding at a time, so a frozen Sprite wakes to one late scan, not a burst.
	let closing = false;
	let periodic = null;
	void startupScan.then(() => {
		if (closing || !askAndMerge) return;
		periodic = createPeriodicScan({
			intervalMs: deps.scanIntervalMs ?? 10 * minute,
			log,
			...(deps.scanTimer ?? {}),
			scan: async () => {
				if (runner.halted()) return;
				const release = await wake.hold();
				try {
					await askAndMerge.scan();
				} finally {
					await release();
				}
			},
		});
	});

	const close = async () => {
		closing = true;
		periodic?.stop();
		app.server.closeAllConnections?.();
		await app.close();
		await periodic?.idle();
		await proxy?.close();
	};
	if (deps.onListening) {
		deps.onListening({ app, runner, port, close, recovery, startup });
		return;
	}
	const stop = () => {
		// A failed close must still end the process.
		close().then(
			() => process.exit(0),
			(error) => {
				log.error("close failed", { error });
				process.exit(1);
			},
		);
	};
	process.once("SIGTERM", stop);
	process.once("SIGINT", stop);
}

export async function main(argv, { env = process.env, stdout = process.stdout, stderr = process.stderr, hooks, deps } = {}) {
	const command = argv[0];
	const { json } = outputMode(argv, env);
	if (command === "doctor") {
		const { ok, problems } = doctor({ env });
		if (!json) {
			if (ok) stdout.write("night-shift doctor: ok\n");
			for (const problem of problems) stderr.write(`night-shift doctor: ${problem}\n`);
		}
		const sandbox = await doctorSandbox({ env, stdout, stderr, deps: deps?.doctor, json });
		const allOk = ok && sandbox.ok;
		if (json) stdout.write(`${JSON.stringify({ ok: allOk, problems, sandbox: sandbox.sandbox })}\n`);
		return allOk ? 0 : 1;
	}
	if (command === "setup") {
		// The same code as `node src/setup.js`: it prints its own usage and returns the exit code.
		return setupMain(argv.slice(1), { env, stdout, stderr, ...deps?.setup });
	}
	if (command === "serve") {
		await serve({ env, stdout, hooks, deps });
		return null; // keeps running
	}
	const usage = "usage: night-shift <serve|doctor|setup>";
	stderr.write(json ? `${JSON.stringify({ ok: false, error: usage })}\n` : `${usage}\n`);
	return 2;
}

/**
 * The line an unexpected failure leaves behind. The one-shot commands keep their machine contract even
 * when the failure is nothing the command planned for: under NO_DNA a doctor or setup crash is one JSON
 * object on stderr, so a script never has to parse a human sentence. `serve` is a service, not a one-shot
 * operation; its failures keep the text form either way.
 */
export function unexpectedFailureLine(error, argv, env = process.env) {
	const machine = ["doctor", "setup"].includes(argv[0]) && outputMode(argv, env).json;
	return machine ? `${JSON.stringify({ ok: false, error: error.message })}\n` : `night-shift: ${error.message}\n`;
}

const entry = process.argv[1] ? realpathSync(resolve(process.argv[1])) : "";
if (entry === realpathSync(fileURLToPath(import.meta.url))) {
	main(process.argv.slice(2)).then(
		(code) => {
			if (code !== null) process.exitCode = code;
		},
		(error) => {
			process.stderr.write(unexpectedFailureLine(error, process.argv.slice(2)));
			process.exitCode = 1;
		},
	);
}
