// The sandbox launcher, with fakes only: the exact sudo arguments, the environment scrub, the hand-over of the
// working copy, the stop, the one-time setup and every refusal of the self-test. The real thing runs on Linux in
// `npm run test:sandbox`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createCoder } from "../src/coder/index.js";
import {
	BRIDGE_PORT,
	BRIDGE_URL,
	CODER_USER,
	ENTER_SCRIPT,
	FRESH_TMPFS,
	GITCONFIG_SCRIPT,
	LAUNCH_SCRIPT,
	LEAVE_SCRIPT,
	PROBE_SOURCE,
	SANDBOX_PATHS,
	SELF_TEST_CHECKS,
	SIGNAL_FORWARD_SOURCE,
	SPRITE_SOCKET,
	binaryStatus,
	compareVersions,
	createSandbox,
	evaluateSelfTest,
	findExecutable,
	launcherArgs,
	launchScript,
	resolveSandboxSetting,
	sandboxPath,
	scrubEnv,
	setupSandbox,
	testLaunchScript,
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
	const quote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;
	assert.equal(
		LAUNCH_SCRIPT,
		[
			"set -eu",
			"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
			"export PATH",
			"ip link set lo up",
			"mount -n --make-rprivate /",
			"if [ -e '/.sprite/api.sock' ]; then mount -n --bind /dev/null '/.sprite/api.sock'; fi",
			"for dir in '/run' '/.sprite/checkpoints' '/.sprite/logs' '/.sprite/policy' '/.sprite/tmp'; do",
			'\tif [ -d "$dir" ]; then mount -n -t tmpfs -o nosuid,nodev,mode=0755 tmpfs "$dir"; fi',
			"done",
			"uid=$1 gid=$2",
			"shift 2",
			`signal_file=${quote("/run/night-shift-signal")}`,
			'rm -f "$signal_file"; exec 3>"$signal_file" 4<"$signal_file"; rm -f "$signal_file"',
			`if ${quote(process.execPath)} --input-type=module -e ${quote(SIGNAL_FORWARD_SOURCE)} -- "$uid" "$gid" "$@" 3>&3 4<&-; then status=0; else status=$?; fi`,
			'if signal=$(cat <&4) && [ -n "$signal" ]; then',
			'	case "$signal" in',
			'		SIGHUP|SIGINT|SIGQUIT|SIGILL|SIGTRAP|SIGABRT|SIGBUS|SIGFPE|SIGKILL|SIGUSR1|SIGSEGV|SIGUSR2|SIGPIPE|SIGALRM|SIGTERM|SIGSTKFLT|SIGXCPU|SIGXFSZ|SIGVTALRM|SIGPROF|SIGSYS) kill -s "${signal#SIG}" $$ ;;',
			'	esac',
			'	exit 128',
			'fi',
			'exit "$status"',
		].join("\n"),
	);
	assert.ok(!LAUNCH_SCRIPT.includes("128 +"));
	assert.equal(SPRITE_SOCKET, "/.sprite/api.sock");
	assert.deepEqual([...FRESH_TMPFS], ["/run", "/.sprite/checkpoints", "/.sprite/logs", "/.sprite/policy", "/.sprite/tmp"]);
	assert.match(launchScript({ runDir: "/tmp/a run" }), /signal_file='\/tmp\/a run\/night-shift-signal'/);
});

