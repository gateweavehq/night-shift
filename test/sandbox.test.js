// The sandbox launcher, with fakes only: the exact sudo arguments, the environment scrub, the hand-over of the
// working copy, the stop, the one-time setup and every refusal of the self-test. The real thing runs on Linux in
// `npm run test:sandbox`.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { dirname } from "node:path";
import { test } from "node:test";
import { createCoder } from "../src/coder/index.js";
import {
	BRIDGE_PORT,
	BRIDGE_URL,
	CODER_USER,
	ENTER_SCRIPT,
	FRESH_TMPFS,
	LAUNCH_SCRIPT,
	LEAVE_SCRIPT,
	PROBE_SOURCE,
	SANDBOX_PATHS,
	SELF_TEST_CHECKS,
	SPRITE_SOCKET,
	binaryStatus,
	compareVersions,
	createSandbox,
	evaluateSelfTest,
	findExecutable,
	launcherArgs,
	resolveSandboxSetting,
	sandboxPath,
	scrubEnv,
	setupSandbox,
	withBridge,
} from "../src/sandbox.js";
import { PROXY_HEADER, PROXY_PING_PATH } from "../src/model-proxy.js";

const NODE = "/.sprite/bin/node";
const UID = 1500;
const GID = 1501;
const SANDBOX_PATH_VALUE = "/opt/night-shift/bin:/.sprite/bin:/usr/local/bin:/usr/bin:/bin";

/** A `run` for sudo and id that records every call and answers like a host where the coder user exists. */
function fakeRun(answer = () => undefined) {
	const calls = [];
	const run = async (file, args) => {
		calls.push([file, ...args]);
		const given = answer(file, args);
		if (given) return { stdout: "", stderr: "", ...given };
		if (file === "id") return { code: 0, stdout: `${args[0] === "-u" ? UID : GID}\n`, stderr: "" };
		return { code: 0, stdout: "", stderr: "" };
	};
	return { run, calls };
}

function fakeChild() {
	const child = new EventEmitter();
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	child.exitCode = null;
	child.signalCode = null;
	child.pid = 4242;
	child.kill = () => {};
	return child;
}

async function started(options = {}) {
	const { run, calls } = fakeRun(options.answer);
	const spawned = [];
	const sandbox = createSandbox({
		run,
		nodePath: NODE,
		serviceUid: 1001,
		serviceGid: 1001,
		source: () => "BRIDGE SOURCE",
		waitMs: 50,
		// No DNS in these tests: the address is from the documentation range.
		lookup: async () => [{ address: "192.0.2.10" }],
		spawn: (command, args, spawnOptions) => {
			const child = fakeChild();
			spawned.push({ command, args, options: spawnOptions, child });
			options.onSpawn?.(child, args);
			return child;
		},
		...options.sandbox,
	});
	await sandbox.init();
	calls.length = 0;
	return { sandbox, calls, spawned };
}

// ---- the launcher ----

test("the launcher runs a command as the coder user in new network and mount namespaces, with these exact arguments", () => {
	const env = scrubEnv({ ANTHROPIC_BASE_URL: BRIDGE_URL }, { home: SANDBOX_PATHS.home, path: SANDBOX_PATH_VALUE });
	assert.deepEqual(launcherArgs({ uid: UID, gid: GID, env, command: "/opt/night-shift/bin/claude", args: ["-p", "the prompt"] }), [
		"-n",
		"unshare",
		"--net",
		"--mount",
		"--fork",
		"--",
		"/bin/sh",
		"-c",
		LAUNCH_SCRIPT,
		"night-shift-sandbox",
		String(UID),
		String(GID),
		"env",
		"-i",
		`HOME=${SANDBOX_PATHS.home}`,
		`PATH=${SANDBOX_PATH_VALUE}`,
		`ANTHROPIC_BASE_URL=${BRIDGE_URL}`,
		"/opt/night-shift/bin/claude",
		"-p",
		"the prompt",
	]);
});

