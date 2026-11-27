// `serve` and `doctor` with a fake sandbox: serve fails closed on any self-test refusal, starts the model proxy and
// wires the sandbox into the coder and the runner; doctor prints every check with its result.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { main } from "../bin/night-shift.js";
import { SANDBOX_PATHS, SELF_TEST_CHECKS } from "../src/sandbox.js";
import { createFakeGithub } from "./fakes/fake-github.js";

const OWNER = "owner";
const SECRET = "9f3c1b7ad25e46808fb1c7d3e5a2940b6d18c3f7a5e2b9046c1d8f3a7e5b2c90";
const BASE = "https://api.example.test/v1/gateway/openrouter/conn-1";

const passing = () => SELF_TEST_CHECKS.map(({ name }) => ({ name, ok: true, detail: "held" }));

function fakeSandbox({ checks = passing(), initError } = {}) {
	const calls = { init: 0, selfTest: [], spawnFor: [] };
	return {
		calls,
		enabled: true,
		bridgeUrl: "http://127.0.0.1:8765",
		paths: SANDBOX_PATHS,
		async init() {
			calls.init++;
			if (initError) throw initError;
			return { uid: 1500, gid: 1500 };
		},
		async selfTest(options) {
			calls.selfTest.push(options);
			return { ok: checks.every((check) => check.ok), checks };
		},
		spawnFor(options) {
			calls.spawnFor.push(options);
			return () => {
				throw new Error("nothing is spawned in these tests");
			};
		},
		stop: async () => ({ stopped: true }),
		killTree: async () => ({ confirmed: true }),
		enter: async () => {},
		leave: async () => {},
	};
}

function fakeProxies() {
	const made = [];
	const create = (options) => {
		const proxy = { options, listening: false, closed: false };
		made.push(proxy);
		return {
			listen: async () => void (proxy.listening = true),
			close: async () => void (proxy.closed = true),
		};
	};
	return { made, create };
}

