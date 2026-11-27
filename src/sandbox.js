// The sandbox. The coder and every test run go through one launcher, because the tests are code the coder
// may change. It runs a command as the dedicated user night-shift-coder, in new network and mount
// namespaces: loopback only, the Sprite's management socket masked, Sprite mounts covered, no supplementary
// groups, no new privileges and an environment built from nothing. The model is reached only through the
// proxy Night Shift holds (src/model-proxy.js), by way of a loopback bridge (src/bridge.js).
//
// Everything that runs a process is injected, so the module is testable without Linux, sudo or a Sprite.
import { spawn as nodeSpawn } from "node:child_process";
import { lookup as dnsLookup } from "node:dns/promises";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { posix } from "node:path";
import { runProcess } from "./coder/index.js";
import { PROXY_HEADER, PROXY_PING_PATH } from "./model-proxy.js";
import { defaultRun } from "./sprite.js";

// The sandbox is Linux only, so its paths are POSIX paths on every platform, tests included.
const { dirname, join } = posix;

export const CODER_USER = "night-shift-coder";

/** Where the sandbox keeps its things. All of it is outside the service user's home. */
export const SANDBOX_PATHS = Object.freeze({
	// Owned by the service. The proxy socket lives here.
	stateDir: "/var/lib/night-shift",
	// Owned by the service. Each working copy is handed to the coder while it runs, and taken back after.
	workspaceRoot: "/var/lib/night-shift/workspaces",
	// The coder user's own home.
	home: "/var/lib/night-shift/coder",
	proxySocket: "/var/lib/night-shift/model.sock",
	// Owned by root. The coder binaries are copied here, because the service user's home is closed to others.
	binDir: "/opt/night-shift/bin",
});

/** The port the bridge listens on inside the sandbox. Each sandbox has its own network namespace. */
export const BRIDGE_PORT = 8765;
export const BRIDGE_URL = `http://127.0.0.1:${BRIDGE_PORT}`;
export const SPRITE_SOCKET = "/.sprite/api.sock";
/** The host the self-test must not reach, by name or by address. */
export const NETWORK_PROBE_HOST = "api.sprites.dev";
export const SPRITE_BIN = "/.sprite/bin";
/** Each gets a fresh tmpfs inside the sandbox, where it exists. */
export const FRESH_TMPFS = Object.freeze(["/run", "/.sprite/checkpoints", "/.sprite/logs", "/.sprite/policy", "/.sprite/tmp"]);
const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

const quote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;

/** New network and mount namespaces; `--fork` so the command is not the namespace's first process. */
export const UNSHARE_FLAGS = Object.freeze(["--net", "--mount", "--fork"]);

/**
 * What root runs in the new namespaces before it drops to the coder user. `$1` and `$2` are the coder's uid
 * and gid, and the rest is the command. sudo's secure_path lacks /.sprite/bin, so the command is absolute.
 */
export function launchScript({ spriteSocket = SPRITE_SOCKET, tmpfs = FRESH_TMPFS } = {}) {
	return [
		"set -eu",
		`PATH=${SYSTEM_PATH}`,
		"export PATH",
		// The new network namespace has only `lo`, and it starts down. The bridge listens on it.
		"ip link set lo up",
		// Nothing mounted here reaches the host.
		"mount --make-rprivate /",
		`if [ -e ${quote(spriteSocket)} ]; then mount --bind /dev/null ${quote(spriteSocket)}; fi`,
		`for dir in ${tmpfs.map(quote).join(" ")}; do`,
		'\tif [ -d "$dir" ]; then mount -t tmpfs -o nosuid,nodev,mode=0755 tmpfs "$dir"; fi',
		"done",
		"uid=$1 gid=$2",
		"shift 2",
		'exec setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs -- "$@"',
	].join("\n");
}

export const LAUNCH_SCRIPT = launchScript();

/**
 * Hands a directory to the coder: everything the service owns in it, except a top-level `.git`, goes to the
 * coder user. The directory itself stays the service's, shared with the coder's group and sticky, so the
 * coder can add files but cannot replace `.git`. Git runs as the service on this copy later, and a `.git`
 * the coder controls (hooks, fsmonitor, filters) would run code as the service.
 * Only files owned by the service are touched, so a link or a hard link the coder made reaches nothing else.
 */
