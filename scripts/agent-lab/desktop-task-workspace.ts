import { readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Page, WebSocket } from "playwright-core";
import { runtimeHostIntegrationEventLedgerFileSchema } from "../../src/core/api/host-integrations";
import {
	runtimeProjectStateResponseSchema,
	runtimeTaskRepositoryInfoResponseSchema,
} from "../../src/core/api/project-state";
import {
	runtimeTerminalWsRestoreCompleteMessageSchema,
	runtimeTerminalWsRestoreMessageSchema,
} from "../../src/core/api/streams";
import { getRuntimeTaskWorkspaceTerminalId } from "../../src/core/api/task-session";
import {
	taskWorkspacePreviewOpenResponseSchema,
	taskWorkspacePreviewStatusSchema,
} from "../../src/core/api/task-workspace-preview";
import { areFileSystemPathsEqual, isFileSystemPathWithin } from "../../src/core/path-comparison";
import { isNodeError } from "../../src/fs/node-error";
import type { DesktopLabDriver } from "./desktop-driver";
import { assertDesktopFakeProcessOwnership, projectDesktopFakeReadiness } from "./desktop-fake-readiness";
import {
	captureDesktopCssScreenshot,
	type DesktopCssViewport,
	mainWindowViewports,
	readDesktopCssViewport,
	withDesktopCssViewport,
} from "./desktop-main-window-viewports";
import { collectOwnedDesktopProcesses, listDesktopProcesses, sameDesktopProcess } from "./desktop-processes";
import { captureProductPage } from "./desktop-product-coverage";
import { readDesktopTaskSession } from "./desktop-session-evidence";
import { withDesktopOnboardingDismissal } from "./desktop-settings";
import {
	type DesktopTaskWorkspaceFixture,
	LAB_WORKSPACE_COMMANDS,
	workspaceCheckoutMarker,
	workspacePreviewReceiptSchema,
	workspacePreviewUrl,
} from "./desktop-task-workspace-fixture";
import { writeJsonAtomic } from "./paths";

const timeout = 30_000;
const taskBoard = (page: Page) => page.getByRole("region", { name: "Task board", exact: true });
const taskTerminal = (page: Page) => page.getByRole("region", { name: "Task terminal", exact: true });
const boardTask = (page: Page, taskId: string) => taskBoard(page).locator(`[data-task-id="${taskId}"]`).first();
const terminalPanel = (page: Page) => taskTerminal(page).getByRole("region", { name: "Task terminals", exact: true });
const previewButton = (page: Page) => terminalPanel(page).getByRole("button", { name: "Open preview", exact: true });

async function waitFor<T>(label: string, read: () => Promise<T | null>): Promise<T> {
	const deadline = Date.now() + timeout;
	do {
		const result = await read();
		if (result !== null) return result;
		await delay(100);
	} while (Date.now() < deadline);
	throw new Error(`Task workspace timed out waiting for ${label}.`);
}

function selectedProjectId(page: Page): string {
	return decodeURIComponent(new URL(page.url()).pathname.split("/").filter(Boolean)[0] ?? "");
}

async function callProjectProcedure(
	page: Page,
	projectId: string,
	procedure: string,
	input?: object,
	method: "GET" | "POST" = "GET",
): Promise<unknown> {
	return await page.evaluate(
		async ({ id, name, input, method }) => {
			const query = method === "GET" && input ? `?input=${encodeURIComponent(JSON.stringify(input))}` : "";
			const response = await fetch(`/api/trpc/${name}${query}`, {
				method,
				headers: {
					"x-quarterdeck-project-id": id,
					...(method === "POST" ? { "content-type": "application/json" } : {}),
				},
				...(method === "POST" ? { body: JSON.stringify(input) } : {}),
				signal: AbortSignal.timeout(5_000),
			});
			if (!response.ok) throw new Error(`Task workspace ${name} ${method} failed (${response.status}).`);
			const text = await response.text();
			if (text.length > 2 * 1024 * 1024) throw new Error("Task workspace query exceeded its result bound.");
			const rpc: unknown = JSON.parse(text);
			const result: unknown = typeof rpc === "object" && rpc !== null ? Reflect.get(rpc, "result") : null;
			if (!result || typeof result !== "object") throw new Error(`Missing task workspace ${name} result.`);
			return Reflect.get(result, "data") as unknown;
		},
		{ id: projectId, name: procedure, input, method },
	);
}