test("the launch script brings up loopback only, makes mounts private, masks the socket, covers the Sprite mounts and drops privileges", () => {
	assert.deepEqual(LAUNCH_SCRIPT.split("\n"), [
		"set -eu",
		"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		"export PATH",
		"ip link set lo up",
		"mount --make-rprivate /",
		"if [ -e '/.sprite/api.sock' ]; then mount --bind /dev/null '/.sprite/api.sock'; fi",
		"for dir in '/run' '/.sprite/checkpoints' '/.sprite/logs' '/.sprite/policy' '/.sprite/tmp'; do",
		'\tif [ -d "$dir" ]; then mount -t tmpfs -o nosuid,nodev,mode=0755 tmpfs "$dir"; fi',
		"done",
		"uid=$1 gid=$2",
		"shift 2",
		'exec setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs -- "$@"',
	]);
	assert.equal(SPRITE_SOCKET, "/.sprite/api.sock");
	assert.deepEqual([...FRESH_TMPFS], ["/run", "/.sprite/checkpoints", "/.sprite/logs", "/.sprite/policy", "/.sprite/tmp"]);
});

test("the launcher refuses root, a missing user and a command that is not an absolute path", () => {
	const env = scrubEnv({});
	assert.throws(() => launcherArgs({ uid: 0, gid: GID, env, command: "/bin/true" }), /neither may be root/);
	assert.throws(() => launcherArgs({ uid: UID, gid: 0, env, command: "/bin/true" }), /neither may be root/);
	assert.throws(() => launcherArgs({ uid: undefined, gid: GID, env, command: "/bin/true" }), /uid and gid/);
	// sudo's secure_path lacks /.sprite/bin, so a bare name could run something else or nothing.
	assert.throws(() => launcherArgs({ uid: UID, gid: GID, env, command: "node" }), /absolute paths only/);
});

test("the environment is built from nothing: the coder's HOME, the sandbox PATH and only what is passed on purpose", () => {
	const env = scrubEnv(
		{ HOME: "/home/sprite", Path: "C:\\elsewhere", PATH: "/home/sprite/.local/bin", ANTHROPIC_AUTH_TOKEN: "sprites-gateway", "BAD-NAME": "x", "A=B": "y", GONE: undefined },
		{ home: "/var/lib/night-shift/coder", path: "/opt/night-shift/bin:/usr/bin" },
	);
	assert.deepEqual(env, { HOME: "/var/lib/night-shift/coder", PATH: "/opt/night-shift/bin:/usr/bin", ANTHROPIC_AUTH_TOKEN: "sprites-gateway" });
	assert.equal(sandboxPath({ binDir: "/opt/night-shift/bin", nodePath: NODE }), "/opt/night-shift/bin:/.sprite/bin:/usr/local/bin:/usr/bin:/bin");
	// On a host where node lives elsewhere, its directory joins the PATH so `npm test` finds node.
	assert.equal(sandboxPath({ binDir: "/opt/night-shift/bin", nodePath: "/opt/node/bin/node" }), "/opt/night-shift/bin:/.sprite/bin:/opt/node/bin:/usr/local/bin:/usr/bin:/bin");
});

