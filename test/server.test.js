import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { createLog } from "../src/log.js";
import { createServer } from "../src/server.js";

async function setup(handler) {
	const lines = [];
	const entries = [];
	const log = createLog({
		write: (line) => {
			lines.push(line);
			entries.push(JSON.parse(line));
		},
	});
	const server = createServer({ handler, log });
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
	const t = await setup({ handle: async () => ({ status: 200, body: {} }) });
	try {
		await new Promise((resolve) => {
			const socket = net.connect(t.port, "127.0.0.1", () => {
				socket.write(
					"POST /webhook HTTP/1.1\r\n" +
						"host: 127.0.0.1\r\n" +
						"content-length: 1000\r\n" +
						"x-github-event: issues\r\n" +
						"x-github-delivery: delivery-1\r\n" +
						"\r\n" +
						'{"partial-body"',
				);
				setImmediate(() => socket.destroy());
			});
			socket.on("close", resolve);
		});
		await until(() => t.entries.some((entry) => entry.message === "request aborted by the client"), "the abort log");
		const entry = t.entries.find((item) => item.message === "request aborted by the client");
		assert.equal(entry.level, "info");
		assert.equal(entry.method, "POST");
		assert.equal(entry.path, "/webhook");
		assert.equal(entry.delivery, "delivery-1");
		assert.equal(t.entries.some((item) => item.level === "error"), false);
		assert.equal(t.lines.some((line) => line.includes("partial-body")), false);
	} finally {
		await t.close();
	}
});

test("a real handler error is still error, with the request's identity", async () => {
	const t = await setup({
		handle: async () => {
			throw new Error("handler broke");
		},
	});
	try {
		const response = await fetch(`http://127.0.0.1:${t.port}/webhook`, {
			method: "POST",
			headers: { "x-github-delivery": "delivery-2" },
			body: "{}",
		});
		assert.equal(response.status, 500);
		const entry = t.entries.find((item) => item.message === "request failed");
		assert.equal(entry.level, "error");
		assert.equal(entry.method, "POST");
		assert.equal(entry.path, "/webhook");
		assert.equal(entry.delivery, "delivery-2");
		assert.equal(entry.error.message, "handler broke");
	} finally {
		await t.close();
	}
});