async function readProject(page: Page, projectId: string) {
	return runtimeProjectStateResponseSchema.parse(await callProjectProcedure(page, projectId, "project.getState"));
}

async function navigateProject(page: Page, projectId: string): Promise<void> {
	await withDesktopOnboardingDismissal(page, async () => {
		await page.getByRole("button", { name: "Board", exact: true }).click();
		const projects = page.getByRole("button", { name: "Projects", exact: true, pressed: false });
		if (await projects.isVisible()) await projects.click();
		await page.locator(`button[data-project-id="${projectId}"]`).click();
		await waitFor("selected project", async () => (selectedProjectId(page) === projectId ? true : null));
		await taskBoard(page).waitFor({ state: "visible" });
	});
}

async function openTask(page: Page, taskId: string): Promise<void> {
	await boardTask(page, taskId).press("Enter");
	await waitFor("selected task", async () => (new URL(page.url()).searchParams.get("task") === taskId ? true : null));
}

async function saveTask(page: Page, projectId: string, label: string) {
	const original = await readProject(page, projectId);
	const originalIds = new Set(original.board.columns.flatMap((column) => column.cards.map((card) => card.id)));
	await taskBoard(page).waitFor({ state: "visible" });
	await page.getByRole("button", { name: "Create task", exact: true }).first().click();
	const dialog = page
		.getByRole("dialog")
		.filter({ has: page.getByRole("heading", { name: "New task", exact: true }) });
	await dialog.getByPlaceholder("Describe the task").fill(`[agent-lab:idle] Lab workspace checkout ${label}`);
	await dialog.getByRole("button", { name: "Create", exact: true }).click();
	await dialog.waitFor({ state: "hidden" });
	const card = await waitFor(
		`saved task ${label}`,
		async () =>
			(await readProject(page, projectId)).board.columns
				.find((column) => column.id === "review")
				?.cards.find((entry) => !originalIds.has(entry.id)) ?? null,
	);
	if (!card.useWorktree) throw new Error("The saved task did not opt in to an isolated worktree.");
	await openTask(page, card.id);
	return { taskId: card.id, baseRef: card.baseRef, createdAt: card.createdAt };
}

type SavedTask = Awaited<ReturnType<typeof saveTask>>;

async function expectTerminalOutput(
	driver: DesktopLabDriver,
	projectId: string,
	terminalId: string,
	marker: string,
	action: () => Promise<void>,
): Promise<number> {
	const fence = driver.sockets.terminalOutputFence(projectId, terminalId, new RegExp(marker, "u"));
	try {
		await action();
		return await waitFor(`terminal acknowledgement for ${marker}`, async () => fence.receipt());
	} finally {
		fence.dispose();
	}
}

async function launchSavedCommand(page: Page, name: keyof typeof LAB_WORKSPACE_COMMANDS): Promise<void> {
	const chooser = page.getByRole("button", { name: "Select shortcut", exact: true });
	await chooser.waitFor({ state: "visible" });
	const toolbar = page.getByRole("navigation").filter({ has: chooser });
	const label = LAB_WORKSPACE_COMMANDS[name].label;
	const command = toolbar.getByRole("button", { name: label, exact: true });
	if (!(await command.isVisible())) {
		await chooser.click();
		await page.getByRole("button", { name: label, exact: true }).click();
		if ((await chooser.getAttribute("aria-expanded")) === "true") await chooser.click();
		// Selecting a shortcut saves its preference asynchronously before this button updates.
	}
	await command.click();
}