/** A config directory, the env that points at it, and a cleanup. */
function world(configExtra = {}) {
	const dir = mkdtempSync(path.join(tmpdir(), "ns-sandbox-serve-"));
	const config = {
		repo: "acme/widgets",
		label: "night-shift",
		agentLogin: OWNER,
		ownerLogin: OWNER,
		coder: { kind: "claude-code", model: "coder-model", family: "alpha" },
		reader: { model: "reader-model", family: "beta" },
		...configExtra,
	};
	writeFileSync(path.join(dir, "config.json"), JSON.stringify(config));
	writeFileSync(path.join(dir, "webhook-secret"), SECRET);
	// doctor also looks for signed-in coding agents; these directories are empty.
	mkdirSync(path.join(dir, "claude"));
	mkdirSync(path.join(dir, "codex"));
	const env = {
		NIGHT_SHIFT_CONFIG: path.join(dir, "config.json"),
		NIGHT_SHIFT_WEBHOOK_SECRET_FILE: path.join(dir, "webhook-secret"),
		NIGHT_SHIFT_CLAUDE_DIR: path.join(dir, "claude"),
		NIGHT_SHIFT_CODEX_DIR: path.join(dir, "codex"),
		PORT: "0",
	};
	return { dir, env, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function serveDeps({ sandbox, proxies, logs, platform = "linux", onListening = () => {} }) {
	const github = createFakeGithub({ agentLogin: OWNER, hexShas: true });
	return {
		gateway: { ...github, baseUrl: async () => BASE },
		spriteEnv: { checkpoint: async () => "v1", restore: async () => {}, listCheckpoints: async () => [], task: { start: async () => {}, refresh: async () => {}, end: async () => {} } },
		reader: { review: async () => ({ findings: [], notChecked: "" }) },
		retry: { delays: [], sleep: async () => {} },
		logWrite: (line) => logs.push(line),
		platform,
		...(sandbox === undefined ? {} : { sandbox }),
		createProxy: proxies.create,
		onListening,
	};
}

test("serve refuses to start when one self-test check fails, says which in the log and never listens", async () => {
	const w = world();
	try {
		const checks = passing();
		checks[5] = { ...checks[5], ok: false, detail: "sudo -n true succeeded" };
		const sandbox = fakeSandbox({ checks });
		const proxies = fakeProxies();
		const logs = [];
		let listening = false;
		const deps = serveDeps({ sandbox, proxies, logs, onListening: () => (listening = true) });
		await assert.rejects(main(["serve"], { env: w.env, stdout: { write() {} }, deps }), /self-test failed \(sudo -n true fails\), so serve refuses to start/);
		assert.equal(listening, false);
		assert.equal(proxies.made[0].closed, true, "the proxy is closed again");
		const text = logs.join("\n");
		assert.match(text, /sandbox self-test failed: refusing to start/);
		assert.match(text, /sandbox self-test: sudo -n true fails/);
	} finally {
		w.cleanup();
	}
});

test("serve refuses to start when the sandbox user is missing", async () => {
	const w = world();
	try {
		const logs = [];
		const sandbox = fakeSandbox({ initError: new Error("the sandbox user night-shift-coder does not exist: run night-shift setup") });
		await assert.rejects(main(["serve"], { env: w.env, stdout: { write() {} }, deps: serveDeps({ sandbox, proxies: fakeProxies(), logs }) }), /run night-shift setup/);
		assert.match(logs.join("\n"), /sandbox could not start: refusing to start/);
	} finally {
		w.cleanup();
	}
});

test("serve refuses a config that turns the sandbox off on Linux, before anything runs", async () => {
	const w = world({ sandbox: false });
	try {
		const proxies = fakeProxies();
		await assert.rejects(main(["serve"], { env: w.env, stdout: { write() {} }, deps: serveDeps({ proxies, logs: [] }) }), /cannot be false on Linux/);
		assert.equal(proxies.made.length, 0);
	} finally {
		w.cleanup();
	}
});

test("with a passing self-test, serve starts the proxy for the model base URL and gives the sandbox to the coder and the tests", async () => {
	const w = world();
	let live;
	try {
		const sandbox = fakeSandbox();
		const proxies = fakeProxies();
		const logs = [];
		await main(["serve"], { env: w.env, stdout: { write() {} }, deps: serveDeps({ sandbox, proxies, logs, onListening: (handle) => (live = handle) }) });
		assert.ok(live, "it listens");
		assert.deepEqual(
			proxies.made.map((p) => ({ baseUrl: p.options.baseUrl, socketPath: p.options.socketPath, listening: p.listening })),
			[{ baseUrl: BASE, socketPath: SANDBOX_PATHS.proxySocket, listening: true }],
		);
		assert.equal(sandbox.calls.init, 1);
		assert.equal(sandbox.calls.selfTest.length, 1);
		assert.equal(sandbox.calls.selfTest[0].secretPath, path.resolve(w.env.NIGHT_SHIFT_WEBHOOK_SECRET_FILE));
		assert.equal(sandbox.calls.selfTest[0].configPath, path.resolve(w.env.NIGHT_SHIFT_CONFIG));
		// The coder runs behind the bridge; the tests run without one.
		assert.deepEqual(sandbox.calls.spawnFor, [{ bridge: true }, { bridge: false }]);
		assert.match(logs.join("\n"), /sandbox self-test passed/);
		await live.close();
		assert.equal(proxies.made[0].closed, true);
	} finally {
		w.cleanup();
	}
});

test("a webhook port that is taken stops serve after the self-test, and the proxy it started is closed again", async () => {
	const w = world();
	const taken = net.createServer();
	await new Promise((resolve) => taken.listen(0, resolve));
	try {
		const sandbox = fakeSandbox();
		const proxies = fakeProxies();
		let listening = false;
		const env = { ...w.env, PORT: String(taken.address().port) };
		const deps = serveDeps({ sandbox, proxies, logs: [], onListening: () => (listening = true) });
		await assert.rejects(main(["serve"], { env, stdout: { write() {} }, deps }), /EADDRINUSE/);
		assert.equal(listening, false);
		assert.equal(sandbox.calls.selfTest.length, 1, "the self-test ran first");
		assert.deepEqual(
			proxies.made.map((p) => ({ listening: p.listening, closed: p.closed })),
			[{ listening: true, closed: true }],
		);
	} finally {
		await new Promise((resolve) => taken.close(resolve));
		w.cleanup();
	}
});

test("a second serve whose proxy cannot take the live socket refuses to start and leaves the running one alone", async () => {
	const w = world();
	try {
		const sandbox = fakeSandbox();
		const create = () => ({
			listen: async () => {
				throw new Error("the model proxy cannot listen on /var/lib/night-shift/proxy/model.sock: another process is serving it");
			},
			close: async () => assert.fail("a proxy that never listened is not closed"),
		});
		const deps = { ...serveDeps({ sandbox, proxies: fakeProxies(), logs: [] }), createProxy: create };
		await assert.rejects(main(["serve"], { env: w.env, stdout: { write() {} }, deps }), /another process is serving it/);
		assert.equal(sandbox.calls.selfTest.length, 0, "no self-test runs against someone else's proxy");
	} finally {
		w.cleanup();
	}
});

test("off Linux the sandbox is off, and serve says so with a warning", async () => {
	const w = world();
	let live;
	try {
		const proxies = fakeProxies();
		const logs = [];
		await main(["serve"], { env: w.env, stdout: { write() {} }, deps: serveDeps({ proxies, logs, platform: "win32", onListening: (handle) => (live = handle) }) });
		assert.equal(proxies.made.length, 0);
		assert.match(logs.join("\n"), /sandbox is off.*development only/);
		await live.close();
	} finally {
		w.cleanup();
	}
});

test("doctor prints every self-test check with its result, and fails when one fails", async () => {
	const w = world({ coder: { kind: "edit-loop", model: "coder-model", family: "alpha" } });
	try {
		const run = async (sandbox) => {
			const out = { text: "", write(chunk) { this.text += chunk; } };
			const err = { text: "", write(chunk) { this.text += chunk; } };
			const proxies = fakeProxies();
			const code = await main(["doctor"], {
				env: w.env,
				stdout: out,
				stderr: err,
				deps: { doctor: { platform: "linux", sandbox, gateway: { baseUrl: async () => BASE }, createProxy: proxies.create } },
			});
			return { code, out: out.text, err: err.text, proxies };
		};
		const good = await run(fakeSandbox());
		assert.equal(good.code, 0);
		for (const { name } of SELF_TEST_CHECKS) assert.match(good.out, new RegExp(`sandbox ok +${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(held\\)`));
		// doctor's proxy has its own socket, so a running service keeps its own.
		assert.notEqual(good.proxies.made[0].options.socketPath, SANDBOX_PATHS.proxySocket);
		assert.equal(good.proxies.made[0].options.socketPath, path.join(SANDBOX_PATHS.socketDir, `doctor-${process.pid}.sock`));
		assert.equal(good.proxies.made[0].closed, true);

		const checks = passing();
		checks[3] = { ...checks[3], ok: false, detail: "it connected" };
		const bad = await run(fakeSandbox({ checks }));
		assert.equal(bad.code, 1);
		assert.match(bad.err, /sandbox FAIL a TCP connect to api\.sprites\.dev:443 fails \(it connected\)/);
	} finally {
		w.cleanup();
	}
});

test("doctor on Linux before setup says the self-test did not run, because there is no config yet", async () => {
	const w = world();
	try {
		const out = { text: "", write(chunk) { this.text += chunk; } };
		const env = { ...w.env, NIGHT_SHIFT_CONFIG: path.join(w.dir, "missing.json") };
		const code = await main(["doctor"], { env, stdout: out, stderr: { write() {} }, deps: { doctor: { platform: "linux", sandbox: fakeSandbox() } } });
		assert.equal(code, 0);
		assert.match(out.text, /sandbox self-test not run: no config yet/);
	} finally {
		w.cleanup();
	}
});

test("doctor off Linux says the sandbox is off, for development only", async () => {
	const w = world();
	try {
		const out = { text: "", write(chunk) { this.text += chunk; } };
		const code = await main(["doctor"], { env: w.env, stdout: out, stderr: { write() {} }, deps: { doctor: { platform: "win32" } } });
		assert.equal(code, 0);
		assert.match(out.text, /sandbox is off on win32/);
	} finally {
		w.cleanup();
	}
});