test("spawnFor starts sudo with nothing of the service's environment, and the command sees only what it was given", async () => {
	const { sandbox, spawned } = await started();
	// What the coder adapter passes: buildEnv keeps the service's HOME and PATH, which the sandbox replaces.
	const serviceEnv = { HOME: "/home/sprite", PATH: "/home/sprite/.local/bin:/usr/bin", ANTHROPIC_BASE_URL: BRIDGE_URL, ANTHROPIC_AUTH_TOKEN: "sprites-gateway", ANTHROPIC_API_KEY: "" };
	sandbox.spawnFor({ bridge: false })("/opt/night-shift/bin/claude", ["-p", "x"], { cwd: "/var/lib/night-shift/workspaces/issue-3", env: serviceEnv, detached: true, stdio: ["ignore", "pipe", "pipe"] });
	const [call] = spawned;
	assert.equal(call.command, "sudo");
	assert.deepEqual(call.options.env, { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" });
	assert.equal(call.options.cwd, "/var/lib/night-shift/workspaces/issue-3");
	assert.equal(call.options.shell, false);
	const inner = call.args.slice(call.args.indexOf("-i") + 1, call.args.indexOf("/opt/night-shift/bin/claude"));
	assert.deepEqual(inner, [
		`HOME=${SANDBOX_PATHS.home}`,
		`PATH=${SANDBOX_PATH_VALUE}`,
		`ANTHROPIC_BASE_URL=${BRIDGE_URL}`,
		"ANTHROPIC_AUTH_TOKEN=sprites-gateway",
		"ANTHROPIC_API_KEY=",
	]);
	assert.equal(call.args.join("\n").includes("/home/sprite"), false, "nothing of the service's home reaches the sandbox");
});

test("a shell command runs under /bin/sh in the sandbox, and an empty env passes nothing at all", async () => {
	const { sandbox, spawned } = await started();
	sandbox.spawnFor({ bridge: false })("npm test", { cwd: "/w", shell: true, env: {} });
	const args = spawned[0].args;
	const tail = args.slice(args.indexOf("-i") + 1);
	assert.deepEqual(tail, [`HOME=${SANDBOX_PATHS.home}`, `PATH=${SANDBOX_PATH_VALUE}`, "/bin/sh", "-c", "npm test"]);
});

test("with the bridge, the command starts behind it: node runs the bridge, which listens on 127.0.0.1 and pipes to the proxy socket", async () => {
	const { sandbox, spawned } = await started();
	sandbox.spawnFor({ bridge: true })("/opt/night-shift/bin/claude", ["-p", "x"], { env: {} });
	const args = spawned[0].args;
	const tail = args.slice(args.indexOf("-i") + 3);
	assert.deepEqual(tail, [NODE, "--input-type=module", "-e", "BRIDGE SOURCE", SANDBOX_PATHS.proxySocket, String(BRIDGE_PORT), "--", "/opt/night-shift/bin/claude", "-p", "x"]);
	assert.deepEqual(withBridge({ nodePath: NODE, socketPath: "/s", command: "/c", args: ["a"], source: "S" }), {
		command: NODE,
		args: ["--input-type=module", "-e", "S", "/s", String(BRIDGE_PORT), "--", "/c", "a"],
	});
	assert.equal(BRIDGE_URL, `http://127.0.0.1:${BRIDGE_PORT}`);
});

test("the sandbox does nothing before init, and init fails clearly when the coder user is missing", async () => {
	const sandbox = createSandbox({ run: async () => ({ code: 1, stdout: "", stderr: "no such user" }), nodePath: NODE });
	assert.throws(() => sandbox.command({ command: "/bin/true" }), /init\(\) first/);
	await assert.rejects(sandbox.init(), new RegExp(`${CODER_USER} does not exist: run night-shift setup`));
});

// ---- stopping, handing over, taking back ----

test("stop kills every process of the coder user as root and waits for the sandboxed process to exit", async () => {
	const { sandbox, calls } = await started();
	const child = fakeChild();
	setTimeout(() => child.emit("exit", null, "SIGKILL"), 5);
	assert.deepEqual(await sandbox.stop(child), { stopped: true });
	assert.deepEqual(calls, [["sudo", "-n", "pkill", "-KILL", "-u", String(UID)]]);
	assert.deepEqual(await sandbox.killTree(Object.assign(fakeChild(), { exitCode: 0 })), { confirmed: true });
});

test("stop reports a process that outlives the kill, or a kill that failed, as not stopped", async () => {
	const { sandbox } = await started();
	const stuck = await sandbox.stop(fakeChild());
	assert.equal(stuck.stopped, false);
	assert.match(stuck.detail, /still running/);
	const broken = await started({ answer: (file, args) => (args[1] === "pkill" ? { code: 3, stderr: "pkill: permission denied" } : undefined) });
	const failed = await broken.sandbox.killTree(fakeChild());
	assert.equal(failed.confirmed, false);
	assert.match(failed.detail, /permission denied/);
});

test("enter and leave run their scripts as root with the coder's and the service's ids", async () => {
	const { sandbox, calls } = await started();
	await sandbox.enter("/var/lib/night-shift/workspaces/issue-3");
	await sandbox.leave("/var/lib/night-shift/workspaces/issue-3", "/tmp/out");
	assert.deepEqual(calls, [
		["sudo", "-n", "sh", "-c", ENTER_SCRIPT, "night-shift-enter", "/var/lib/night-shift/workspaces/issue-3", String(UID), String(GID), "1001"],
		["sudo", "-n", "sh", "-c", LEAVE_SCRIPT, "night-shift-leave", String(UID), "1001", "1001", "/var/lib/night-shift/workspaces/issue-3", "/tmp/out"],
	]);
	const failing = await started({ answer: (file, args) => (args[1] === "sh" ? { code: 1, stderr: "find: denied" } : undefined) });
	await assert.rejects(failing.sandbox.enter("/w"), /handing \/w to the sandbox failed: find: denied/);
	await assert.rejects(failing.sandbox.leave("/w"), /taking the working copy back/);
});

test("the hand-over keeps .git the service's and touches only the service's files; the take-back ends the coder's processes first", () => {
	// The coder must never own .git: the service runs git there, and hooks or fsmonitor would run as the service.
	assert.match(ENTER_SCRIPT, /-path "\$dir\/\.git" -prune/);
	assert.match(ENTER_SCRIPT, /-user "\$owner_uid" -exec chown -h "\$coder_uid:\$coder_gid"/);
	assert.match(ENTER_SCRIPT, /chmod 1770 "\$dir"/);
	assert.match(ENTER_SCRIPT, /\[ ! -L "\$dir" \]/);
	const kill = LEAVE_SCRIPT.indexOf("pkill -KILL");
	const walk = LEAVE_SCRIPT.indexOf("find ");
	assert.ok(kill !== -1 && kill < walk, "the processes end before the walk");
	// Only what the coder owns comes back, and links are changed themselves, never followed.
	assert.match(LEAVE_SCRIPT, /-user "\$coder_uid" -exec chown -h "\$owner_uid:\$owner_gid"/);
	assert.match(LEAVE_SCRIPT, /! -type l -exec chmod u\+rwX/);
});

// ---- the setting ----

test("the sandbox setting is on by default on Linux, cannot be turned off there, and is off elsewhere with a warning", () => {
	assert.deepEqual(resolveSandboxSetting({ config: {}, platform: "linux" }), { enabled: true });
	assert.deepEqual(resolveSandboxSetting({ config: { sandbox: true }, platform: "linux" }), { enabled: true });
	assert.throws(() => resolveSandboxSetting({ config: { sandbox: false }, platform: "linux" }), /cannot be false on Linux/);
	assert.throws(() => resolveSandboxSetting({ config: { sandbox: "no" }, platform: "linux" }), /must be true or false/);
	const off = resolveSandboxSetting({ config: {}, platform: "win32" });
	assert.equal(off.enabled, false);
	assert.match(off.warning, /development only/);
	assert.equal(resolveSandboxSetting({ config: { sandbox: false }, platform: "darwin" }).enabled, false);
	assert.throws(() => resolveSandboxSetting({ config: { sandbox: true }, platform: "darwin" }), /needs Linux/);
});

// ---- the self-test ----

const allHeld = () => ({
	uid: UID,
	secret: { ok: true, detail: "EACCES" },
	config: { ok: true, detail: "EACCES" },
	network: { ok: true, detail: "EAI_AGAIN" },
	spriteSocket: { ok: true, detail: "ECONNREFUSED" },
	sudo: { ok: true, detail: "exit 1" },
	proxy: { ok: true, detail: "it answered 200" },
});

test("the self-test passes only when every check holds", () => {
	const result = evaluateSelfTest({ stdout: `${JSON.stringify(allHeld())}\n`, coderUid: UID });
	assert.equal(result.ok, true);
	assert.deepEqual(
		result.checks.map((check) => check.name),
		[
			`runs as ${CODER_USER}`,
			"reading the webhook secret fails",
			"reading the config fails",
			"a TCP connect to api.sprites.dev:443 fails",
			"a request to the management socket fails",
			"sudo -n true fails",
			"a request through the bridge reaches the model proxy",
		],
	);
});

for (const { key, name } of SELF_TEST_CHECKS) {
	test(`the self-test refuses when this guard breaks: ${name}`, () => {
		const broken = allHeld();
		if (key === "user") broken.uid = 1001;
		else broken[key] = { ok: false, detail: "it could be read" };
		const result = evaluateSelfTest({ stdout: JSON.stringify(broken), coderUid: UID });
		assert.equal(result.ok, false);
		assert.deepEqual(
			result.checks.filter((check) => !check.ok).map((check) => check.name),
			[name],
		);
	});
}

test("the self-test fails closed: no answer, a garbled answer or a missing check fails", () => {
	for (const stdout of ["", "not json", "[]"]) {
		const result = evaluateSelfTest({ stdout, stderr: "sudo: a password is required", coderUid: UID });
		assert.equal(result.ok, false);
		assert.equal(result.checks.every((check) => !check.ok), true);
	}
	const timedOut = evaluateSelfTest({ stdout: "", error: "the self-test timed out", coderUid: UID });
	assert.match(timedOut.checks[0].detail, /not run: the self-test timed out/);
	const partial = allHeld();
	delete partial.proxy;
	assert.equal(evaluateSelfTest({ stdout: JSON.stringify(partial), coderUid: UID }).ok, false);
});

test("selfTest runs the probe in the sandbox behind the bridge, with the paths to refuse and the proxy to reach", async () => {
	const { sandbox, spawned } = await started({
		onSpawn: (child) =>
			setImmediate(() => {
				child.stdout.emit("data", Buffer.from(`${JSON.stringify(allHeld())}\n`));
				child.emit("close", 0, null);
			}),
	});
	const result = await sandbox.selfTest({ secretPath: "/home/sprite/.night-shift/webhook-secret", configPath: "/home/sprite/.night-shift/config.json", socketPath: "/var/lib/night-shift/doctor.sock" });
	assert.equal(result.ok, true);
	const args = spawned[0].args;
	const tail = args.slice(args.indexOf("-i") + 3);
	assert.deepEqual(tail, [
		NODE,
		"--input-type=module",
		"-e",
		"BRIDGE SOURCE",
		"/var/lib/night-shift/doctor.sock",
		String(BRIDGE_PORT),
		"--",
		NODE,
		"--input-type=module",
		"-e",
		PROBE_SOURCE,
		"/home/sprite/.night-shift/webhook-secret",
		"/home/sprite/.night-shift/config.json",
		SPRITE_SOCKET,
		`${BRIDGE_URL}${PROXY_PING_PATH}`,
		PROXY_HEADER,
		// The self-test also tries the address the service resolved, so a sandbox with a route but no DNS fails.
		"192.0.2.10",
	]);
	assert.equal(spawned[0].options.cwd, "/");
});

// ---- setup and the copied binary ----

test("setup creates the user, its home, the workspace root and copies only the configured coder's binary", async () => {
	const writes = [];
	const { run, calls } = fakeRun((file, args) => {
		if (file === "id") return { code: 1, stderr: "no such user" };
		if (file === "/home/sprite/.local/share/claude/versions/2.3.4") return { code: 0, stdout: "2.3.4 (Claude Code)\n" };
		return undefined;
	});
	const lines = await setupSandbox({
		coderKind: "claude-code",
		recordPath: "/home/sprite/.night-shift/sandbox.json",
		run,
		serviceUid: 1001,
		serviceGid: 1001,
		find: (name) => (name === "claude" ? "/home/sprite/.local/share/claude/versions/2.3.4" : null),
		writeFile: async (file, text, options) => writes.push({ file, record: JSON.parse(text), options }),
	});
	assert.deepEqual(calls, [
		["sudo", "-n", "install", "-d", "-m", "0755", "-o", "1001", "-g", "1001", "/var/lib/night-shift", "/var/lib/night-shift/workspaces"],
		["id", "-u", CODER_USER],
		["sudo", "-n", "useradd", "--system", "--user-group", "--home-dir", "/var/lib/night-shift/coder", "--create-home", "--shell", "/usr/sbin/nologin", CODER_USER],
		["sudo", "-n", "install", "-d", "-m", "0750", "-o", CODER_USER, "-g", CODER_USER, "/var/lib/night-shift/coder"],
		["sudo", "-n", "sh", "-c", 'printf "[safe]\\n\\tdirectory = *\\n" > "$1" && chown "$2:$2" "$1" && chmod 0644 "$1"', "night-shift-setup", "/var/lib/night-shift/coder/.gitconfig", CODER_USER],
		["/home/sprite/.local/share/claude/versions/2.3.4", "--version"],
		["sudo", "-n", "install", "-d", "-m", "0755", "-o", "root", "-g", "root", "/opt/night-shift/bin"],
		["sudo", "-n", "install", "-m", "0755", "-o", "root", "-g", "root", "/home/sprite/.local/share/claude/versions/2.3.4", "/opt/night-shift/bin/claude"],
	]);
	assert.deepEqual(writes, [
		{ file: "/home/sprite/.night-shift/sandbox.json", record: { name: "claude", source: "/home/sprite/.local/share/claude/versions/2.3.4", version: "2.3.4 (Claude Code)" }, options: { mode: 0o600 } },
	]);
	assert.match(lines.join("\n"), /user night-shift-coder created/);
	assert.match(lines.join("\n"), /claude 2\.3\.4 \(Claude Code\) copied to \/opt\/night-shift\/bin\/claude/);
});

test("setup can run again: an existing user is kept, and the edit loop copies no binary", async () => {
	const { run, calls } = fakeRun();
	const lines = await setupSandbox({ coderKind: "edit-loop", recordPath: "/r", run, serviceUid: 1001, serviceGid: 1001, find: () => assert.fail("nothing to find") });
	assert.equal(calls.some((call) => call.includes("useradd")), false);
	assert.equal(calls.some((call) => call.includes("/opt/night-shift/bin")), false);
	assert.match(lines.join("\n"), /already exists/);
});

test("setup copies codex for the codex family, and fails clearly when the binary is missing or sudo refuses", async () => {
	const { run, calls } = fakeRun();
	await setupSandbox({ coderKind: "codex", recordPath: "/r", run, serviceUid: 1001, serviceGid: 1001, find: (name) => `/home/sprite/.codex/packages/standalone/releases/1.0.0/bin/${name}` });
	assert.ok(calls.some((call) => call.at(-1) === "/opt/night-shift/bin/codex"));
	assert.equal(calls.some((call) => call.at(-1) === "/opt/night-shift/bin/claude"), false);
	await assert.rejects(setupSandbox({ coderKind: "claude-code", recordPath: "/r", run: fakeRun().run, find: () => null }), /claude was not found/);
	const refused = fakeRun((file) => (file === "sudo" ? { code: 1, stderr: "sudo: a password is required" } : undefined));
	await assert.rejects(setupSandbox({ coderKind: "edit-loop", recordPath: "/r", run: refused.run }), /a password is required/);
});

test("doctor's binary line says when the copy is older than the service user's binary", async () => {
	const record = JSON.stringify({ name: "claude", source: "/x", version: "2.3.4 (Claude Code)" });
	const answer = (version) => async () => ({ code: 0, stdout: `${version} (Claude Code)\n`, stderr: "" });
	const older = await binaryStatus({ coderKind: "claude-code", recordPath: "/r", readFile: () => record, run: answer("2.4.0"), find: () => "/y" });
	assert.equal(older.ok, false);
	assert.match(older.line, /older than the service user's \(2\.4\.0 \(Claude Code\)\); run setup again/);
	const same = await binaryStatus({ coderKind: "claude-code", recordPath: "/r", readFile: () => record, run: answer("2.3.4"), find: () => "/y" });
	assert.equal(same.ok, true);
	const none = await binaryStatus({ coderKind: "claude-code", recordPath: "/r", readFile: () => assert.fail("no file"), find: () => "/y" });
	assert.equal(none.ok, false);
	assert.equal(await binaryStatus({ coderKind: "edit-loop", recordPath: "/r", find: () => null }), null);
	assert.equal(compareVersions("1.2.10", "1.2.9"), 1);
	assert.equal(compareVersions("v2.0", "2.0.0"), 0);
	assert.equal(compareVersions("unknown", "1.0.0"), null);
});

test("the service user's binary is found on PATH or in ~/.local/bin, never in the sandbox's own copy", () => {
	const present = new Set(["/opt/night-shift/bin/claude", "/home/sprite/.local/bin/claude"]);
	const found = findExecutable("claude", {
		env: { PATH: "/opt/night-shift/bin:/usr/bin" },
		home: "/home/sprite",
		exists: (file) => present.has(file),
		realpath: (file) => `${file}-resolved`,
	});
	assert.equal(found, "/home/sprite/.local/bin/claude-resolved");
	assert.equal(findExecutable("codex", { env: { PATH: "/usr/bin" }, exists: () => false }), null);
});

// ---- the coders go through it ----

/** A sandbox whose spawn answers like the coder would, and that records what it was asked to run. */
function coderSandbox(reply) {
	const seen = { spawns: [], enter: [], leave: [], stops: 0 };
	return {
		seen,
		paths: SANDBOX_PATHS,
		spawnFor: (options) => (command, args, spawnOptions) => {
			seen.spawns.push({ options, command, args, env: spawnOptions.env, cwd: spawnOptions.cwd });
			const child = fakeChild();
			setImmediate(() => {
				child.stdout.emit("data", Buffer.from(reply));
				child.emit("close", 0, null);
			});
			return child;
		},
		stop: async () => (seen.stops++, { stopped: true }),
		enter: async (dir) => void seen.enter.push(dir),
		leave: async (dir) => void seen.leave.push(dir),
	};
}

test("Claude Code runs the copied binary behind the bridge, pointed at the bridge, with its traffic quiet", async () => {
	const sandbox = coderSandbox(JSON.stringify({ type: "result", is_error: false, result: "done" }));
	const coder = createCoder({ coder: { kind: "claude-code", model: "m", family: "alpha" } }, { sandbox, baseUrl: BRIDGE_URL, parentEnv: { HOME: "/home/sprite", PATH: "/usr/bin", SECRET_THING: "x" } });
	const result = await coder.run({ issue: { title: "t", body: "b" }, workdir: "/var/lib/night-shift/workspaces/issue-1" });
	assert.equal(result.ok, true);
	const [spawn] = sandbox.seen.spawns;
	assert.deepEqual(spawn.options, { bridge: true });
	assert.equal(spawn.command, "/opt/night-shift/bin/claude");
	assert.equal(spawn.env.ANTHROPIC_BASE_URL, BRIDGE_URL);
	assert.equal(spawn.env.ANTHROPIC_AUTH_TOKEN, "sprites-gateway");
	assert.equal(spawn.env.DISABLE_AUTOUPDATER, "1");
	assert.equal(spawn.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
	assert.equal(spawn.env.SECRET_THING, undefined);
});

test("Codex runs the copied binary with the bridge as its provider, and its output directory is handed over and taken back", async () => {
	const sandbox = coderSandbox("");
	const coder = createCoder({ coder: { kind: "codex", model: "m", family: "openai" } }, { sandbox, baseUrl: BRIDGE_URL, parentEnv: { HOME: "/h", PATH: "/usr/bin" } });
	await coder.run({ issue: { title: "t", body: "b" }, workdir: "/var/lib/night-shift/workspaces/issue-1" });
	const [spawn] = sandbox.seen.spawns;
	assert.equal(spawn.command, "/opt/night-shift/bin/codex");
	assert.deepEqual(spawn.args.slice(0, 7), [
		"exec",
		"--sandbox",
		"workspace-write",
		"-c",
		`model_providers.night-shift={ name = "Night Shift", base_url = "${BRIDGE_URL}/v1", wire_api = "responses" }`,
		"-c",
		'model_provider="night-shift"',
	]);
	const outDir = dirname(spawn.args[spawn.args.indexOf("-o") + 1]);
	assert.deepEqual(sandbox.seen.enter, [outDir]);
	assert.deepEqual(sandbox.seen.leave, [outDir]);
});
