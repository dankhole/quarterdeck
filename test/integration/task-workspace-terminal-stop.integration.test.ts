import { once } from "node:events";
import { createServer } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { getRuntimeTaskWorkspaceTerminalId } from "../../src/core";
import { type OwnedProcessSnapshot, queryOwnedProcessSnapshot } from "../../src/server/owned-process-snapshot";
import { InMemorySessionSummaryStore, TerminalSessionManager } from "../../src/terminal";

const SERVER_SCRIPT = `
	const { createServer } = require('node:net');
	const server = createServer(socket => socket.end());
	process.on('SIGTERM', () => {});
	server.listen(0, '127.0.0.1', () => process.send({ pid: process.pid, port: server.address().port }));
`;
const ROOT_SCRIPT = `
	const { spawn } = require('node:child_process');
	// A child in a different POSIX group still belongs to this live parent;
	// signalling only the PTY group cannot stop it.
	const child = spawn(process.execPath, ['-e', ${JSON.stringify(SERVER_SCRIPT)}], {
		detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
	});
	child.once('message', ({ pid, port }) => console.log('ready:' + pid + ':' + port));
	setInterval(() => {}, 1000);
`;

async function bindAgain(port: number): Promise<void> {
	const server = createServer();
	server.listen({ host: "127.0.0.1", port, exclusive: true });
	try {
		await once(server, "listening");
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

describe("task workspace native process Stop", () => {
	it.skipIf(process.platform === "win32")(
		"makes a child server's port reusable before reporting an exact Stop",
		async () => {
			const manager = new TerminalSessionManager(new InMemorySessionSummaryStore());
			const taskId = getRuntimeTaskWorkspaceTerminalId("test-task", "command", "server");
			let output = "";
			const detach = manager.attach(taskId, {
				onOutput: (data) => {
					output += data.toString();
				},
			});
			const cleanupEvidence: OwnedProcessSnapshot[] = [];
			try {
				const started = await manager.startShellSession({
					taskId,
					taskCreatedAt: 1,
					cwd: process.cwd(),
					binary: process.execPath,
					args: ["-e", ROOT_SCRIPT],
				});
				const [, pid, port] = await vi.waitFor(() => {
					const marker = /ready:(\d+):(\d+)\r?\n/u.exec(output);
					if (!marker) throw new Error("The synthetic listener did not start.");
					return marker;
				});
				cleanupEvidence.push(
					...(await queryOwnedProcessSnapshot()).filter(
						(row) => row.pid === started.pid || row.pid === Number(pid),
					),
				);
				expect(cleanupEvidence.find((row) => row.pid === Number(pid))?.parentPid).toBe(started.pid);
				await expect(bindAgain(Number(port))).rejects.toMatchObject({ code: "EADDRINUSE" });
				await expect(
					manager.stopTaskSessionAndWaitForExit(taskId, 3_000, started.sessionInstanceId ?? undefined),
				).resolves.toMatchObject({
					outcome: "exited",
					didExit: true,
					summary: { pid: null, exitCode: null },
				});
				await bindAgain(Number(port));
			} finally {
				if (!cleanupEvidence.length) await manager.stopTaskSessionAndWaitForExit(taskId);
				const rows = await queryOwnedProcessSnapshot();
				for (const target of [...cleanupEvidence].reverse()) {
					if (
						rows.some(
							(row) => row.pid === target.pid && row.creationIdentity === target.creationIdentity && !row.zombie,
						)
					) {
						try {
							process.kill(target.pid, "SIGKILL");
						} catch {
							/* Process is already gone. */
						}
					}
				}
				detach?.();
			}
		},
		10_000,
	);
});
