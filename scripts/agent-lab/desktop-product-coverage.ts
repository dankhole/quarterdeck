import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { z } from "zod";
import {
	type RuntimeHostIntegrationEvent,
	runtimeHostIntegrationEventLedgerFileSchema,
} from "../../src/core/api/host-integrations";
import { deriveTaskIndicatorState } from "../../src/core/api/task-indicators";
import { runtimeTaskLifecycleResultSchema } from "../../src/core/api/task-lifecycle";
import { type DesktopLabDriver, withDesktopDeadline } from "./desktop-driver";
import { projectDesktopFakeReadiness } from "./desktop-fake-readiness";
import { assertDesktopFakeExactRecovery, assertDesktopFakeInvocationOwnership } from "./desktop-fake-recovery";
import { listDesktopProcesses, sameDesktopProcess } from "./desktop-processes";
import { readDesktopTaskSession } from "./desktop-session-evidence";
import { openDesktopSettings } from "./desktop-settings";
import { desktopTaskCardStatus } from "./desktop-task-card-status";
import { agentTerminalInput } from "./desktop-terminal-locators";
import { readFakeInvocationReceipt } from "./fake-invocation-receipt";
import { writeJsonAtomic } from "./paths";

async function waitFor<T>(check: () => Promise<T>, label: string, timeoutMs = 20_000): Promise<NonNullable<T>> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await check();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`Packaged product coverage timed out: ${label}.`);
}

interface Box {
	left: number;
	right: number;
	top: number;
	bottom: number;
}

type CaptureRect = { x: number; y: number; width: number; height: number };

interface DesktopCaptureModule {
	BrowserWindow: {
		getAllWindows(): Array<{
			webContents: {
				getURL(): string;
				getZoomFactor(): number;
				capturePage(
					rect: CaptureRect | undefined,
					options: { stayHidden: true; stayAwake: false },
				): Promise<{ isEmpty(): boolean; toPNG(): { toString(encoding: "base64"): string } }>;
			};
		}>;
	};
}

export async function captureProductPage(
	page: Page,
	driver: DesktopLabDriver,
	path: string,
	clip?: CaptureRect,
): Promise<void> {
	// Playwright screenshots can wait indefinitely for hidden Windows paint
	// after renderer recovery. Capture through the original Electron owner.
	const png = await withDesktopDeadline(
		driver.app.evaluate(
			async ({ BrowserWindow }: DesktopCaptureModule, { clip, url }) => {
				const windows = BrowserWindow.getAllWindows();
				const contents = windows[0]?.webContents;
				if (windows.length !== 1 || !contents || contents.getURL() !== url)
					throw new Error("Native capture refused another document.");
				let rect: CaptureRect | undefined;
				if (clip) {
					const zoom = contents.getZoomFactor();
					const x = Math.floor(clip.x * zoom);
					const y = Math.floor(clip.y * zoom);
					rect = {
						x,
						y,
						width: Math.ceil((clip.x + clip.width) * zoom) - x,
						height: Math.ceil((clip.y + clip.height) * zoom) - y,
					};
				}
				const image = await contents.capturePage(rect, { stayHidden: true, stayAwake: false });
				if (image.isEmpty()) throw new Error("Native capture is empty.");
				return image.toPNG().toString("base64");
			},
			{ clip, url: page.url() },
		),
		"Native product capture",
		10_000,
	);
	if (png.length > 24 * 1024 * 1024) throw new Error("Native product capture exceeds its bound.");
	await writeFile(path, Buffer.from(png, "base64"));
}

export function assertTaskActionLayout(boxes: readonly Box[], wrapped: boolean): void {
	if (boxes.length < 2 || new Set(boxes.map(({ top }) => top)).size > 1 !== wrapped)
		throw new Error("Task action rail did not retain its expected wrapping boundary.");
	for (let first = 0; first < boxes.length; first++) {
		for (let second = first + 1; second < boxes.length; second++) {
			const a = boxes[first];
			const b = boxes[second];
			if (a && b && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top)
				throw new Error("Task card actions overlap.");
		}
	}
}

