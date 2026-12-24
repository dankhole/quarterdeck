import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { request } from "node:http";
import { createConnection, createServer } from "node:net";
import { type RuntimeProjectShortcutPreview, runtimeProjectShortcutPreviewSchema } from "../core/api/shared";
import type { TaskWorkspacePreviewStatus } from "../core/api/task-workspace-preview";

const PREVIEW_HOST = "127.0.0.1";
const PROOF_PATH = "/.well-known/quarterdeck-preview";
const PROBE_TIMEOUT_MS = 900;
const STARTUP_GRACE_MS = 30_000;

/** Launch-private; never serialize a preview token in terminal or browser state. */
export interface TaskWorkspacePreviewLaunch {
	url: string;
	port: number;
	token: string;
	preparedAt: number;
}

function portInUseError(port: number): Error {
	return new Error(`Preview port ${port} is already in use. Stop the other server or choose a different port.`);
}

// Some platforms allow a specific-address bind over an existing wildcard
// listener. Also check what would currently answer on our actual IPv4 address.
async function hasLoopbackListener(host: string, port: number): Promise<boolean> {
	return await new Promise((resolve) => {
		const socket = createConnection({ host, port, signal: AbortSignal.timeout(250) });
		socket.once("connect", () => {
			resolve(true);
			socket.destroy();
		});
		socket.once("error", () => resolve(false));
	});
}

async function checkCandidatePort(port: number): Promise<number> {
	if (port) {
		// Common dev servers bind `localhost` via IPv6. Reject a fixed port
		// already used there, too, even though previews themselves use IPv4.
		const listeners = await Promise.all([hasLoopbackListener(PREVIEW_HOST, port), hasLoopbackListener("::1", port)]);
		if (listeners.some(Boolean)) throw portInUseError(port);
	}
	return await new Promise((resolve, reject) => {
		const server = createServer((socket) => socket.destroy());
		server.once("error", (error: NodeJS.ErrnoException) => {
			reject(
				error.code === "EADDRINUSE" && port
					? portInUseError(port)
					: new Error(
							`Could not use ${port ? `preview port ${port}` : "a task-specific preview port"}: ${error.code ?? "listen failed"}.`,
						),
			);
		});
		server.listen({ host: PREVIEW_HOST, port, exclusive: true }, () => {
			const address = server.address();
			server.close((error) => {
				if (error || !address || typeof address === "string") {
					reject(new Error("Could not check the local preview port."));
					return;
				}
				resolve(address.port);
			});
		});
	});
}

/** Port selection is a preflight, not proof that the subsequent launch bound it. */
export async function prepareTaskWorkspacePreview(config: RuntimeProjectShortcutPreview): Promise<{
	preview: TaskWorkspacePreviewLaunch;
	env: Record<string, string>;
}> {
	const validated = runtimeProjectShortcutPreviewSchema.safeParse(config);
	if (!validated.success) {
		if (validated.error.issues.some((issue) => issue.path[0] === "port")) {
			throw new Error("Configure a preview port between 1 and 65535.");
		}
		throw new Error("The preview path must start with a single slash and stay on the configured local server.");
	}
	const port = await checkCandidatePort(validated.data.taskPort ? 0 : validated.data.port);
	const base = new URL(`http://${PREVIEW_HOST}:${port}`);
	const url = new URL(validated.data.path ?? "/", base);
	if (url.origin !== base.origin) throw new Error("The preview must stay on the configured local server.");
	const token = randomBytes(32).toString("hex");
	return {
		preview: { url: url.href, port, token, preparedAt: Date.now() },
		env: { QUARTERDECK_PREVIEW_PORT: String(port), QUARTERDECK_PREVIEW_TOKEN: token },
	};
}

/** Check the exact launch proof without redirects, proxies, or unbounded response bytes. */
export async function proveTaskWorkspacePreview(preview: TaskWorkspacePreviewLaunch): Promise<boolean> {
	// A captured proof cannot be replayed by a listener that takes the port
	// later. The launch key itself never crosses the HTTP boundary.
	const nonce = randomBytes(32).toString("hex");
	const expected = Buffer.from(createHmac("sha256", preview.token).update(nonce).digest("hex"));
	return await new Promise((resolve) => {
		const probe = request(
			{
				hostname: PREVIEW_HOST,
				port: preview.port,
				path: `${PROOF_PATH}?nonce=${nonce}`,
				method: "GET",
				agent: false,
				signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
			},
			(response) => {
				if (response.statusCode !== 200) {
					resolve(false);
					response.destroy();
					return;
				}
				let size = 0;
				const parts: Buffer[] = [];
				response.on("data", (part: Buffer) => {
					size += part.length;
					if (size > expected.length) {
						resolve(false);
						response.destroy();
						return;
					}
					parts.push(part);
				});
				response.once("end", () =>
					resolve(size === expected.length && timingSafeEqual(Buffer.concat(parts), expected)),
				);
				response.once("close", () => resolve(false));
				response.once("error", () => resolve(false));
			},
		);
		probe.once("error", () => resolve(false));
		probe.end();
	});
}

export async function getTaskWorkspacePreviewStatus(
	preview: TaskWorkspacePreviewLaunch,
): Promise<TaskWorkspacePreviewStatus> {
	if (await proveTaskWorkspacePreview(preview)) return { status: "ready", url: preview.url };
	if (Date.now() - preview.preparedAt < STARTUP_GRACE_MS) return { status: "waiting", url: preview.url };
	return {
		status: "unavailable",
		url: preview.url,
		error: "This run could not verify its preview. Check the terminal output, port, and preview proof route.",
	};
}
