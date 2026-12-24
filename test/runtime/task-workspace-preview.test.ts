import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getTaskWorkspacePreviewStatus, prepareTaskWorkspacePreview } from "../../src/server/task-workspace-preview";
import {
	handleGetTaskWorkspacePreview,
	handleOpenTaskWorkspacePreview,
	type PreviewSessionLookup,
} from "../../src/trpc/handlers/task-workspace-preview";

const servers: Server[] = [];

function proof(request: IncomingMessage, token: string): string {
	const url = new URL(request.url ?? "/", "http://127.0.0.1");
	expect(url.pathname).toBe("/.well-known/quarterdeck-preview");
	const nonce = url.searchParams.get("nonce") ?? "";
	expect(nonce).toMatch(/^[\da-f]{64}$/);
	return createHmac("sha256", token).update(nonce).digest("hex");
}

async function listen(server: Server, port = 0, host = "127.0.0.1"): Promise<number> {
	servers.push(server);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, resolve);
	});
	return (server.address() as AddressInfo).port;
}

afterEach(async () => {
	await Promise.all(
		servers.splice(0).map(async (server) => {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}),
	);
});

describe("task workspace preview proof", () => {
	it.each(["127.0.0.1", "0.0.0.0", "::1"])("rejects a fixed port with a pre-existing listener on %s", async (host) => {
		const occupied = await listen(createServer(), 0, host);
		await expect(prepareTaskWorkspacePreview({ port: occupied })).rejects.toThrow(
			`Preview port ${occupied} is already in use`,
		);
	});

	it("offers only the loopback URL that proves this run can serve it", async () => {
		const { preview, env } = await prepareTaskWorkspacePreview({ port: 3000, taskPort: true, path: "/demo?q=1" });
		expect(env.QUARTERDECK_PREVIEW_PORT).toBe(String(preview.port));
		expect(env.QUARTERDECK_PREVIEW_TOKEN).toBe(preview.token);
		let token = "another run";
		let redirect = false;
		let replay = false;
		let previousProof = "";
		await listen(
			createServer((request, res) => {
				if (redirect) res.writeHead(302, { location: "/elsewhere" });
				if (!replay) previousProof = proof(request, token);
				res.end(previousProof);
			}),
			preview.port,
		);
		await expect(getTaskWorkspacePreviewStatus(preview)).resolves.toMatchObject({ status: "waiting" });
		token = preview.token;
		redirect = true;
		await expect(getTaskWorkspacePreviewStatus(preview)).resolves.toMatchObject({ status: "waiting" });
		redirect = false;
		await expect(getTaskWorkspacePreviewStatus(preview)).resolves.toEqual({
			status: "ready",
			url: `http://127.0.0.1:${preview.port}/demo?q=1`,
		});
		replay = true;
		await expect(getTaskWorkspacePreviewStatus({ ...preview, preparedAt: 0 })).resolves.toMatchObject({
			status: "unavailable",
		});
	});

	it("rechecks proof at open and sends only the current launch's full URL to the host boundary", async () => {
		const path = "/my%20page?q=test#anchor";
		const { preview } = await prepareTaskWorkspacePreview({ port: 3000, taskPort: true, path });
		let answer = preview.token;
		await listen(
			createServer((request, response) => response.end(proof(request, answer))),
			preview.port,
		);
		const lookup: PreviewSessionLookup = () => ({ state: "running", preview });
		const openExternalUrl = vi.fn(async () => ({ ok: true, outcome: "simulated" }) as const);
		const context = { projectId: "project", taskId: "task" };
		await expect(handleGetTaskWorkspacePreview(lookup)).resolves.toEqual({ status: "ready", url: preview.url });
		answer = "wrong server";
		await expect(handleOpenTaskWorkspacePreview(lookup, { openExternalUrl }, context)).resolves.toMatchObject({
			ok: false,
		});
		expect(openExternalUrl).not.toHaveBeenCalled();
		answer = preview.token;
		await expect(handleOpenTaskWorkspacePreview(lookup, { openExternalUrl }, context)).resolves.toEqual({ ok: true });
		expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith(`http://127.0.0.1:${preview.port}${path}`, context);
	});

	it("does not open after the exact terminal launch exits during verification", async () => {
		const { preview } = await prepareTaskWorkspacePreview({ port: 3000, taskPort: true });
		let running = true;
		await listen(
			createServer((request, response) => {
				running = false;
				response.end(proof(request, preview.token));
			}),
			preview.port,
		);
		const lookup: PreviewSessionLookup = () => (running ? { state: "running", preview } : { state: "not_running" });
		const openExternalUrl = vi.fn(async () => ({ ok: true, outcome: "simulated" }) as const);
		await expect(handleOpenTaskWorkspacePreview(lookup, { openExternalUrl }, {})).resolves.toMatchObject({
			ok: false,
		});
		expect(openExternalUrl).not.toHaveBeenCalled();
	});

	it.each(["http://elsewhere.test", "//elsewhere.test", "/\\elsewhere.test", "/\t/elsewhere.test"])(
		"rejects a path that could change the origin: %s",
		async (path) => {
			await expect(prepareTaskWorkspacePreview({ port: 3000, path })).rejects.toThrow("preview path");
		},
	);
});
