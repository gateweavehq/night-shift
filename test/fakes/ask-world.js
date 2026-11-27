// One owner, one repository, one open issue (5) and one pull request (7), over the fake gateway.
import { createAskAndMerge } from "../../src/ask.js";
import { createFakeAskGateway } from "./fake-ask-gateway.js";

export const SHA = "a".repeat(40);
const quiet = { info() {}, warn() {}, error() {} };

// The agent and the owner share one login, as they do with the GitHub connector.
export function world() {
	const gateway = createFakeAskGateway({ agentLogin: "owner" });
	gateway.addIssue(5);
	gateway.addPull(7, { sha: SHA });
	const config = { repo: "acme/widgets", label: "night-shift", agentLogin: "owner", ownerLogin: "owner" };
	// Each call is a fresh process over the same GitHub state: a restart.
	const build = (extra = {}) => createAskAndMerge({ gateway, config, log: quiet, ...extra });
	return { gateway, config, build };
}