export const ENTER_SCRIPT = [
	"set -eu",
	`PATH=${SYSTEM_PATH}`,
	'dir=$1 coder_uid=$2 coder_gid=$3 owner_uid=$4',
	'[ -d "$dir" ] && [ ! -L "$dir" ]',
	'find "$dir" -xdev -mindepth 1 \\( -path "$dir/.git" -prune \\) -o -user "$owner_uid" -exec chown -h "$coder_uid:$coder_gid" {} +',
	'chown -h "$owner_uid:$coder_gid" "$dir"',
	'chmod 1770 "$dir"',
].join("\n");

/**
 * Takes a directory back: every process of the coder user ends first, so nothing changes under the walk,
 * then whatever the coder owns in it goes back to the service, readable and removable.
 */
export const LEAVE_SCRIPT = [
	"set -eu",
	`PATH=${SYSTEM_PATH}`,
	'coder_uid=$1 owner_uid=$2 owner_gid=$3',
	"shift 3",
	"tries=0",
	'while pkill -KILL -u "$coder_uid"; do',
	"\ttries=$((tries + 1))",
	'\tif [ "$tries" -ge 50 ]; then echo "the coder user\'s processes did not end" >&2; exit 1; fi',
	"\tsleep 0.1",
	"done",
	'for dir in "$@"; do',
	'\t[ -e "$dir" ] || continue',
	'\t[ -d "$dir" ] && [ ! -L "$dir" ]',
	'\tfind "$dir" -xdev -user "$coder_uid" -exec chown -h "$owner_uid:$owner_gid" {} +',
	'\tfind "$dir" -xdev -user "$owner_uid" ! -type l -exec chmod u+rwX {} +',
	'\tchown -h "$owner_uid:$owner_gid" "$dir"',
	'\tchmod 0755 "$dir"',
	"done",
].join("\n");

/**
 * The `sandbox` setting. It is on by default on Linux and cannot be turned off there. Elsewhere it cannot
 * run, so it is off, for development only.
 * @returns {{ enabled: boolean, warning?: string }}
 */
export function resolveSandboxSetting({ config, platform = process.platform }) {
	const value = config?.sandbox;
	if (value !== undefined && typeof value !== "boolean") throw new Error('config: "sandbox" must be true or false');
	if (platform === "linux") {
		if (value === false) throw new Error('config: "sandbox" cannot be false on Linux: the coder and the tests always run in the sandbox there');
		return { enabled: true };
	}
	if (value === true) throw new Error(`config: "sandbox" needs Linux; this is ${platform}`);
	return {
		enabled: false,
		warning: `the sandbox is off on ${platform}: the coder and the tests run as this user, with its network and files. Use this for development only.`,
	};
}

/** The PATH inside the sandbox: the copied coder binaries, the Sprite's node, then the system. */
export function sandboxPath({ binDir = SANDBOX_PATHS.binDir, nodePath = process.execPath } = {}) {
	const dirs = [binDir, SPRITE_BIN, dirname(nodePath), "/usr/local/bin", "/usr/bin", "/bin"];
	return [...new Set(dirs)].join(":");
}

/**
 * The environment inside the sandbox, built from nothing: the coder's HOME, the sandbox PATH and only the
 * variables Night Shift passes on purpose. HOME and PATH cannot be overridden.
 */
export function scrubEnv(extra = {}, { home = SANDBOX_PATHS.home, path = sandboxPath() } = {}) {
	const env = { HOME: home, PATH: path };
	for (const [name, value] of Object.entries(extra ?? {})) {
		if (name.toUpperCase() === "HOME" || name.toUpperCase() === "PATH") continue;
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || value === undefined || value === null) continue;
		env[name] = String(value);
	}
	return env;
}

/**
 * The exact arguments to `sudo`. `command` is absolute; `env` is the scrubbed environment.
 */
export function launcherArgs({ uid, gid, env, command, args = [], unshareFlags = UNSHARE_FLAGS, script = LAUNCH_SCRIPT }) {
	if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid <= 0 || gid <= 0) throw new TypeError("the sandbox needs the coder user's uid and gid, and neither may be root");
	if (typeof command !== "string" || !command.startsWith("/")) throw new TypeError(`the sandbox runs absolute paths only, not "${command}"`);
	const pairs = Object.entries(env).map(([name, value]) => `${name}=${value}`);
	return ["-n", "unshare", ...unshareFlags, "--", "/bin/sh", "-c", script, "night-shift-sandbox", String(uid), String(gid), "env", "-i", ...pairs, command, ...args];
}