async function readHostEvents(driver: DesktopLabDriver): Promise<RuntimeHostIntegrationEvent[]> {
	return runtimeHostIntegrationEventLedgerFileSchema.parse(
		JSON.parse(await readFile(join(driver.fixture.manifest.artifactDir, "host-events.json"), "utf8")) as unknown,
	).events;
}

/**
 * A fresh simulated OSC 52 read proves xterm parsed the preceding output without
 * a native work hook that could repair an incorrect lifecycle transition. For
 * historical redraws the query must be inline: another Readline command can
 * alter the frame being tested. Never accept an old read.
 */
export async function fenceDesktopTerminalProcessing(options: {
	readEvents: () => Promise<RuntimeHostIntegrationEvent[]>;
	requestClipboardRead: () => Promise<void>;
	characterCount: number;
	label: string;
}): Promise<number> {
	const before = (await options.readEvents()).at(-1)?.sequence ?? 0;
	await options.requestClipboardRead();
	let receiptSequence = 0;
	await waitFor(async () => {
		const receipt = (await options.readEvents()).find(
			(event) =>
				event.kind === "clipboard_read" &&
				event.outcome === "simulated" &&
				event.sequence > before &&
				event.characterCount === options.characterCount,
		);
		if (!receipt) return false;
		receiptSequence = receipt.sequence;
		return true;
	}, `terminal-processing receipt after ${options.label}`);
	return receiptSequence;
}

async function exerciseDesktopHostCoverage(page: Page, driver: DesktopLabDriver): Promise<void> {
	const before = (await readHostEvents(driver)).at(-1)?.sequence ?? 0;
	const ide = page.getByRole("button", { name: "Open in VS Code", exact: true });
	await waitFor(() => ide.isEnabled(), "project IDE readiness");
	await ide.click();
	await waitFor(
		async () =>
			(await readHostEvents(driver)).some(
				(event) =>
					event.sequence > before &&
					event.kind === "open_project" &&
					event.outcome === "simulated" &&
					event.targetId === "vscode" &&
					event.target.scope === "primary_project" &&
					event.target.relativePath === ".",
			),
		"scoped IDE request",
	);
	const settings = await openDesktopSettings(page);
	await settings.getByRole("button", { name: "Open configuration file for all projects", exact: true }).click();
	await waitFor(
		async () =>
			(await readHostEvents(driver)).some(
				(event) =>
					event.sequence > before &&
					event.kind === "open_path" &&
					event.outcome === "simulated" &&
					event.target.scope === "runtime_state" &&
					event.target.relativePath === "config.json",
			),
		"scoped config-file request",
	);
	// Human-approval assertions require explicit launch authority. Inherited
	// Codex policy can route requests to automatic review instead of the user.
	await settings.getByRole("button", { name: /^Codex\b/ }).click();
	const approvalPolicy = settings.locator("#runtime-settings-codex-approvals-reviewer");
	await waitFor(() => approvalPolicy.isEnabled(), "fake provider approval-policy readiness");
	await approvalPolicy.selectOption("user");
	await settings.getByRole("button", { name: "Save changes", exact: true }).click();
	await settings.waitFor({ state: "hidden" });
	await page.getByRole("button", { name: "Files", exact: true }).click();
	await page.getByRole("button", { name: "README.md", exact: true }).click();
	await page.getByRole("button", { name: "Editor actions", exact: true }).click();
	await page.getByRole("menuitem", { name: "Copy file contents", exact: true }).click();
	await waitFor(
		async () =>
			(await readHostEvents(driver)).some(
				(event) =>
					event.sequence > before &&
					event.kind === "clipboard_write" &&
					event.outcome === "simulated" &&
					event.characterCount > 0,
			),
		"Files clipboard copy",
	);
	await page.getByRole("button", { name: "Board", exact: true }).click();
}

