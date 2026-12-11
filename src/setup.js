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
import { outputMode } from "./no-dna.js";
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

const FLAG_OF = Object.fromEntries(Object.entries(OPTIONS).map(([flag, key]) => [key, flag]));

function refuseEmptyValues(options) {
	for (const [key, value] of Object.entries(options ?? {})) {
		const flag = FLAG_OF[key];
		if (flag && value !== undefined && String(value).trim() === "") throw new Error(`setup: ${flag} must not be empty`);
	}
}

/** Reads `--name value` pairs. Anything else is an error. */
export function parseSetupArgs(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i += 2) {
		const key = OPTIONS[argv[i]];
		if (!key || typeof argv[i + 1] !== "string" || argv[i + 1].startsWith("--")) throw new Error(`setup: unexpected argument "${argv[i]}"`);
		out[key] = argv[i + 1];
	}
	refuseEmptyValues(out);
	return out;
}

const plainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

async function readConfig(configPath, readFile) {
	let saved;
	try {
		saved = JSON.parse(await readFile(configPath, "utf8"));
	} catch (error) {
		if (error?.code === "ENOENT") return {};
		throw new Error("setup: could not read existing config at " + configPath, { cause: error });
	}
	if (!plainObject(saved)) throw new Error("setup: existing config must be a JSON object at " + configPath);
	return saved;
}

function parseCoderBaseUrl(value) {
	if (value === undefined) return undefined;
	const message = "setup: --coder-base-url must be an https:// URL without credentials, a query or a fragment";
	if (typeof value !== "string") throw new Error(message);
	const input = value.trim();
	if (!/^https:\/\/[^/\s\\]/i.test(input) || /[\s\\?#]/.test(input) || !URL.canParse(input)) throw new Error(message);
	const url = new URL(input);
	if (url.username || url.password) throw new Error(message);
	return url.href;
}

// Apply defaults before saved values. Only options actually passed on this run replace saved ones.
function applyModelOptions(config, key, defaults, options) {
	for (const [name, value] of Object.entries(options)) {
		if (value !== undefined && String(value).trim() === "") throw new Error(`setup: --${key}-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} must not be empty`);
	}
	const provided = Object.entries(options).filter(([, value]) => value !== undefined);
	if (provided.length === 0) return;
	const saved = config[key];
	if (saved !== undefined && !plainObject(saved)) throw new Error(`setup: existing config "${key}" must be a JSON object`);
	config[key] = { ...defaults, ...saved, ...Object.fromEntries(provided) };
}

function buildConfig(options, saved) {
	if (!/^[\w.-]+\/[\w.-]+$/.test(String(options.repo ?? ""))) throw new Error('setup: --repo must look like "owner/name"');
	if (!options.ownerLogin) throw new Error("setup: --owner-login is required");
	// When the old login matched the old owner, the default follows a change of owner.
	const savedAgentWasOwner =
		typeof saved.agentLogin === "string" && saved.agentLogin.toLowerCase() === String(saved.ownerLogin ?? "").toLowerCase();
	const savedAgentLogin = savedAgentWasOwner ? undefined : saved.agentLogin;
	const config = {
		...saved,
		repo: options.repo,
		label: options.label ?? saved.label ?? "night-shift",
		// The GitHub connector acts as its owner, so the agent's login is the owner's by default.
		agentLogin: options.agentLogin ?? savedAgentLogin ?? options.ownerLogin,
		ownerLogin: options.ownerLogin,
	};
	applyModelOptions(config, "coder", { kind: "claude-code", family: "anthropic" }, {
		kind: options.coderKind,
		model: options.coderModel,
		family: options.coderFamily,
		baseUrl: parseCoderBaseUrl(options.coderBaseUrl),
	});
	if (
		options.coderKind !== undefined &&
		options.coderKind !== (saved.coder?.kind ?? "claude-code") &&
		options.coderBaseUrl === undefined
	) {
		// A saved endpoint belongs to the previous adapter. A change of kind starts with its defaults.
		delete config.coder.baseUrl;
	}
	applyModelOptions(config, "reader", { family: "openai" }, {
		model: options.readerModel,
		family: options.readerFamily,
	});
	return config;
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
 * @param {{mkdir: Function, writeFile: Function, chmod: Function, readFile?: Function}} [deps.fs]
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
		json = false,
	} = {},
) {
	refuseEmptyValues(options);
	// Absolute, resolved here: setup runs on the Sprite, and the command it prints runs there too, from
	// another working directory.
	const paths = configPaths({ env, homedir });
	const configPath = resolve(paths.configPath);
	const secretPath = resolve(paths.secretPath);
	const dir = dirname(configPath);
	const config = buildConfig(options, await readConfig(configPath, fs.readFile ?? nodeReadFile));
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
	const gh = [
		`  ${secretPipe(secretPath)} | gh api repos/${config.repo}/hooks \\`,
		`    -f name=web -f "config[url]=${webhookUrl}" -f "config[content_type]=json" \\`,
		`    -F "config[secret]=@-" -f "events[]=issues" -f "events[]=issue_comment"`,
	];
	// In JSON mode the caller prints one object from the result, so nothing is written here.
	if (!json) stdout.write(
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
			...gh,
			"",
			"Or paste the secret in the webhook form on GitHub, copying it from the pipe to your clipboard instead of the screen.",
			"",
		]
			.filter((line, index, all) => !(line === "" && all[index - 1] === ""))
			.join("\n"),
	);
	return { configPath, secretPath, config, newSecret, newService, webhookUrl, sandbox: sandboxLines, next: gh.map((line) => line.trim()) };
}

