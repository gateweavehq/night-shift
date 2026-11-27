import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createWorkspace, defaultRunGit } from "../src/workspace.js";

const REPO = "example-org/example-repo";

function gitBlobSha(content) {
	return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

/** A tiny in-memory GitHub: just the four Git Data API reads the workspace makes. */
function fakeGitHub(files, { truncated = false, branchType = "commit", tamper = false } = {}) {
	const blobs = new Map();
	const tree = Object.entries(files).map(([filePath, spec]) => {
		const content = Buffer.isBuffer(spec.content) ? spec.content : Buffer.from(spec.content);
		const sha = gitBlobSha(content);
		blobs.set(sha, content);
		return { path: filePath, mode: spec.mode ?? "100644", type: "blob", sha, size: spec.size ?? content.length };
	});
	const calls = [];
	const base = `/repos/${REPO}`;
	const gateway = {
		async call(provider, method, apiPath) {
			calls.push(`${provider} ${method} ${apiPath}`);
			assert.equal(provider, "github");
			assert.equal(method, "GET");
			if (apiPath === `${base}/git/ref/heads/main`) return { status: 200, data: { object: { type: branchType, sha: "c0mmit" } } };
			if (apiPath === `${base}/git/commits/c0mmit`) return { status: 200, data: { tree: { sha: "7ree" } } };
			if (apiPath === `${base}/git/trees/7ree?recursive=1`) return { status: 200, data: { sha: "7ree", tree, truncated } };
			const blob = /^\/repos\/[^/]+\/[^/]+\/git\/blobs\/(\w+)$/.exec(apiPath);
			if (blob && blobs.has(blob[1])) {
				const content = tamper ? Buffer.from("not the real bytes") : blobs.get(blob[1]);
				return { status: 200, data: { encoding: "base64", content: content.toString("base64"), size: content.length } };
			}
			return { status: 404, data: { message: "Not Found" } };
		},
	};
	return { gateway, calls };
}

async function withDir(fn) {
	const parent = await mkdtemp(path.join(tmpdir(), "ns-workspace-"));
	try {
		await fn(path.join(parent, "copy"));
	} finally {
		await rm(parent, { recursive: true, force: true });
	}
}

const sample = {
	"README.md": { content: "# Sample\n" },
	"src/index.js": { content: "export const one = 1;\r\nexport const two = 2;\r\n" },
	"bin/run.sh": { content: "#!/bin/sh\necho hi\n", mode: "100755" },
	"data/blob.bin": { content: Buffer.from([0, 255, 1, 254, 13, 10, 0]) },
	"docs/old.md": { content: "old\n" },
	"empty.txt": { content: "" },
};

test("the working copy holds the files byte for byte, built ref, commit, tree, then blobs", async () => {
	const { gateway, calls } = fakeGitHub(sample);
	await withDir(async (dir) => {
		const ws = await createWorkspace({ gateway, repo: REPO, dir });
		assert.deepEqual(calls.slice(0, 3), [
			`github GET /repos/${REPO}/git/ref/heads/main`,
			`github GET /repos/${REPO}/git/commits/c0mmit`,
			`github GET /repos/${REPO}/git/trees/7ree?recursive=1`,
		]);
		assert.ok(calls.slice(3).every((c) => c.includes("/git/blobs/")));
		assert.equal(ws.commitSha, "c0mmit");
		for (const [filePath, spec] of Object.entries(sample)) {
			const onDisk = await readFile(path.join(dir, ...filePath.split("/")));
			assert.ok(onDisk.equals(Buffer.from(spec.content)), `${filePath} differs`);
		}
		if (process.platform !== "win32") {
			assert.ok(((await stat(path.join(dir, "bin", "run.sh"))).mode & 0o111) !== 0, "the executable bit is kept");
		}
		assert.deepEqual(await ws.changedFiles(), []);
		assert.equal(await ws.diff(), "");
	});
});

test("changedFiles and diff cover added, modified and deleted files", async () => {
	const { gateway } = fakeGitHub(sample);
	await withDir(async (dir) => {
		const ws = await createWorkspace({ gateway, repo: REPO, dir });
		await writeFile(path.join(dir, "src", "index.js"), "export const one = 1;\r\nexport const two = 3;\r\n");
		await writeFile(path.join(dir, "NEW.md"), "new file\n");
		await mkdir(path.join(dir, "deep", "er"), { recursive: true });
		await writeFile(path.join(dir, "deep", "er", "x.bin"), Buffer.from([0, 1, 2]));
		await rm(path.join(dir, "docs", "old.md"));

		const files = await ws.changedFiles();
		const byPath = Object.fromEntries(files.map((f) => [f.path, f]));
		assert.deepEqual(Object.keys(byPath).sort(), ["NEW.md", "deep/er/x.bin", "docs/old.md", "src/index.js"]);

		assert.equal(byPath["NEW.md"].status, "added");
		assert.equal(byPath["NEW.md"].mode, "100644");
		assert.ok(Buffer.isBuffer(byPath["NEW.md"].content));
		assert.equal(byPath["NEW.md"].content.toString(), "new file\n");
		assert.deepEqual([...byPath["deep/er/x.bin"].content], [0, 1, 2]);

		assert.equal(byPath["src/index.js"].status, "modified");
		assert.equal(byPath["src/index.js"].content.toString(), "export const one = 1;\r\nexport const two = 3;\r\n");

		assert.deepEqual(byPath["docs/old.md"], { path: "docs/old.md", status: "deleted", mode: "100644", content: null });

		const diff = await ws.diff();
		assert.match(diff, /^diff --git a\/NEW\.md b\/NEW\.md$/m);
		assert.match(diff, /^deleted file mode/m);
		assert.match(diff, /^\+export const two = 3;/m);
		assert.match(diff, /^-export const two = 2;/m);

		// A second call gives the same answer: staging is not a side effect the caller sees.
		assert.deepEqual((await ws.changedFiles()).map((f) => f.path), files.map((f) => f.path));
	});
});

test("an executable file keeps mode 100755 when it is changed or deleted", async () => {
	const { gateway } = fakeGitHub(sample);
	await withDir(async (dir) => {
		const ws = await createWorkspace({ gateway, repo: REPO, dir });
		await writeFile(path.join(dir, "bin", "run.sh"), "#!/bin/sh\necho changed\n");
		let [file] = await ws.changedFiles();
		assert.equal(file.path, "bin/run.sh");
		assert.equal(file.mode, "100755");
		await rm(path.join(dir, "bin", "run.sh"));
		[file] = await ws.changedFiles();
		assert.equal(file.status, "deleted");
		assert.equal(file.mode, "100755");
	});
});

test("changes still show when the coder made a commit of its own", async () => {
	const { gateway } = fakeGitHub(sample);
	await withDir(async (dir) => {
		const calls = [];
		const ws = await createWorkspace({
			gateway,
			repo: REPO,
			dir,
			runGit: (args, options) => {
				calls.push(args);
				return defaultRunGit(args, options);
			},
		});
		await writeFile(path.join(dir, "README.md"), "# Changed\n");
		await defaultRunGit(["-c", "user.name=x", "-c", "user.email=", "commit", "-aq", "-m", "coder commit"], { cwd: dir });
		const files = await ws.changedFiles();
		assert.deepEqual(files.map((f) => [f.path, f.status]), [["README.md", "modified"]]);
		assert.ok(calls.some((args) => args.includes("init")));
	});
});

test("it stops with a clear error when GitHub truncates the tree", async () => {
	await withDir(async (dir) => {
		await assert.rejects(createWorkspace({ gateway: fakeGitHub(sample, { truncated: true }).gateway, repo: REPO, dir }), /truncated/);
	});
});

test("it stops when the tree has more than 2,000 files", async () => {
	const many = {};
	for (let i = 0; i < 2001; i++) many[`f${i}.txt`] = { content: "x" };
	const { gateway, calls } = fakeGitHub(many);
	await withDir(async (dir) => {
		await assert.rejects(createWorkspace({ gateway, repo: REPO, dir }), /2001 files.*2000/);
		assert.ok(calls.every((c) => !c.includes("/git/blobs/")), "no blob is fetched for a repository that is too large");
	});
});

test("it stops when the files add up to more than 50 MB, by the sizes in the tree", async () => {
	const big = { "a.bin": { content: "a", size: 30 * 1024 * 1024 }, "b.bin": { content: "b", size: 21 * 1024 * 1024 } };
	await withDir(async (dir) => {
		await assert.rejects(createWorkspace({ gateway: fakeGitHub(big).gateway, repo: REPO, dir }), /more than the limit of 52428800/);
	});
});

test("it refuses paths that could escape the directory or plant git hooks", async () => {
	for (const bad of ["../escape.txt", ".git/hooks/pre-commit", "a/.GIT/config", "/abs.txt", "a//b.txt"]) {
		await withDir(async (dir) => {
			await assert.rejects(createWorkspace({ gateway: fakeGitHub({ [bad]: { content: "x" } }).gateway, repo: REPO, dir }), /not safe to write/, bad);
		});
	}
});

test("it refuses a blob that does not match its hash", async () => {
	await withDir(async (dir) => {
		await assert.rejects(createWorkspace({ gateway: fakeGitHub(sample, { tamper: true }).gateway, repo: REPO, dir }), /did not arrive intact/);
	});
});

test("it reports a failed GitHub call and a branch that is not a commit", async () => {
	await withDir(async (dir) => {
		await assert.rejects(createWorkspace({ gateway: fakeGitHub(sample).gateway, repo: REPO, dir, branch: "missing" }), /GitHub answered 404/);
	});
	await withDir(async (dir) => {
		await assert.rejects(createWorkspace({ gateway: fakeGitHub(sample, { branchType: "tag" }).gateway, repo: REPO, dir }), /does not point at a commit/);
	});
});

test("it will not build into a directory that already has files", async () => {
	await withDir(async (dir) => {
		await mkdir(dir, { recursive: true });
		await writeFile(path.join(dir, "keep.txt"), "mine");
		const { gateway, calls } = fakeGitHub(sample);
		await assert.rejects(createWorkspace({ gateway, repo: REPO, dir }), /not empty/);
		assert.equal(calls.length, 0);
		assert.equal(await readFile(path.join(dir, "keep.txt"), "utf8"), "mine");
	});
});

test("it rejects a bad repository name", async () => {
	await assert.rejects(createWorkspace({ gateway: fakeGitHub(sample).gateway, repo: "../etc", dir: "x" }), /not a repository name/);
});