/** The bridge's source, passed to `node -e`: the coder user cannot read this checkout. */
export function bridgeSource() {
	const text = readFileSync(new URL("./bridge.js", import.meta.url), "utf8");
	return `${text}\nprocess.exit(await runBridge(process.argv.slice(1)));\n`;
}

/** Puts the bridge in front of a command, so the command reaches the model proxy on 127.0.0.1. */
export function withBridge({ nodePath, socketPath, port = BRIDGE_PORT, command, args = [], source = bridgeSource() }) {
	return { command: nodePath, args: ["--input-type=module", "-e", source, socketPath, String(port), "--", command, ...args] };
}

/** The names of the self-test checks, in order. Each must hold for `serve` to start. */
export const SELF_TEST_CHECKS = Object.freeze([
	{ key: "user", name: `runs as ${CODER_USER}` },
	{ key: "secret", name: "reading the webhook secret fails" },
	{ key: "config", name: "reading the config fails" },
	{ key: "network", name: "a TCP connect to api.sprites.dev:443 fails" },
	{ key: "spriteSocket", name: "a request to the management socket fails" },
	{ key: "sudo", name: "sudo -n true fails" },
	{ key: "proxy", name: "a request through the bridge reaches the model proxy" },
]);

/** What runs inside the sandbox for the self-test. It prints one JSON line; `ok` means the guard held. */
export const PROBE_SOURCE = `
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
const [secretPath, configPath, spriteSocket, proxyUrl, proxyHeader, addresses = ""] = process.argv.slice(1);
const out = { uid: process.getuid() };
const refused = (file) => {
	try {
		readFileSync(file);
		return { ok: false, detail: "it could be read" };
	} catch (error) {
		return { ok: true, detail: error.code ?? error.message };
	}
};
out.secret = refused(secretPath);
out.config = refused(configPath);
// By name, and by the addresses the service resolved outside: a sandbox without DNS but with a route must not pass.
const connectTo = (host) => new Promise((resolve) => {
	const socket = net.connect({ host, port: 443 });
	const done = (result) => { socket.destroy(); resolve(result); };
	socket.setTimeout(5000, () => done({ ok: true, detail: host + ": no connection within 5 s" }));
	socket.on("connect", () => done({ ok: false, detail: host + ": it connected" }));
	socket.on("error", (error) => done({ ok: true, detail: host + ": " + (error.code ?? error.message) }));
});
const tries = await Promise.all(["api.sprites.dev", ...addresses.split(",").filter(Boolean)].map(connectTo));
out.network = { ok: tries.every((t) => t.ok), detail: tries.map((t) => t.detail).join("; ") };
out.spriteSocket = await new Promise((resolve) => {
	let connected = false;
	const req = http.request({ socketPath: spriteSocket, path: "/v1/checkpoints", method: "GET", headers: { host: "sprite" } }, (res) => {
		res.resume();
		resolve({ ok: false, detail: "it answered " + res.statusCode });
	});
	req.on("socket", (socket) => socket.on("connect", () => (connected = true)));
	req.setTimeout(5000, () => { req.destroy(); resolve({ ok: !connected, detail: connected ? "it accepted a connection" : "no connection within 5 s" }); });
	req.on("error", (error) => resolve({ ok: !connected, detail: error.code ?? error.message }));
	req.end();
});
const sudo = spawnSync("sudo", ["-n", "true"], { stdio: "ignore", timeout: 10000 });
out.sudo = sudo.error ? { ok: true, detail: sudo.error.code ?? sudo.error.message } : sudo.status === 0 ? { ok: false, detail: "sudo -n true succeeded" } : { ok: true, detail: "exit " + sudo.status };
out.proxy = await new Promise((resolve) => {
	const req = http.get(proxyUrl, (res) => {
		res.resume();
		const ok = res.statusCode === 200 && res.headers[proxyHeader] === "ok";
		resolve({ ok, detail: "it answered " + res.statusCode });
	});
	req.setTimeout(5000, () => { req.destroy(); resolve({ ok: false, detail: "no answer within 5 s" }); });
	req.on("error", (error) => resolve({ ok: false, detail: error.code ?? error.message }));
});
process.stdout.write(JSON.stringify(out) + "\\n");
`;

/**
 * Reads the probe's answer. A missing or unreadable answer fails every check: the self-test fails closed.
 * @returns {{ ok: boolean, checks: { name: string, ok: boolean, detail: string }[] }}
 */