async function selectCommandTerminal(page: Page, name: keyof typeof LAB_WORKSPACE_COMMANDS): Promise<void> {
	const terminal = taskTerminal(page);
	await terminal.waitFor();
	const panel = terminalPanel(page);
	if (!(await panel.isVisible())) {
		const showPinned = terminal.getByRole("button", { name: "Show task terminals", exact: true });
		if (await showPinned.isVisible()) await showPinned.click();
		else await page.getByRole("button", { name: "Open terminal", exact: true }).click();
	}
	const label = LAB_WORKSPACE_COMMANDS[name].label;
	await panel.getByRole("tab", { name: new RegExp(`^${label} — `, "u") }).click();
}

async function readExternalIntents(driver: DesktopLabDriver) {
	const ledgerPath = join(driver.fixture.manifest.artifactDir, "host-events.json");
	try {
		const file = runtimeHostIntegrationEventLedgerFileSchema.parse(JSON.parse(await readFile(ledgerPath, "utf8")));
		return file.events.filter((event) => event.kind === "external_url");
	} catch (error) {
		if (!isNodeError(error, "ENOENT")) throw error;
		return [];
	}
}

async function readServer(url: string) {
	const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(2_000) });
	if (response.status !== 200) throw new Error(`Expected task preview HTTP 200, received ${response.status}.`);
	return workspacePreviewReceiptSchema.parse(await response.json());
}

async function startTaskServer(page: Page, driver: DesktopLabDriver, projectId: string, task: SavedTask) {
	const terminalId = getRuntimeTaskWorkspaceTerminalId(task.taskId, "command", LAB_WORKSPACE_COMMANDS.run.id);
	const initialOutput = await expectTerminalOutput(driver, projectId, terminalId, "DEV-READY:lab-[a-f0-9]{12}", () =>
		launchSavedCommand(page, "run"),
	);
	const project = await readProject(page, projectId);
	const session = project.sessions[terminalId];
	const context = runtimeTaskRepositoryInfoResponseSchema.parse(
		await callProjectProcedure(page, projectId, "project.getTaskContext", {
			taskId: task.taskId,
			baseRef: task.baseRef,
		}),
	);
	const checkout = await realpath(context.path);
	if (
		!context.exists ||
		context.taskId !== task.taskId ||
		!isFileSystemPathWithin(join(driver.fixture.config.stateHome, "worktrees"), checkout) ||
		!session?.sessionInstanceId ||
		!session.pid ||
		session.taskCreatedAt !== task.createdAt ||
		session.agentId !== null ||
		!session.sessionLaunchPath ||
		!areFileSystemPathsEqual(await realpath(session.sessionLaunchPath), checkout) ||
		Object.values(project.sessions).some((entry) => entry.agentId !== null && entry.pid !== null)
	)
		throw new Error("Saved development command lacks an exact live, agent-free task session and checkout.");
	const marker = workspaceCheckoutMarker(checkout);
	const { sessionInstanceId, pid } = session;
	const preview = await waitFor("owned preview readiness", async () => {
		const status = taskWorkspacePreviewStatusSchema.parse(
			await callProjectProcedure(page, projectId, "runtime.getTaskWorkspacePreview", {
				taskId: terminalId,
				sessionInstanceId,
			}),
		);
		if (status.status === "unavailable") throw new Error(status.error);
		return status.status === "ready" ? status : null;
	});
	const url = new URL(preview.url);
	if (!url.port || url.href !== workspacePreviewUrl(Number(url.port)))
		throw new Error("Preview was not the configured IPv4 task page.");
	const receipt = await readServer(url.href);
	if (
		!areFileSystemPathsEqual(receipt.checkout, checkout) ||
		receipt.marker !== marker ||
		receipt.port !== Number(url.port)
	)
		throw new Error("Task preview replied from a different checkout or listener.");
	const snapshot = await listDesktopProcesses();
	const helper = driver.fixture.manifest.processes.find(
		(process) => process.pid === driver.fixture.manifest.helperPid,
	);
	if (!helper) throw new Error("Task workspace has no captured runtime helper.");
	const owned = collectOwnedDesktopProcesses(snapshot, [], [helper]);
	const shell = owned.find((process) => process.pid === pid);
	const process =
		shell && collectOwnedDesktopProcesses(snapshot, [], [shell]).find((process) => process.pid === receipt.pid);
	if (!shell || !process || receipt.pid === pid || process.parentPid !== receipt.parentPid)
		throw new Error("Preview server was not a distinct descendant of its owned task terminal.");
	const beforeOpen = (await readExternalIntents(driver)).length;
	await previewButton(page).click();
	const intent = await waitFor(
		"typed simulated preview open",
		async () => (await readExternalIntents(driver))[beforeOpen] ?? null,
	);
	if (intent.url !== url.href || intent.origin !== "runtime" || intent.outcome !== "simulated")
		throw new Error("Preview requested a different browser URL or escaped host simulation.");
	return {
		...task,
		checkout,
		marker,
		terminalId,
		sessionInstanceId,
		url: url.href,
		response: receipt,
		shell,
		process,
		initialOutput,
		intent,
	};
}

