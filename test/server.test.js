import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { createLog } from "../src/log.js";
import { createServer } from "../src/server.js";
import { blockingFirstHandler, okHandler, throwingHandler } from "./fakes/http-handlers.js";

async function setup(handler, options = {}) {
	const lines = [];
	const entries = [];
	const log = createLog({
		write: (line) => {
			lines.push(line);
			entries.push(JSON.parse(line));
		},
	});
	const server = createServer({ handler, log, ...options });
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		server,
		lines,
		entries,
		port: server.address().port,
		close: async () => {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		},
	};
}

async function until(check, what) {
	for (let index = 0; index < 100; index++) {
		if (check()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`timed out waiting for ${what}`);
}

test("a client that aborts mid-body is info, with method, path and delivery", async () => {
	const t = await setup(okHandler());
	try {
		await new Promise((resolve) => {
			const socket = net.connect(t.port, "127.0.0.1", () => {
				socket.write(
					"POST /webhook HTTP/1.1\r\n" +
						"host: 127.0.0.1\r\n" +
						"content-length: 1000\r\n" +
						"x-github-event: issues\r\n" +
						"x-github-delivery: 123e4567-e89b-42d3-a456-426614174000\r\n" +
						"\r\n" +
						'{"partial-body"',
				);
				setImmediate(() => socket.destroy());
			});
			socket.on("close", resolve);
		});
		await until(() => t.entries.some((entry) => entry.message === "request aborted by the client"), "the abort log");
		const aborts = t.entries.filter((item) => item.message === "request aborted by the client");
		assert.equal(aborts.length, 1);
		const entry = aborts[0];
		assert.equal(entry.level, "info");
		assert.equal(entry.method, "POST");
		assert.equal(entry.path, "/webhook");
		assert.equal(entry.delivery, "123e4567-e89b-42d3-a456-426614174000");
		assert.equal(t.entries.some((item) => item.level === "error"), false);
		assert.equal(t.lines.some((line) => line.includes("partial-body")), false);
	} finally {
		await t.close();
	}
});

test("a real handler error is still error, with the request's identity", async () => {
	const t = await setup(throwingHandler());
	try {
		const response = await fetch(`http://127.0.0.1:${t.port}/webhook`, {
			method: "POST",
			headers: { "x-github-delivery": "123e4567-e89b-42d3-a456-426614174001" },
			body: "{}",
		});
		assert.equal(response.status, 500);
		const entry = t.entries.find((item) => item.message === "request failed");
		assert.equal(entry.level, "error");
		assert.equal(entry.method, "POST");
		assert.equal(entry.path, "/webhook");
		assert.equal(entry.delivery, "123e4567-e89b-42d3-a456-426614174001");
		assert.equal(entry.error.message, "handler broke");
	} finally {
		await t.close();
	}
});

test("a body timeout answers 408 and is logged as a timeout", async () => {
	const t = await setup(okHandler(), { bodyTimeoutMs: 30 });
	try {
		const received = await new Promise((resolve) => {
			let data = "";
			const socket = net.connect(t.port, "127.0.0.1", () => {
				socket.write(
					"POST /webhook HTTP/1.1\r\n" +
						"host: 127.0.0.1\r\n" +
						"content-length: 1000\r\n" +
						"connection: close\r\n" +
						"\r\n" +
						'{"partial-body"',
				);
				setTimeout(() => socket.destroy(), 200);
			});
			socket.on("data", (chunk) => {
				data += chunk;
			});
			socket.on("close", () => resolve(data));
		});
		assert.match(received, /^HTTP\/1\.1 408\b/);
		await until(() => t.entries.some((entry) => entry.message === "request body timed out"), "the timeout log");
		const entry = t.entries.find((item) => item.message === "request body timed out");
		assert.equal(entry.level, "info");
		assert.equal(entry.method, "POST");
		assert.equal(entry.path, "/webhook");
		assert.equal(t.entries.some((item) => item.message === "request aborted by the client"), false);
		assert.equal(t.entries.some((item) => item.level === "error"), false);
	} finally {
		await t.close();
	}
});

test("a queued timeout answer reaches the wire before close, and its late body never reaches the handler", async () => {
	const double = blockingFirstHandler();
	const t = await setup(double.handler, { bodyTimeoutMs: 30 });
	try {
		const received = await new Promise((resolve) => {
			let data = "";
			const socket = net.connect(t.port, "127.0.0.1", () => {
				socket.write(
					"POST /webhook HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-length: 2\r\n\r\n{}" +
						"POST /webhook HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-length: 1000\r\n\r\npartial",
				);
				// The body finishes while the first answer keeps the 408 queued.
				setTimeout(() => socket.write("x".repeat(993)), 45);
				setTimeout(() => double.releaseFirst(), 90);
			});
			socket.on("data", (chunk) => {
				data += chunk;
			});
			socket.on("close", () => resolve({ data, stuck: false }));
			setTimeout(() => {
				socket.destroy();
				resolve({ data, stuck: true });
			}, 400);
		});
		assert.equal(received.stuck, false);
		assert.equal((received.data.match(/HTTP\/1\.1 200\b/g) ?? []).length, 1);
		assert.equal((received.data.match(/HTTP\/1\.1 408\b/g) ?? []).length, 1);
		assert.ok(received.data.indexOf("HTTP/1.1 200") < received.data.indexOf("HTTP/1.1 408"));
		assert.match(received.data.slice(received.data.indexOf("HTTP/1.1 408")), /connection: close/i);
		assert.equal(double.calls.length, 1);
	} finally {
		await t.close();
	}
});

test("a queued 404 or 405 answer closes instead of draining its upload", async () => {
	for (const [method, path, status] of [
		["POST", "/elsewhere", 404],
		["GET", "/webhook", 405],
	]) {
		const double = blockingFirstHandler();
		const t = await setup(double.handler, { bodyTimeoutMs: 300 });
		try {
			const received = await new Promise((resolve) => {
				let data = "";
				const socket = net.connect(t.port, "127.0.0.1", () => {
					socket.write(
						"POST /webhook HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-length: 2\r\n\r\n{}" +
							`${method} ${path} HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-length: 1000\r\n\r\npartial`,
					);
					setTimeout(() => double.releaseFirst(), 60);
				});
				socket.on("data", (chunk) => {
					data += chunk;
				});
				socket.on("close", () => resolve({ data, stuck: false }));
				setTimeout(() => {
					socket.destroy();
					resolve({ data, stuck: true });
				}, 300);
			});
			assert.equal(received.stuck, false, `${method} ${path}`);
			assert.equal((received.data.match(/HTTP\/1\.1 200\b/g) ?? []).length, 1);
			assert.equal((received.data.match(new RegExp(`HTTP/1\\.1 ${status}\\b`, "g")) ?? []).length, 1);
			assert.ok(received.data.indexOf("HTTP/1.1 200") < received.data.indexOf(`HTTP/1.1 ${status}`));
			assert.match(received.data.slice(received.data.indexOf(`HTTP/1.1 ${status}`)), /connection: close/i);
			assert.equal(double.calls.length, 1);
		} finally {
			await t.close();
		}
	}
});

test("a disconnect after response headers but before the body finishes is an abort", async () => {
	const big = "x".repeat(32 * 1024 * 1024);
	const t = await setup(okHandler({ big }));
	// A proxy that stops reading after the first response bytes keeps the rest of the large answer
	// in flight, then propagates the client disconnect immediately. The size only makes socket buffering
	// very likely, not guaranteed; reading directly from the client can let a fast loopback receive the
	// whole answer before the destroy call.
	const proxy = net.createServer((downstream) => {
		const upstream = net.connect(t.port, "127.0.0.1");
		downstream.pipe(upstream);
		let received = Buffer.alloc(0);
		let closed = false;
		upstream.on("data", (chunk) => {
			if (closed) return;
			received = Buffer.concat([received, chunk]);
			const end = received.indexOf("\r\n\r\n");
			if (end === -1) return;
			closed = true;
			downstream.write(received.subarray(0, end + 4), () => {
				downstream.destroy();
				upstream.destroy();
			});
		});
		downstream.on("close", () => upstream.destroy());
	});
	await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	try {
		await new Promise((resolve) => {
			const socket = net.connect(proxy.address().port, "127.0.0.1", () => {
				socket.write("POST /webhook HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-length: 0\r\n\r\n");
			});
			socket.resume();
			socket.on("close", resolve);
		});
		await until(() => t.entries.some((entry) => entry.message === "request aborted by the client"), "the abort log");
		assert.equal(t.entries.filter((item) => item.message === "request aborted by the client").length, 1);
		assert.equal(t.entries.some((item) => item.level === "error"), false);
	} finally {
		await new Promise((resolve) => proxy.close(resolve));
		await t.close();
	}
});

test("a normal completion logs no abort", async () => {
	const t = await setup(okHandler());
	try {
		const response = await fetch(`http://127.0.0.1:${t.port}/webhook`, { method: "POST", body: "{}" });
		assert.equal(response.status, 200);
		await response.text();
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(t.entries.filter((item) => item.message === "request aborted by the client").length, 0);
	} finally {
		await t.close();
	}
});

test("a large response is written as bytes and never splits a surrogate pair", async () => {
	const big = `${"x".repeat(65527)}😀y`;
	const expected = JSON.stringify({ big });
	const t = await setup(okHandler({ big }));
	try {
		const response = await fetch(`http://127.0.0.1:${t.port}/webhook`, { method: "POST", body: "{}" });
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("content-length"), String(Buffer.byteLength(expected)));
		assert.equal(await response.text(), expected);
	} finally {
		await t.close();
	}
});

