// NO_DNA (https://no-dna.org): one variable that says the operator is not a human. Set and not empty
// means: no prompts, JSON output, machine-parseable errors. An explicit flag wins over it.

export function noDna(env = process.env) {
	return typeof env?.NO_DNA === "string" && env.NO_DNA !== "";
}

/**
 * Splits the output flags from the other arguments. JSON mode is on with `--json`, or with NO_DNA unless
 * `--no-json` is given. `--no-json` wins over `--json`.
 * @returns {{ json: boolean, rest: string[] }}
 */
export function outputMode(argv, env = process.env) {
	const rest = argv.filter((arg) => arg !== "--json" && arg !== "--no-json");
	const json = !argv.includes("--no-json") && (argv.includes("--json") || noDna(env));
	return { json, rest };
}