type TaskServer = Awaited<ReturnType<typeof startTaskServer>>;

function readControlFrame(payload: string | Buffer, maxLength: number): unknown {
	if (typeof payload !== "string" || payload.length > maxLength) return null;
	try {
		return JSON.parse(payload) as unknown;
	} catch {
		return null;
	}
}

async function expectTerminalReplay(page: Page, projectId: string, task: TaskServer, action: () => Promise<void>) {
	let receipt: number | null = null;
	const listeners: (() => void)[] = [];
	const observe = (socket: WebSocket) => {
		const url = new URL(socket.url());
		if (
			url.pathname !== "/api/terminal/control" ||
			url.searchParams.get("projectId") !== projectId ||
			url.searchParams.get("taskId") !== task.terminalId ||
			url.searchParams.get("taskCreatedAt") !== String(task.createdAt)
		)
			return;
		let restoreBytes: number | null = null;
		const onReceived = ({ payload }: { payload: string | Buffer }) => {
			const restore = runtimeTerminalWsRestoreMessageSchema.safeParse(readControlFrame(payload, 64 * 1024));
			if (restore.success) {
				const { snapshot } = restore.data;
				restoreBytes = snapshot.includes(`DEV-READY:${task.marker}`) ? Buffer.byteLength(snapshot) : null;
			}
		};
		const onSent = ({ payload }: { payload: string | Buffer }) => {
			if (restoreBytes === null) return;
			if (runtimeTerminalWsRestoreCompleteMessageSchema.safeParse(readControlFrame(payload, 128)).success) {
				receipt ??= restoreBytes;
				restoreBytes = null;
			}
		};
		socket.on("framereceived", onReceived);
		socket.on("framesent", onSent);
		listeners.push(() => {
			socket.off("framereceived", onReceived);
			socket.off("framesent", onSent);
		});
	};
	page.on("websocket", observe);
	try {
		await action();
		return await waitFor(`terminal restore acknowledgement for ${task.marker}`, async () => receipt);
	} finally {
		page.off("websocket", observe);
		for (const dispose of listeners) dispose();
	}
}

async function assertServerPreserved(page: Page, projectId: string, original: TaskServer): Promise<void> {
	const session = (await readProject(page, projectId)).sessions[original.terminalId];
	if (session?.sessionInstanceId !== original.sessionInstanceId || session.pid !== original.shell.pid)
		throw new Error("A workspace action replaced or stopped the exact dev terminal session.");
	const receipt = await readServer(original.url);
	if (
		receipt.pid !== original.process.pid ||
		receipt.marker !== original.marker ||
		!areFileSystemPathsEqual(receipt.checkout, original.checkout)
	)
		throw new Error("A workspace action replaced the exact task listener.");
	const processes = await listDesktopProcesses();
	for (const identity of [original.process, original.shell]) {
		if (!processes.some((process) => sameDesktopProcess(process, identity)))
			throw new Error("A workspace action changed the exact task process identity.");
	}
}

