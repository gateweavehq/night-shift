// The Sprite adapter: checkpoints through the `sprite-env` CLI, tasks through the management socket.
// Both are injected, so the module runs on any machine with fakes.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import http from "node:http";
import { boundedRedacted, redactDeep, redactKeyShapes } from "./log.js";

export class SpriteEnvError extends Error {
	constructor(message) {
		super(message);
		this.name = "SpriteEnvError";
	}
}

const ID = /^v\d+$/;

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

// A BigInt, so ids past 2^53 still compare exactly.
function idNumber(id) {
	return BigInt(String(id).slice(1));
}

function compareIds(a, b) {
	const x = idNumber(a);
	const y = idNumber(b);
	return x < y ? -1 : x > y ? 1 : 0;
}

function describe(result, redact) {
	const text = (result.stderr || result.stdout || "").trim();
	return text === "" ? `exit code ${result.code}` : boundedRedacted(text, { limit: 500, redact, side: "tail", partial: false });
}

/**
 * @param {object} [deps]
 * @param {(file: string, args: string[]) => Promise<{code: number, stdout: string, stderr: string}>} [deps.run]
 * @param {(request: {method: string, path: string, body?: object}) => Promise<{status: number, data: any}>} [deps.socket]
 * @param {string} [deps.command] the CLI to run
 * @param {(text: string) => string} [deps.redact] cleans CLI output and API answers before they are cut into an error
 * @param {string} [deps.defaultExpire] how long a task holds the Sprite when no expiry is given
 */
export function createSpriteEnv({ run = defaultRun, socket = defaultSocket, command = "sprite-env", defaultExpire = "5m", redact = redactKeyShapes } = {}) {
	const cut = (text, limit, side = "head") => boundedRedacted(text, { limit, redact, side, partial: false });
	const expiries = new Map();

	async function cli(args) {
		const result = await run(command, args);
		if (result.code !== 0) throw new SpriteEnvError(`${command} ${args.slice(0, 2).join(" ")} failed: ${describe(result, redact)}`);
		return result;
	}

	// Lists through the management socket: the CLI's text output is not documented, so it is never parsed.
	// The documented answer is an array of { id, comment, create_time }. Comments come back as they are.
	async function listCheckpoints() {
		const { status, data } = await socket({ method: "GET", path: "/v1/checkpoints" });
		if (status < 200 || status >= 300) {
			const detail = typeof data === "string" ? redact(data) : JSON.stringify(redactDeep(data ?? "", redact));
			throw new SpriteEnvError(`checkpoints API GET /v1/checkpoints answered ${status}: ${cut(detail, 300)}`);
		}
		if (!Array.isArray(data) || data.some((row) => row === null || typeof row !== "object" || typeof row.id !== "string")) {
			throw new SpriteEnvError("the checkpoint list is not an array of objects with a string id");
		}
		return data
			.filter((row) => ID.test(row.id))
			// A comment that is not a string is kept as "", so it can never match a tagged comment.
			.map((row) => ({
				id: row.id,
				comment: typeof row.comment === "string" ? row.comment : "",
				createdAt: String(row.create_time ?? ""),
			}))
			.sort((a, b) => compareIds(a.id, b.id));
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
		// No trimming: the comment must equal what we sent. Ids are sequential, so the highest number is
		// the newest, whatever order the list came in.
		const matches = rows.filter((row) => row.comment === tagged);
		if (matches.length === 0) {
			const output = cut(`${created.stdout}\n${created.stderr}`.trim(), 500);
			throw new SpriteEnvError(`the checkpoint was created but its id could not be found in the list. Create output: ${output}`);
		}
		return matches.reduce((best, row) => (compareIds(row.id, best.id) > 0 ? row : best)).id;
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
			const detail = typeof data === "string" ? redact(data) : JSON.stringify(redactDeep(data ?? "", redact));
			throw new SpriteEnvError(`tasks API ${method} ${path} answered ${status}: ${cut(detail, 300)}`);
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
