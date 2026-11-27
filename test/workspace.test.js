import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createWorkspace, defaultRunGit, openWorkspace } from "../src/workspace.js";

const REPO = "example-org/example-repo";
const SAVED_COMMIT = "d".repeat(40);

function gitBlobSha(content) {
	return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

/** A tiny in-memory GitHub: just the four Git Data API reads the workspace makes. */
function fakeGitHub(files, { truncated = false, branchType = "commit", tamper = false } = {}) {
	const blobs = new Map();
	const dirs = new Set();
	const tree = Object.entries(files).map(([filePath, spec]) => {
		const parts = filePath.split("/");
		for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
		// A submodule is a "commit" entry: GitHub lists it, but there is no blob behind it.
		if (spec.type === "commit") return { path: filePath, mode: spec.mode ?? "160000", type: "commit", sha: "a".repeat(40) };
		const content = Buffer.isBuffer(spec.content) ? spec.content : Buffer.from(spec.content);
		const sha = gitBlobSha(content);
		blobs.set(sha, content);
		return { path: filePath, mode: spec.mode ?? "100644", type: "blob", sha, size: spec.size ?? content.length };
	});
	for (const dir of dirs) tree.push({ path: dir, mode: "040000", type: "tree", sha: "b".repeat(40) });
	const calls = [];
	const base = `/repos/${REPO}`;
	const gateway = {
		async call(provider, method, apiPath) {
			calls.push(`${provider} ${method} ${apiPath}`);
			assert.equal(provider, "github");
			assert.equal(method, "GET");
			if (apiPath === `${base}/git/ref/heads/main`) return { status: 200, data: { object: { type: branchType, sha: "c0mmit" } } };
			if (apiPath === `${base}/git/commits/c0mmit` || apiPath === `${base}/git/commits/${SAVED_COMMIT}`) return { status: 200, data: { tree: { sha: "7ree" } } };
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

test("a copy can be built on a given commit instead of the branch head, and a commit id is checked first", async () => {
	const { gateway, calls } = fakeGitHub(sample);
	await withDir(async (dir) => {
		const ws = await createWorkspace({ gateway, repo: REPO, dir, commit: SAVED_COMMIT });
		assert.deepEqual(calls.slice(0, 2), [`github GET /repos/${REPO}/git/commits/${SAVED_COMMIT}`, `github GET /repos/${REPO}/git/trees/7ree?recursive=1`]);
		assert.equal(ws.commitSha, SAVED_COMMIT);
		assert.deepEqual(await ws.changedFiles(), []);
	});
	await withDir(async (dir) => {
		await assert.rejects(createWorkspace({ gateway, repo: REPO, dir, commit: "../heads/main" }), /not a commit id/);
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

async function canMakeLinks() {
	const parent = await mkdtemp(path.join(tmpdir(), "ns-link-probe-"));
	try {
		await symlink("target", path.join(parent, "link"));
		return true;
	} catch {
		return false;
	} finally {
		await rm(parent, { recursive: true, force: true });
	}
}

const linkTree = {
	"README.md": { content: "# hi\n" },
	"docs/guide.md": { content: "guide\n" },
	"link": { content: "README.md", mode: "120000" },
	"docs/up": { content: "../README.md", mode: "120000" },
};

// "win32" writes a link as a small file and tells git it is a link; "linux" makes a real link.
for (const [label, platform] of [["as small files when the disk has no links", "win32"], ["as real links", "linux"]]) {
	test(`symbolic links are kept as links, ${label}`, async (t) => {
		if (platform === "linux" && !(await canMakeLinks())) {
			t.skip("this machine cannot make symbolic links");
			return;
		}
		const { gateway } = fakeGitHub(linkTree);
		await withDir(async (dir) => {
			const ws = await createWorkspace({ gateway, repo: REPO, dir, platform });
			const listing = (await defaultRunGit(["ls-tree", "-r", "HEAD"], { cwd: dir })).toString("utf8");
			assert.match(listing, /^120000 blob \w+\tlink$/m);
			assert.match(listing, /^120000 blob \w+\tdocs\/up$/m);
			assert.match(listing, /^100644 blob \w+\tREADME\.md$/m);
			if (platform === "linux") {
				assert.equal(await readlink(path.join(dir, "link")), "README.md");
				assert.equal((await readlink(path.join(dir, "docs", "up"))).replaceAll("\\", "/"), "../README.md");
			} else {
				assert.equal(await readFile(path.join(dir, "link"), "utf8"), "README.md");
			}
			assert.deepEqual(await ws.changedFiles(), [], "an untouched link is not a change");
			assert.equal(await ws.diff(), "");

			// Point the link somewhere else.
			const link = path.join(dir, "link");
			if (platform === "linux") {
				await rm(link);
				await symlink("docs/guide.md", link);
			} else {
				await writeFile(link, "docs/guide.md");
			}
			assert.deepEqual(await ws.changedFiles(), [{ path: "link", status: "modified", mode: "120000", content: Buffer.from("docs/guide.md") }]);

			// Delete one: the mode of the link is kept.
			await rm(path.join(dir, "docs", "up"));
			const files = await ws.changedFiles();
			assert.deepEqual(
				files.map((f) => [f.path, f.status, f.mode]),
				[
					["docs/up", "deleted", "120000"],
					["link", "modified", "120000"],
				],
			);
			assert.equal(files[0].content, null);
		});
	});
}

test("a file turned into a link reports the link text, never what the link points at", async (t) => {
	if (!(await canMakeLinks())) {
		t.skip("this machine cannot make symbolic links");
		return;
	}
	const { gateway } = fakeGitHub(sample);
	await withDir(async (dir) => {
		const ws = await createWorkspace({ gateway, repo: REPO, dir, platform: "linux" });
		const outside = path.join(path.dirname(dir), "outside-secret.txt");
		await writeFile(outside, "OUTSIDE CONTENT");
		await rm(path.join(dir, "README.md"));
		// A relative target that leaves the working copy, in the form git stores on every platform.
		await symlink("../outside-secret.txt", path.join(dir, "README.md"));
		const file = (await ws.changedFiles()).find((f) => f.path === "README.md");
		assert.ok(file, "the new link is reported");
		assert.equal(file.mode, "120000");
		assert.equal(file.content.toString(), "../outside-secret.txt");
		assert.doesNotMatch(file.content.toString(), /OUTSIDE CONTENT/);
	});
});

test("change content is read from the staged blob, not from the working tree", async () => {
	const { gateway } = fakeGitHub(sample);
	await withDir(async (dir) => {
		const ws = await createWorkspace({
			gateway,
			repo: REPO,
			dir,
			runGit: async (args, options) => {
				// Swap the file the moment the content is read: only the staged copy may be used.
				if (args.includes("cat-file")) await writeFile(path.join(dir, "README.md"), "SWAPPED AFTER STAGING\n");
				return defaultRunGit(args, options);
			},
		});
		await writeFile(path.join(dir, "README.md"), "# Staged\n");
		const [file] = await ws.changedFiles();
		assert.equal(file.content.toString(), "# Staged\n");
	});
});

test("a submodule is refused by name, before any blob is fetched", async () => {
	const { gateway, calls } = fakeGitHub({ ...sample, "vendor/lib": { type: "commit" } });
	await withDir(async (dir) => {
		await assert.rejects(createWorkspace({ gateway, repo: REPO, dir }), /vendor\/lib is a submodule \(mode 160000\)/);
		assert.ok(calls.every((c) => !c.includes("/git/blobs/")));
	});
});

test("a symbolic link whose target is not valid UTF-8 is refused by path before any file blob is fetched", async () => {
	for (const platform of ["win32", "linux"]) {
		const { gateway, calls } = fakeGitHub({ ...sample, "bad/link": { content: Buffer.from([0x61, 0xff, 0x62]), mode: "120000" } });
		await withDir(async (dir) => {
			await assert.rejects(createWorkspace({ gateway, repo: REPO, dir, platform }), /bad\/link is a symbolic link whose target is not valid UTF-8/);
			const fetched = calls.filter((c) => c.includes("/git/blobs/"));
			assert.equal(fetched.length, 1, "only the link's own blob was fetched");
			assert.deepEqual(await readdir(dir), [], "nothing was written");
		});
	}
});

test("a mode the workspace cannot keep is refused by name", async () => {
	await withDir(async (dir) => {
		await assert.rejects(createWorkspace({ gateway: fakeGitHub({ "odd.txt": { content: "x", mode: "100664" } }).gateway, repo: REPO, dir }), /odd\.txt has the entry type blob and mode 100664/);
	});
});

test("a nested repository the coder adds is refused instead of reported as a file", async () => {
	const { gateway } = fakeGitHub(sample);
	await withDir(async (dir) => {
		const ws = await createWorkspace({ gateway, repo: REPO, dir });
		const nested = path.join(dir, "nested");
		await mkdir(nested);
		await writeFile(path.join(nested, "a.txt"), "a");
		await defaultRunGit(["init", "--quiet"], { cwd: nested });
		await defaultRunGit(["add", "."], { cwd: nested });
		await defaultRunGit(["-c", "user.name=x", "-c", "user.email=", "commit", "-qm", "inner"], { cwd: nested });
		await assert.rejects(ws.changedFiles(), /nested has mode 160000/);
	});
});

test("changedPathCount counts the paths without reading blobs or checking modes, so it counts a change changedFiles refuses", async () => {
	const { gateway } = fakeGitHub(sample);
	await withDir(async (dir) => {
		const ws = await createWorkspace({ gateway, repo: REPO, dir });
		assert.equal(await ws.changedPathCount(), 0);
		await writeFile(path.join(dir, "README.md"), "# Changed\n");
		await writeFile(path.join(dir, "added.txt"), "new\n");
		assert.equal(await ws.changedPathCount(), 2);
		const nested = path.join(dir, "nested");
		await mkdir(nested);
		await writeFile(path.join(nested, "a.txt"), "a");
		await defaultRunGit(["init", "--quiet"], { cwd: nested });
		await defaultRunGit(["add", "."], { cwd: nested });
		await defaultRunGit(["-c", "user.name=x", "-c", "user.email=", "commit", "-qm", "inner"], { cwd: nested });
		await assert.rejects(ws.changedFiles(), /nested has mode 160000/);
		assert.equal(await ws.changedPathCount(), 3);
	});
});

test("a later process opens the same working copy again with the two saved commits", async () => {
	const { gateway } = fakeGitHub(sample);
	await withDir(async (dir) => {
		const ws = await createWorkspace({ gateway, repo: REPO, dir });
		await writeFile(path.join(dir, "README.md"), "# Changed\n");
		const before = await ws.changedFiles();
		const again = openWorkspace({ dir, baseSha: ws.baseSha, commitSha: ws.commitSha });
		assert.equal(again.commitSha, "c0mmit");
		assert.deepEqual(await again.changedFiles(), before);
		assert.equal(await again.diff(), await ws.diff());
		assert.throws(() => openWorkspace({ dir }), /needs its directory and its baseline commit/);
	});
});

test("diffOf shows the files it is given, whatever the working copy holds now, and leaves the copy and its index alone", async () => {
	const { gateway } = fakeGitHub(sample);
	await withDir(async (dir) => {
		const ws = await createWorkspace({ gateway, repo: REPO, dir });
		await writeFile(path.join(dir, "src", "index.js"), "export const one = 1;\r\nexport const two = 3;\r\n");
		await writeFile(path.join(dir, "NEW.md"), "new file\n");
		await rm(path.join(dir, "docs", "old.md"));
		const saved = await ws.changedFiles();

		// The copy changes after the files were read: a new value, another new file, the deleted file is back.
		await writeFile(path.join(dir, "src", "index.js"), "LATE WRITE\n");
		await writeFile(path.join(dir, "LATE.md"), "late\n");
		await writeFile(path.join(dir, "docs", "old.md"), "old\n");
		const indexBefore = (await defaultRunGit(["ls-files", "--stage"], { cwd: dir })).toString();

		const diff = await ws.diffOf(saved);
		assert.match(diff, /^\+export const two = 3;/m);
		assert.match(diff, /^-export const two = 2;/m);
		assert.match(diff, /^diff --git a\/NEW\.md b\/NEW\.md$/m);
		assert.match(diff, /^deleted file mode/m);
		assert.doesNotMatch(diff, /LATE/);
		assert.equal(await ws.diffOf([]), "");

		// The real index was not touched, and no scratch index is left behind.
		assert.equal((await defaultRunGit(["ls-files", "--stage"], { cwd: dir })).toString(), indexBefore);
		assert.deepEqual((await readdir(path.join(dir, ".git"))).filter((name) => name.includes("night-shift-diff")), []);
		// The live diff does see the late write, which is why the reader must not use it.
		assert.match(await ws.diff(), /LATE/);
	});
});

test("diffOf keeps modes and binary content", async () => {
	const { gateway } = fakeGitHub(sample);
	await withDir(async (dir) => {
		const ws = await createWorkspace({ gateway, repo: REPO, dir });
		await writeFile(path.join(dir, "bin", "run.sh"), "#!/bin/sh\necho changed\n");
		await writeFile(path.join(dir, "data", "blob.bin"), Buffer.from([9, 8, 7, 0]));
		const saved = await ws.changedFiles();
		await writeFile(path.join(dir, "bin", "run.sh"), "late\n");
		const diff = await ws.diffOf(saved);
		assert.match(diff, /^\+echo changed$/m);
		assert.match(diff, /data\/blob\.bin/);
		assert.doesNotMatch(diff, /late/);
		// The mode of the saved file is the one in the index, executable on a git that tracks it.
		assert.doesNotMatch(diff, /old mode|new mode/);
	});
});

// ---- git's stderr, when its buffer ran out ----

const WS_SECRET = "0123456789abcdef".repeat(4);
const wsPieces = (text) => Array.from({ length: WS_SECRET.length - 7 }, (_, i) => WS_SECRET.slice(i, i + 8)).filter((piece) => text.includes(piece));

for (const offset of [1, 32, 63]) {
	test(`git stderr that stopped inside the secret at offset ${offset} (maxBuffer) leaves no piece of it`, async () => {
		const redact = (text) => text.split(WS_SECRET).join("[redacted]");
		// An unknown command makes git print its name, so the secret is in stderr after "git: '" and the blanks.
		const name = `${"z".repeat(30)}${WS_SECRET}`;
		const maxBuffer = "git: '".length + 30 + offset;
		const error = await defaultRunGit([name], { redact, maxBuffer }).catch((e) => e);
		assert.ok(error instanceof Error);
		// The message names the command, which holds the secret here only because that is how git is made to print it.
		assert.deepEqual(wsPieces(error.message.split(" failed: ")[1]), []);
	});
}

test("git stdout that ran over maxBuffer leaves the short stderr diagnostic whole", async () => {
	const args = ["-c", "alias.noisy=!echo diagnostic text >&2; echo 01234567890123456789012345678901234567890123456789", "noisy"];
	const error = await defaultRunGit(args, { maxBuffer: 30 }).catch((e) => e);
	assert.ok(error instanceof Error);
	assert.match(error.message, /diagnostic text/);
});