async function startSyntheticAgent(page: Page, driver: DesktopLabDriver, projectId: string, task: TaskServer) {
	await taskTerminal(page).getByRole("button", { name: "Start task", exact: true }).click();
	const launch = await waitFor("live fake agent alongside task commands", async () => {
		// The browser-facing state intentionally omits launch-scoped hook observations.
		const summary = await readDesktopTaskSession(driver.fixture.config.stateHome, task.taskId);
		return summary ? projectDesktopFakeReadiness(summary, task.taskId, "codex") : null;
	});
	const helper = driver.fixture.manifest.processes.find(
		(process) => process.pid === driver.fixture.manifest.helperPid,
	);
	if (!helper) throw new Error("Fake agent has no captured runtime helper.");
	const process = assertDesktopFakeProcessOwnership(launch.pid, helper, await listDesktopProcesses());
	const agent = { launch, process };
	await assertAgentPreserved(page, projectId, agent);
	return agent;
}

async function assertAgentPreserved(
	page: Page,
	projectId: string,
	agent: Awaited<ReturnType<typeof startSyntheticAgent>>,
) {
	const summary = (await readProject(page, projectId)).sessions[agent.launch.taskId];
	if (
		summary?.sessionInstanceId !== agent.launch.sessionInstanceId ||
		summary.pid !== agent.process.pid ||
		!(await listDesktopProcesses()).some((process) => sameDesktopProcess(process, agent.process))
	) {
		throw new Error("A workspace action interrupted or replaced the fake agent.");
	}
}

async function runIsolatedTest(
	page: Page,
	driver: DesktopLabDriver,
	projectId: string,
	task: TaskServer,
	inGit = false,
) {
	const terminalId = getRuntimeTaskWorkspaceTerminalId(task.taskId, "command", LAB_WORKSPACE_COMMANDS.test.id);
	const outputAcknowledged = await expectTerminalOutput(
		driver,
		projectId,
		terminalId,
		`TEST-PASSED:${task.marker}`,
		async () => {
			if (!inGit) return await launchSavedCommand(page, "test");
			await terminalPanel(page).getByRole("button", { name: "Test", exact: true }).click();
			await page.getByRole("menuitem", { name: LAB_WORKSPACE_COMMANDS.test.label, exact: true }).click();
		},
	);
	const exit = await waitFor("isolated test exit", async () => {
		const session = (await readProject(page, projectId)).sessions[terminalId];
		return session?.pid === null && session.exitCode === 0 ? session : null;
	});
	if (
		exit.agentId !== null ||
		!exit.sessionLaunchPath ||
		!areFileSystemPathsEqual(await realpath(exit.sessionLaunchPath), task.checkout) ||
		exit.sessionInstanceId === task.sessionInstanceId
	)
		throw new Error("The test did not use its own command session in the task's checkout.");
	return { terminalId, outputAcknowledged, exitCode: exit.exitCode };
}

async function assertOccupiedPreviewRejected(
	page: Page,
	driver: DesktopLabDriver,
	fixture: DesktopTaskWorkspaceFixture,
	task: TaskServer,
) {
	await launchSavedCommand(page, "conflict");
	await taskTerminal(page)
		.getByRole("alert")
		.filter({ hasText: `Preview port ${fixture.blocked.port} is already in use` })
		.waitFor({ state: "visible" });
	const terminalId = getRuntimeTaskWorkspaceTerminalId(task.taskId, "command", LAB_WORKSPACE_COMMANDS.conflict.id);
	if ((await readProject(page, fixture.projectId)).sessions[terminalId] || (await previewButton(page).isVisible()))
		throw new Error("The conflicting saved command acquired a terminal or exposed a preview.");
	try {
		await stat(fixture.conflictStartPath);
		throw new Error("The conflicting saved command was executed.");
	} catch (error) {
		if (!isNodeError(error, "ENOENT")) throw error;
	}
	if ((await readExternalIntents(driver)).some((event) => event.url === fixture.blocked.url))
		throw new Error("Quarterdeck tried to open the independent listener as a task preview.");
	await fixture.blocked.assertListening();
}

