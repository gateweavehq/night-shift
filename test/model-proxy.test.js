// The model proxy and the bridge, over a local socket and a local stand-in for the gateway: no network, no key.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runBridge, startBridge } from "../src/bridge.js";
import { createModelProxy, forwardedHeaders, PROXY_HEADER, PROXY_PING_PATH, proxyTarget, socketAnswers } from "../src/model-proxy.js";

const BASE = "https://api.example.test/v1/gateway/openrouter/conn-1";
let counter = 0;
const socketPath = () =>
	process.platform === "win32" ? `\\\\.\\pipe\\ns-proxy-${process.pid}-${counter++}` : path.join(tmpdir(), `ns-proxy-${process.pid}-${counter++}.sock`);

/** A stand-in for the gateway on 127.0.0.1. `handler` answers; every request is recorded with its body. */
async function startUpstream(handler = (req, res) => res.end("{}")) {
	const seen = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			seen.push({ method: req.method, url: req.url, headers: req.headers, body });
			handler(req, res, body);
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	return {
		seen,
		base: `http://127.0.0.1:${port}/v1/gateway/openrouter/conn-1`,
		close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))),
	};
}

async function startProxy(baseUrl) {
	const where = socketPath();
	const warnings = [];
	const proxy = createModelProxy({ baseUrl, socketPath: where, log: { warn: (message, fields) => warnings.push({ message, ...fields }) } });
	await proxy.listen();
	return { proxy, where, warnings };
}

/** One request to the proxy over its socket. Resolves with the status, the headers and the body. */
function ask(where, { method = "GET", path: target = "/", headers = {}, body } = {}) {
	return new Promise((resolve, reject) => {
		const req = http.request({ socketPath: where, method, path: target, headers }, (res) => {
			let text = "";
			res.on("data", (chunk) => (text += chunk));
			res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
		});
		req.on("error", reject);
		req.end(body);
	});
}

// ---- the rules ----

test("a path is read under the model base URL, with its query", () => {
	const target = proxyTarget(BASE, "/v1/messages?beta=true");
	assert.equal(target.ok, true);
	assert.equal(target.url.href, `${BASE}/v1/messages?beta=true`);
	assert.equal(proxyTarget(`${BASE}/`, "/v1/models").url.href, `${BASE}/v1/models`);
});

test("a path that steps outside the base URL is refused, however it is spelled", () => {
	for (const target of [
		"/../github/conn-2/repos/acme/widgets/pulls/1/merge",
		"/v1/../../keys",
		"/v1/./messages",
		"/%2e%2e/github",
		"/%2E%2E/github",
		"/.%2e/github",
		"/v1%2f..%2f..%2fkeys",
		"/v1%5c..%5ckeys",
		"/v1\\..\\keys",
		"/v1/%00",
	]) {
		const result = proxyTarget(BASE, target);
		assert.equal(result.ok, false, target);
		assert.match(result.reason, /outside the model base URL/, target);
	}
});

test("another host is refused: absolute-form and authority-form targets, a scheme-relative path and *", () => {
	for (const target of ["http://evil.test/v1/messages", "https://api.example.test/v1/gateway/github/conn-2/user", "//evil.test/v1", "evil.test:443", "*", ""]) {
		assert.equal(proxyTarget(BASE, target).ok, false, target);
	}
});

test("the coder's Authorization and x-api-key are dropped, and Host is the base URL's", () => {
	const url = new URL(`${BASE}/v1/messages`);
	const headers = forwardedHeaders(
		{ authorization: "Bearer sprites-gateway", "x-api-key": "sk-test-not-a-key", host: "evil.test", "proxy-authorization": "x", connection: "keep-alive", "content-type": "application/json", "anthropic-version": "2023-06-01" },
		url,
	);
	assert.deepEqual(headers, { "content-type": "application/json", "anthropic-version": "2023-06-01", host: "api.example.test" });
});

// ---- over the socket ----

test("the proxy forwards a request to the base URL without the coder's key, and passes the answer back", async () => {
	const upstream = await startUpstream((req, res) => {
		res.writeHead(201, { "content-type": "application/json", "x-request-id": "req-1" });
		res.end('{"id":"msg_1"}');
	});
	const { proxy, where } = await startProxy(upstream.base);
	try {
		const answer = await ask(where, {
			method: "POST",
			path: "/v1/messages",
			headers: { authorization: "Bearer sprites-gateway", "x-api-key": "sk-test-not-a-key", host: "evil.test", "content-type": "application/json" },
			body: '{"model":"m"}',
		});
		assert.equal(answer.status, 201);
		assert.equal(answer.body, '{"id":"msg_1"}');
		assert.equal(answer.headers["x-request-id"], "req-1");
		assert.equal(upstream.seen.length, 1);
		const [seen] = upstream.seen;
		assert.equal(seen.method, "POST");
		assert.equal(seen.url, "/v1/gateway/openrouter/conn-1/v1/messages");
		assert.equal(seen.body, '{"model":"m"}');
		assert.equal(seen.headers.authorization, undefined);
		assert.equal(seen.headers["x-api-key"], undefined);
		assert.equal(seen.headers.host, new URL(upstream.base).host, "a Host header naming another host changes nothing");
	} finally {
		await proxy.close();
		await upstream.close();
	}
});