async function createSavedReviewTask(page: Page, promptText: string, selectCodex = false) {
	const board = page.locator("section.kb-board");
	await board.waitFor({ state: "visible" });
	await page.getByRole("button", { name: "Create task", exact: true }).first().click();
	const dialog = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "New task" }) });
	await dialog.getByPlaceholder("Describe the task").fill(promptText);
	if (selectCodex) {
		await dialog.getByRole("button", { name: "Task harness", exact: true }).click();
		await page.getByRole("menuitem", { name: /Codex/ }).click();
	}
	await dialog.getByRole("button", { name: /^Create\b/ }).click();
	await dialog.waitFor({ state: "hidden" });
	const card = board.locator('section[data-column-id="review"] [data-task-id]').filter({ hasText: promptText });
	await card.waitFor({ state: "visible" });
	const taskId = await card.getAttribute("data-task-id");
	if (!taskId) throw new Error("Saved task has no stable identity.");
	return { card, taskId };
}

async function openSavedReviewDetail(
	page: Page,
	driver: DesktopLabDriver,
	task: Awaited<ReturnType<typeof createSavedReviewTask>>,
) {
	await task.card.press("Enter");
	await waitFor(async () => new URL(page.url()).searchParams.get("task") === task.taskId, "saved Review task detail");
	if ((await readDesktopTaskSession(driver.fixture.config.stateHome, task.taskId))?.pid != null)
		throw new Error("Opening a saved Review card unexpectedly launched an agent.");
}