test("the signal forwarder keeps exit 143 numeric and reports every signal for the shell to pass through", () => {
	if (process.platform === "win32") return;
	const dir = mkdtempSync(join(tmpdir(), "ns-forwarder-"));
	try {
		writeFileSync(join(dir, "setpriv"), readFileSync(new URL("./fakes/setpriv", import.meta.url)), { mode: 0o755 });
		writeFileSync(join(dir, "forwarder.js"), SIGNAL_FORWARD_SOURCE.replace("process.argv.slice(1)", "process.argv.slice(2)"));
		const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
		const shellQuote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;
		const run = (signal) => {
			const target = join(dir, "target with space");
			writeFileSync(target, `#!/bin/sh\n${signal === null ? "exit 143" : `kill -${signal.slice(3)} $$`}\n`, { mode: 0o755 });
			const script = [
				`signal_file=${shellQuote(join(dir, "signal with space"))}`,
				'rm -f "$signal_file"; exec 3>"$signal_file" 4<"$signal_file"; rm -f "$signal_file"',
				`if ${shellQuote(process.execPath)} ${shellQuote(join(dir, "forwarder.js"))} 1000 1000 /bin/sh ${shellQuote(target)} 3>&3 4<&-; then status=0; else status=$?; fi`,
				'if signal=$(cat <&4) && [ -n "$signal" ]; then kill -s "${signal#SIG}" $$; exit 128; fi',
				'exit "$status"',
			].join("\n");
			return spawnSync("/bin/sh", ["-c", script], { env });
		};
		const exited = run(null);
		assert.equal(exited.status, 143);
		assert.equal(exited.signal, null);
		for (const signal of ["SIGTERM", "SIGUSR1", "SIGPIPE"]) {
			const killed = run(signal);
			assert.equal(killed.status, null, signal);
			assert.equal(killed.signal, signal, signal);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a test run gets an empty tmpfs over the proxy's socket directory; a coder run keeps the socket and its bridge", async () => {
	const expected = launchScript({ nodePath: NODE });
	const tests = testLaunchScript({ nodePath: NODE });
	assert.equal(tests, expected.replace("'/.sprite/tmp'; do", `'/.sprite/tmp' '${SANDBOX_PATHS.socketDir}'; do`));
	assert.equal(SANDBOX_PATHS.proxySocket, `${SANDBOX_PATHS.socketDir}/model.sock`);
	const { sandbox, spawned } = await started();
	sandbox.spawnFor({ bridge: false })("/bin/sh", ["-c", "npm test"], { env: {} });
	sandbox.spawnFor({ bridge: true })("/opt/node/bin/claude", [], { env: {} });
	const script = (call) => call.args[call.args.indexOf("-c") + 1];
	assert.equal(script(spawned[0]), tests);
	assert.equal(script(spawned[1]), expected);
	assert.ok(spawned[1].args.includes(SANDBOX_PATHS.proxySocket), "the coder's bridge pipes to the proxy socket");
	assert.equal(spawned[0].args.includes(SANDBOX_PATHS.proxySocket), false, "a test run is not told where the socket is");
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

test("spawnFor leaves a normal exit 143 numeric and listeners can be removed", async () => {
	const { sandbox, spawned } = await started();
	const child = sandbox.spawnFor({ bridge: false })("npm test", { shell: true, env: {} });
	const closed = new Promise((resolve) => child.on("close", (code, signal) => resolve([code, signal])));
	spawned[0].child.emit("close", 143, null);
	assert.deepEqual(await closed, [143, null]);

	let called = 0;
	const listener = () => called++;
	child.on("exit", listener);
	child.off("exit", listener);
	spawned[0].child.emit("exit", 143, null);
	assert.equal(called, 0);
	child.on("exit", listener);
	child.removeListener("exit", listener);
	spawned[0].child.emit("exit", 143, null);
	assert.equal(called, 0);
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
	mounts: { ok: true, detail: "30 mounts, none shared" },
	tmpfs: { ok: true, detail: "/run empty tmpfs" },
	groups: { ok: true, detail: "groups 1501" },
	noNewPrivs: { ok: true, detail: "NoNewPrivs 1" },
});
const clean = { exitCode: 0, signal: null, timedOut: false };

test("the self-test passes only when every check holds", () => {
	const result = evaluateSelfTest({ ...clean, stdout: `${JSON.stringify(allHeld())}\n`, coderUid: UID });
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
			"every mount is private to the sandbox",
			"the Sprite mounts are covered by an empty tmpfs",
			"no supplementary groups",
			"no new privileges",
		],
	);
});

for (const { key, name } of SELF_TEST_CHECKS) {
	test(`the self-test refuses when this guard breaks: ${name}`, () => {
		const broken = allHeld();
		if (key === "user") broken.uid = 1001;
		else broken[key] = { ok: false, detail: "it could be read" };
		const result = evaluateSelfTest({ ...clean, stdout: JSON.stringify(broken), coderUid: UID });
		assert.equal(result.ok, false);
		assert.deepEqual(
			result.checks.filter((check) => !check.ok).map((check) => check.name),
			[name],
		);
	});
}

test("the self-test fails closed: no answer, a garbled answer or a missing check fails", () => {
	for (const stdout of ["", "not json", "[]"]) {
		const result = evaluateSelfTest({ ...clean, stdout, stderr: "sudo: a password is required", coderUid: UID });
		assert.equal(result.ok, false);
		assert.equal(result.checks.every((check) => !check.ok), true);
	}
	const partial = allHeld();
	delete partial.proxy;
	assert.equal(evaluateSelfTest({ ...clean, stdout: JSON.stringify(partial), coderUid: UID }).ok, false);
});

test("the self-test counts the answer only from a probe that exited cleanly, even when the answer is complete", () => {
	const stdout = `${JSON.stringify(allHeld())}\n`;
	/** @type {Array<[object, RegExp]>} */
	const cases = [
		[{ ...clean, timedOut: true, exitCode: null, signal: "SIGKILL" }, /not run: the self-test timed out/],
		[{ ...clean, exitCode: 1 }, /not run: the self-test ended with exit 1/],
		[{ ...clean, exitCode: null, signal: "SIGTERM" }, /not run: the self-test ended with signal SIGTERM/],
		[{ ...clean, error: "spawn sudo ENOENT" }, /not run: spawn sudo ENOENT/],
		// No exit status at all is not a clean exit either.
		[{}, /not run: the self-test ended with exit undefined/],
	];
	for (const [status, detail] of cases) {
		const result = evaluateSelfTest({ ...status, stdout, coderUid: UID });
		assert.equal(result.ok, false);
		assert.equal(result.checks.every((check) => !check.ok), true);
		assert.match(result.checks[0].detail, detail);
	}
	assert.equal(evaluateSelfTest({ ...clean, stdout, coderUid: UID }).ok, true);
});

test("selfTest runs the probe in the sandbox behind the bridge, with the paths to refuse and the proxy to reach", async () => {
	const { sandbox, spawned } = await started({
		onSpawn: (child) =>
			setImmediate(() => {
				child.stdout.emit("data", Buffer.from(`${JSON.stringify(allHeld())}\n`));
				child.emit("close", 0, null);
			}),
	});
	const result = await sandbox.selfTest({ secretPath: "/home/sprite/.night-shift/webhook-secret", configPath: "/home/sprite/.night-shift/config.json", socketPath: "/var/lib/night-shift/proxy/doctor.sock" });
	assert.equal(result.ok, true);
	const args = spawned[0].args;
	const tail = args.slice(args.indexOf("-i") + 3);
	assert.deepEqual(tail.slice(0, -1), [
		NODE,
		"--input-type=module",
		"-e",
		"BRIDGE SOURCE",
		"/var/lib/night-shift/proxy/doctor.sock",
		String(BRIDGE_PORT),
		"--",
		NODE,
		"--input-type=module",
		"-e",
		PROBE_SOURCE,
	]);
	assert.deepEqual(JSON.parse(tail.at(-1)), {
		secretPath: "/home/sprite/.night-shift/webhook-secret",
		configPath: "/home/sprite/.night-shift/config.json",
		spriteSocket: SPRITE_SOCKET,
		proxyUrl: `${BRIDGE_URL}${PROXY_PING_PATH}`,
		proxyHeader: PROXY_HEADER,
		// The self-test also tries the address the service resolved. The probe checks the interfaces besides.
		targets: [
			{ host: "api.sprites.dev", port: 443 },
			{ host: "192.0.2.10", port: 443 },
		],
		tmpfs: [...FRESH_TMPFS],
	});
	assert.equal(spawned[0].options.cwd, "/");
	// The coder's launch script: the bridge needs the proxy socket.
	assert.equal(args[args.indexOf("-c") + 1], launchScript({ nodePath: NODE }));
});

test("a failed lookup outside leaves the name to try, and the probe's answer then counts only with its interface check", async () => {
	const answer = { ...allHeld(), network: { ok: false, detail: "interfaces outside loopback: eth0 10.1.0.4; api.sprites.dev:443: EAI_AGAIN" } };
	const { sandbox, spawned } = await started({
		sandbox: { lookup: async () => Promise.reject(Object.assign(new Error("no DNS"), { code: "EAI_AGAIN" })) },
		onSpawn: (child) =>
			setImmediate(() => {
				child.stdout.emit("data", Buffer.from(`${JSON.stringify(answer)}\n`));
				child.emit("close", 0, null);
			}),
	});
	const result = await sandbox.selfTest({ secretPath: "/s", configPath: "/c" });
	const input = JSON.parse(spawned[0].args.at(-1));
	assert.deepEqual(input.targets, [{ host: "api.sprites.dev", port: 443 }]);
	assert.equal(result.ok, false);
	assert.deepEqual(result.checks.filter((check) => !check.ok).map((check) => check.name), ["a TCP connect to api.sprites.dev:443 fails"]);
});

test("the probe judges the namespace itself: interfaces, the mount table, groups and the no_new_privs flag", () => {
	// The probe runs only inside the sandbox (npm run test:sandbox); here its source is checked for each guard.
	assert.match(PROBE_SOURCE, /networkInterfaces\(\)/);
	assert.match(PROBE_SOURCE, /entry\.internal/);
	assert.match(PROBE_SOURCE, /const tries = \[interfaces, /);
	assert.match(PROBE_SOURCE, /\/proc\/self\/mountinfo/);
	assert.match(PROBE_SOURCE, /"shared:"/);
	assert.match(PROBE_SOURCE, /"master:"/);
	assert.match(PROBE_SOURCE, /top\?\.type !== "tmpfs"/);
	assert.match(PROBE_SOURCE, /process\.getgroups\(\)/);
	assert.match(PROBE_SOURCE, /NoNewPrivs/);
	assert.match(PROBE_SOURCE, /process\.exit\(0\)/);
});

// ---- setup and the copied binary ----

test("setup creates the user, its home, the workspace root and copies only the configured coder's binary", async () => {
	const writes = [];
	let created = false;
	const { run, calls } = fakeRun((file, args) => {
		if (file === "sudo" && args[1] === "useradd") created = true;
		if (file === "id" && !created) return { code: 1, stderr: "no such user" };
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
		["sudo", "-n", "install", "-d", "-m", "0755", "-o", "1001", "-g", "1001", "/var/lib/night-shift", "/var/lib/night-shift/workspaces", "/var/lib/night-shift/proxy"],
		["id", "-u", CODER_USER],
		["sudo", "-n", "useradd", "--system", "--user-group", "--home-dir", "/var/lib/night-shift/coder", "--create-home", "--shell", "/usr/sbin/nologin", CODER_USER],
		["sudo", "-n", "install", "-d", "-m", "0750", "-o", CODER_USER, "-g", CODER_USER, "/var/lib/night-shift/coder"],
		["id", "-u", CODER_USER],
		["id", "-g", CODER_USER],
		// Written as the coder, never as root: the coder can write its home.
		["sudo", "-n", "setpriv", `--reuid=${UID}`, `--regid=${GID}`, "--clear-groups", "--no-new-privs", "--", "/bin/sh", "-c", GITCONFIG_SCRIPT, "night-shift-setup", "/var/lib/night-shift/coder/.gitconfig"],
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

test("a repeat setup writes nothing as root inside the coder's home: the git config is written as the coder and renamed into place", async () => {
	const { run, calls } = fakeRun();
	await setupSandbox({ coderKind: "edit-loop", recordPath: "/r", run, serviceUid: 1001, serviceGid: 1001 });
	const home = SANDBOX_PATHS.home;
	// Root touches the home only through install -d on the directory itself, whose parent the coder cannot write.
	const asRoot = calls.filter((call) => call[0] === "sudo" && call[2] !== "setpriv" && call.some((arg) => String(arg).startsWith(home)));
	assert.deepEqual(asRoot, [["sudo", "-n", "install", "-d", "-m", "0750", "-o", CODER_USER, "-g", CODER_USER, home]]);
	const write = calls.find((call) => call[2] === "setpriv");
	assert.deepEqual(write.slice(3, 7), [`--reuid=${UID}`, `--regid=${GID}`, "--clear-groups", "--no-new-privs"]);
	// A rename replaces a planted link instead of writing through it; the temporary name is cleared first.
	assert.deepEqual(GITCONFIG_SCRIPT.split("\n"), [
		"set -eu",
		"cd /",
		"umask 022",
		'tmp="$1.night-shift-setup"',
		'rm -f "$tmp"',
		"printf '[safe]\\n\\tdirectory = *\\n' > \"$tmp\"",
		'mv -f "$tmp" "$1"',
	]);
	const missing = fakeRun((file, args) => (file === "id" && args[0] === "-g" ? { code: 1, stderr: "no such user" } : undefined));
	await assert.rejects(setupSandbox({ coderKind: "edit-loop", recordPath: "/r", run: missing.run }), /looking up night-shift-coder failed/);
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
