import type { Socket } from "node:net";

// One settings command at a time. Never buffer arbitrary agent output or diagnostics.
const MAX_FRAME = 8192;

export function openLiveSettingsPeer(socket: Socket, receive: (message: unknown) => void) {
	let pending = "";
	const close = () => {
		socket.destroy();
	};
	socket.on("error", close);
	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		if (socket.destroyed) return;
		pending += chunk;
		try {
			let end = pending.indexOf("\n");
			while (end >= 0) {
				const line = pending.slice(0, end);
				if (Buffer.byteLength(line) > MAX_FRAME) return close();
				pending = pending.slice(end + 1);
				receive(JSON.parse(line));
				if (socket.destroyed) return;
				end = pending.indexOf("\n");
			}
			if (Buffer.byteLength(pending) > MAX_FRAME) close();
		} catch {
			close();
		}
	});
	return {
		close,
		send(message: unknown) {
			if (socket.destroyed) return;
			const line = JSON.stringify(message);
			if (!socket.writable || Buffer.byteLength(line) > MAX_FRAME) return close();
			socket.write(`${line}\n`);
		},
	};
}
