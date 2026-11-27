// The Sprites gateway: one call() for every connector. The gateway identifies the calling Sprite
// itself, so this module never sends an Authorization header.

import { redactDeep } from "./log.js";

export const DEFAULT_LIST_URL = "https://api.sprites.dev/v1/gateway/list";

function providerOf(entry) {
	const named = entry.provider ?? entry.name ?? entry.type;
	if (typeof named === "string" && named) return named.toLowerCase();
	// Fall back to the base URL, which is .../gateway/<provider>/<connection_id>.
	const match = /\/gateway\/([^/]+)\//.exec(`${entry.gateway_base_url ?? ""}/`);
	return match ? match[1].toLowerCase() : null;
}

// The list's exact envelope is not documented, so accept a bare array or the usual wrappers.
function entriesOf(data) {
	if (Array.isArray(data)) return data;
	if (data && typeof data === "object") {
		for (const key of ["connections", "connectors", "providers", "gateways", "data"]) {
			if (Array.isArray(data[key])) return data[key];
		}
	}
	return [];
}

// Media types are case-insensitive: "Application/JSON; charset=utf-8" is JSON too, and so is any
// "+json" type such as application/vnd.github+json.
function isJson(contentType) {
	const type = String(contentType ?? "").split(";")[0].trim().toLowerCase();
	return type === "application/json" || type === "text/json" || type.endsWith("+json");
}

// How long a connector that the list did not have is not looked for again.
export const MISS_RETRY_MS = 30_000;