test("an upload rejected as 404 or 405 still reaches its request deadline", async () => {
	for (const request of [
		["POST", "/elsewhere", "404"],
		["GET", "/webhook", "405"],
	]) {
		const [method, path, status] = request;
		const t = await setup(okHandler(), { bodyTimeoutMs: 30 });
		try {
			const outcome = await new Promise((resolve) => {
				let data = "";
				const socket = net.connect(t.port, "127.0.0.1", () => {
					socket.write(`${method} ${path} HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-length: 1000\r\n\r\npartial`);
				});
				socket.on("data", (chunk) => {
					data += chunk;
				});
				const stuck = setTimeout(() => {
					socket.destroy();
					resolve({ data, stuck: true });
				}, 250);
				socket.on("close", () => {
					clearTimeout(stuck);
					resolve({ data, stuck: false });
				});
			});
			assert.equal(outcome.stuck, false, `${method} ${path}`);
			assert.match(outcome.data, new RegExp(`^HTTP/1\\.1 ${status}\\b`));
			await until(() => t.entries.some((entry) => entry.message === "request body timed out"), "the timeout log");
		} finally {
			await t.close();
		}
	}
});

test("a delivery header that is not shaped like a GitHub delivery id is not logged", async () => {
	const t = await setup(throwingHandler());
	try {
		const response = await fetch(`http://127.0.0.1:${t.port}/webhook`, {
			method: "POST",
			headers: { "x-github-delivery": "delivery-not-a-uuid" },
			body: "{}",
		});
		assert.equal(response.status, 500);
		const entry = t.entries.find((item) => item.message === "request failed");
		assert.equal("delivery" in entry, false);
		assert.equal(t.lines.some((line) => line.includes("delivery-not-a-uuid")), false);
	} finally {
		await t.close();
	}
});
