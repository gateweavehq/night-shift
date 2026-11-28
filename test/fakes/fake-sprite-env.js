// A fake `spriteEnv` for tests. Checkpoints live in memory and their snapshots in a temp directory,
// outside the working root. A restore copies a snapshot back over the root and then throws
// ProcessRestarted, as a real restore ends the process. A test then builds a new service over the
// same root and the same store, which is what a restart looks like.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export class ProcessRestarted extends Error {
	constructor(id) {
		super(`the process was restarted by a restore of ${id}`);
		this.name = "ProcessRestarted";
		this.checkpointId = id;
	}
}

/** What survives a restore: the checkpoints, the snapshots and the held tasks. */
export function createFakeSpriteStore({ now = () => new Date() } = {}) {
	const dir = mkdtempSync(path.join(tmpdir(), "night-shift-fake-sprite-"));
	return {
		dir,
		now,
		nextId: 0,
		checkpoints: [], // [{ id, comment, createdAt }]
		tasks: new Map(), // name -> { expire, refreshes }
		taskLog: [], // [{ op, name, expire? }]
		cleanup() {
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

function clearDir(dir) {
	mkdirSync(dir, { recursive: true });
	for (const entry of readdirSync(dir)) rmSync(path.join(dir, entry), { recursive: true, force: true });
}

/**
 * @param {object} options
 * @param {string} options.root the directory a checkpoint snapshots, standing in for the Sprite's disk
 * @param {ReturnType<typeof createFakeSpriteStore>} [options.store] pass the same store to every "boot"
 */
export function createFakeSpriteEnv({ root, store = createFakeSpriteStore() } = {}) {
	if (!root) throw new Error("createFakeSpriteEnv needs a root directory");

	return {
		root,
		store,

		async checkpoint(comment) {
			if (typeof comment !== "string" || comment.trim() === "") throw new Error("a checkpoint needs a comment");
			const id = `v${store.nextId++}`;
			mkdirSync(root, { recursive: true });
			cpSync(root, path.join(store.dir, id), { recursive: true });
			store.checkpoints.push({ id, comment, createdAt: store.now().toISOString() });
			return id;
		},

		async listCheckpoints() {
			return store.checkpoints.map((row) => ({ ...row }));
		},

		// What the management socket answers, so the real adapter can run over this store: the documented
		// GET /v1/checkpoints returns an array of { comment, create_time, id }.
		async socket({ method, path: requestPath }) {
			if (method === "GET" && requestPath === "/v1/checkpoints") {
				return {
					status: 200,
					data: store.checkpoints.map((row) => ({ comment: row.comment, create_time: row.createdAt, id: row.id })),
				};
			}
			return { status: 404, data: "not found" };
		},

		async restore(id) {
			const snapshot = path.join(store.dir, String(id));
			if (!store.checkpoints.some((row) => row.id === id) || !existsSync(snapshot)) {
				throw new Error(`no such checkpoint: ${String(id)}`);
			}
			clearDir(root);
			for (const entry of readdirSync(snapshot)) {
				cpSync(path.join(snapshot, entry), path.join(root, entry), { recursive: true });
			}
			throw new ProcessRestarted(id);
		},

		task: {
			async start(name, expire = "5m") {
				store.tasks.set(name, { expire, refreshes: 0 });
				store.taskLog.push({ op: "start", name, expire });
			},
			async refresh(name, expire) {
				const task = store.tasks.get(name);
				if (!task) throw new Error(`no such task: ${name}`);
				task.refreshes += 1;
				if (expire) task.expire = expire;
				store.taskLog.push({ op: "refresh", name, expire: task.expire });
			},
			async end(name) {
				store.tasks.delete(name);
				store.taskLog.push({ op: "end", name });
			},
		},
	};
}

/** A restore double that records the call but returns instead of restarting the process. */
export function restoreThatReturns(inner, onRestore) {
	return {
		...inner,
		restore: async (id) => {
			onRestore?.(id);
		},
	};
}
