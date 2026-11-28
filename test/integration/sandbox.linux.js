// The real sandbox, on Linux with passwordless sudo: `npm run test:sandbox`. CI runs it on its Ubuntu runner after
// `npm test`. It creates the coder user, runs the real self-test, shows what a sandboxed process can and cannot do,
// and breaks each guard once, alone, to show that the self-test names exactly that guard. Where sudo, unshare, setpriv
// or useradd is missing, it is skipped, and the reason is printed.
//
// It never touches a Sprite: the management socket, a Sprite mount and a host to reach are stand-ins of its own.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { runProcess } from "../../src/coder/index.js";
import { createModelProxy, PROXY_PING_PATH } from "../../src/model-proxy.js";
import { CODER_USER, FRESH_TMPFS, UNSHARE_FLAGS, createSandbox, launchScript, setupSandbox } from "../../src/sandbox.js";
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
		socketDir: path.join(root, "state", "proxy"),
		proxySocket: path.join(root, "state", "proxy", "model.sock"),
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

	// A stand-in for a Sprite mount such as /.sprite/logs: it holds a file, so a missing tmpfs shows.
	const coveredDir = path.join(root, "sprite-logs");
	mkdirSync(coveredDir, { mode: 0o755 });
	writeFileSync(path.join(coveredDir, "service.log"), "not for the coder\n", { mode: 0o644 });
	const tmpfs = [...FRESH_TMPFS, coveredDir];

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

	// A host the sandbox must not reach, on the service's own loopback: inside a network namespace, 127.0.0.1 is the
	// sandbox's own, where nothing listens. It answers whether or not the runner has a route to the internet.
	const fixture = net.createServer((socket) => socket.end());
	await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
	const targets = [{ host: "127.0.0.1", port: fixture.address().port }];

	const sandbox = createSandbox({ paths, spriteSocket, tmpfs, networkTargets: targets });
	await sandbox.init();
	Object.assign(ctx, { root, paths, configDir, secretPath, configPath, planted, spriteSocket, sprite, upstream, proxy, sandbox, coveredDir, tmpfs, fixture, targets });
});

