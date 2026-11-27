// One owner, one repository, one open issue (5) and one pull request (7), over the fake gateway.
import { createAskAndMerge } from "../../src/ask.js";
import { createAgentMail } from "../../src/mail/agentmail.js";
import { address, createFakeAskGateway } from "./fake-ask-gateway.js";

export const SECRET = "whsec-test-not-a-secret";
export const SHA = "a".repeat(40);
const quiet = { info() {}, warn() {}, error() {} };

// The agent and the owner share one login, as they do with the GitHub connector.
export function world({ mail = true } = {}) {
	const gateway = createFakeAskGateway({ agentLogin: "owner" });
	gateway.addIssue(5);
	gateway.addPull(7, { sha: SHA });
	const config = {
		repo: "acme/widgets",
		label: "night-shift",
		agentLogin: "owner",
		ownerLogin: "owner",
		ownerEmail: address("owner"),
	};
	// Each call is a fresh process over the same GitHub and mail state: a restart.
	const build = (extra = {}) =>
		createAskAndMerge({
			gateway,
			config,
			log: quiet,
			webhookSecret: SECRET,
			mail: mail ? createAgentMail({ gateway, inboxId: address("inbox"), ownerEmail: config.ownerEmail }) : null,
			...extra,
		});
	return { gateway, config, build };
}
