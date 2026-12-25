import { createHash } from "node:crypto";
import { copyFile, mkdir, realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { RuntimeProjectShortcut } from "../../src/core/api/shared";
import { isFileSystemPathWithin } from "../../src/core/path-comparison";
import { isNodeError } from "../../src/fs/node-error";
import { ensureProjectEntry } from "../../src/state/project-state-index";
import type { DesktopLabFixture } from "./desktop-fixture";
import { createDesktopReviewBoard } from "./desktop-review-fixture";
import { writeJsonAtomic } from "./paths";

export const LAB_WORKSPACE_COMMANDS = {
	run: { id: "lab-dev", label: "Lab development server" },
	test: { id: "lab-test", label: "Lab workspace test" },
	conflict: { id: "lab-conflict", label: "Lab occupied preview" },
} as const;

const LOOPBACK = "127.0.0.1";
const APP_PATH = "/task-preview";
const UNRELATED_RESPONSE = "independent-agent-lab-listener";

export const workspacePreviewReceiptSchema = z.object({
	checkout: z.string().min(1),
	marker: z.string().regex(/^lab-[0-9a-f]{12}$/u),
	pid: z.number().int().positive(),
	parentPid: z.number().int().positive(),
	port: z.number().int().min(1).max(65_535),
});

export function workspaceCheckoutMarker(path: string): string {
	return `lab-${createHash("sha256").update(path).digest("hex").slice(0, 12)}`;
}

export function workspacePreviewUrl(port: number): string {
	return `http://${LOOPBACK}:${port}${APP_PATH}`;
}

function quotedScriptArgument(path: string): string {
	// Windows paths cannot contain double quotes. Our generated command is
	// interpreted by cmd.exe there, not by PowerShell or a POSIX shell.
	if (process.platform === "win32") {
		if (path.includes("%")) throw new Error("Task workspace fixture path cannot contain cmd expansion characters.");
		return `"${path}"`;
	}
	return `'${path.replaceAll("'", `'"'"'`)}'`;
}

/** Keep a real, unrelated server on the fixed port for the entire scenario. */
async function occupyPreviewPort() {
	const server = createServer((_request, response) => {
		response.writeHead(200, { "content-type": "text/plain" }).end(UNRELATED_RESPONSE);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen({ host: LOOPBACK, port: 0, exclusive: true }, resolve);
	});
	const close = () => {
		const closed = new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
		});
		server.closeAllConnections();
		return closed;
	};
	const address = server.address();
	if (!address || typeof address === "string") {
		await close();
		throw new Error("Task workspace conflict fixture has no IPv4 port.");
	}
	const port = address.port;
	return {
		port,
		url: workspacePreviewUrl(port),
		close,
		async assertListening(): Promise<void> {
			const response = await fetch(workspacePreviewUrl(port), {
				redirect: "error",
				signal: AbortSignal.timeout(2_000),
			});
			if (response.status !== 200 || (await response.text()) !== UNRELATED_RESPONSE) {
				throw new Error("The independent conflict listener was replaced or stopped.");
			}
		},
	};
}

export async function prepareDesktopTaskWorkspace(fixture: DesktopLabFixture) {
	const { config, environment } = fixture;
	const secondaryPath = await realpath(environment.QUARTERDECK_AGENT_LAB_ADDITIONAL_PROJECT ?? "");
	for (const path of [config.stateHome, config.projectPath, secondaryPath]) {
		if (!isFileSystemPathWithin(config.tempRoot, path) || path === config.tempRoot) {
			throw new Error("Task workspace fixtures must be contained in the lab's private directory.");
		}
	}
	if (process.platform === "darwin") {
		// The macOS fake launcher otherwise inherits the lab runner's Node, which can
		// come from a different Quarterdeck bundle on the host's PATH.
		const packagedNode = environment.QUARTERDECK_AGENT_LAB_HOOK_NODE;
		if (!packagedNode || !isFileSystemPathWithin(fixture.manifest.appPath, await realpath(packagedNode))) {
			throw new Error("Task workspace fake provider requires Node from the candidate bundle.");
		}
		environment.QUARTERDECK_AGENT_LAB_NODE = packagedNode;
	}
	const projectsPath = join(config.stateHome, "projects");
	const indexPath = join(projectsPath, "index.json");
	try {
		await stat(indexPath);
		throw new Error("Task workspace fixture was already registered.");
	} catch (error) {
		if (!isNodeError(error, "ENOENT")) throw error;
	}
	const first = ensureProjectEntry(
		{ version: 1, entries: {}, repoPathToId: {}, projectOrder: [] },
		config.projectPath,
	);
	const second = ensureProjectEntry(first.index, secondaryPath);
	const projectDir = join(projectsPath, first.entry.projectId);
	const taskIds = ["lab-workspace-a", "lab-workspace-b"] as const;
	const tasks = taskIds.map((id, index) => ({
		id,
		prompt: `[agent-lab:idle] Lab workspace checkout ${index === 0 ? "A" : "B"}`,
		useWorktree: true,
	}));
	const scriptPath = join(config.tempRoot, "task-workspace-fixture.mjs");
	const command = (mode: string) => `node ${quotedScriptArgument(scriptPath)} ${mode}`;
	await Promise.all([
		mkdir(projectDir, { recursive: true }),
		copyFile(fileURLToPath(new URL("./task-workspace-fixture.mjs", import.meta.url)), scriptPath),
	]);
	const blocked = await occupyPreviewPort();
	try {
		const shortcuts: RuntimeProjectShortcut[] = [
			{
				...LAB_WORKSPACE_COMMANDS.run,
				kind: "run",
				command: command("run"),
				preview: { port: blocked.port, path: APP_PATH, taskPort: true },
			},
			{ ...LAB_WORKSPACE_COMMANDS.test, kind: "test", command: command("test") },
			{
				...LAB_WORKSPACE_COMMANDS.conflict,
				kind: "run",
				command: command("conflict"),
				preview: { port: blocked.port, path: APP_PATH },
			},
		];
		await Promise.all([
			writeJsonAtomic(indexPath, second.index),
			writeJsonAtomic(join(projectDir, "config.json"), { defaultUseWorktree: true, shortcuts }),
			writeJsonAtomic(join(projectDir, "board.json"), createDesktopReviewBoard(tasks, Date.now())),
		]);
		return {
			projectId: first.entry.projectId,
			secondaryProjectId: second.entry.projectId,
			taskIds,
			blocked,
			conflictStartPath: join(config.tempRoot, "conflict-command-started"),
		};
	} catch (error) {
		await blocked.close();
		throw error;
	}
}

export type DesktopTaskWorkspaceFixture = Awaited<ReturnType<typeof prepareDesktopTaskWorkspace>>;
