import { EventEmitter } from "node:events";

export function spawnCloseNullChild() {
	const child = Object.assign(new EventEmitter(), { pid: 1, stdout: new EventEmitter(), stderr: new EventEmitter() });
	setImmediate(() => {
		child.emit("spawn");
		child.emit("close", null, null);
	});
	return child;
}