/** Retains unique former web smoke checks on the actual packaged renderer, without browser admission. */
export async function exerciseDesktopProductCoverage(page: Page, driver: DesktopLabDriver): Promise<void> {
	await page.getByRole("button", { name: "Board", exact: true }).click();
	await page.locator("section.kb-board").waitFor({ state: "visible" });
	for (const id of ["in_progress", "review", "trash"])
		await page.locator(`section[data-column-id="${id}"]`).waitFor({ state: "visible" });
	await page.getByRole("button", { name: "Switch branch" }).waitFor({ state: "visible" });
	await page.getByTestId("open-diagnostics-button").click();
	const panel = page.getByTestId("diagnostics-panel");
	await panel.waitFor({ state: "visible" });
	await waitFor(
		() => panel.getByRole("button", { name: "Refresh diagnostics", exact: true }).isEnabled(),
		"packaged diagnostics refresh readiness",
	);
	await panel.getByRole("button", { name: "Health", exact: true }).click();
	await panel.getByText("Connection", { exact: true }).waitFor({ state: "visible" });
	await panel.getByRole("button", { name: "Capture", exact: true }).click();
	await panel.getByText("Always-on flight recorder", { exact: true }).waitFor({ state: "visible" });
	await waitFor(
		() => panel.getByRole("button", { name: "Export diagnostic bundle", exact: true }).isEnabled(),
		"packaged diagnostic export readiness",
	);
	await panel.getByRole("button", { name: "Close diagnostics", exact: true }).click();
	await panel.waitFor({ state: "hidden" });
	await exerciseDesktopHostCoverage(page, driver);

	const promptText = `saved-review-${driver.fixture.manifest.runId}`;
	const task = await createSavedReviewTask(page, promptText);
	const { card, taskId } = task;
	// The card footer only accepts pointer input after hover reveals its actions.
	await card.hover({ position: { x: 4, y: 4 } });
	await card.getByRole("button", { name: "Edit prompt", exact: true }).click();
	const prompt = page.getByPlaceholder("Describe the task");
	await prompt.waitFor({ state: "visible" });
	if ((await prompt.inputValue()) !== promptText) throw new Error("Review task editor lost its prompt.");
	await page.getByRole("button", { name: "Save", exact: true }).waitFor({ state: "visible" });
	await page.getByRole("button", { name: "Save & Start", exact: true }).waitFor({ state: "visible" });
	await prompt.press("Escape");
	await prompt.waitFor({ state: "hidden" });
	await openSavedReviewDetail(page, driver, task);
	await page.getByRole("region", { name: "Task terminal", exact: true }).waitFor();
	const tasks = page.getByRole("button", { name: "Tasks", exact: true, pressed: false });
	if (await tasks.isVisible()) await tasks.click();
	const sideCard = page.locator(`.kb-board-card-shell-compact[data-task-id="${taskId}"]:visible`);
	await sideCard.and(page.locator('[data-selected="true"]')).waitFor({ state: "visible" });
	await driver.inspect("task-action-layout-ready");
	const rail = sideCard.locator("[data-board-card-footer] .kb-board-card-action-reveal");
	const pin = rail.getByRole("button", { name: "Pin task to top", exact: true });
	const checkOpacity = (opacity: string, state: string) =>
		waitFor(
			() =>
				rail.evaluate(
					(element, value) => element.ownerDocument.defaultView?.getComputedStyle(element).opacity === value,
					opacity,
				),
			state,
		);
	try {
		await page.mouse.move(0, 0);
		const focusedCardControl = sideCard.locator(":focus");
		if (await focusedCardControl.count()) await focusedCardControl.blur();
		await checkOpacity("0", "selected card actions hidden at rest");
		for (const width of [200, 90]) {
			await sideCard.evaluate((element, pixels) => {
				element.style.width = `${pixels}px`;
			}, width);
			await checkOpacity("0", "idle card actions hidden");
			const restingHeight = await sideCard.evaluate((element) => element.getBoundingClientRect().height);
			await sideCard.hover({ position: { x: 4, y: 4 } });
			await checkOpacity("1", "card actions visible on hover");
			const hoveredHeight = await sideCard.evaluate((element) => element.getBoundingClientRect().height);
			await page.mouse.move(0, 0);
			await checkOpacity("0", "card actions hide again after hover");
			await pin.focus();
			await checkOpacity("1", "card actions visible on focus");
			const boxes = await rail.getByRole("button").evaluateAll((buttons) =>
				buttons.map((button) => {
					const { left, right, top, bottom } = button.getBoundingClientRect();
					return { left, right, top, bottom };
				}),
			);
			assertTaskActionLayout(boxes, false);
			const clip = await sideCard.boundingBox();
			if (!clip) throw new Error("Task card disappeared before layout capture.");
			if (clip.height !== restingHeight || hoveredHeight !== restingHeight) {
				throw new Error("Revealing task footer actions changed the card height.");
			}
			// The narrow rail scrolls rather than wrapping or hiding its keyboard actions.
			for (const action of await rail.getByRole("button").all()) {
				await action.focus();
				await waitFor(
					() =>
						action.evaluate((element) => {
							const reveal = element.closest(".kb-board-card-action-reveal")?.getBoundingClientRect();
							const icon = element.querySelector("svg")?.getBoundingClientRect();
							return Boolean(reveal && icon && icon.left >= reveal.left && icon.right <= reveal.right);
						}),
					"focused task footer action scrolled into view",
				);
			}
			await pin.focus();
			await captureProductPage(
				page,
				driver,
				join(driver.fixture.manifest.artifactDir, `task-actions-${width}.png`),
				clip,
			);
			await pin.blur();
		}
		await driver.inspect("task-action-layout");
	} finally {
		await sideCard.evaluate((element) => {
			element.style.removeProperty("width");
		});
		if (await prompt.isVisible()) await prompt.press("Escape");
		await page.getByRole("button", { name: "Board", exact: true }).click();
	}
	await writeJsonAtomic(join(driver.fixture.manifest.artifactDir, "product-coverage.json"), {
		boardColumns: true,
		diagnostics: true,
		fakeApprovalPolicy: "ask-me",
		reviewPromptEditor: true,
		savedReviewOpensDetail: true,
		escape: true,
		taskActionFooter: true,
	});
}