export function createGateway({ listUrl = DEFAULT_LIST_URL, fetch: fetchFn = globalThis.fetch, timeoutMs = 30_000, now = () => Date.now(), missRetryMs = MISS_RETRY_MS } = {}) {
	let bases = null;
	let inflight = null;
	const misses = new Map(); // provider -> when the list last lacked it

	async function discover() {
		const res = await fetchFn(listUrl, {
			method: "GET",
			headers: { accept: "application/json" },
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (res.status !== 200) throw new Error(`gateway list failed with status ${res.status}`);
		const found = new Map();
		for (const entry of entriesOf(await res.json())) {
			const provider = providerOf(entry);
			const base = entry.gateway_base_url;
			if (provider && typeof base === "string" && base && !found.has(provider)) {
				found.set(provider, base.replace(/\/+$/, ""));
			}
		}
		bases = found;
	}

	// Callers that overlap share one request. A failed request is not kept, so the next caller tries again.
	function load() {
		inflight ??= discover().finally(() => {
			inflight = null;
		});
		return inflight;
	}

	async function baseFor(provider) {
		const name = String(provider).toLowerCase();
		let looked = false;
		if (!bases) {
			await load();
			looked = true;
		} else if (!bases.has(name) && !(now() - (misses.get(name) ?? -Infinity) < missRetryMs)) {
			// A connector added since the last look: ask once more, but not again and again for one that is not there.
			await load();
			looked = true;
		}
		const base = bases.get(name);
		if (!base) {
			// The miss expires `missRetryMs` after the request that found it. Asking again never extends it.
			if (looked) misses.set(name, now());
			throw new Error(`no gateway connector for provider "${provider}"`);
		}
		misses.delete(name);
		return base;
	}

	async function call(provider, method, path, body, options = {}) {
		if (typeof path !== "string" || !path.startsWith("/")) throw new Error("gateway path must start with /");
		const base = await baseFor(provider);
		const headers = { accept: "application/json" };
		for (const [name, value] of Object.entries(options.headers ?? {})) {
			if (name.toLowerCase() !== "authorization") headers[name.toLowerCase()] = value;
		}
		if (body !== undefined) headers["content-type"] = "application/json";
		const res = await fetchFn(base + path, {
			method: String(method).toUpperCase(),
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(options.timeoutMs ?? timeoutMs),
		});
		const text = await res.text();
		let data = text;
		if (isJson(res.headers.get("content-type"))) {
			try {
				data = text === "" ? null : JSON.parse(text);
			} catch {
				data = text;
			}
		}
		return { status: res.status, data, headers: Object.fromEntries(res.headers) };
	}

	// The connector's own base URL, from the same list `call` uses, without a trailing slash.
	return { call, baseUrl: baseFor };
}

/**
 * The base URL Claude Code talks to, in this order: `config.coder.baseUrl`, `NIGHT_SHIFT_MODEL_BASE_URL`, then
 * the `openrouter` connector's base from the gateway list. The gateway list is only read when the first two are empty.
 */
export async function modelBaseUrl({ config, env = process.env, gateway }) {
	const configured = [config?.coder?.baseUrl, env?.NIGHT_SHIFT_MODEL_BASE_URL].find((value) => typeof value === "string" && value.trim() !== "");
	if (configured) return configured.trim();
	if (typeof gateway?.baseUrl !== "function") throw new Error("no model base URL: set coder.baseUrl or NIGHT_SHIFT_MODEL_BASE_URL");
	return gateway.baseUrl("openrouter");
}

/** A write that was refused because file content held the webhook secret. The message never holds it. */
export class SecretInContentError extends Error {
	constructor(message) {
		super(message);
		this.name = "SecretInContentError";
		this.code = "secret-in-content";
	}
}

/** A write that was refused because the process is about to be replaced by a restore. */
export class HaltedError extends Error {
	constructor(message) {
		super(message);
		this.name = "HaltedError";
		this.code = "halted";
	}
}

const WRITES = new Set(["POST", "PATCH", "PUT", "DELETE"]);

function holdsSecret(value, secrets) {
	return typeof value === "string" && secrets.some((secret) => value.includes(secret));
}

// Content in a request can be base64 (blobs and the contents API) or plain text (inline tree content).
function contentHoldsSecret(content, encoding, secrets) {
	if (typeof content !== "string") return false;
	if (holdsSecret(content, secrets)) return true;
	if (encoding === "utf-8" || encoding === "utf8") return false;
	const decoded = Buffer.from(content, "base64");
	return secrets.some((secret) => decoded.includes(secret));
}

// Which parts of a write are a file's content or name. They are checked and never rewritten: a test fixture
// may hold a fake key on purpose, and a changed file is a different change.
function fileParts(path, body) {
	const route = path.split("?")[0];
	if (/\/git\/blobs$/.test(route)) return { content: true, encoding: body?.encoding };
	if (/\/contents\/./.test(route)) return { content: true, encoding: "base64" };
	if (/\/git\/trees$/.test(route)) return { tree: true };
	return {};
}

/**
 * Wraps a gateway so that nothing written to GitHub can carry the webhook secret. It is the one choke point
 * for every write (POST, PATCH, PUT and DELETE to the `github` connector), whatever module makes it:
 * - Every string in a JSON body (comments, pull request titles and bodies, commit messages) goes through the
 *   redactor, which removes the webhook secret and key-shaped values.
 * - File content is the exception. A blob, a contents-API file or inline tree content that holds the exact
 *   secret is refused with a SecretInContentError, and the content is never rewritten.
 * - The request path is refused too when it holds the secret, because a branch or file name is a string too.
 * - Once `halted()` is true (a restore returned), every call that is not a GET is refused with a HaltedError. This is
 *   what stops a merge or a comment that was already waiting on a read when the restore happened.
 * Other providers and reads pass through unchanged.
 * @param {{ call: Function }} gateway
 * @param {((text: string) => string) & { secrets?: readonly string[] }} redact from `createRedactor`
 */
export function redactingGateway(gateway, redact, { halted = () => false } = {}) {
	const secrets = (redact.secrets ?? []).filter((secret) => typeof secret === "string" && secret !== "");
	const refuse = (what) => {
		throw new SecretInContentError(`refused to write ${what} that holds the webhook secret`);
	};

	async function call(provider, method, path, body, options) {
		// A checkpoint was restored and the process is about to be replaced: nothing may be written, whoever asks.
		if (halted() && String(method).toUpperCase() !== "GET") {
			throw new HaltedError("refused to write: a checkpoint was restored and this process is about to restart");
		}
		if (String(provider).toLowerCase() !== "github" || !WRITES.has(String(method).toUpperCase())) {
			return gateway.call(provider, method, path, body, options);
		}
		if (holdsSecret(path, secrets)) refuse("a request whose address");
		if (body === undefined || body === null || typeof body !== "object") return gateway.call(provider, method, path, body, options);

		const parts = fileParts(path, body);
		let clean;
		if (parts.tree && Array.isArray(body.tree)) {
			const { tree, ...rest } = body;
			clean = {
				...redactDeep(rest, redact),
				tree: tree.map((entry) => {
					if (entry === null || typeof entry !== "object") return redactDeep(entry, redact);
					const { content, path: entryPath, ...others } = entry;
					if (contentHoldsSecret(content, "utf-8", secrets)) refuse("file content");
					if (holdsSecret(entryPath, secrets)) refuse("a file name");
					return { ...redactDeep(others, redact), ...(content === undefined ? {} : { content }), ...(entryPath === undefined ? {} : { path: entryPath }) };
				}),
			};
		} else if (parts.content) {
			const { content, ...rest } = body;
			if (contentHoldsSecret(content, parts.encoding, secrets)) refuse("file content");
			clean = { ...redactDeep(rest, redact), ...(content === undefined ? {} : { content }) };
		} else {
			clean = redactDeep(body, redact);
		}
		return gateway.call(provider, method, path, clean, options);
	}

	// Anything else the gateway offers (its base URL lookup) is kept.
	return { ...gateway, call };
}