test("a refused request never reaches the gateway, and says why", async () => {
	const upstream = await startUpstream();
	const { proxy, where, warnings } = await startProxy(upstream.base);
	try {
		for (const target of ["/../github/conn-2/repos/acme/widgets/pulls/1/merge", "/%2e%2e/keys", "http://evil.test/x"]) {
			const answer = await ask(where, { path: target });
			assert.equal(answer.status, 403, target);
			assert.equal(answer.headers[PROXY_HEADER], "refused");
		}
		assert.equal(upstream.seen.length, 0);
		assert.equal(warnings.length, 3);
	} finally {
		await proxy.close();
		await upstream.close();
	}
});

test("CONNECT is refused", async () => {
	const upstream = await startUpstream();
	const { proxy, where } = await startProxy(upstream.base);
	try {
		const status = await new Promise((resolve, reject) => {
			const req = http.request({ socketPath: where, method: "CONNECT", path: "evil.test:443" });
			req.on("connect", (res, socket) => {
				socket.destroy();
				resolve(res.statusCode);
			});
			req.on("response", (res) => resolve(res.statusCode));
			req.on("error", reject);
			req.end();
		});
		assert.equal(status, 405);
		assert.equal(upstream.seen.length, 0);
	} finally {
		await proxy.close();
		await upstream.close();
	}
});

test("a streaming answer passes through chunk by chunk", async () => {
	let release;
	const released = new Promise((resolve) => (release = resolve));
	const upstream = await startUpstream(async (req, res) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write("event: message_start\n\n");
		// The rest waits until the client has read the first event through the proxy.
		await released;
		res.end("event: message_stop\n\n");
	});
	const { proxy, where } = await startProxy(upstream.base);
	try {
		const events = await new Promise((resolve, reject) => {
			const got = [];
			const req = http.request({ socketPath: where, method: "POST", path: "/v1/messages" }, (res) => {
				res.setEncoding("utf8");
				res.on("data", (chunk) => {
					got.push(chunk);
					if (got.length === 1) release();
				});
				res.on("end", () => resolve(got));
			});
			req.on("error", reject);
			req.end("{}");
		});
		assert.deepEqual(events, ["event: message_start\n\n", "event: message_stop\n\n"]);
	} finally {
		await proxy.close();
		await upstream.close();
	}
});

test("the ping is answered by the proxy itself, and a gateway that is down is a 502", async () => {
	const upstream = await startUpstream();
	const base = upstream.base;
	await upstream.close();
	const { proxy, where } = await startProxy(base);
	try {
		const ping = await ask(where, { path: PROXY_PING_PATH });
		assert.equal(ping.status, 200);
		assert.equal(ping.headers[PROXY_HEADER], "ok");
		const down = await ask(where, { method: "POST", path: "/v1/messages", body: "{}" });
		assert.equal(down.status, 502);
	} finally {
		await proxy.close();
	}
});

test("a second proxy never takes a live socket: its listen fails and the first one keeps answering", async () => {
	const { proxy, where } = await startProxy(BASE);
	try {
		const second = createModelProxy({ baseUrl: BASE, socketPath: where });
		await assert.rejects(second.listen(), process.platform === "win32" ? /EADDRINUSE/ : /another process is serving it/);
		await second.close();
		const ping = await ask(where, { path: PROXY_PING_PATH });
		assert.equal(ping.headers[PROXY_HEADER], "ok");
	} finally {
		await proxy.close();
	}
});