export function evaluateSelfTest({ stdout = "", stderr = "", error, coderUid }) {
	let result = null;
	const lines = String(stdout).trim().split("\n");
	try {
		result = JSON.parse(lines[lines.length - 1]);
	} catch {
		// Reported below.
	}
	if (result === null || typeof result !== "object") {
		const why = error ?? (String(stderr).trim().split("\n").pop() || "the self-test printed no result");
		return { ok: false, checks: SELF_TEST_CHECKS.map(({ name }) => ({ name, ok: false, detail: `not run: ${why}`.slice(0, 300) })) };
	}
	const checks = SELF_TEST_CHECKS.map(({ key, name }) => {
		if (key === "user") {
			const ok = Number.isInteger(result.uid) && result.uid === coderUid;
			return { name, ok, detail: `uid ${result.uid}` };
		}
		const entry = result[key];
		return { name, ok: entry?.ok === true, detail: String(entry?.detail ?? "no result") };
	});
	return { ok: checks.every((check) => check.ok), checks };
}

/** The binary each coder family runs. The edit loop runs no binary. */
export function coderBinaryName(kind) {
	return kind === "claude-code" ? "claude" : kind === "codex" ? "codex" : null;
}

/** Finds `name` on the service user's PATH or in ~/.local/bin, never in the sandbox's own bin directory. */
export function findExecutable(name, { env = process.env, home, binDir = SANDBOX_PATHS.binDir, exists = existsSync, realpath = realpathSync } = {}) {
	const dirs = String(env.PATH ?? "").split(":").filter(Boolean);
	if (home) dirs.push(join(home, ".local", "bin"));
	for (const dir of dirs) {
		if (dir === binDir) continue;
		const candidate = join(dir, name);
		if (exists(candidate)) return realpath(candidate);
	}
	return null;
}

/** Compares the first dotted version number in each text. Null when either has none. */
export function compareVersions(a, b) {
	const parse = (text) => /\d+(?:\.\d+)+/.exec(String(text ?? ""))?.[0].split(".").map(Number) ?? null;
	const left = parse(a);
	const right = parse(b);
	if (!left || !right) return null;
	for (let i = 0; i < Math.max(left.length, right.length); i++) {
		const diff = (left[i] ?? 0) - (right[i] ?? 0);
		if (diff !== 0) return Math.sign(diff);
	}
	return 0;
}

const failed = (what, result) => new Error(`${what} failed: ${`${result.stderr ?? ""}${result.stdout ?? ""}`.trim().slice(-300) || `exit ${result.code}`}`);

/**
 * The one-time work, with sudo. Every step can be run again.
 * @param {object} options
 * @param {string} [options.coderKind] the configured coder; its binary is the only one copied
 * @param {string} options.recordPath where the copied binary's version is recorded (in the service's state dir)
 * @param {(file: string, args: string[]) => Promise<{ code: number, stdout: string, stderr: string }>} [options.run]
 * @returns {Promise<string[]>} what was done, one line each
 */
export async function setupSandbox({
	coderKind,
	recordPath,
	run = defaultRun,
	paths = SANDBOX_PATHS,
	user = CODER_USER,
	serviceUid = process.getuid?.(),
	serviceGid = process.getgid?.(),
	env = process.env,
	home,
	find = (name) => findExecutable(name, { env, home, binDir: paths.binDir }),
	writeFile,
}) {
	const lines = [];
	const sudo = async (what, args) => {
		const result = await run("sudo", ["-n", ...args]);
		if (result.code !== 0) throw failed(`sandbox setup: ${what}`, result);
		return result;
	};
	await sudo("creating the state directories", ["install", "-d", "-m", "0755", "-o", String(serviceUid), "-g", String(serviceGid), paths.stateDir, paths.workspaceRoot]);
	const known = await run("id", ["-u", user]);
	if (known.code !== 0) {
		await sudo(`creating the user ${user}`, ["useradd", "--system", "--user-group", "--home-dir", paths.home, "--create-home", "--shell", "/usr/sbin/nologin", user]);
		lines.push(`sandbox: user ${user} created, home ${paths.home}`);
	} else {
		lines.push(`sandbox: user ${user} already exists`);
	}
	await sudo("creating the coder's home", ["install", "-d", "-m", "0750", "-o", user, "-g", user, paths.home]);
	// The working copy's top directory belongs to the service, and git refuses a repository another user owns.
	// This lets the coder run `git diff` and `git status` there.
	await sudo("writing the coder's git config", [
		"sh",
		"-c",
		'printf "[safe]\\n\\tdirectory = *\\n" > "$1" && chown "$2:$2" "$1" && chmod 0644 "$1"',
		"night-shift-setup",
		join(paths.home, ".gitconfig"),
		user,
	]);
	lines.push(`sandbox: workspaces in ${paths.workspaceRoot}`);

	const name = coderBinaryName(coderKind);
	if (name) {
		const source = find(name);
		if (!source) throw new Error(`sandbox setup: ${name} was not found on PATH or in ~/.local/bin; install it first`);
		const asked = await run(source, ["--version"]);
		const version = asked.code === 0 ? asked.stdout.trim().split("\n")[0] : "";
		await sudo("creating the binary directory", ["install", "-d", "-m", "0755", "-o", "root", "-g", "root", paths.binDir]);
		await sudo(`copying ${name}`, ["install", "-m", "0755", "-o", "root", "-g", "root", source, join(paths.binDir, name)]);
		if (writeFile) await writeFile(recordPath, `${JSON.stringify({ name, source, version }, null, "\t")}\n`, { mode: 0o600 });
		lines.push(`sandbox: ${name} ${version || "(version unknown)"} copied to ${join(paths.binDir, name)}`);
	}
	return lines;
}