const USAGE = `usage: night-shift setup --repo OWNER/NAME --owner-login LOGIN [options]
       (the same as: node src/setup.js --repo OWNER/NAME --owner-login LOGIN [options])

  --label NAME           the issue label that wakes Night Shift (default night-shift)
  --agent-login LOGIN    the login the agent posts as (default: the owner's)
  --coder-kind KIND --coder-model MODEL --coder-family FAMILY
  --coder-base-url URL   pin the HTTPS model endpoint (without credentials, a query or a fragment)
  --reader-model MODEL --reader-family FAMILY
  --url URL              the Sprite's public URL, for the webhook address
`;

/** The command line. Resolves with the exit code: 0 done, 1 failed, 2 wrong arguments. */
export async function main(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env, ...deps } = {}) {
	const { json, rest } = outputMode(argv, env);
	const refuse = (message) => (json ? `${JSON.stringify({ ok: false, error: message })}\n` : null);
	if (rest.includes("--help") || rest.includes("-h")) {
		stdout.write(json ? `${JSON.stringify({ ok: true, usage: USAGE })}\n` : USAGE);
		return 0;
	}
	let options;
	try {
		options = parseSetupArgs(rest);
	} catch (error) {
		stderr.write(refuse(error.message) ?? `${error.message}\n${USAGE}`);
		return 2;
	}
	try {
		const done = await setup(options, { ...deps, env, stdout, json });
		if (json) {
			const { configPath, secretPath, newSecret, newService, webhookUrl, sandbox, next } = done;
			stdout.write(`${JSON.stringify({ ok: true, configPath, secretPath, newSecret, newService, webhookUrl, sandbox, next })}\n`);
		}
		return 0;
	} catch (error) {
		const message = `night-shift setup: ${error.message.replace(/^setup: /, "")}`;
		stderr.write(refuse(message) ?? `${message}\n`);
		return 1;
	}
}

const entry = process.argv[1] ? realpathSync(resolve(process.argv[1])) : "";
if (entry === realpathSync(fileURLToPath(import.meta.url))) {
	main(process.argv.slice(2)).then((code) => {
		process.exitCode = code;
	});
}
