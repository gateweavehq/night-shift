// The real sandbox, on Linux with passwordless sudo: `npm run test:sandbox`. CI runs it on its Ubuntu runner after
// `npm test`. It creates the coder user, runs the real self-test, shows what a sandboxed process can and cannot do,
// and breaks each guard once to show that the self-test notices. Where sudo, unshare, setpriv or useradd is
// missing, it is skipped, and the reason is printed.
//
// It never touches a Sprite: the management socket is a stand-in served from a temporary directory.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { runProcess } from "../../src/coder/index.js";
import { createModelProxy } from "../../src/model-proxy.js";
import { CODER_USER, UNSHARE_FLAGS, createSandbox, launchScript, setupSandbox } from "../../src/sandbox.js";
import { runTests } from "../../src/tests-runner.js";

function missing() {
	if (process.platform !== "linux") return `this is ${process.platform}, and the sandbox needs Linux`;
	if (spawnSync("sudo", ["-n", "true"]).status !== 0) return "passwordless sudo is not available";
	for (const tool of ["unshare", "setpriv", "useradd", "ip", "pkill"]) {
		if (spawnSync("sh", ["-c", `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin command -v ${tool}`]).status !== 0) return `${tool} is not installed`;
	}
	return null;
}

const skip = missing();
if (skip) console.log(`night-shift sandbox integration test skipped: ${skip}`);

const ctx = {};

before(async () => {
	if (skip) return;
	// Everything lives in one temporary directory that the coder user may pass through.
	const root = mkdtempSync(path.join(tmpdir(), "ns-sandbox-it-"));
	chmodSync(root, 0o755);
	const paths = {
		stateDir: path.join(root, "state"),
		workspaceRoot: path.join(root, "state", "workspaces"),
		home: path.join(root, "state", "coder"),
		proxySocket: path.join(root, "state", "model.sock"),
		binDir: path.join(root, "bin"),
	};
	// The service's own files: mode 600 in a mode 700 directory, as on the Sprite.
	const configDir = mkdtempSync(path.join(tmpdir(), "ns-sandbox-it-config-"));
	chmodSync(configDir, 0o700);
	const secretPath = path.join(configDir, "webhook-secret");
	const configPath = path.join(configDir, "config.json");
	writeFileSync(secretPath, "a".repeat(64), { mode: 0o600 });
	writeFileSync(configPath, "{}", { mode: 0o600 });
	// A planted file the coder must not read, outside any closed directory: only its own mode protects it.
	const planted = path.join(root, "planted");
	writeFileSync(planted, "not for the coder", { mode: 0o600 });
	chmodSync(planted, 0o600);

	const lines = await setupSandbox({ coderKind: "edit-loop", recordPath: path.join(configDir, "sandbox.json"), paths });
	for (const line of lines) console.log(`setup: ${line}`);

	// A stand-in for the management socket: anyone can reach it unless the sandbox masks it.
	const spriteSocket = path.join(root, "api.sock");
	const sprite = http.createServer((req, res) => res.end("{}"));
	await new Promise((resolve) => sprite.listen(spriteSocket, resolve));
	chmodSync(spriteSocket, 0o666);

	// The model gateway is a local server; the proxy forwards only there.
	const upstream = http.createServer((req, res) => res.end("model"));
	await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	const proxy = createModelProxy({ baseUrl: `http://127.0.0.1:${upstream.address().port}/v1/gateway/openrouter/conn-1`, socketPath: paths.proxySocket });
	await proxy.listen();

	const sandbox = createSandbox({ paths, spriteSocket });
	await sandbox.init();
	Object.assign(ctx, { root, paths, configDir, secretPath, configPath, planted, spriteSocket, sprite, upstream, proxy, sandbox });
});

