// The loopback end of the model proxy. It runs inside the sandbox, whose network namespace has only `lo`:
// it listens on 127.0.0.1 and pipes every connection to the proxy's Unix socket, which the service serves
// from outside. Then it starts the coder and ends when the coder ends.
//
// The coder user cannot read this checkout, so the service passes this file's text to `node -e`. That is
// why it imports only node: built-ins and nothing from this repository.
import { spawn as nodeSpawn } from "node:child_process";
import net from "node:net";
import { constants } from "node:os";

/**
 * Listens on `host:port` and pipes each connection to `socketPath`.
 * @returns {Promise<{ port: number, close: () => Promise<void> }>}
 */
export function startBridge({ socketPath, port = 0, host = "127.0.0.1", connect = (path) => net.createConnection(path) }) {
	return new Promise((resolve, reject) => {
		const open = new Set();
		const server = net.createServer((client) => {
			const upstream = connect(socketPath);
			open.add(client);
			open.add(upstream);
			// Either side failing ends both: a half-open pair would hang the coder's request.
			const drop = () => {
				client.destroy();
				upstream.destroy();
			};
			client.on("error", drop);
			upstream.on("error", drop);
			client.on("close", () => open.delete(client));
			upstream.on("close", () => open.delete(upstream));
			client.pipe(upstream);
			upstream.pipe(client);
		});
		server.once("error", reject);
		server.listen(port, host, () => {
			resolve({
				port: server.address().port,
				close: () =>
					new Promise((done) => {
						for (const socket of open) socket.destroy();
						server.close(() => done());
					}),
			});
		});
	});
}

/**
 * `argv` is `[socketPath, port, "--", command, ...args]`. Starts the bridge, runs the command with this
 * process's environment and stdio, and resolves with the exit code to use.
 */
export async function runBridge(argv, { spawn = nodeSpawn, start = startBridge, stderr = process.stderr } = {}) {
	const [socketPath, portText, separator, command, ...args] = argv;
	const port = Number(portText);
	if (!socketPath || !Number.isInteger(port) || port <= 0 || separator !== "--" || !command) {
		stderr.write("night-shift bridge: usage: <socket> <port> -- <command> [args...]\n");
		return 2;
	}
	let bridge;
	try {
		bridge = await start({ socketPath, port });
	} catch (error) {
		stderr.write(`night-shift bridge: could not listen on 127.0.0.1:${port}: ${error.message}\n`);
		return 1;
	}
	return await new Promise((resolve) => {
		let child;
		let done = false;
		const finish = async (code) => {
			if (done) return;
			done = true;
			try {
				await bridge.close();
			} finally {
				// The caller still gets the exit code when the close fails.
				resolve(code);
			}
		};
		try {
			child = spawn(command, args, { stdio: "inherit", env: process.env });
		} catch (error) {
			stderr.write(`night-shift bridge: could not start ${command}: ${error.message}\n`);
			void finish(127);
			return;
		}
		child.on("error", (error) => {
			stderr.write(`night-shift bridge: could not start ${command}: ${error.message}\n`);
			void finish(127);
		});
		// A death on a signal is reported the way a shell does.
		child.on("exit", (code, signal) => void finish(code ?? 128 + (constants.signals[signal] ?? 0)));
	});
}