test("only a socket nobody answers on is removed before listening; anything that is not a socket is refused", async () => {
	const fakeFs = ({ found, live }) => {
		const seen = { removed: [], made: [] };
		const options = {
			platform: "linux",
			mkdir: async (dir) => void seen.made.push(dir),
			lstat: async () => {
				if (found === null) throw Object.assign(new Error("missing"), { code: "ENOENT" });
				return { isSocket: () => found === "socket" };
			},
			isLive: async () => live,
			rm: async (file) => void seen.removed.push(file),
			chmod: async () => {},
		};
		return { seen, options };
	};
	const stale = fakeFs({ found: "socket", live: false });
	const where = socketPath();
	const proxy = createModelProxy({ baseUrl: BASE, socketPath: where, ...stale.options });
	await proxy.listen();
	await proxy.close();
	assert.deepEqual(stale.seen.removed, [where]);
	assert.deepEqual(stale.seen.made, [path.dirname(where)]);

	const live = fakeFs({ found: "socket", live: true });
	await assert.rejects(createModelProxy({ baseUrl: BASE, socketPath: socketPath(), ...live.options }).listen(), /another process is serving it/);
	assert.deepEqual(live.seen.removed, []);

	const file = fakeFs({ found: "file", live: false });
	await assert.rejects(createModelProxy({ baseUrl: BASE, socketPath: socketPath(), ...file.options }).listen(), /not a socket/);
	assert.deepEqual(file.seen.removed, []);
});

test("socketAnswers tells a served socket from a missing one", async () => {
	const { proxy, where } = await startProxy(BASE);
	try {
		assert.equal(await socketAnswers(where), true);
	} finally {
		await proxy.close();
	}
	assert.equal(await socketAnswers(socketPath()), false);
});

// ---- the bridge ----

test("the bridge listens on 127.0.0.1 and pipes each connection to the proxy socket", async () => {
	const upstream = await startUpstream((req, res) => res.end("from the gateway"));
	const { proxy, where } = await startProxy(upstream.base);
	const bridge = await startBridge({ socketPath: where, port: 0 });
	try {
		const get = (target) =>
			new Promise((resolve, reject) => {
				http.get({ host: "127.0.0.1", port: bridge.port, path: target }, (res) => {
					let text = "";
					res.on("data", (chunk) => (text += chunk));
					res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
				}).on("error", reject);
			});
		const ping = await get(PROXY_PING_PATH);
		assert.equal(ping.headers[PROXY_HEADER], "ok");
		const forwarded = await get("/v1/models");
		assert.equal(forwarded.body, "from the gateway");
		assert.equal(upstream.seen[0].url, "/v1/gateway/openrouter/conn-1/v1/models");
	} finally {
		await bridge.close();
		await proxy.close();
		await upstream.close();
	}
});

test("a bridge whose proxy is gone drops the connection instead of hanging", async () => {
	const bridge = await startBridge({ socketPath: socketPath(), port: 0 });
	try {
		const outcome = await new Promise((resolve) => {
			const socket = net.connect(bridge.port, "127.0.0.1", () => socket.write("GET / HTTP/1.1\r\nhost: x\r\n\r\n"));
			socket.on("close", () => resolve("closed"));
			socket.on("error", () => resolve("closed"));
		});
		assert.equal(outcome, "closed");
	} finally {
		await bridge.close();
	}
});

test("runBridge starts the command behind the bridge and ends with its exit code", async () => {
	const calls = [];
	let closed = 0;
	const start = async (options) => (calls.push(["start", options]), { port: options.port, close: async () => void closed++ });
	const spawn = (command, args, options) => {
		calls.push(["spawn", command, args, options.stdio]);
		const child = new EventEmitter();
		setImmediate(() => child.emit("exit", 3, null));
		return child;
	};
	const code = await runBridge(["/var/lib/night-shift/model.sock", "8765", "--", "/opt/night-shift/bin/claude", "-p", "x"], { spawn, start });
	assert.equal(code, 3);
	assert.equal(closed, 1);
	assert.deepEqual(calls, [
		["start", { socketPath: "/var/lib/night-shift/model.sock", port: 8765 }],
		["spawn", "/opt/night-shift/bin/claude", ["-p", "x"], "inherit"],
	]);
	const killed = await runBridge(["/s", "8765", "--", "/c"], {
		start,
		spawn: () => {
			const child = new EventEmitter();
			setImmediate(() => child.emit("exit", null, "SIGKILL"));
			return child;
		},
	});
	assert.equal(killed, 137);
});

test("runBridge refuses a bad command line and reports a command that cannot start", async () => {
	const err = { text: "", write(chunk) { this.text += chunk; } };
	assert.equal(await runBridge(["/s", "nope", "--", "/c"], { stderr: err }), 2);
	assert.equal(await runBridge(["/s", "8765", "/c"], { stderr: err }), 2);
	const start = async (options) => ({ port: options.port, close: async () => {} });
	const failing = () => {
		const child = new EventEmitter();
		setImmediate(() => child.emit("error", Object.assign(new Error("spawn /c ENOENT"), { code: "ENOENT" })));
		return child;
	};
	assert.equal(await runBridge(["/s", "8765", "--", "/c"], { start, spawn: failing, stderr: err }), 127);
	assert.match(err.text, /could not start \/c/);
});
