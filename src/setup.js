// `night-shift setup`: make the webhook secret, write the config, create the service, and say how to
// tell GitHub the secret without printing it. Everything outside the process is injected.
// Run it as `night-shift setup --repo OWNER/NAME --owner-login LOGIN ...` or `node src/setup.js ...`.

import { randomBytes as nodeRandomBytes } from "node:crypto";
import { chmod as nodeChmod, mkdir as nodeMkdir, readFile as nodeReadFile, writeFile as nodeWriteFile } from "node:fs/promises";
import { homedir as nodeHomedir } from "node:os";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configPaths } from "./config.js";
import { setupSandbox } from "./sandbox.js";
import { defaultRun } from "./sprite.js";

export const SERVICE_NAME = "night-shift";
export const HTTP_PORT = 8080;
/** Which coder binary setup copied into the sandbox, and its version. Next to the config. */
export const SANDBOX_RECORD = "sandbox.json";

const OPTIONS = {
	"--repo": "repo",
	"--label": "label",
	"--owner-login": "ownerLogin",
	"--agent-login": "agentLogin",
	"--coder-kind": "coderKind",
	"--coder-model": "coderModel",
	"--coder-family": "coderFamily",
	"--coder-base-url": "coderBaseUrl",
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
	const config = {
		repo: options.repo,
		label: options.label ?? "night-shift",
		// The GitHub connector acts as its owner, so the agent's login is the owner's by default.
		agentLogin: options.agentLogin ?? options.ownerLogin,
		ownerLogin: options.ownerLogin,
	};
	let coderBaseUrl;
	if (options.coderBaseUrl !== undefined) {
		try {
			coderBaseUrl = new URL(options.coderBaseUrl);
		} catch {
			throw new Error("setup: --coder-base-url must be an https:// URL");
		}
		if (coderBaseUrl.protocol !== "https:") throw new Error("setup: --coder-base-url must be an https:// URL");
		coderBaseUrl = options.coderBaseUrl.trim();
	}
	if (options.coderModel || coderBaseUrl) {
		config.coder = {
			kind: options.coderKind ?? "claude-code",
			...(options.coderModel ? { model: options.coderModel } : {}),
			family: options.coderFamily ?? "anthropic",
			...(coderBaseUrl ? { baseUrl: coderBaseUrl } : {}),
		};
	}
	if (options.readerModel) config.reader = { model: options.readerModel, family: options.readerFamily ?? "openai" };
	return config;
}

const plainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// Fields setup has no argument for stay as they are. For object fields such as coder and reader,
// one level is merged so a new model does not remove a pinned base URL.
function mergeConfig(existing, fresh) {
	const merged = { ...existing, ...fresh };
	for (const key of new Set([...Object.keys(existing), ...Object.keys(fresh)])) {
		if (plainObject(existing[key]) && plainObject(fresh[key])) merged[key] = { ...existing[key], ...fresh[key] };
	}
	return merged;
}

const BIN = fileURLToPath(new URL("../bin/night-shift.js", import.meta.url));

// Quotes text for a POSIX shell inside double quotes.
const inDoubleQuotes = (text) => `"${String(text).replace(/[\\"$`]/g, "\\$&")}"`;
const inSingleQuotes = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;

// What the Sprite runs to read the secret: the same normalization as the signature check, which
// trims the file's text at both ends (src/config.js). Node does it, not a shell, so the two cannot
// drift apart. The path arrives as an argument.
export const READ_SECRET_JS = 'process.stdout.write(require("node:fs").readFileSync(process.argv[1], "utf8").trim())';

/**
 * The command that reads the secret on the Sprite and pipes exactly the bytes the signature check
 * uses. `secretPath` is absolute: setup resolved it on the Sprite, and the Sprite's own shell opens
 * it, so the caller's shell expands nothing and its working directory does not matter.
 */
export function secretPipe(secretPath, sprite = "<sprite>") {
	const remote = `node -e ${inSingleQuotes(READ_SECRET_JS)} ${inDoubleQuotes(secretPath)}`;
	return `sprite exec -s ${sprite} -- sh -c ${inSingleQuotes(remote)}`;
}

/**
 * @param {object} options values from parseSetupArgs
 * @param {object} [deps]
 * @param {(file: string, args: string[]) => Promise<{code: number, stdout: string, stderr: string}>} [deps.run] runs sprite-env
 * @param {(size: number) => Buffer} [deps.randomBytes]
 * @param {{mkdir: Function, writeFile: Function, chmod: Function, readFile: Function}} [deps.fs]
 * @param {{write: (text: string) => void}} [deps.stdout]
 * @param {string} [deps.bin] the command the service runs
 * @param {Function|null} [deps.sandboxSetup] the sandbox's one-time work with sudo (`setupSandbox` from src/sandbox.js); it
 *   runs on Linux only, and null skips it
 */