async function assertPreviewOpenRechecksProof(
	page: Page,
	driver: DesktopLabDriver,
	projectId: string,
	task: TaskServer,
) {
	const before = (await readExternalIntents(driver)).length;
	const controlPath = join(driver.fixture.config.tempRoot, `refuse-preview-${task.response.port}`);
	await writeFile(controlPath, "", { flag: "wx" });
	try {
		await readServer(task.url);
		const target = { taskId: task.terminalId, sessionInstanceId: task.sessionInstanceId };
		// Polling may hide the UI action at any moment. Exercise its typed mutation
		// directly to check that stale readiness cannot authorize a browser open.
		const response = taskWorkspacePreviewOpenResponseSchema.parse(
			await callProjectProcedure(page, projectId, "runtime.openTaskWorkspacePreview", target, "POST"),
		);
		const discovery = taskWorkspacePreviewStatusSchema.parse(
			await callProjectProcedure(page, projectId, "runtime.getTaskWorkspacePreview", target),
		);
		if (
			response.ok ||
			!response.error.includes("no longer answers for this run") ||
			(discovery.status !== "waiting" && discovery.status !== "unavailable") ||
			discovery.url !== task.url ||
			(await readExternalIntents(driver)).length !== before
		)
			throw new Error(
				"Invalid proof did not close discovery and browser-open eligibility for the same live preview.",
			);
	} finally {
		await rm(controlPath);
	}
}

async function reviewAlongsideTerminal(page: Page, projectId: string, task: TaskServer, other: TaskServer) {
	await page.getByRole("button", { name: "Git", exact: true }).click();
	await page.getByRole("tab", { name: "Uncommitted", exact: true }).click();
	const diff = page.locator('[data-diff-path="example.ts"]');
	const changedLine = diff.getByText(task.marker, { exact: false }).first();
	await changedLine.waitFor({ state: "visible" });
	const pin = page.getByRole("button", { name: "Pin terminal in Git", exact: true });
	await pin.click();
	await selectCommandTerminal(page, "run");
	await previewButton(page).waitFor({ state: "visible" });
	await taskTerminal(page).getByText(task.url, { exact: true }).waitFor({ state: "visible" });
	if (
		(await pin.getAttribute("aria-pressed")) !== "true" ||
		(await pin.getAttribute("aria-controls")) !== (await taskTerminal(page).getAttribute("id")) ||
		!(await changedLine.isVisible()) ||
		(await diff.getByText(other.marker, { exact: false }).first().isVisible())
	)
		throw new Error("The pinned terminal and the selected task's own uncommitted diff were not shown together.");
	await assertServerPreserved(page, projectId, task);
}