/** A narrow hidden run: Restore stays stopped without a chat and reopens an exact saved chat. */
export async function exerciseDesktopReviewTask(page: Page, driver: DesktopLabDriver): Promise<void> {
	const promptText = `saved-review-${driver.fixture.manifest.runId}`;
	const task = await createSavedReviewTask(page, promptText, true);
	const { taskId } = task;
	const projectId = decodeURIComponent(new URL(page.url()).pathname.split("/").filter(Boolean)[0] ?? "");
	if (!projectId) throw new Error("Review task coverage requires an open project.");
	const stateHome = driver.fixture.config.stateHome;
	const readSession = () => readDesktopTaskSession(stateHome, taskId);
	const boardCard = (column: "review" | "trash") =>
		page.locator(`section.kb-board section[data-column-id="${column}"] [data-task-id="${taskId}"]`);
	const review = boardCard("review");
	const trash = boardCard("trash");

	const lifecycleResponse = z.object({ result: z.object({ data: runtimeTaskLifecycleResultSchema }) });
	const runLifecycle = async (kind: "trash" | "restore", action: () => Promise<void>) => {
		// Board moves are optimistic. Wait for the existing renderer request's result, not just the moved card.
		const [response] = await Promise.all([
			page.waitForResponse(
				(response) =>
					response.request().method() === "POST" &&
					new URL(response.url()).pathname === "/api/trpc/runtime.executeTaskLifecycle",
				{ timeout: 60_000 },
			),
			action(),
		]);
		const payload: unknown = await response.json();
		const outcomes: unknown[] = Array.isArray(payload) ? payload : [payload];
		for (const outcome of outcomes) {
			const parsed = lifecycleResponse.safeParse(outcome);
			if (!parsed.success) continue;
			const result = parsed.data.result.data;
			if (result.operation.taskId !== taskId || result.operation.kind !== kind) continue;
			if (result.ok && result.operation.phase === "finished") return result;
			throw new Error(`Review task ${kind} did not complete (${result.operation.outcomeCode}).`);
		}
		throw new Error(`Missing Review task ${kind} result.`);
	};
	const moveToTrash = async () => {
		await review.hover({ position: { x: 4, y: 4 } });
		await review.getByRole("button", { name: "Move task to trash", exact: true }).click();
		await runLifecycle("trash", () =>
			page.getByRole("alertdialog").getByRole("button", { name: "Move to Trash", exact: true }).click(),
		);
		const trashToggle = page.locator('section.kb-board [aria-controls="board-trash-cards"]');
		if ((await trashToggle.getAttribute("aria-expanded")) === "false") await trashToggle.click();
		await trash.waitFor({ state: "visible" });
	};
	const restore = () =>
		runLifecycle("restore", () =>
			trash.getByRole("button", { name: "Restore task from trash", exact: true }).click(),
		);

	await moveToTrash();
	const withoutSavedChat = await restore();
	const stoppedWithoutChat = withoutSavedChat.state.sessions[taskId];
	if (
		stoppedWithoutChat?.startedAt != null ||
		stoppedWithoutChat?.pid != null ||
		stoppedWithoutChat?.resumeSessionId != null
	)
		throw new Error("Restore launched a task that had no saved chat.");
	await openSavedReviewDetail(page, driver, { card: review, taskId });
	const terminal = page.getByRole("region", { name: "Task terminal", exact: true });
	await terminal.locator(".kb-markdown-rendered").getByText(promptText, { exact: true }).waitFor({ state: "visible" });
	const input = agentTerminalInput(page);
	if (await input.isVisible()) throw new Error("Saved Review detail exposed a live task terminal.");
	await driver.inspect("saved-review-detail");

	await terminal.getByRole("button", { name: "Edit prompt", exact: true }).click();
	const prompt = terminal.getByPlaceholder("Describe the task");
	if ((await prompt.inputValue()) !== promptText) throw new Error("Review task editor lost its prompt.");
	// Only the edited prompt requests a completed turn; a stale start would leave the fake idle.
	await prompt.fill(`[agent-lab:review] ${promptText}`);
	await terminal.getByRole("button", { name: "Save & Start", exact: true }).click();

	const helper = driver.fixture.manifest.processes.find(
		(process) => process.pid === driver.fixture.manifest.helperPid,
	);
	if (!helper) throw new Error("Review task has no captured owned helper identity.");
	const readLaunch = async (replacing?: string) => {
		const session = await readSession();
		const launch = session && projectDesktopFakeReadiness(session, taskId);
		if (!session || !launch || launch.sessionInstanceId === replacing) return null;
		if (!replacing && (session.state !== "awaiting_review" || session.reviewReason !== "hook")) return null;
		const receipt = await readFakeInvocationReceipt({ stateHome, sessionInstanceId: launch.sessionInstanceId });
		if (!receipt) return null;
		const owned = assertDesktopFakeInvocationOwnership({
			launch,
			receipt,
			helper,
			processes: await listDesktopProcesses(),
		});
		return { launch, receipt, owned };
	};
	const original = await waitFor(() => readLaunch(), "edited fake prompt completed via provider hook", 60_000);
	await input.waitFor({ state: "visible" });
	await page.getByRole("button", { name: "Board", exact: true }).click();
	const backToBoard = page.getByRole("button", { name: "Back to board", exact: true });
	if (await backToBoard.isVisible()) await backToBoard.click();
	await moveToTrash();
	const trashed = await waitFor(async () => {
		const session = await readSession();
		return session?.pid === null && session.resumeSessionId === original.launch.providerSessionId ? session : null;
	}, "Trash stopped the chat and kept the provider identity");

	await restore();
	// Establish the exact replacement before opening the restored task's viewer. No Resume or Start action.
	const after = await waitFor(
		() => readLaunch(original.launch.sessionInstanceId),
		"Restore reopened the exact saved Review chat",
		60_000,
	);
	if (after.launch.pid === original.launch.pid) throw new Error("Restore did not create a new PTY PID.");
	assertDesktopFakeExactRecovery({
		before: original.launch,
		beforeReceipt: original.receipt,
		after: after.launch,
		afterReceipt: after.receipt,
	});
	if (
		(await listDesktopProcesses()).some(
			(process) =>
				sameDesktopProcess(process, original.owned.pty) || sameDesktopProcess(process, original.owned.worker),
		)
	)
		throw new Error("Restore retained an original fake process.");
	await driver.inspect("review-restored-with-exact-chat");

	await review.press("Enter");
	await waitFor(async () => new URL(page.url()).searchParams.get("task") === taskId, "restored Review task detail");
	await input.waitFor({ state: "visible" });
	await page.getByRole("button", { name: "Resume chat", exact: true }).waitFor({ state: "hidden" });
	await page.getByText(/^(Starting agent|Connecting terminal)…$/u).waitFor({ state: "hidden" });
	const output = driver.sockets.terminalOutputFence(projectId, taskId, /AGENT LAB NEW TURN: restore-follow-up/u);
	let acknowledgedBytes: number;
	try {
		await input.focus();
		await page.keyboard.insertText("/new-turn restore-follow-up");
		await page.keyboard.press("Enter");
		acknowledgedBytes = await waitFor(async () => output.receipt(), "restored chat follow-up output acknowledgement");
	} finally {
		output.dispose();
	}
	const workEvidence = await waitFor(async () => {
		const session = await readSession();
		const work = session?.nativeWorkEvidence;
		return session?.state === "running" &&
			session.pid === after.launch.pid &&
			session.sessionInstanceId === after.launch.sessionInstanceId &&
			session.resumeSessionId === after.launch.providerSessionId &&
			work?.provider === "codex" &&
			work.sessionInstanceId === after.launch.sessionInstanceId &&
			work.providerSessionId === after.launch.providerSessionId &&
			work.hookEventName === "UserPromptSubmit"
			? work
			: null;
	}, "restored chat accepted a follow-up with a current native work hook");
	await writeJsonAtomic(join(driver.fixture.manifest.artifactDir, "review-task-proof.json"), {
		taskId,
		withoutSavedChat: {
			restoreOperationId: withoutSavedChat.operation.operationId,
			pid: null,
			providerSessionId: null,
		},
		trashed: { pid: trashed.pid, providerSessionId: trashed.resumeSessionId },
		before: { launch: original.launch, receipt: original.receipt, processBirth: original.owned.pty.startedAt },
		after: { launch: after.launch, receipt: after.receipt, processBirth: after.owned.pty.startedAt },
		followUp: { acknowledgedBytes, workEvidence },
	});
}

