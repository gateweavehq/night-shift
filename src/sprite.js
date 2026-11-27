// The Sprite adapter: checkpoints through the `sprite-env` CLI, tasks through the management socket.
// Both are injected, so the module runs on any machine with fakes.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import http from "node:http";

export class SpriteEnvError extends Error {
	constructor(message) {
		super(message);
		this.name = "SpriteEnvError";
	}
}

const ID = /^v\d+$/;
const DATE_IN_TEXT = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/;

/** Runs a command without a shell. Resolves with the exit code instead of rejecting on a non-zero one. */
export function defaultRun(file, args, options = {}) {
	return new Promise((resolve, reject) => {
		execFile(file, args, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, windowsHide: true, ...options }, (error, stdout, stderr) => {
			if (error && typeof error.code !== "number") {
				reject(new SpriteEnvError(`could not run ${file}: ${error.message}`));
				return;
			}
			resolve({ code: error ? error.code : 0, stdout: String(stdout), stderr: String(stderr) });
		});
	});
}

/** Talks plain HTTP/JSON to the management socket. Resolves with { status, data }. */
export function defaultSocket({ method, path, body }, { socketPath = "/.sprite/api.sock", timeoutMs = 15_000 } = {}) {
	return new Promise((resolve, reject) => {
		const payload = body === undefined ? undefined : JSON.stringify(body);
		const headers = { Host: "sprite" };
		if (payload !== undefined) {
			headers["Content-Type"] = "application/json";
			headers["Content-Length"] = Buffer.byteLength(payload);
		}
		const req = http.request({ socketPath, method, path, headers, timeout: timeoutMs }, (res) => {
			const chunks = [];
			res.on("data", (chunk) => chunks.push(chunk));
			res.on("end", () => {
				const text = Buffer.concat(chunks).toString("utf8");
				let data = text;
				try {
					data = text === "" ? null : JSON.parse(text);
				} catch {
					// Keep the text: an error page is still worth showing.
				}
				resolve({ status: res.statusCode ?? 0, data });
			});
		});
		req.on("timeout", () => req.destroy(new Error("the management socket timed out")));
		req.on("error", reject);
		if (payload !== undefined) req.write(payload);
		req.end();
	});
}

function idNumber(id) {
	return Number(String(id).slice(1));
}

function describe(result) {
	const text = (result.stderr || result.stdout || "").trim();
	return text === "" ? `exit code ${result.code}` : text.slice(-500);
}

