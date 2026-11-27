// `night-shift setup`: make the webhook secret, write the config, create the service, and say how to
// tell GitHub the secret without printing it. Everything outside the process is injected.

import { randomBytes as nodeRandomBytes } from "node:crypto";
import { chmod as nodeChmod, mkdir as nodeMkdir, writeFile as nodeWriteFile } from "node:fs/promises";
import { homedir as nodeHomedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configPaths } from "./config.js";
import { defaultRun } from "./sprite.js";

export const SERVICE_NAME = "night-shift";
export const HTTP_PORT = 8080;

const OPTIONS = {
	"--repo": "repo",
	"--label": "label",
	"--owner-login": "ownerLogin",
	"--agent-login": "agentLogin",
	"--owner-email": "ownerEmail",
	"--mail-inbox": "mailInbox",
	"--coder-kind": "coderKind",
	"--coder-model": "coderModel",
	"--coder-family": "coderFamily",
	"--reader-model": "readerModel",
	"--reader-family": "readerFamily",
	"--url": "url",
};

/** Reads `--name value` pairs. Anything else is an error. */
export function parseSetupArgs(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i += 2) {
		const key = OPTIONS[argv[i]];
		if (!key || typeof argv[i + 1] !== "string" || argv[i + 1].startsWith("--")) throw new Error(`setup: unexpected argument "${argv[i]}"`);
		out[key] = argv[i + 1];
	}
	return out;
}

function buildConfig(options) {
	if (!/^[\w.-]+\/[\w.-]+$/.test(String(options.repo ?? ""))) throw new Error('setup: --repo must look like "owner/name"');
	if (!options.ownerLogin) throw new Error("setup: --owner-login is required");
	if (options.mailInbox && !options.ownerEmail) throw new Error("setup: --mail-inbox needs --owner-email");
	const config = {
		repo: options.repo,
		label: options.label ?? "night-shift",
		// The GitHub connector acts as its owner, so the agent's login is the owner's by default.
		agentLogin: options.agentLogin ?? options.ownerLogin,
		ownerLogin: options.ownerLogin,
	};
	if (options.ownerEmail) config.ownerEmail = options.ownerEmail;
	if (options.mailInbox) config.mail = { inboxId: options.mailInbox };
	if (options.coderModel) {
		config.coder = { kind: options.coderKind ?? "claude-code", model: options.coderModel, family: options.coderFamily ?? "anthropic" };
	}
	if (options.readerModel) config.reader = { model: options.readerModel, family: options.readerFamily ?? "openai" };
	return config;
}

const BIN = fileURLToPath(new URL("../bin/night-shift.js", import.meta.url));

/**
 * @param {object} options values from parseSetupArgs
 * @param {object} [deps]
 * @param {(file: string, args: string[]) => Promise<{code: number, stdout: string, stderr: string}>} [deps.run] runs sprite-env
 * @param {(size: number) => Buffer} [deps.randomBytes]
 * @param {{mkdir: Function, writeFile: Function, chmod: Function}} [deps.fs]
 * @param {{write: (text: string) => void}} [deps.stdout]
 * @param {string} [deps.bin] the command the service runs
 */
export async function setup(
	options,
	{
		env = process.env,
		homedir = nodeHomedir,
		run = defaultRun,
		randomBytes = nodeRandomBytes,
		fs = { mkdir: nodeMkdir, writeFile: nodeWriteFile, chmod: nodeChmod },
		stdout = process.stdout,
		bin = BIN,
	} = {},
) {
	const config = buildConfig(options);
	const { configPath, secretPath } = configPaths({ env, homedir });
	const dir = resolve(configPath, "..");
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });

	// "wx" never overwrites: a second setup keeps the secret GitHub already has.
	let newSecret = true;
	try {
		await fs.writeFile(secretPath, `${randomBytes(32).toString("hex")}\n`, { flag: "wx", mode: 0o600 });
	} catch (error) {
		if (error?.code !== "EEXIST") throw error;
		newSecret = false;
	}
	await fs.chmod(secretPath, 0o600);
	await fs.writeFile(configPath, `${JSON.stringify(config, null, "\t")}\n`, { mode: 0o600 });

	const created = await run("sprite-env", [
		"services",
		"create",
		SERVICE_NAME,
		"--cmd",
		"node",
		"--args",
		`${bin},serve`,
		"--http-port",
		String(HTTP_PORT),
	]);
	let newService = true;
	if (created.code !== 0) {
		const text = `${created.stderr}${created.stdout}`;
		if (!/already exists/i.test(text)) throw new Error(`setup: sprite-env services create failed: ${text.trim().slice(-300)}`);
		newService = false;
	}

	const base = String(options.url ?? env.NIGHT_SHIFT_PUBLIC_URL ?? "").replace(/\/+$/, "");
	const webhookUrl = `${base || "https://<your-sprite-url>"}/webhook`;
	stdout.write(
		[
			`night-shift: config written to ${configPath}`,
			newSecret ? `night-shift: webhook secret created at ${secretPath} (not shown)` : `night-shift: webhook secret kept at ${secretPath} (not shown)`,
			newService ? `night-shift: service "${SERVICE_NAME}" created on port ${HTTP_PORT}` : `night-shift: service "${SERVICE_NAME}" already exists, left as it is`,
			"",
			`Webhook URL: ${webhookUrl}`,
			base ? "" : "The Sprite's URL is the one `sprite info` shows. It must be public: GitHub sends no Sprites token.",
			"",
			"Give GitHub the secret without printing it. Run this on your own machine, where `gh` is signed in.",
			"It reads the secret from the Sprite over a pipe and never shows it:",
			"",
			`  sprite exec -s <sprite> -- cat ${join("~", ".night-shift", "webhook-secret")} | gh api repos/${config.repo}/hooks \\`,
			`    -f name=web -f active=true -f "config[url]=${webhookUrl}" -f "config[content_type]=json" \\`,
			`    -F "config[secret]=@-" -f "events[]=issues" -f "events[]=issue_comment"`,
			"",
			"Or paste the secret in the webhook form on GitHub, copying it from the pipe to your clipboard instead of the screen.",
			"",
		]
			.filter((line, index, all) => !(line === "" && all[index - 1] === ""))
			.join("\n"),
	);
	return { configPath, secretPath, config, newSecret, newService, webhookUrl };
}
