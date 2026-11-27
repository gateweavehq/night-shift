// The only way out of the sandbox: an HTTP proxy that Night Shift serves on a Unix socket. The bridge
// inside the sandbox pipes the coder's model calls here, and this forwards them to the model connector's
// base URL and nowhere else. The gateway adds the key, so the coder's own Authorization header is dropped.
import { chmod as nodeChmod, lstat as nodeLstat, mkdir as nodeMkdir, rm as nodeRm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { dirname } from "node:path";

/** A path the proxy answers itself, so the self-test can reach it without calling the model. */
export const PROXY_PING_PATH = "/night-shift-proxy/ping";
/** Set on every answer the proxy writes itself: "ok" for the ping, "refused" for a refusal. */
export const PROXY_HEADER = "x-night-shift-proxy";

// Hop-by-hop headers belong to one connection. Host is set for the base URL. Authorization and x-api-key are
// the coder's, and the gateway adds the real key.
const DROPPED_REQUEST_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-connection",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"host",
	"authorization",
	"x-api-key",
]);
const DROPPED_RESPONSE_HEADERS = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "trailer"]);

/**
 * Where a request goes, or why it may not. Only origin-form targets ("/path?query") are taken, and they are
 * read as paths under the base URL. Anything that could step out of the base path is refused before any URL
 * parsing: dot segments, backslashes and encoded dots or slashes.
 * @returns {{ ok: true, url: URL } | { ok: false, reason: string }}
 */