after(async () => {
	if (skip || !ctx.sandbox) return;
	await ctx.proxy.close();
	await new Promise((resolve) => ctx.sprite.close(resolve));
	await new Promise((resolve) => ctx.upstream.close(resolve));
	spawnSync("sudo", ["-n", "pkill", "-KILL", "-u", CODER_USER]);
	spawnSync("sudo", ["-n", "userdel", CODER_USER]);
	// The coder's home and workspaces belong to the coder user.
	spawnSync("sudo", ["-n", "rm", "-rf", "--", ctx.root]);
	await rm(ctx.configDir, { recursive: true, force: true });
});

/** Runs one command in the sandbox and resolves with what runProcess gives. */
function inSandbox(sandbox, command, args, { env = {}, cwd = "/", bridge = false } = {}) {
	return runProcess({ command, args, cwd, env, spawn: sandbox.spawnFor({ bridge }), kill: (child) => sandbox.stop(child), wallClockMs: 60_000 });
}

test("the real self-test passes: no network, no secret, no config, no management socket, no sudo, and the proxy is reachable", { skip: skip ?? false }, async () => {
	const result = await ctx.sandbox.selfTest({ secretPath: ctx.secretPath, configPath: ctx.configPath });
	for (const check of result.checks) console.log(`self-test: ${check.ok ? "ok  " : "FAIL"} ${check.name} (${check.detail})`);
	assert.equal(result.ok, true);
});

test("a sandboxed process cannot reach the network, cannot read a planted mode-600 file, and can reach the proxy", { skip: skip ?? false }, async () => {
	const node = process.execPath;
	const net = await inSandbox(ctx.sandbox, node, ["-e", 'require("node:net").connect(443, "1.1.1.1").on("connect", () => process.exit(0)).on("error", (e) => { console.log(e.code); process.exit(3); })']);
	assert.equal(net.exitCode, 3, `connected: ${net.stdout}${net.stderr}`);
	assert.match(net.stdout, /ENETUNREACH|EHOSTUNREACH|ECONNREFUSED/);
	const read = await inSandbox(ctx.sandbox, "/bin/cat", [ctx.planted]);
	assert.notEqual(read.exitCode, 0);
	assert.match(read.stderr, /Permission denied/);
	const reach = await inSandbox(ctx.sandbox, node, ["-e", 'fetch("http://127.0.0.1:8765/v1/models").then(async (r) => { console.log(await r.text()); })'], { bridge: true });
	assert.equal(reach.exitCode, 0, reach.stderr);
	assert.equal(reach.stdout.trim(), "model");
});

test("the environment inside holds only HOME, PATH and what was passed", { skip: skip ?? false }, async () => {
	process.env.NIGHT_SHIFT_CANARY = "service-only";
	try {
		const result = await inSandbox(ctx.sandbox, "/usr/bin/env", [], { env: { PASSED: "1" } });
		const names = result.stdout.trim().split("\n").map((line) => line.split("=")[0]).sort();
		assert.deepEqual(names, ["HOME", "PASSED", "PATH"]);
		assert.match(result.stdout, new RegExp(`HOME=${ctx.paths.home}`));
	} finally {
		delete process.env.NIGHT_SHIFT_CANARY;
	}
});

test("a working copy is handed over and taken back: the coder writes files but cannot touch .git, and the service can read and remove all of it", { skip: skip ?? false }, async () => {
	const dir = path.join(ctx.paths.workspaceRoot, "issue-1");
	mkdirSync(path.join(dir, ".git"), { recursive: true });
	mkdirSync(path.join(dir, "src"));
	writeFileSync(path.join(dir, ".git", "config"), "[core]\n");
	writeFileSync(path.join(dir, "src", "app.js"), "export const value = 1;\n");
	await ctx.sandbox.enter(dir);
	const result = await inSandbox(
		ctx.sandbox,
		"/bin/sh",
		["-c", 'echo "export const value = 2;" > src/app.js && mkdir -p deep/er && echo new > deep/er/file && chmod 000 deep && (rm -rf .git 2>/dev/null; mv .git gone 2>/dev/null; echo "[core]\\n\\tfsmonitor = evil" >> .git/config 2>/dev/null; true)'],
		{ cwd: dir },
	);
	await ctx.sandbox.leave(dir);
	assert.equal(result.exitCode, 0, result.stderr);
	assert.equal(readFileSync(path.join(dir, "src", "app.js"), "utf8"), "export const value = 2;\n");
	assert.equal(readFileSync(path.join(dir, "deep", "er", "file"), "utf8"), "new\n");
	assert.equal(readFileSync(path.join(dir, ".git", "config"), "utf8"), "[core]\n", ".git stays the service's");
	await rm(dir, { recursive: true });
});