async function capturePinnedWorkspace(page: Page, driver: DesktopLabDriver, task: TaskServer) {
	const artifactDir = driver.fixture.manifest.artifactDir;
	const warnings: string[] = [];
	const screenshotFile = (label: string) => `task-workspace-${label}.png`;
	const writeEvidence = (label: string, viewport: DesktopCssViewport, preset?: string) =>
		writeJsonAtomic(join(artifactDir, `task-workspace-${label}.json`), {
			screenshot: screenshotFile(label),
			viewport,
			preset,
			taskId: task.taskId,
			sessionInstanceId: task.sessionInstanceId,
			previewUrl: task.url,
			diffMarker: task.marker,
			document: page.url(),
		});
	const originalViewport = await readDesktopCssViewport(page);
	try {
		await withDesktopCssViewport(page, async (size) => {
			for (const [preset, target] of Object.entries(mainWindowViewports)) {
				const label = preset === "fullSupport" ? "wide" : preset;
				try {
					await size(target);
					await taskTerminal(page).waitFor({ state: "visible", timeout: 5_000 });
					await page
						.locator('[data-diff-path="example.ts"]')
						.getByText(task.marker, { exact: false })
						.first()
						.waitFor({ state: "visible", timeout: 5_000 });
					const viewport = await captureDesktopCssScreenshot(
						page,
						join(artifactDir, screenshotFile(label)),
						target,
					);
					await writeEvidence(label, viewport, preset);
				} catch (error) {
					warnings.push(`${preset}: ${String(error)}`);
				}
			}
		});
	} catch (error) {
		const viewport = await readDesktopCssViewport(page);
		if (viewport.width !== originalViewport.width || viewport.height !== originalViewport.height) {
			throw new Error("Pinned workspace did not restore the original CSS viewport.", { cause: error });
		}
		warnings.push(`Desktop viewport: ${String(error)}`);
	}

	// Retain the native narrow capture as fallback evidence, not as a design target.
	const original = await page.evaluate<{ width: number; height: number }>(
		"({ width: outerWidth, height: outerHeight })",
	);
	try {
		await driver.resizeOwnedWindow(760, 820);
		await page.waitForFunction("Math.abs(innerWidth - 760) <= 32", undefined, { timeout: 5_000 });
		const viewport = await readDesktopCssViewport(page);
		await captureProductPage(page, driver, join(artifactDir, screenshotFile("narrow")));
		await writeEvidence("narrow", viewport);
	} catch (error) {
		warnings.push(`narrow: ${String(error)}`);
	} finally {
		await driver.resizeOwnedWindow(original.width, original.height);
		if (warnings.length)
			await writeFile(join(artifactDir, "task-workspace-screenshot-warning.txt"), warnings.join("\n"));
	}
}

async function trashTask(page: Page, projectId: string, task: TaskServer): Promise<void> {
	await page.getByRole("button", { name: "Board", exact: true }).click();
	const card = boardTask(page, task.taskId);
	await card.hover({ position: { x: 4, y: 4 } });
	await card.getByRole("button", { name: "Move task to trash", exact: true }).click();
	await page.getByRole("alertdialog").getByRole("button", { name: "Move to Trash", exact: true }).click();
	await waitFor("task Trash and retirement of its terminal and descendant", async () => {
		const project = await readProject(page, projectId);
		if (
			!project.board.columns
				.find((column) => column.id === "trash")
				?.cards.some((card) => card.id === task.taskId) ||
			project.sessions[task.terminalId]?.pid != null
		)
			return null;
		const processes = await listDesktopProcesses();
		return processes.some(
			(process) => sameDesktopProcess(process, task.process) || sameDesktopProcess(process, task.shell),
		)
			? null
			: true;
	});
	const stillListening = await fetch(task.url, { signal: AbortSignal.timeout(2_000) }).catch((error: unknown) => {
		if (error instanceof TypeError && isNodeError(error.cause, "ECONNREFUSED")) return null;
		throw error;
	});
	if (stillListening) throw new Error("Trashed task left a listener on its preview port.");
	if (!(await readFile(join(task.checkout, "example.ts"), "utf8")).includes(task.marker))
		throw new Error("Moving the task to Trash discarded its local workspace changes.");
}