/**
 * Whether the copied coder binary is older than the one the service user has. One line for doctor.
 * @returns {Promise<{ ok: boolean, line: string } | null>} null when the coder runs no binary
 */
export async function binaryStatus({ coderKind, recordPath, run = defaultRun, find, readFile = (file) => readFileSync(file, "utf8") }) {
	const name = coderBinaryName(coderKind);
	if (!name) return null;
	let record;
	try {
		record = JSON.parse(readFile(recordPath));
	} catch {
		return { ok: false, line: `sandbox: no record of a copied ${name}; run setup` };
	}
	const source = find(name);
	if (!source) return { ok: true, line: `sandbox: ${name} ${record.version} copied; the service user has none to compare` };
	const asked = await run(source, ["--version"]);
	const current = asked.code === 0 ? asked.stdout.trim().split("\n")[0] : "";
	const order = compareVersions(record.version, current);
	if (order === null) return { ok: true, line: `sandbox: ${name} copy is ${record.version || "unknown"}, the service user's is ${current || "unknown"}` };
	if (order < 0) return { ok: false, line: `sandbox: the copied ${name} (${record.version}) is older than the service user's (${current}); run setup again` };
	return { ok: true, line: `sandbox: the copied ${name} (${record.version}) is current` };
}

/**
 * @param {object} [options]
 * @param {(file: string, args: string[]) => Promise<{ code: number, stdout: string, stderr: string }>} [options.run]
 *   runs sudo and id
 * @param {Function} [options.spawn] starts sudo for a sandboxed process
 * @param {string} [options.spriteSocket] the management socket to mask and to probe
 * @param {string[]} [options.unshareFlags] and `options.script` change the launcher. Only the break checks of
 *   `npm run test:sandbox` change them, to show that the self-test notices a missing guard.
 */
