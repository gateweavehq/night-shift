// Reads ~/.night-shift/config.json and the webhook secret. The secret is the one secret on the
// Sprite, so it lives in its own file and never in the config.

import { readFile as nodeReadFile } from "node:fs/promises";
import { homedir as nodeHomedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_LIMITS = { maxAttempts: 2, coderMinutes: 15, testMinutes: 10 };

function requireString(raw, key) {
	if (typeof raw[key] !== "string" || raw[key].trim() === "") throw new Error(`config: "${key}" must be a non-empty string`);
	return raw[key].trim();
}

// Pure: checks the shape and fills in the defaults. Slices that need more fields pass them through.
export function parseConfig(raw) {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("config must be a JSON object");
	const repo = requireString(raw, "repo");
	if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('config: "repo" must look like "owner/name"');
	return {
		...raw,
		repo,
		label: requireString(raw, "label"),
		agentLogin: requireString(raw, "agentLogin"),
		limits: { ...DEFAULT_LIMITS, ...raw.limits },
	};
}

export function configPaths({ env = process.env, homedir = nodeHomedir } = {}) {
	const configPath = env.NIGHT_SHIFT_CONFIG || join(homedir(), ".night-shift", "config.json");
	const secretPath = env.NIGHT_SHIFT_WEBHOOK_SECRET_FILE || join(dirname(configPath), "webhook-secret");
	// Delivery ids already handled, kept so a restart does not run a redelivery again.
	const deliveriesPath = env.NIGHT_SHIFT_DELIVERIES_FILE || join(dirname(configPath), "deliveries.jsonl");
	return { configPath, secretPath, deliveriesPath };
}

/** What a bad secret file says. It never holds the value. */
export const WEBHOOK_SECRET_PROBLEM =
	"The webhook secret must be 32 to 128 letters or digits. Delete ~/.night-shift/webhook-secret, run setup again and update the GitHub webhook.";

/** True for 32 to 128 ASCII letters or digits: a value no JSON escape, cut or flattening can change. */
export function isValidWebhookSecret(value) {
	return typeof value === "string" && /^[A-Za-z0-9]{32,128}$/.test(value);
}

export async function loadConfig({ env = process.env, homedir = nodeHomedir, readFile = nodeReadFile } = {}) {
	const { configPath, secretPath } = configPaths({ env, homedir });
	const config = parseConfig(JSON.parse(await readFile(configPath, "utf8")));
	const webhookSecret = (await readFile(secretPath, "utf8")).trim();
	if (webhookSecret === "") throw new Error("the webhook secret file is empty");
	if (!isValidWebhookSecret(webhookSecret)) throw new Error(WEBHOOK_SECRET_PROBLEM);
	return { config, webhookSecret };
}