export async function exerciseDesktopTaskWorkspace(
	page: Page,
	driver: DesktopLabDriver,
	fixture: DesktopTaskWorkspaceFixture,
): Promise<void> {
	const { projectId, secondaryProjectId } = fixture;
	if (selectedProjectId(page) !== projectId) await navigateProject(page, projectId);
	const primary = await saveTask(page, projectId, "A");
	const first = await startTaskServer(page, driver, projectId, primary);
	await page.getByRole("button", { name: "Board", exact: true }).click();
	const sibling = await saveTask(page, projectId, "B");
	const second = await startTaskServer(page, driver, projectId, sibling);
	await driver.inspect("task-workspace-listeners");
	if (
		first.url === second.url ||
		first.url === fixture.blocked.url ||
		second.url === fixture.blocked.url ||
		areFileSystemPathsEqual(first.checkout, second.checkout) ||
		first.marker === second.marker
	)
		throw new Error("The tasks did not get distinct worktrees and preview ports in the same project.");
	await assertServerPreserved(page, projectId, first);
	await assertPreviewOpenRechecksProof(page, driver, projectId, second);
	const agent = await startSyntheticAgent(page, driver, projectId, second);
	const secondTest = await runIsolatedTest(page, driver, projectId, second);
	await assertAgentPreserved(page, projectId, agent);
	await assertOccupiedPreviewRejected(page, driver, fixture, second);
	await navigateProject(page, secondaryProjectId);
	const secondary = await readProject(page, secondaryProjectId);
	if (
		secondary.board.columns.some((column) => column.cards.length > 0) ||
		Object.values(secondary.sessions).some((session) => session.pid !== null)
	)
		throw new Error("The secondary project inherited the primary project's task or terminal state.");
	await assertServerPreserved(page, projectId, first);
	await assertServerPreserved(page, projectId, second);
	await navigateProject(page, projectId);
	// Force new viewers so a restore receipt proves replay, not a still-mounted xterm.
	await page.reload({ waitUntil: "domcontentloaded" });
	const firstReplay = await expectTerminalReplay(page, projectId, first, async () => {
		await openTask(page, first.taskId);
		await selectCommandTerminal(page, "run");
	});
	await reviewAlongsideTerminal(page, projectId, first, second);
	const firstTest = await runIsolatedTest(page, driver, projectId, first, true);
	await page
		.locator('[data-diff-path="example.ts"]')
		.getByText(first.marker, { exact: false })
		.first()
		.waitFor({ state: "visible" });
	await driver.inspect("task-workspace-diff-and-terminal");
	await capturePinnedWorkspace(page, driver, first);
	await page.getByRole("button", { name: "Board", exact: true }).click();
	const secondReplay = await expectTerminalReplay(page, projectId, second, async () => {
		await openTask(page, second.taskId);
		await selectCommandTerminal(page, "run");
	});
	await assertServerPreserved(page, projectId, first);
	await assertServerPreserved(page, projectId, second);
	await trashTask(page, projectId, first);
	await assertServerPreserved(page, projectId, second);
	await assertAgentPreserved(page, projectId, agent);
	await fixture.blocked.assertListening();
	const previewIntents = await readExternalIntents(driver);
	if (previewIntents.length !== 2 || previewIntents[0]?.url !== first.url || previewIntents[1]?.url !== second.url)
		throw new Error("Expected exactly one simulated browser open per task preview and none for the conflict.");
	await writeJsonAtomic(join(driver.fixture.manifest.artifactDir, "task-workspace-proof.json"), {
		projectId,
		secondaryProjectId,
		tasks: [
			{ ...first, test: firstTest, replayAcknowledgedBytes: firstReplay, trashedListenerRetired: true },
			{ ...second, test: secondTest, replayAcknowledgedBytes: secondReplay, listenerSurvivedTrashOfSibling: true },
		],
		conflict: { url: fixture.blocked.url, launchRefused: true, independentListenerSurvived: true },
		pinnedTerminalAndOwnDiffVisible: true,
		invalidLiveProofDeniedByDiscoveryAndOpen: true,
		fakeAgent: { launch: agent.launch, process: agent.process, unchangedThroughTestsAndSiblingTrash: true },
		browserCoverage:
			"Verified exact typed, simulated runtime URL actions and working IPv4 HTTP endpoints, not physical browser launch.",
	});
}