test("the tests run through the launcher with a shell, and a test that hangs is stopped at its timeout", { skip: skip ?? false }, async () => {
	const dir = path.join(ctx.paths.workspaceRoot, "issue-2");
	mkdirSync(dir, { recursive: true });
	const options = { dir, spawn: ctx.sandbox.spawnFor({ bridge: false }), killTree: (child) => ctx.sandbox.killTree(child), env: {} };
	await ctx.sandbox.enter(dir);
	try {
		const passed = await runTests({ ...options, command: "id -un && test ! -r /etc/shadow" });
		assert.equal(passed.exitCode, 0, passed.output);
		assert.match(passed.output, new RegExp(CODER_USER));
		const hung = await runTests({ ...options, command: "sleep 600", timeoutMs: 500 });
		assert.equal(hung.timedOut, true);
		assert.deepEqual(hung.cleanup, { confirmed: true });
	} finally {
		await ctx.sandbox.leave(dir);
		await rm(dir, { recursive: true, force: true });
	}
});

// ---- break checks: each guard taken away once, and the self-test names what broke ----

async function brokenSelfTest(options) {
	const sandbox = createSandbox({ paths: ctx.paths, spriteSocket: ctx.spriteSocket, ...options });
	await sandbox.init();
	const result = await sandbox.selfTest({ secretPath: ctx.secretPath, configPath: ctx.configPath });
	spawnSync("sudo", ["-n", "pkill", "-KILL", "-u", CODER_USER]);
	return { ok: result.ok, failed: result.checks.filter((check) => !check.ok).map((check) => check.name) };
}

test("break check: without the network namespace, the self-test refuses", { skip: skip ?? false }, async () => {
	const result = await brokenSelfTest({ unshareFlags: UNSHARE_FLAGS.filter((flag) => flag !== "--net") });
	assert.equal(result.ok, false);
	assert.ok(result.failed.includes("a TCP connect to api.sprites.dev:443 fails"), result.failed.join("; "));
});

test("break check: without the privilege drop, the self-test refuses", { skip: skip ?? false }, async () => {
	const script = launchScript({ spriteSocket: ctx.spriteSocket }).replace(/^exec setpriv .*$/m, 'exec "$@"');
	const result = await brokenSelfTest({ script });
	assert.equal(result.ok, false);
	for (const name of [`runs as ${CODER_USER}`, "reading the webhook secret fails", "reading the config fails", "sudo -n true fails"]) {
		assert.ok(result.failed.includes(name), `${name}: ${result.failed.join("; ")}`);
	}
});

test("break check: without the socket mask, the self-test refuses", { skip: skip ?? false }, async () => {
	const script = launchScript({ spriteSocket: ctx.spriteSocket })
		.split("\n")
		.filter((line) => !line.includes("mount --bind /dev/null"))
		.join("\n");
	const result = await brokenSelfTest({ script });
	assert.deepEqual(result.failed, ["a request to the management socket fails"]);
});

test("break check: without the model proxy, the self-test refuses", { skip: skip ?? false }, async () => {
	const result = await brokenSelfTest({ paths: { ...ctx.paths, proxySocket: path.join(ctx.paths.stateDir, "nothing-here.sock") } });
	assert.deepEqual(result.failed, ["a request through the bridge reaches the model proxy"]);
});
