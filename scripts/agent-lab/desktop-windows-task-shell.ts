import { createHash, randomUUID } from "node:crypto";
import type { Page } from "playwright-core";
import { getRuntimeDetailTerminalTaskId, runtimeTaskSessionSummarySchema } from "../../src/core/api/task-session";
import { isFileSystemPathWithin, normalizeFileSystemPathForComparison } from "../../src/core/path-comparison";
import type { DesktopLabDriver } from "./desktop-driver";
import { listDesktopProcesses, sameDesktopProcess } from "./desktop-processes";
import { shellTerminalRegion } from "./desktop-terminal-locators";
import type { DesktopLabProcess } from "./desktop-types";

// Manual terminals are intentionally absent from sessions.json. Query only the live, scoped renderer.
async function readShell(page: Page, projectId: string, terminalId: string) {
	const raw = await page.evaluate(
		async ({ projectId, terminalId }) => {
			const response = await fetch("/api/trpc/project.getState", {
				headers: { "x-quarterdeck-project-id": projectId },
				signal: AbortSignal.timeout(5_000),
			});
			if (!response.ok) throw new Error("Workspace shell project query failed.");
			const text = await response.text();
			if (text.length > 2 * 1024 * 1024) throw new Error("Workspace shell query exceeded its bound.");
			const rpc = JSON.parse(text) as { result?: { data?: { sessions?: Record<string, unknown> } } };
			return rpc.result?.data?.sessions?.[terminalId] ?? null;
		},
		{ projectId, terminalId },
	);
	return raw === null ? null : runtimeTaskSessionSummarySchema.parse(raw);
}

/** Leave the task shell open: only ordinary application Quit may retire this PTY. */
export async function openRelaunchWorkspaceShell(
	page: Page,
	driver: DesktopLabDriver,
	projectId: string,
	taskId: string,
	taskCreatedAt: number,
) {
	const { manifest, config } = driver.fixture;
	const terminalId = getRuntimeDetailTerminalTaskId(taskId);
	await page
		.locator(`section.kb-board section[data-column-id="in_progress"] [data-task-id="${taskId}"]`)
		.press("Enter");
	await page.waitForURL(
		(url) => url.pathname === `/${encodeURIComponent(projectId)}` && url.searchParams.get("task") === taskId,
	);
	await page.locator("nav.kb-top-bar").getByRole("button", { name: "Back to board", exact: true }).waitFor();
	await page.getByRole("button", { name: "Open terminal", exact: true }).click();
	const panel = shellTerminalRegion(page, "detail");
	// The viewer can mount during startup. The stop control appears only after the runtime reports a PID.
	await panel.getByRole("button", { name: "Terminate shell", exact: true }).waitFor({ timeout: 15_000 });
	const input = panel.getByRole("textbox", { name: "Terminal input", exact: true });
	await input.waitFor({ state: "visible", timeout: 15_000 });
	const shell = await readShell(page, projectId, terminalId);
	if (
		!shell?.pid ||
		shell.taskId !== terminalId ||
		shell.taskCreatedAt !== taskCreatedAt ||
		!shell.sessionInstanceId ||
		shell.agentId !== null ||
		shell.state !== "running" ||
		!shell.sessionLaunchPath ||
		!isFileSystemPathWithin(config.tempRoot, shell.sessionLaunchPath)
	)
		throw new Error("Missing live workspace shell for the selected task generation.");
	const helper = manifest.processes.find((row) => row.pid === manifest.helperPid);
	const processes = await listDesktopProcesses();
	const process = processes.find((row) => row.pid === shell.pid);
	if (
		!helper ||
		!process?.startedAt ||
		process.parentPid !== helper.pid ||
		!processes.some((row) => sameDesktopProcess(helper, row))
	)
		throw new Error("Workspace shell has no verified birth under the current helper.");

	// The packaged Node child reports the actual shell PID and cwd, not an echoed command.
	// Keep the ACK short enough for ConPTY and never interpolate a filesystem path into cmd.exe.
	const nonce = randomUUID().slice(0, 8);
	const cwd = normalizeFileSystemPathForComparison(shell.sessionLaunchPath);
	const digest = createHash("sha256").update(cwd.toLowerCase()).digest("hex").slice(0, 16);
	const fence = driver.sockets.terminalOutputFence(
		projectId,
		terminalId,
		new RegExp(`${nonce}-${shell.pid}-${digest}`, "u"),
	);
	try {
		await input.focus();
		await page.keyboard.type(
			`"%QUARTERDECK_AGENT_LAB_HOOK_NODE%" -e "console.log('${nonce}-'+process.ppid+'-'+require('node:crypto').createHash('sha256').update(process.cwd().toLowerCase()).digest('hex').slice(0,16))"`,
		);
		await page.keyboard.press("Enter");
		const deadline = Date.now() + 15_000;
		while (Date.now() < deadline) {
			const acknowledgedBytes = fence.receipt();
			if (acknowledgedBytes !== null)
				return { taskId, terminalId, sessionInstanceId: shell.sessionInstanceId, process, cwd, acknowledgedBytes };
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		throw new Error("Workspace shell did not acknowledge the current PID and workspace.");
	} finally {
		fence.dispose();
	}
}

export type RelaunchWorkspaceShell = Awaited<ReturnType<typeof openRelaunchWorkspaceShell>>;

export function confirmRelaunchWorkspaceShell(shell: RelaunchWorkspaceShell, processes: DesktopLabProcess[]) {
	const current = processes.find((row) => row.pid === shell.process.pid);
	if (!current || current.parentPid !== shell.process.parentPid || !sameDesktopProcess(shell.process, current))
		throw new Error("Workspace shell exited or was replaced before Quit.");
	const { process, ...metadata } = shell;
	return { ...metadata, pid: process.pid, parentPid: process.parentPid, birth: process.startedAt };
}