after(async () => {
	if (skip || !ctx.sandbox) return;
	await ctx.proxy.close();
	await new Promise((resolve) => ctx.sprite.close(resolve));
	await new Promise((resolve) => ctx.upstream.close(resolve));
	await new Promise((resolve) => ctx.fixture.close(resolve));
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

test("a sandboxed command keeps exit 143 numeric and passes a signal through", { skip: skip ?? false }, async () => {
	const exited = await inSandbox(ctx.sandbox, "/bin/sh", ["-c", "exit 143"]);
	assert.equal(exited.exitCode, 143);
	assert.equal(exited.signal, null);
	const killed = await inSandbox(ctx.sandbox, "/bin/sh", ["-c", "kill -TERM $$"]);
	assert.equal(killed.exitCode, null);
	assert.equal(killed.signal, "SIGTERM");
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

test("a test run cannot reach the proxy socket at all, and a coder run reaches the proxy through it", { skip: skip ?? false }, async () => {
	const node = process.execPath;
	const ping = `require("node:http").get({ socketPath: process.argv[1], path: ${JSON.stringify(PROXY_PING_PATH)} }, (r) => { console.log(r.statusCode); process.exit(0); }).on("error", (e) => { console.log(e.code); process.exit(3); })`;
	const testRun = await inSandbox(ctx.sandbox, node, ["-e", ping, ctx.paths.proxySocket]);
	assert.equal(testRun.exitCode, 3, `a test run reached the proxy: ${testRun.stdout}${testRun.stderr}`);
	assert.match(testRun.stdout, /ENOENT/);
	const coderRun = await inSandbox(ctx.sandbox, node, ["-e", ping, ctx.paths.proxySocket], { bridge: true });
	assert.equal(coderRun.exitCode, 0, coderRun.stderr);
	assert.equal(coderRun.stdout.trim(), "200");
});

test("setup run again never writes through a link the coder planted in its home", { skip: skip ?? false }, async () => {
	// A file of the service's, which the coder may not change, and a link to it where setup writes the git config.
	const target = path.join(ctx.root, "service-file");
	writeFileSync(target, "untouched\n", { mode: 0o644 });
	const link = path.join(ctx.paths.home, ".gitconfig");
	const { uid, gid } = ctx.sandbox.ids;
	const planted = spawnSync("sudo", ["-n", "setpriv", `--reuid=${uid}`, `--regid=${gid}`, "--clear-groups", "--", "ln", "-sfn", target, link]);
	assert.equal(planted.status, 0, String(planted.stderr));
	await setupSandbox({ coderKind: "edit-loop", recordPath: path.join(ctx.configDir, "sandbox.json"), paths: ctx.paths });
	assert.equal(readFileSync(target, "utf8"), "untouched\n");
	assert.equal(statSync(target).uid, process.getuid(), "the file is still the service's");
	// The coder's home is closed to the service, so root looks at what is there now.
	const kind = spawnSync("sudo", ["-n", "stat", "-c", "%F %U", link], { encoding: "utf8" });
	assert.equal(kind.stdout.trim(), `regular file ${CODER_USER}`);
	const text = spawnSync("sudo", ["-n", "cat", link], { encoding: "utf8" });
	assert.match(text.stdout, /directory = \*/);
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

// ---- break checks: each guard taken away once, alone, and the self-test names exactly that guard ----

async function brokenSelfTest(options) {
	const sandbox = createSandbox({ paths: ctx.paths, spriteSocket: ctx.spriteSocket, tmpfs: ctx.tmpfs, networkTargets: ctx.targets, ...options });
	await sandbox.init();
	const result = await sandbox.selfTest({ secretPath: ctx.secretPath, configPath: ctx.configPath });
	spawnSync("sudo", ["-n", "pkill", "-KILL", "-u", CODER_USER]);
	for (const check of result.checks.filter((c) => !c.ok)) console.log(`break check: FAIL ${check.name} (${check.detail})`);
	return {
		ok: result.ok,
		failed: result.checks.filter((check) => !check.ok).map((check) => check.name),
		detail: (name) => result.checks.find((check) => check.name === name)?.detail ?? "",
	};
}

/** The coder's launch script with the test's own stand-ins, then changed by `edit`. */
const script = (edit = (text) => text, tmpfs = ctx.tmpfs) => edit(launchScript({ spriteSocket: ctx.spriteSocket, tmpfs }));
const without = (pattern) => (text) =>
	text
		.split("\n")
		.filter((line) => !pattern.test(line))
		.join("\n");
const NETWORK = "a TCP connect to api.sprites.dev:443 fails";
const noLookup = async () => Promise.reject(Object.assign(new Error("no DNS"), { code: "EAI_AGAIN" }));

test("break check: with every guard in place and the test's own stand-ins, nothing fails", { skip: skip ?? false }, async () => {
	const result = await brokenSelfTest({});
	assert.deepEqual(result.failed, []);
});

test("break check: without the network namespace, the self-test reaches the fixture and refuses", { skip: skip ?? false }, async () => {
	// No lookup outside: the only place that answers is the fixture, so the result does not depend on the internet.
	const result = await brokenSelfTest({ unshareFlags: UNSHARE_FLAGS.filter((flag) => flag !== "--net"), lookup: noLookup });
	assert.deepEqual(result.failed, [NETWORK]);
	assert.match(result.detail(NETWORK), new RegExp(`127\\.0\\.0\\.1:${ctx.targets[0].port}: it connected`));
	assert.match(result.detail(NETWORK), /interfaces outside loopback/);
});

test("break check: without the network namespace and with no lookup outside, the interfaces alone make it refuse", { skip: skip ?? false }, async () => {
	const result = await brokenSelfTest({ unshareFlags: UNSHARE_FLAGS.filter((flag) => flag !== "--net"), networkTargets: [], lookup: noLookup });
	assert.deepEqual(result.failed, [NETWORK]);
	assert.match(result.detail(NETWORK), /interfaces outside loopback/);
});

test("break check: dropped to another unprivileged uid, and only that, the self-test refuses on identity alone", { skip: skip ?? false }, async () => {
	// Every other guard stays: the coder's gid, no groups, no-new-privs, every mount. Only the uid is another one, so
	// the probe must run to the end and pass every other check. An aborted probe fails every check, and this test.
	const nobody = spawnSync("id", ["-u", "nobody"], { encoding: "utf8" });
	const other = nobody.status === 0 ? Number(nobody.stdout.trim()) : 65534;
	assert.ok(Number.isInteger(other) && other > 0, `no unprivileged uid to use: ${nobody.stdout}${nobody.stderr}`);
	assert.notEqual(other, ctx.sandbox.ids.uid);
	assert.notEqual(other, process.getuid());
	const edited = script((text) => text.replace('`--reuid=${uid}`', `"--reuid=${other}"`));
	assert.ok(edited.includes(`"--reuid=${other}", \`--regid=\${gid}\`, "--clear-groups", "--no-new-privs"`), "only the uid changed");
	const result = await brokenSelfTest({ script: edited });
	assert.deepEqual(result.failed, [`runs as ${CODER_USER}`]);
	assert.equal(result.detail(`runs as ${CODER_USER}`), `uid ${other}`);
});

test("break check: keeping root's groups, and only that, the self-test refuses", { skip: skip ?? false }, async () => {
	// setpriv needs a choice of groups with --regid, so the break is to keep the caller's: root's.
	const result = await brokenSelfTest({ script: script((text) => text.replace("--clear-groups", "--keep-groups")) });
	assert.deepEqual(result.failed, ["no supplementary groups"]);
});

test("break check: without no-new-privs, and only that, the self-test refuses", { skip: skip ?? false }, async () => {
	const result = await brokenSelfTest({ script: script((text) => text.replace('"--no-new-privs", ', "")) });
	assert.deepEqual(result.failed, ["no new privileges"]);
});

test("break check: without the fresh tmpfs over a Sprite mount, the self-test refuses", { skip: skip ?? false }, async () => {
	// The launcher covers the usual list; the probe also looks at the stand-in, which keeps its file.
	const result = await brokenSelfTest({ script: script(undefined, FRESH_TMPFS) });
	assert.deepEqual(result.failed, ["the Sprite mounts are covered by an empty tmpfs"]);
	assert.ok(result.detail("the Sprite mounts are covered by an empty tmpfs").includes(`${ctx.coveredDir} is not a tmpfs mount`));
});

test("break check: without the socket mask, the self-test refuses", { skip: skip ?? false }, async () => {
	const result = await brokenSelfTest({ script: script(without(/--bind \/dev\/null/)) });
	assert.deepEqual(result.failed, ["a request to the management socket fails"]);
});

test("break check: without the model proxy, the self-test refuses", { skip: skip ?? false }, async () => {
	const result = await brokenSelfTest({ paths: { ...ctx.paths, proxySocket: path.join(ctx.paths.socketDir, "nothing-here.sock") } });
	assert.deepEqual(result.failed, ["a request through the bridge reaches the model proxy"]);
});

// Last: when this guard is gone, the mounts the launcher makes reach the host. They are only the test's own stand-ins,
// and they are undone afterwards.
test("break check: with mounts shared with the host, the self-test refuses", { skip: skip ?? false }, async (t) => {
	const rootLine = readFileSync("/proc/self/mountinfo", "utf8").split("\n").find((line) => line.split(" ")[4] === "/") ?? "";
	if (!/ shared:\d+/.test(rootLine)) {
		console.log("night-shift sandbox break check skipped: the host's / is not a shared mount here, so a missing private mount cannot show");
		t.skip("the host's / is not a shared mount here");
		return;
	}
	const covered = [ctx.coveredDir];
	const runDir = path.join(ctx.root, "run-shared-mount-check");
	mkdirSync(runDir, { mode: 0o755 });
	try {
		const result = await brokenSelfTest({
			// util-linux makes a new mount namespace private by itself; "unchanged" takes that away as well. The
			// launcher's signal file has its own stand-in here, so nothing creates it in the host's /run.
			unshareFlags: [...UNSHARE_FLAGS, "--propagation", "unchanged"],
			script: without(/--make-rprivate/)(launchScript({ spriteSocket: ctx.spriteSocket, tmpfs: covered, runDir })),
			tmpfs: covered,
		});
		assert.deepEqual(result.failed, ["every mount is private to the sandbox"]);
	} finally {
		for (const point of [ctx.coveredDir, ctx.spriteSocket]) {
			for (let i = 0; i < 5 && spawnSync("sudo", ["-n", "umount", "-l", point]).status === 0; i++) {
				// A mount that reached the host is undone.
			}
		}
	}
});
