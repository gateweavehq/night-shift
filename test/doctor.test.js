import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { doctor } from "../bin/night-shift.js";

const bin = fileURLToPath(new URL("../bin/night-shift.js", import.meta.url));

function home() {
	const dir = mkdtempSync(join(tmpdir(), "night-shift-doctor-"));
	return { dir, claudeDir: join(dir, ".claude"), codexDir: join(dir, ".codex"), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("doctor passes on a clean machine and accepts the gateway placeholder", () => {
	const h = home();
	try {
		const result = doctor({ env: { PATH: "/bin", ANTHROPIC_AUTH_TOKEN: "sprites-gateway" }, claudeDir: h.claudeDir, codexDir: h.codexDir });
		assert.deepEqual(result, { ok: true, problems: [] });
	} finally {
		h.done();
	}
});

test("doctor fails on a key-shaped environment value and names the variable, not the value", () => {
	const h = home();
	try {
		const result = doctor({ env: { ANTHROPIC_API_KEY: "sk-test-not-a-key-0123456789abcdef" }, claudeDir: h.claudeDir, codexDir: h.codexDir });
		assert.equal(result.ok, false);
		assert.match(result.problems[0], /ANTHROPIC_API_KEY/);
		assert.equal(result.problems.join("\n").includes("sk-test-not-a-key-0123456789abcdef"), false);
		for (const value of ["ghp_abcdefghijklmnopqrstuvwxyz0123456789", "gho_abcdefghijklmnopqrstuvwxyz0123456789", "github_pat_11ABCdefghijklmnopqrstuv", "xoxb-1-2-abc"]) {
			assert.equal(doctor({ env: { TOKEN: value }, claudeDir: h.claudeDir, codexDir: h.codexDir }).ok, false, value);
		}
	} finally {
		h.done();
	}
});

test("doctor fails when ~/.claude or ~/.codex holds a credentials file", () => {
	const h = home();
	try {
		mkdirSync(h.claudeDir);
		writeFileSync(join(h.claudeDir, "settings.json"), "{}");
		assert.equal(doctor({ env: {}, claudeDir: h.claudeDir, codexDir: h.codexDir }).ok, true);

		writeFileSync(join(h.claudeDir, ".credentials.json"), "{}");
		const claude = doctor({ env: {}, claudeDir: h.claudeDir, codexDir: h.codexDir });
		assert.equal(claude.ok, false);
		assert.match(claude.problems[0], /\.credentials\.json/);

		rmSync(join(h.claudeDir, ".credentials.json"));
		mkdirSync(h.codexDir);
		writeFileSync(join(h.codexDir, "auth.json"), "{}");
		const codex = doctor({ env: {}, claudeDir: h.claudeDir, codexDir: h.codexDir });
		assert.equal(codex.ok, false);
		assert.match(codex.problems[0], /auth\.json/);
	} finally {
		h.done();
	}
});

test("the doctor command exits 0 when clean and non-zero in either failing case", () => {
	const h = home();
	try {
		const base = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NIGHT_SHIFT_CLAUDE_DIR: h.claudeDir, NIGHT_SHIFT_CODEX_DIR: h.codexDir };
		const run = (extra = {}) => spawnSync(process.execPath, [bin, "doctor"], { env: { ...base, ...extra }, encoding: "utf8" });

		const clean = run();
		assert.equal(clean.status, 0, clean.stderr);
		assert.match(clean.stdout, /ok/);

		const keyed = run({ OPENAI_API_KEY: "sk-test-not-a-key-0123456789abcdef" });
		assert.notEqual(keyed.status, 0);
		assert.equal(keyed.stderr.includes("sk-test-not-a-key-0123456789abcdef"), false);

		mkdirSync(h.codexDir);
		writeFileSync(join(h.codexDir, "auth.json"), "{}");
		assert.notEqual(run().status, 0);

		assert.equal(spawnSync(process.execPath, [bin, "nonsense"], { env: base }).status, 2);
	} finally {
		h.done();
	}
});

// ---- the webhook secret file ----

for (const [name, secret] of Object.entries({ "spaces": "abc def ghi jkl mno pqr stu vwx yz0123456789", "a multibyte character": `${"a".repeat(40)}\u00e9`, "400 characters": "a".repeat(400), "20 characters": "a".repeat(20) })) {
	test(`doctor fails on a webhook secret with ${name}, without printing it`, () => {
		const h = home();
		try {
			const secretPath = join(h.dir, "webhook-secret");
			writeFileSync(secretPath, `${secret}\n`);
			const result = doctor({ env: {}, claudeDir: h.claudeDir, codexDir: h.codexDir, secretPath });
			assert.equal(result.ok, false);
			assert.deepEqual(result.problems, ["The webhook secret must be 32 to 128 letters or digits. Delete ~/.night-shift/webhook-secret, run setup again and update the GitHub webhook."]);
			assert.equal(result.problems.join("\n").includes(secret), false);
		} finally {
			h.done();
		}
	});
}

test("doctor accepts a webhook secret of 64 hex characters", () => {
	const h = home();
	try {
		const secretPath = join(h.dir, "webhook-secret");
		writeFileSync(secretPath, `${"0123456789abcdef".repeat(4)}\n`);
		assert.deepEqual(doctor({ env: {}, claudeDir: h.claudeDir, codexDir: h.codexDir, secretPath }), { ok: true, problems: [] });
	} finally {
		h.done();
	}
});