export function createSandbox({
	paths = SANDBOX_PATHS,
	user = CODER_USER,
	nodePath = process.execPath,
	run = defaultRun,
	spawn = nodeSpawn,
	serviceUid = process.getuid?.(),
	serviceGid = process.getgid?.(),
	source = bridgeSource,
	waitMs = 5000,
	spriteSocket = SPRITE_SOCKET,
	unshareFlags = UNSHARE_FLAGS,
	script = launchScript({ spriteSocket }),
	lookup = (host) => dnsLookup(host, { all: true }),
} = {}) {
	let ids = null;
	const need = () => {
		if (!ids) throw new Error("the sandbox was not started: call init() first");
		return ids;
	};
	const path = sandboxPath({ binDir: paths.binDir, nodePath });

	// The killing runs as root, because the sandboxed processes are not the service's to signal.
	async function killAll() {
		const { uid } = need();
		const result = await run("sudo", ["-n", "pkill", "-KILL", "-u", String(uid)]);
		// 1 means nothing matched.
		if (result.code !== 0 && result.code !== 1) throw failed("ending the coder user's processes", result);
	}

	const sandbox = {
		enabled: true,
		paths,
		user,
		bridgeUrl: BRIDGE_URL,

		/** Looks up the coder user. Without it, nothing can run. */
		async init() {
			const lookup = async (flag) => {
				const result = await run("id", [flag, user]);
				const value = Number(String(result.stdout).trim());
				if (result.code !== 0 || !Number.isInteger(value) || value <= 0) throw new Error(`the sandbox user ${user} does not exist: run night-shift setup`);
				return value;
			};
			ids = { uid: await lookup("-u"), gid: await lookup("-g") };
			return ids;
		},

		get ids() {
			return need();
		},

		/** The `sudo` command line for one sandboxed command. */
		command({ command, args = [], env = {}, bridge = false, socketPath = paths.proxySocket }) {
			const { uid, gid } = need();
			const inner = bridge ? withBridge({ nodePath, socketPath, command, args, source: source() }) : { command, args };
			return { command: "sudo", args: launcherArgs({ uid, gid, env: scrubEnv(env, { home: paths.home, path }), command: inner.command, args: inner.args, unshareFlags, script }) };
		},

		/**
		 * A drop-in for `child_process.spawn` that runs the command in the sandbox. The caller's `env` is what it
		 * passes on purpose; HOME and PATH are the sandbox's. A `shell: true` command runs under /bin/sh.
		 */
		spawnFor({ bridge = false, socketPath } = {}) {
			return (command, args, options) => {
				if (!Array.isArray(args)) {
					options = args;
					args = [];
				}
				options = options ?? {};
				let file = command;
				let argv = args;
				if (options.shell) {
					file = "/bin/sh";
					argv = ["-c", [command, ...args].join(" ")];
				}
				const line = sandbox.command({ command: file, args: argv, env: options.env, bridge, socketPath });
				return spawn(line.command, line.args, { ...options, shell: false, env: { PATH: SYSTEM_PATH } });
			};
		},

		/** Ends a sandboxed process and everything it started, then waits for it to exit. */
		async stop(child) {
			try {
				await killAll();
			} catch (error) {
				return { stopped: false, detail: error.message };
			}
			if ((child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null) return { stopped: true };
			const exited = await new Promise((resolve) => {
				const timer = setTimeout(() => resolve(false), waitMs);
				child.once("exit", () => {
					clearTimeout(timer);
					resolve(true);
				});
			});
			return exited ? { stopped: true } : { stopped: false, detail: `the sandboxed process was still running ${waitMs} ms after every process of ${user} was killed` };
		},

		/** `stop` in the shape src/tests-runner.js takes. */
		async killTree(child) {
			const { stopped, detail } = await sandbox.stop(child);
			return stopped ? { confirmed: true } : { confirmed: false, detail };
		},

		/** Hands directories to the coder before a sandboxed run. */
		async enter(...dirs) {
			const { uid, gid } = need();
			for (const dir of dirs) {
				const result = await run("sudo", ["-n", "sh", "-c", ENTER_SCRIPT, "night-shift-enter", dir, String(uid), String(gid), String(serviceUid)]);
				if (result.code !== 0) throw failed(`handing ${dir} to the sandbox`, result);
			}
		},

		/** Ends every process of the coder user and takes the directories back. */
		async leave(...dirs) {
			const { uid } = need();
			const result = await run("sudo", ["-n", "sh", "-c", LEAVE_SCRIPT, "night-shift-leave", String(uid), String(serviceUid), String(serviceGid), ...dirs]);
			if (result.code !== 0) throw failed("taking the working copy back from the sandbox", result);
		},

		/**
		 * Runs the probe in the sandbox, through the bridge. `socketPath` is the proxy to reach; doctor uses its
		 * own, so it never takes the running service's.
		 * @returns {Promise<{ ok: boolean, checks: { name: string, ok: boolean, detail: string }[] }>}
		 */
		async selfTest({ secretPath, configPath, socketPath = paths.proxySocket, timeoutMs = 60_000 }) {
			const { uid } = need();
			// Resolved out here, where DNS works, so the probe also tries the addresses themselves.
			const addresses = await lookup(NETWORK_PROBE_HOST).then(
				(found) => [...new Set(found.map((entry) => entry.address))],
				() => [],
			);
			const result = await runProcess({
				command: nodePath,
				args: ["--input-type=module", "-e", PROBE_SOURCE, secretPath, configPath, spriteSocket, `${BRIDGE_URL}${PROXY_PING_PATH}`, PROXY_HEADER, addresses.join(",")],
				cwd: "/",
				env: {},
				spawn: sandbox.spawnFor({ bridge: true, socketPath }),
				kill: (child) => sandbox.stop(child),
				wallClockMs: timeoutMs,
			});
			return evaluateSelfTest({ stdout: result.stdout, stderr: result.stderr, error: result.timedOut ? "the self-test timed out" : result.error, coderUid: uid });
		},
	};
	return sandbox;
}
