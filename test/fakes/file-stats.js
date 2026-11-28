// File stats and handles for Codex output tests. The number form follows JavaScript's precision loss,
// so a test can prove that the real code asked for bigint stats.

export function fakeStat(dev, ino, { bigint = false, file = true } = {}) {
	const value = (input) => (bigint ? BigInt(input) : Number(BigInt(input)));
	return { dev: value(dev), ino: value(ino), isFile: () => file };
}

export function statByOptions(dev, ino, { file = true } = {}) {
	return (options = {}) => fakeStat(dev, ino, { bigint: options.bigint === true, file });
}

export function fakeFileHandle(stat, text, { onStat } = {}) {
	return {
		stat: async (options) => {
			onStat?.();
			return typeof stat === "function" ? stat(options) : stat;
		},
		readFile: async () => text,
		close: async () => {},
	};
}