export function proxyTarget(baseUrl, requestTarget) {
	const base = new URL(baseUrl);
	const basePath = base.pathname.replace(/\/+$/, "");
	if (typeof requestTarget !== "string" || !requestTarget.startsWith("/") || requestTarget.startsWith("//")) {
		return { ok: false, reason: "only a path under the model base URL is forwarded" };
	}
	const cut = requestTarget.search(/[?#]/);
	const pathPart = cut === -1 ? requestTarget : requestTarget.slice(0, cut);
	const query = cut === -1 ? "" : requestTarget.slice(cut).replace(/#.*$/, "");
	if (/[\\]|%2e|%2f|%5c|%00/i.test(pathPart) || pathPart.split("/").some((segment) => segment === "." || segment === "..")) {
		return { ok: false, reason: "the path steps outside the model base URL" };
	}
	const url = new URL(`${base.origin}${basePath}${pathPart}${query}`);
	if (url.origin !== base.origin || !(url.pathname === basePath || url.pathname.startsWith(`${basePath}/`))) {
		return { ok: false, reason: "the path steps outside the model base URL" };
	}
	return { ok: true, url };
}

export function forwardedHeaders(headers, url) {
	const out = {};
	for (const [name, value] of Object.entries(headers)) {
		if (!DROPPED_REQUEST_HEADERS.has(name.toLowerCase())) out[name] = value;
	}
	out.host = url.host;
	return out;
}

function responseHeaders(headers) {
	const out = {};
	for (const [name, value] of Object.entries(headers)) {
		if (!DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) out[name] = value;
	}
	return out;
}

const defaultRequest = (url, options) => (url.protocol === "https:" ? https : http).request(url, options);

/** Whether a process accepts connections on a Unix socket. Refused or missing means nobody serves it. */
export function socketAnswers(socketPath, { timeoutMs = 2000 } = {}) {
	return new Promise((resolve, reject) => {
		const socket = net.connect(socketPath);
		const done = (fn) => {
			socket.destroy();
			fn();
		};
		socket.setTimeout(timeoutMs, () => done(() => resolve(true)));
		socket.once("connect", () => done(() => resolve(true)));
		socket.once("error", (error) => done(() => (error.code === "ECONNREFUSED" || error.code === "ENOENT" ? resolve(false) : reject(error))));
	});
}

/**
 * @param {object} options
 * @param {string} options.baseUrl the model connector's base URL: the only place requests go
 * @param {string} options.socketPath where to listen
 * @param {(url: URL, options: object) => import("node:http").ClientRequest} [options.request] for tests
 * @param {{ warn: Function }} [options.log]
 * @returns {{ server: import("node:http").Server, listen: () => Promise<void>, close: () => Promise<void> }}
 */
export function createModelProxy({ baseUrl, socketPath, request = defaultRequest, log, platform = process.platform, chmod = nodeChmod, rm = nodeRm, lstat = nodeLstat, mkdir = nodeMkdir, isLive = socketAnswers }) {
	if (!baseUrl) throw new TypeError("the model proxy needs the model base URL");
	new URL(baseUrl); // fails early on a bad one

	const refuse = (res, status, reason, method) => {
		log?.warn("model proxy refused a request", { method, reason });
		res.writeHead(status, { "content-type": "text/plain; charset=utf-8", [PROXY_HEADER]: "refused" });
		res.end(`${reason}\n`);
	};

	const server = http.createServer((req, res) => {
		if (req.method === "GET" && req.url === PROXY_PING_PATH) {
			res.writeHead(200, { "content-type": "text/plain; charset=utf-8", [PROXY_HEADER]: "ok" });
			res.end("ok\n");
			return;
		}
		const target = proxyTarget(baseUrl, req.url);
		if (!target.ok) {
			req.resume();
			refuse(res, 403, target.reason, req.method);
			return;
		}
		const upstream = request(target.url, { method: req.method, headers: forwardedHeaders(req.headers, target.url) });
		upstream.on("response", (answer) => {
			res.writeHead(answer.statusCode ?? 502, responseHeaders(answer.headers));
			// Streaming answers (server-sent events) pass through chunk by chunk.
			res.flushHeaders();
			answer.pipe(res);
			answer.on("error", () => res.destroy());
		});
		upstream.on("error", (error) => {
			if (res.headersSent) {
				res.destroy();
				return;
			}
			res.writeHead(502, { "content-type": "text/plain; charset=utf-8", [PROXY_HEADER]: "upstream-failed" });
			res.end(`the model connector could not be reached: ${error.code ?? error.message}\n`);
		});
		// A coder that hangs up ends the upstream call too, so nothing keeps spending after it.
		res.on("close", () => {
			if (!res.writableFinished) upstream.destroy();
		});
		req.pipe(upstream);
	});
	// CONNECT and upgrades never reach the request handler, so they are refused here.
	server.on("connect", (req, socket) => {
		log?.warn("model proxy refused a request", { method: "CONNECT", reason: "CONNECT is not allowed" });
		socket.end(`HTTP/1.1 405 Method Not Allowed\r\n${PROXY_HEADER}: refused\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
	});
	server.on("upgrade", (req, socket) => {
		log?.warn("model proxy refused a request", { method: req.method, reason: "upgrades are not allowed" });
		socket.end(`HTTP/1.1 403 Forbidden\r\n${PROXY_HEADER}: refused\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
	});

	return {
		server,
		async listen() {
			if (platform !== "win32") {
				// setup makes the socket directory; an install from before it had none, and the service owns its parent.
				await mkdir(dirname(socketPath), { recursive: true, mode: 0o755 });
				// A live socket belongs to a running service, which must keep it. Only a socket nobody answers on, left by
				// a process that ended, is removed; anything that is not a socket is never removed.
				const found = await lstat(socketPath).catch((error) => {
					if (error.code === "ENOENT") return null;
					throw error;
				});
				if (found && !found.isSocket()) throw new Error(`the model proxy cannot listen on ${socketPath}: something that is not a socket is there`);
				if (found) {
					if (await isLive(socketPath)) throw new Error(`the model proxy cannot listen on ${socketPath}: another process is serving it`);
					await rm(socketPath, { force: true });
				}
			}
			await new Promise((resolve, reject) => {
				server.once("error", reject);
				server.listen(socketPath, () => {
					server.off("error", reject);
					resolve();
				});
			});
			// The coder user connects to it; connecting to a Unix socket needs write permission on it.
			if (platform !== "win32") await chmod(socketPath, 0o666);
		},
		close() {
			return new Promise((resolve) => {
				server.closeAllConnections?.();
				server.close(() => resolve());
			});
		},
	};
}