/** Native hooks, not keystrokes or terminal output, must drive all three visible projections. */
export async function exerciseDesktopLifecycleCoverage(
	page: Page,
	driver: DesktopLabDriver,
	taskId: string,
): Promise<void> {
	const projectId = decodeURIComponent(new URL(page.url()).pathname.split("/").filter(Boolean)[0] ?? "");
	if (!projectId) throw new Error("Task lifecycle coverage lacks its project identity.");
	const card = page.locator(`[data-task-id="${taskId}"]:visible`).first();
	const projectRow = page.locator(`button[data-project-id="${projectId}"][aria-current="page"]`);
	const openProjectBoard = async () => {
		await page.getByRole("button", { name: "Board", exact: true }).click();
		const projects = page.getByRole("button", { name: "Projects", exact: true, pressed: false });
		if (await projects.isVisible()) await projects.click();
		await projectRow.waitFor({ state: "visible" });
	};
	await openProjectBoard();
	const count = async (kind: "in_progress" | "needs_input"): Promise<number> => {
		const name = kind === "in_progress" ? /^\d+ in progress$/u : /^\d+ needs? input$/u;
		const [value] = await projectRow.getByRole("img", { name }).allTextContents();
		return Number(value ?? 0);
	};
	const initialInProgress = await count("in_progress");
	const initialNeedsInput = await count("needs_input");
	const readSession = () => readDesktopTaskSession(driver.fixture.config.stateHome, taskId);
	const command = async (value: string): Promise<void> => {
		await card.press("Enter");
		const input = agentTerminalInput(page);
		await input.waitFor({ state: "visible" });
		await input.focus();
		await page.keyboard.type(value);
		await page.keyboard.press("Enter");
	};
	const projection = async (
		status: "running" | "needs_input" | "interrupted" | "response_pending" | "unconfirmed" | "review",
		needsInput: number,
	): Promise<void> => {
		const labels = {
			running: "Running",
			needs_input: "Needs input",
			interrupted: "Interrupted",
			response_pending: "Response sent",
			unconfirmed: "Not confirmed running",
			review: "Ready for review",
		};
		const neutral = status === "interrupted" || status === "response_pending" || status === "unconfirmed";
		const visual = neutral ? "idle" : status;
		try {
			await waitFor(async () => {
				const summary = await readSession();
				if (!summary) return false;
				const indicator = deriveTaskIndicatorState(summary);
				if (
					neutral
						? indicator.kind !== status
						: status === "review"
							? !indicator.reviewReady
							: indicator.publicStatus !== status
				)
					return false;
				const label =
					status === "review" &&
					indicator.kind === "completed" &&
					summary.exitCode != null &&
					summary.exitCode !== 0
						? `${labels.review} · Exited with code ${summary.exitCode}`
						: labels[status];
				const cardStatus = desktopTaskCardStatus(card, visual, label);
				// Seen reviews and neutral states can be accessibility-only, unlike
				// the painted running and input-request badges.
				return neutral || status === "review" ? (await cardStatus.count()) === 1 : await cardStatus.isVisible();
			}, status);
		} catch (error) {
			await captureProductPage(
				page,
				driver,
				join(driver.fixture.manifest.artifactDir, "lifecycle-projection-failure.png"),
			).catch(() => undefined);
			throw error;
		}
		await openProjectBoard();
		await waitFor(
			async () =>
				(await count("in_progress")) === initialInProgress + Number(status === "running") &&
				(await count("needs_input")) === needsInput &&
				(await projectRow.getByRole("img", { name: /^\d+ in Review$/u }).count()) === 0,
			"project indicators",
		);
		const column = status === "running" ? "in_progress" : "review";
		await page
			.locator(`section[data-column-id="${column}"] [data-task-id="${taskId}"]`)
			.waitFor({ state: "visible" });
	};
	const assertRunningStable = async (reason: string): Promise<void> => {
		await openProjectBoard();
		const deadline = Date.now() + 1_000;
		do {
			const current = await readSession();
			if (
				current?.state !== "running" ||
				!(await card.locator('[data-task-status="running"]').isVisible()) ||
				(await count("in_progress")) !== initialInProgress + 1 ||
				(await count("needs_input")) !== initialNeedsInput
			)
				throw new Error(`Packaged ${reason} changed the running session or its visible projections.`);
			await page.waitForTimeout(50);
		} while (Date.now() < deadline);
	};
	const clipboard = (await readHostEvents(driver)).filter((event) => event.kind === "clipboard_write").at(-1);
	if (clipboard?.kind !== "clipboard_write" || clipboard.characterCount <= 0)
		throw new Error("Files copy did not reach the simulated clipboard.");
	const windows = process.platform === "win32";
	const acknowledgeWindowsOutput = async (pattern: RegExp, input: string): Promise<number> => {
		const fence = driver.sockets.terminalOutputFence(projectId, taskId, pattern);
		try {
			await command(input);
			let receipt: number | null = null;
			await waitFor(async () => {
				receipt = fence.receipt();
				return receipt !== null;
			}, `Windows terminal output acknowledgement for ${input}`);
			if (receipt === null) throw new Error("Windows terminal output receipt was lost.");
			return receipt;
		} finally {
			fence.dispose();
		}
	};
	const terminalProcessed = (
		label: string,
		requestClipboardRead: () => Promise<void> = () => command("/clipboard-read"),
	) =>
		fenceDesktopTerminalProcessing({
			readEvents: () => readHostEvents(driver),
			requestClipboardRead,
			characterCount: clipboard.characterCount,
			label,
		});
	const initialReceipt = windows
		? await acknowledgeWindowsOutput(
				/AGENT LAB LOCAL ACTION: initial-lifecycle-fence/u,
				"/local-action initial-lifecycle-fence",
			)
		: await terminalProcessed("initial OSC 52 clipboard read");
	await command("/working provider-confirmed desktop coverage");
	await projection("running", initialNeedsInput);
	await card.press("Enter");
	await agentTerminalInput(page).focus();
	await page.keyboard.press("Escape");
	// Observe neutrality before typing again: Readline must finish interpreting
	// standalone Escape rather than consume the receipt command's slash as Alt+/.
	await assertRunningStable("bare Escape before receipt");
	const bareEscapeReceipt = windows
		? await acknowledgeWindowsOutput(/AGENT LAB LOCAL ACTION: bare-escape-fence/u, "/local-action bare-escape-fence")
		: await terminalProcessed("bare Escape");
	await assertRunningStable("bare Escape");
	await command("/native-interrupt");
	await projection("interrupted", initialNeedsInput);
	await command("/new-turn after native interrupt");
	await projection("running", initialNeedsInput);
	await command("/needs-input cancel before provider completion");
	await projection("needs_input", initialNeedsInput + 1);
	await card.press("Enter");
	await agentTerminalInput(page).focus();
	await page.keyboard.press("Escape");
	await projection("response_pending", initialNeedsInput);
	await command("/needs-input-auto provider policy approved");
	await projection("needs_input", initialNeedsInput + 1);
	await projection("running", initialNeedsInput);
	await command("/approval-overlay");
	await projection("needs_input", initialNeedsInput + 1);
	await card.press("Enter");
	await agentTerminalInput(page).focus();
	await page.keyboard.type("y");
	await projection("response_pending", initialNeedsInput);
	await projection("running", initialNeedsInput);
	await command("/turn-interrupted");
	await projection("interrupted", initialNeedsInput);
	await command("/new-turn historical redraw fence");
	await projection("running", initialNeedsInput);
	const historicalRedrawReceipt = windows
		? await acknowledgeWindowsOutput(
				/AGENT LAB CURRENT TURN WORKING[\s\S]{0,4096}Ask Codex to do anything/u,
				"/redraw-interruption-history",
			)
		: await terminalProcessed("historical interruption redraw", () => command("/redraw-interruption-history"));
	await captureProductPage(
		page,
		driver,
		join(driver.fixture.manifest.artifactDir, "historical-redraw-after-receipt.png"),
	);
	await assertRunningStable("historical interruption redraw");
	await command("/turn-interrupted");
	await projection("interrupted", initialNeedsInput);
	await command("/review Packaged desktop lifecycle verified");
	await projection("review", initialNeedsInput);
	await card.press("Enter");
	await writeJsonAtomic(join(driver.fixture.manifest.artifactDir, "lifecycle-coverage.json"), {
		taskId,
		nativeInterrupt: true,
		bareEscapeNeutral: true,
		responsePending: true,
		automaticPermission: true,
		overlayPermission: true,
		historicalRedrawFence: windows ? "terminal-output-ack" : "inline-osc52-receipt",
		terminalProcessingReceipts: {
			initial: initialReceipt,
			bareEscape: bareEscapeReceipt,
			historicalRedraw: historicalRedrawReceipt,
		},
		subsequentCurrentInterruption: true,
	});
}