function parseCheckpointList(text) {
	const trimmed = text.trim();
	if (trimmed === "") return [];
	if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
		const parsed = JSON.parse(trimmed);
		const rows = Array.isArray(parsed) ? parsed : (parsed.checkpoints ?? []);
		return rows
			.map((row) => ({
				id: String(row.id ?? row.checkpoint_id ?? row.name ?? ""),
				comment: String(row.comment ?? ""),
				createdAt: String(row.createdAt ?? row.created_at ?? row.created ?? ""),
			}))
			.filter((row) => ID.test(row.id));
	}
	// Plain text: one checkpoint per line, with the id first. The exact layout is not documented,
	// so read it loosely. The comment is what is left after the id and the date, with only column
	// separators trimmed: a comment such as "retry-" must come back as it was written.
	const rows = [];
	for (const line of trimmed.split(/\r?\n/)) {
		const anchored = /^\s*(?:[*-]\s+)?(v\d+)\b/.exec(line);
		const found = anchored ?? /\b(v\d+)\b/.exec(line);
		if (!found) continue;
		const id = found[1];
		const at = found.index + found[0].length - id.length;
		let rest = `${anchored ? "" : line.slice(0, at)} ${line.slice(at + id.length)}`;
		const date = DATE_IN_TEXT.exec(rest)?.[0] ?? "";
		if (date) rest = rest.replace(date, " ");
		const comment = rest
			.replace(/^(?:\s*[|:,](?=\s))*\s*/, "")
			.replace(/(?:\s+\|)*\s*$/, "")
			.replace(/^(["'])(.*)\1$/, "$2");
		rows.push({ id, comment, createdAt: date });
	}
	return rows;
}

/**
 * @param {object} [deps]
 * @param {(file: string, args: string[]) => Promise<{code: number, stdout: string, stderr: string}>} [deps.run]
 * @param {(request: {method: string, path: string, body?: object}) => Promise<{status: number, data: any}>} [deps.socket]
 * @param {string} [deps.command] the CLI to run
 * @param {string} [deps.defaultExpire] how long a task holds the Sprite when no expiry is given
 */
export function createSpriteEnv({ run = defaultRun, socket = defaultSocket, command = "sprite-env", defaultExpire = "5m" } = {}) {
	const expiries = new Map();

	async function cli(args) {
		const result = await run(command, args);
		if (result.code !== 0) throw new SpriteEnvError(`${command} ${args.slice(0, 2).join(" ")} failed: ${describe(result)}`);
		return result;
	}

	async function listCheckpoints() {
		const { stdout } = await cli(["checkpoints", "list"]);
		let rows;
		try {
			rows = parseCheckpointList(stdout);
		} catch (error) {
			throw new SpriteEnvError(`could not read the checkpoint list: ${error.message}`);
		}
		return rows.sort((a, b) => idNumber(a.id) - idNumber(b.id));
	}

	async function checkpoint(comment) {
		if (typeof comment !== "string" || comment === "" || comment !== comment.trim() || /[\r\n]/.test(comment)) {
			throw new SpriteEnvError("a checkpoint comment must be one line, not empty, with no leading or trailing whitespace");
		}
		// The format of the create output is not known until a real Sprite prints it, so the id is never
		// read from it. A random tag makes the comment unique, and the list tells us which checkpoint it is.
		const tagged = `${comment} [${randomBytes(4).toString("hex")}]`;
		const created = await cli(["checkpoints", "create", "--comment", tagged]);
		const rows = await listCheckpoints();
		// listCheckpoints sorts oldest first, so the last exact match is the newest. No trimming: the
		// comment must equal what we sent.
		const matches = rows.filter((row) => row.comment === tagged);
		if (matches.length === 0) {
			const output = `${created.stdout}${created.stderr}`.trim().slice(0, 500);
			throw new SpriteEnvError(`the checkpoint was created but its id could not be found in the list. Create output: ${output}`);
		}
		return matches[matches.length - 1].id;
	}

	async function restore(id) {
		if (typeof id !== "string" || !ID.test(id)) throw new SpriteEnvError(`not a checkpoint id: ${String(id)}`);
		// On a real Sprite the process is killed during this call.
		await cli(["checkpoints", "restore", id]);
	}

	async function taskCall(method, path, body, { allowMissing = false } = {}) {
		const { status, data } = await socket({ method, path, ...(body === undefined ? {} : { body }) });
		if (status === 404 && allowMissing) return;
		if (status < 200 || status >= 300) {
			const detail = typeof data === "string" ? data : JSON.stringify(data ?? "");
			throw new SpriteEnvError(`tasks API ${method} ${path} answered ${status}: ${detail.slice(0, 300)}`);
		}
	}

	function taskName(name) {
		if (typeof name !== "string" || !/^[\w.-]+$/.test(name)) throw new SpriteEnvError(`not a valid task name: ${String(name)}`);
		return name;
	}

	return {
		checkpoint,
		restore,
		listCheckpoints,
		task: {
			async start(name, expire = defaultExpire) {
				taskName(name);
				await taskCall("POST", "/v1/tasks", { name, expire });
				expiries.set(name, expire);
			},
			async refresh(name, expire) {
				taskName(name);
				const next = expire ?? expiries.get(name) ?? defaultExpire;
				await taskCall("PUT", `/v1/tasks/${name}`, { expire: next });
				expiries.set(name, next);
			},
			async end(name) {
				taskName(name);
				expiries.delete(name);
				// A task that already expired is already ended.
				await taskCall("DELETE", `/v1/tasks/${name}`, undefined, { allowMissing: true });
			},
		},
	};
}
