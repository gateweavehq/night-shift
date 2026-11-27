// The Sprites gateway: one call() for every connector. The gateway identifies the calling Sprite
// itself, so this module never sends an Authorization header.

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

export function createGateway({ listUrl = DEFAULT_LIST_URL, fetch: fetchFn = globalThis.fetch, timeoutMs = 30_000 } = {}) {
	let bases = null;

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

	async function baseFor(provider) {
		const name = String(provider).toLowerCase();
		if (!bases) await discover();
		// A connector added since the last look: ask once more before giving up.
		if (!bases.has(name)) await discover();
		const base = bases.get(name);
		if (!base) throw new Error(`no gateway connector for provider "${provider}"`);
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

	return { call };
}