export async function setup(
	options,
	{
		env = process.env,
		homedir = nodeHomedir,
		run = defaultRun,
		randomBytes = nodeRandomBytes,
		fs = { mkdir: nodeMkdir, writeFile: nodeWriteFile, chmod: nodeChmod, readFile: nodeReadFile },
		stdout = process.stdout,
		bin = BIN,
		platform = process.platform,
		sandboxSetup = platform === "linux" ? setupSandbox : null,
	} = {},
) {
	const freshConfig = buildConfig(options);
	// Absolute, resolved here: setup runs on the Sprite, and the command it prints runs there too, from
	// another working directory.
	const paths = configPaths({ env, homedir });
	const configPath = resolve(paths.configPath);
	const secretPath = resolve(paths.secretPath);
	const dir = dirname(configPath);
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });

	// "wx" never overwrites: a second setup keeps the secret GitHub already has.
	let newSecret = true;
	try {
		// No trailing newline: what is on disk is what the signature check uses.
		await fs.writeFile(secretPath, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
	} catch (error) {
		if (error?.code !== "EEXIST") throw error;
		newSecret = false;
	}
	await fs.chmod(secretPath, 0o600);
	let existing = {};
	try {
		const parsed = JSON.parse(await fs.readFile(configPath, "utf8"));
		if (plainObject(parsed)) existing = parsed;
	} catch {
		// No readable or valid earlier config: setup writes a fresh one, as before.
	}
	const config = mergeConfig(existing, freshConfig);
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

	// The coder and the tests run as their own user, so that user, its binary and the workspaces are made here.
	const sandboxLines = sandboxSetup
		? await sandboxSetup({ coderKind: config.coder?.kind, recordPath: resolve(dir, SANDBOX_RECORD), run, env, home: homedir(), writeFile: fs.writeFile })
		: [`night-shift: sandbox setup skipped on ${platform}; the sandbox needs Linux`];

	const base = String(options.url ?? env.NIGHT_SHIFT_PUBLIC_URL ?? "").replace(/\/+$/, "");
	const webhookUrl = `${base || "https://<your-sprite-url>"}/webhook`;
	stdout.write(
		[
			`night-shift: config written to ${configPath}`,
			newSecret ? `night-shift: webhook secret created at ${secretPath} (not shown)` : `night-shift: webhook secret kept at ${secretPath} (not shown)`,
			newService ? `night-shift: service "${SERVICE_NAME}" created on port ${HTTP_PORT}` : `night-shift: service "${SERVICE_NAME}" already exists, left as it is`,
			...sandboxLines.map((line) => (line.startsWith("night-shift:") ? line : `night-shift: ${line}`)),
			"",
			`Webhook URL: ${webhookUrl}`,
			base ? "" : "The Sprite's URL is the one `sprite info` shows. It must be public: GitHub sends no Sprites token.",
			"",
			"Give GitHub the secret without printing it. Run this on your own machine, where `gh` is signed in.",
			"It reads the secret from the Sprite over a pipe and never shows it. The webhook is active by default:",
			"",
			`  ${secretPipe(secretPath)} | gh api repos/${config.repo}/hooks \\`,
			`    -f name=web -f "config[url]=${webhookUrl}" -f "config[content_type]=json" \\`,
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

const USAGE = `usage: night-shift setup --repo OWNER/NAME --owner-login LOGIN [options]
       (the same as: node src/setup.js --repo OWNER/NAME --owner-login LOGIN [options])

  --label NAME           the issue label that wakes Night Shift (default night-shift)
  --agent-login LOGIN    the login the agent posts as (default: the owner's)
  --coder-kind KIND --coder-model MODEL --coder-family FAMILY
  --coder-base-url URL     pin the coder model endpoint (must be https)
  --reader-model MODEL --reader-family FAMILY
  --url URL              the Sprite's public URL, for the webhook address
`;

/** The command line. Resolves with the exit code: 0 done, 1 failed, 2 wrong arguments. */
export async function main(argv, { stdout = process.stdout, stderr = process.stderr, ...deps } = {}) {
	if (argv.includes("--help") || argv.includes("-h")) {
		stdout.write(USAGE);
		return 0;
	}
	let options;
	try {
		options = parseSetupArgs(argv);
	} catch (error) {
		stderr.write(`${error.message}\n${USAGE}`);
		return 2;
	}
	try {
		await setup(options, { ...deps, stdout });
		return 0;
	} catch (error) {
		stderr.write(`night-shift setup: ${error.message.replace(/^setup: /, "")}\n`);
		return 1;
	}
}

const entry = process.argv[1] ? realpathSync(resolve(process.argv[1])) : "";
if (entry === realpathSync(fileURLToPath(import.meta.url))) {
	main(process.argv.slice(2)).then((code) => {
		process.exitCode = code;
	});
}
