import assert from "node:assert/strict";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page, WebSocket } from "playwright-core";
import { runtimePersistedBoardDataSchema } from "../../src/core/api/board";
import { runtimeTaskLifecycleOperationSchema } from "../../src/core/api/task-lifecycle";
import { isFileSystemPathWithin } from "../../src/core/path-comparison";
import { createEmptyBoard, ensureProjectEntry } from "../../src/state/project-state-index";
import { LIFECYCLE_OPERATIONS_FILENAME } from "../../src/state/project-state-utils";
import { DesktopLabDriver, withDesktopDeadline } from "./desktop-driver";
import { selectDesktopFakeHarness } from "./desktop-fake-harness";
import { type DesktopLabFixture, prepareDesktopLabFixture } from "./desktop-fixture";
import {
	captureDesktopCssScreenshot,
	mainWindowViewports,
	readDesktopCssViewport,
	withDesktopCssViewport,
} from "./desktop-main-window-viewports";
import { captureProductPage } from "./desktop-product-coverage";
import { openDesktopPrimaryProject } from "./desktop-renderer-recovery";
import { readDesktopTaskSession } from "./desktop-session-evidence";
import { desktopSettingsButton, withDesktopOnboardingDismissal } from "./desktop-settings";
import { assertRendererIsolation } from "./desktop-smoke";
import { agentTerminalInput } from "./desktop-terminal-locators";
import { writeJsonAtomic } from "./paths";

const TASK_ID = "lab-all-tasks-approval";
const TASK_TITLE = "Cross-project approval check";
const STARTING_TASK_PROMPT = "[agent-lab:needs-input] Activity accepted start check";

function setupUntilReleased(releasePath: string): string {
	if (process.platform === "win32") {
		const quotedPath = `'${releasePath.replaceAll("'", "''")}'`;
		return `for ($i = 0; $i -lt 180; $i++) { if (Test-Path -LiteralPath ${quotedPath}) { exit 0 }; Start-Sleep -Milliseconds 250 }; exit 1`;
	}
	const quotedPath = `'${releasePath.replaceAll("'", `'"'"'`)}'`;
	return `i=0; while [ "$i" -lt 45 ]; do if [ -f ${quotedPath} ]; then exit 0; fi; sleep 1; i=$((i+1)); done; exit 1`;
}

export function createDesktopAllTasksBoard(createdAt: number) {
	const board = createEmptyBoard();
	const review = board.columns.find(({ id }) => id === "review");
	assert(review, "The Activity fixture requires a Review column so the task can be started.");
	review.cards.push({
		id: TASK_ID,
		title: TASK_TITLE,
		prompt: "[agent-lab:needs-input] Check the cross-project work queue.",
		baseRef: "main",
		agentId: "codex",
		useWorktree: false,
		pinned: true,
		createdAt,
		updatedAt: createdAt,
	});
	return runtimePersistedBoardDataSchema.parse(board);
}

async function seedProjects({ config, environment }: DesktopLabFixture) {
	assert.equal(environment.QUARTERDECK_STATE_HOME, config.stateHome);
	assert(isFileSystemPathWithin(config.tempRoot, config.stateHome));
	assert(isFileSystemPathWithin(config.tempRoot, config.projectPath));
	const secondaryPath = await realpath(join(config.tempRoot, "project-secondary"));
	assert(isFileSystemPathWithin(config.tempRoot, secondaryPath));
	const primary = ensureProjectEntry(
		{ version: 1, entries: {}, repoPathToId: {}, projectOrder: [] },
		config.projectPath,
	);
	const secondary = ensureProjectEntry(primary.index, secondaryPath);
	const projectsDir = join(config.stateHome, "projects");
	const taskDir = join(projectsDir, secondary.entry.projectId);
	const board = createDesktopAllTasksBoard(Date.now());
	const configPath = join(config.stateHome, "config.json");
	const fixtureConfig: unknown = JSON.parse(await readFile(configPath, "utf8"));
	assert(fixtureConfig && typeof fixtureConfig === "object" && !Array.isArray(fixtureConfig));
	const setupProjectDir = join(projectsDir, primary.entry.projectId);
	const setupReleasePath = join(config.tempRoot, "allow-activity-task-start");
	await Promise.all([mkdir(taskDir, { recursive: true }), mkdir(setupProjectDir, { recursive: true })]);
	await Promise.all([
		writeJsonAtomic(join(setupProjectDir, "config.json"), {
			defaultUseWorktree: true,
			worktreeSetupScript: setupUntilReleased(setupReleasePath),
		}),
		// The fake sends a hook, not Codex's rendered approval prompt. Explicit
		// user review makes that hook an actionable wait for this synthetic launch.
		writeJsonAtomic(configPath, { ...fixtureConfig, codexApprovalsReviewer: "user" }),
		writeJsonAtomic(join(projectsDir, "index.json"), secondary.index),
		writeJsonAtomic(join(taskDir, "board.json"), board),
	]);
	return { primaryId: primary.entry.projectId, secondaryId: secondary.entry.projectId, setupReleasePath };
}

function selectedProjectId(url: URL): string {
	return decodeURIComponent(url.pathname.split("/").filter(Boolean)[0] ?? "");
}

async function selectProject(page: Page, projectId: string): Promise<void> {
	await withDesktopOnboardingDismissal(page, async () => {
		const rail = page.getByRole("navigation", { name: "Views", exact: true });
		const openProjects = rail.getByRole("button", { name: "Projects", exact: true, pressed: false });
		if (await openProjects.isVisible()) await openProjects.click();
		await page.locator(`button[data-project-id="${projectId}"]`).click();
		await page.waitForURL((url) => selectedProjectId(url) === projectId);
		await rail.getByRole("button", { name: "Board", exact: true, pressed: true }).waitFor();
	});
}

// Measure in the renderer so Playwright's click preparation and locator polling
// don't dominate short switches. Focus without a loading overlay is a UI
// milestone, not proof of PTY delivery or a hardware key-to-paint measurement.
async function timeActivityOpen(page: Page, card: Locator, projectId: string, taskId: string) {
	const watch = await card.evaluateHandle(
		(node, target) => {
			const doc = node.ownerDocument;
			const view = doc.defaultView;
			if (!view) throw new Error("Missing Activity window");
			const timing = { clickedAt: 0, selectedMs: -1, focusedMs: -1 };
			let started = 0;
			// Method syntax avoids TSX injecting Node-only function-name helpers
			// into the callback Playwright serializes into the isolated renderer.
			const observer = {
				start() {
					timing.clickedAt = Date.now();
					started = view.performance.now();
					mutations.observe(doc.body, { subtree: true, childList: true });
					doc.addEventListener("focusin", observer.sample);
				},
				sample() {
					if (timing.focusedMs >= 0) return;
					const elapsed = Math.round(view.performance.now() - started);
					const url = new URL(view.location.href);
					if (
						decodeURIComponent(url.pathname.split("/").filter(Boolean)[0] ?? "") === target.projectId &&
						url.searchParams.get("task") === target.taskId
					) {
						if (timing.selectedMs < 0) timing.selectedMs = elapsed;
						const container = doc.activeElement?.closest(".kb-terminal-container");
						if (
							container?.closest('[aria-label="Agent terminal"]') &&
							!container.querySelector('[role="status"]')
						) {
							timing.focusedMs = elapsed;
						}
					}
				},
			};
			const mutations = new view.MutationObserver(observer.sample);
			node.addEventListener("click", observer.start, { capture: true, once: true });
			return {
				timing,
				stop() {
					node.removeEventListener("click", observer.start, true);
					doc.removeEventListener("focusin", observer.sample);
					mutations.disconnect();
				},
			};
		},
		{ projectId, taskId },
	);
	// Observe the target's restore packet independently of hidden-window paint
	// throttling. Keep timestamps only, never the frame or its terminal data.
	let restoreAt: number | undefined;
	const controls = new Set<WebSocket>();
	const onFrame = ({ payload }: { payload: string | Buffer }) => {
		if (typeof payload === "string" && JSON.parse(payload).type === "restore") restoreAt ??= Date.now();
	};
	const onSocket = (socket: WebSocket) => {
		const url = new URL(socket.url());
		if (
			url.pathname !== "/api/terminal/control" ||
			url.searchParams.get("projectId") !== projectId ||
			url.searchParams.get("taskId") !== taskId
		)
			return;
		controls.add(socket);
		socket.on("framereceived", onFrame);
	};
	page.on("websocket", onSocket);
	try {
		await card.click({ position: { x: 8, y: 8 } });
		await page.waitForURL((url) => selectedProjectId(url) === projectId && url.searchParams.get("task") === taskId);
		await page.waitForFunction((sample) => sample.timing.focusedMs >= 0, watch, { timeout: 10_000, polling: 50 });
		const { clickedAt, selectedMs, focusedMs } = await watch.evaluate((sample) => sample.timing);
		assert(
			restoreAt !== undefined && restoreAt >= clickedAt,
			"Missing destination terminal restore after Activity click",
		);
		return { selectedMs, restoreReceivedMs: restoreAt - clickedAt, focusedMs };
	} finally {
		page.off("websocket", onSocket);
		for (const socket of controls) socket.off("framereceived", onFrame);
		await watch.evaluate((sample) => sample.stop()).catch(() => undefined);
		await watch.dispose();
	}
}

// A computed family list or document.fonts.load() cannot identify which face painted the glyphs.
async function assertWindowsGlyphs(page: Page, samples: Record<string, "Semibold" | "Semilight" | "Regular">) {
	if (process.platform !== "win32") return;
	await page.evaluate("document.fonts.ready.then(() => true)");
	const cdp = await page.context().newCDPSession(page);
	try {
		await cdp.send("DOM.enable");
		await cdp.send("CSS.enable");
		const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
		for (const [selector, face] of Object.entries(samples)) {
			const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector });
			assert(nodeId, `Missing type sample: ${selector}`);
			// Textarea values are painted by Chromium's internal editor, not its host.
			let sample = nodeId;
			if (selector.endsWith("textarea")) {
				const { node } = await cdp.send("DOM.describeNode", { nodeId, depth: 2, pierce: true });
				const editor = node.shadowRoots
					?.flatMap((root) => root.children ?? [])
					.find((child) => child.nodeName === "DIV" && !child.attributes?.includes("placeholder"));
				assert(editor, "Missing native textarea editor");
				sample = editor.nodeId;
			}
			const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId: sample });
			assert.equal(
				fonts[0]?.postScriptName,
				face === "Regular" ? "SegoeUI" : `SegoeUI-${face}`,
				`Unexpected rendered face for ${selector}`,
			);
		}
	} finally {
		await cdp.detach();
	}
}

async function exerciseAllTasks(page: Page, driver: DesktopLabDriver, primaryId: string, secondaryId: string) {
	const rail = page.getByRole("navigation", { name: "Views", exact: true });
	const panel = page.getByRole("region", { name: "Activity", exact: true });
	const taskBoard = page.getByRole("region", { name: "Task board", exact: true });
	const activityBoard = page.getByRole("region", { name: "Activity board", exact: true });
	const allTasks = rail.getByRole("button", { name: "Activity", exact: true });
	const terminal = page.getByRole("region", { name: "Task terminal", exact: true });
	const input = agentTerminalInput(page);
	const rowKey = JSON.stringify([secondaryId, TASK_ID]);
	const rowSelector = `[data-all-tasks-key=${JSON.stringify(rowKey)}]`;
	const row = panel.locator(rowSelector);
	const card = row.getByRole("button", { name: new RegExp(TASK_TITLE) });
	// Click the title area; focus and hover reveal separate actions over the footer.
	const openCard = () => card.click({ position: { x: 8, y: 8 } });
	const badge = (color: "orange" | "blue") => allTasks.locator(`.bg-status-${color}`);

	await selectProject(page, secondaryId);
	await taskBoard.locator(`[data-task-id="${TASK_ID}"]`).press("Enter");
	await terminal.getByRole("button", { name: "Start task", exact: true }).click();
	await badge("orange").waitFor();

	await selectProject(page, primaryId);
	await taskBoard.waitFor();
	await taskBoard.locator(`[data-task-id="${TASK_ID}"]`).waitFor({ state: "detached" });
	await badge("orange").waitFor();
	assert.equal(selectedProjectId(new URL(page.url())), primaryId);
	await allTasks.click();
	await rail.getByRole("button", { name: "Board", exact: true, pressed: true }).waitFor();
	await taskBoard.waitFor({ state: "hidden" });
	await row.locator('[data-attention="needs_input"]').waitFor();
	const boardRow = activityBoard.locator(rowSelector);
	await boardRow.locator('[data-attention="needs_input"]').waitFor();
	const boardCard = boardRow.getByRole("link", { name: new RegExp(TASK_TITLE) });
	await boardCard.waitFor();
	const boardProject = boardCard.locator("[data-board-card-footer] .kb-project-identity");
	await boardProject.waitFor();
	assert.equal(await boardCard.locator(".kb-project-identity").count(), 1);
	assert.match(
		await boardCard.locator("[data-board-response-preview]").innerText(),
		/Check the cross-project work queue/,
	);
	assert.equal(await row.locator("[data-board-response-preview]").count(), 0);
	assert.equal(selectedProjectId(new URL(page.url())), primaryId);

	const title = card.locator(".kb-task-card-title");
	await title.waitFor();
	const capLocator = row.locator(".kb-task-card-status-stack:visible");
	await capLocator.waitFor();
	const cap = await capLocator.boundingBox();
	const pin = await capLocator.locator('[data-task-card-indicator="pin"] svg').boundingBox();
	const status = await capLocator.locator('[data-task-card-indicator="status"] svg').boundingBox();
	assert(cap && pin && status, "Expected a visible cap, pin, and status glyph.");
	assert.deepEqual([cap.width, cap.height], [34.5, 20.5]);
	for (const glyph of [pin, status]) {
		assert.deepEqual([glyph.width, glyph.height], [10.5, 10.5]);
		assert.equal(glyph.y - cap.y, 5);
	}
	assert.deepEqual(
		[pin.x - cap.x, status.x - (pin.x + pin.width), cap.x + cap.width - (status.x + status.width)],
		[5, 3.5, 5],
	);
	const titleFont = await title.evaluate((node) => {
		const style = node.ownerDocument.defaultView?.getComputedStyle(node);
		return [style?.fontFamily, style?.fontSize, style?.fontWeight];
	});
	assert.deepEqual(titleFont.slice(1), ["15px", "350"]);
	await assertWindowsGlyphs(page, {
		"[data-sidebar-card-style] .kb-task-card-title": "Semilight",
		'[aria-label="Activity board"] .kb-task-card-title': "Semilight",
		'[aria-label="Activity board"] .kb-card-shared': "Regular",
	});
	assert.equal((await row.locator("[data-sidebar-card-style]").boundingBox())?.height, 78);
	// The initial window can be narrow enough to hide the branch. Check visible fit at the ideal width below.
	const metadata = row.locator("[data-card-details] :is(.kb-card-meta, .kb-card-shared)");
	const metadataFonts = await metadata.evaluateAll((nodes) =>
		nodes.map((node) => {
			const style = node.ownerDocument.defaultView?.getComputedStyle(node);
			return [style?.fontFamily, style?.fontSize, style?.fontWeight, style?.color];
		}),
	);
	assert.equal(metadataFonts.length, 3);
	for (const font of metadataFonts) assert.deepEqual(font, [titleFont[0], "12px", "400", metadataFonts[0]?.[3]]);
	const restingTitle = await title.boundingBox();
	assert(restingTitle, "Activity card title must be visible before hover.");
	await title.hover();
	assert.deepEqual(await title.boundingBox(), restingTitle, "The Activity card title moved or resized on hover.");

	const artifactDir = driver.fixture.manifest.artifactDir;
	if (process.platform === "win32") {
		// Playwright screenshots wait for a paint from hidden Windows renderers. Capture the owned window instead.
		const original = await page.evaluate<{ width: number; height: number }>(
			"({ width: outerWidth, height: outerHeight })",
		);
		try {
			for (const [preset, target] of Object.entries(mainWindowViewports)) {
				await driver.resizeOwnedWindow(target.width, target.height);
				await page.waitForFunction(
					({ width, height }) =>
						Math.abs(Number(Reflect.get(globalThis, "innerWidth")) - width) <= 32 &&
						Math.abs(Number(Reflect.get(globalThis, "innerHeight")) - height) <= 32,
					target,
					{ timeout: 5_000 },
				);
				const { width, height } = await readDesktopCssViewport(page);
				assert.equal((await rail.boundingBox())?.width, 52);
				assert.deepEqual(
					await rail
						.locator('button > span[aria-hidden="true"]')
						.evaluateAll((labels) =>
							labels
								.filter((label) => label.textContent && label.scrollWidth > 47)
								.map((label) => label.textContent),
						),
					[],
				);
				await page.mouse.move(width - 48, height - 48);
				await captureProductPage(page, driver, join(artifactDir, `activity-board-${width}.png`));
				if (preset === "ideal") {
					await row.locator(".kb-card-branch:visible").waitFor();
					await title.hover();
					const tray = await row.locator(".kb-compact-task-tray").elementHandle();
					await page.waitForFunction(
						(node) => node.ownerDocument.defaultView?.getComputedStyle(node).opacity === "1",
						tray,
						{ timeout: 5_000 },
					);
					await captureProductPage(page, driver, join(artifactDir, `activity-board-${width}-hover.png`));
				}
			}
		} finally {
			await driver.resizeOwnedWindow(original.width, original.height);
		}
	} else {
		await withDesktopCssViewport(page, async (setViewport) => {
			for (const viewport of Object.values(mainWindowViewports)) {
				await setViewport(viewport);
				await page.mouse.move(viewport.width - 48, viewport.height - 48);
				await captureDesktopCssScreenshot(
					page,
					join(artifactDir, `activity-board-${viewport.width}.png`),
					viewport,
				);
				if (viewport === mainWindowViewports.ideal) {
					await title.hover();
					await captureDesktopCssScreenshot(page, join(artifactDir, "activity-board-1920-hover.png"), viewport);
				}
			}
		});
	}

	const originalPanel = await panel.elementHandle();
	const boardMounts = await page.evaluateHandle(() => {
		const selector = '.kb-board, [aria-label="Activity board"]';
		let count = 0;
		type AddedNode = { matches?: (selector: string) => boolean; querySelector?: (selector: string) => unknown };
		const renderer = globalThis as unknown as {
			document: { body: object };
			MutationObserver: new (
				callback: (records: { addedNodes: Iterable<AddedNode> }[]) => void,
			) => {
				observe: (target: object, options: { childList: boolean; subtree: boolean }) => void;
				disconnect: () => void;
			};
		};
		const observer = new renderer.MutationObserver((records) => {
			for (const record of records) {
				for (const node of record.addedNodes) {
					if (node.matches?.(selector) || node.querySelector?.(selector)) count++;
				}
			}
		});
		observer.observe(renderer.document.body, { childList: true, subtree: true });
		return {
			stop() {
				observer.disconnect();
				return count;
			},
		};
	});
	let firstOpenElapsedMs: number;
	try {
		const started = performance.now();
		await boardCard.click({ position: { x: 8, y: 8 } });
		await page.waitForURL(
			(url) => selectedProjectId(url) === secondaryId && url.searchParams.get("task") === TASK_ID,
		);
		await terminal.waitFor();
		firstOpenElapsedMs = Math.round(performance.now() - started);
		assert.equal(await boardMounts.evaluate((watch) => watch.stop()), 0, "A Board mounted before the chat opened.");
	} finally {
		await boardMounts.evaluate((watch) => watch.stop()).catch(() => undefined);
		await boardMounts.dispose();
	}
	await rail.getByRole("button", { name: "Terminal", exact: true, pressed: true }).waitFor();
	await rail.getByRole("button", { name: "Activity", exact: true, pressed: true }).waitFor();
	await input.waitFor();
	assert(await originalPanel.evaluate((node) => node.isConnected), "Activity remounted during the project switch.");
	await page.waitForFunction((node) => node === node.ownerDocument.activeElement, await input.elementHandle(), {
		timeout: 5000,
	});
	await originalPanel.dispose();
	await writeJsonAtomic(join(driver.fixture.manifest.artifactDir, "activity-direct-open-proof.json"), {
		primaryId,
		secondaryId,
		taskId: TASK_ID,
		openedWithoutBoardMount: true,
		panelRetainedAndAgentFocused: true,
		firstOpenElapsedMs,
	});

	// The synthetic answer completes the tool and returns the task to Running.
	await page.keyboard.press("y");
	await badge("orange").waitFor({ state: "hidden" });
	// A review arriving in the currently viewed chat is marked seen immediately.
	// Schedule the fake Stop so it arrives after we have switched back to the other project.
	await input.focus();
	await page.keyboard.type("/delay-review 8000 Synthetic cross-project approval completed");
	await page.keyboard.press("Enter");
	await selectProject(page, primaryId);
	await badge("blue").waitFor();
	if (!(await panel.isVisible())) await allTasks.click();
	await row.locator('[data-task-status="review"]').waitFor();
	const unread = row.locator('[data-task-status="review"] .lucide-eye');
	await unread.waitFor();
	await openCard();
	await page.waitForURL((url) => selectedProjectId(url) === secondaryId && url.searchParams.get("task") === TASK_ID);
	await rail.getByRole("button", { name: "Terminal", exact: true, pressed: true }).waitFor();
	await unread.waitFor({ state: "hidden" });
	await badge("blue").waitFor({ state: "hidden" });
	assert.equal(await allTasks.getAttribute("aria-describedby"), null, "No review should remain unread.");
	await rail.getByRole("button", { name: "Board", exact: true }).click();
	await rail.getByRole("button", { name: "Projects", exact: true, pressed: true }).waitFor();
	await taskBoard.waitFor();
	await activityBoard.waitFor({ state: "hidden" });
	await allTasks.click();
	await openCard();
	await input.waitFor();
	await page.waitForFunction((node) => node === node.ownerDocument.activeElement, await input.elementHandle(), {
		timeout: 5000,
	});
	await row.hover();
	await row.getByRole("button", { name: "Show in Tasks", exact: true }).click();
	await rail.getByRole("button", { name: "Tasks", exact: true, pressed: true }).waitFor();
	await page.waitForFunction((node) => node === node.ownerDocument.activeElement, await input.elementHandle(), {
		timeout: 5000,
	});
	// Re-selecting the active workspace from a terminal should not require switching away first.
	await selectProject(page, secondaryId);
	await page.waitForURL((url) => selectedProjectId(url) === secondaryId && !url.searchParams.has("task"));
	await page.locator(`section.kb-board [data-task-id="${TASK_ID}"]`).waitFor();
	await rail.getByRole("button", { name: "Projects", exact: true, pressed: true }).waitFor();
	// The sidebar picker should behave like the row, including from the same task.
	await allTasks.click();
	await openCard();
	await rail.getByRole("button", { name: "Terminal", exact: true, pressed: true }).waitFor();
	const switcher = page.getByRole("button", { name: /^Switch project:/ });
	const projectName = await switcher.innerText();
	await switcher.click();
	await page.getByRole("dialog").getByRole("button", { name: projectName, exact: true }).click();
	await rail.getByRole("button", { name: "Projects", exact: true, pressed: true }).waitFor();
	await page.locator(`section.kb-board [data-task-id="${TASK_ID}"]`).waitFor();
	await writeJsonAtomic(join(driver.fixture.manifest.artifactDir, "all-tasks-proof.json"), {
		primaryId,
		secondaryId,
		taskId: TASK_ID,
		crossProjectAttention: true,
		panelRetainedAndAgentFocused: true,
		openedWithoutBoardMount: true,
		// Includes the Playwright click and waits; this is evidence, not a perf gate.
		firstOpenElapsedMs,
		showInTasks: true,
		reviewBadgeCleared: true,
	});
}

async function exerciseAcceptedStart(
	page: Page,
	driver: DesktopLabDriver,
	primaryId: string,
	secondaryId: string,
	setupReleasePath: string,
	background: boolean,
): Promise<string> {
	if (!background && process.platform === "win32") {
		const { width, height } = mainWindowViewports.ideal;
		await driver.resizeOwnedWindow(width, height);
		await page.waitForFunction(
			({ width, height }) =>
				Reflect.get(globalThis, "innerWidth") === width && Reflect.get(globalThis, "innerHeight") === height,
			mainWindowViewports.ideal,
			{ timeout: 5_000 },
		);
	}
	const sourceProjectId = background ? secondaryId : primaryId;
	await selectProject(page, sourceProjectId);
	const rail = page.getByRole("navigation", { name: "Views", exact: true });
	const activity = rail.getByRole("button", { name: "Activity", exact: true });
	await activity.click();
	const panel = page.getByRole("region", { name: "Activity", exact: true });
	await panel.getByRole("button", { name: "Create task", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "New task", exact: true });
	if (background) {
		await dialog.getByRole("button", { name: /^Project:/ }).click();
		await dialog.getByRole("button", { name: "project", exact: true }).click();
	}
	const prompt = dialog.getByRole("textbox", { name: "Instructions", exact: true });
	await prompt.fill(`${STARTING_TASK_PROMPT}${background ? " in the other project" : ""}`);
	await selectDesktopFakeHarness(dialog, "codex");
	if (!background) {
		await prompt.blur();
		assert.equal(await dialog.locator(".kb-dialog-title svg").count(), 1);
		assert.equal(
			await dialog
				.locator(".kb-dialog-title")
				.evaluate((node) => node.ownerDocument.defaultView?.getComputedStyle(node).fontSize),
			"15px",
		);
		const instructions = dialog.locator(".kb-prompt-composer > .kb-floating-label");
		assert.equal(await instructions.textContent(), "Instructions");
		await page.waitForFunction(
			(node) => {
				const editor = node.parentElement?.querySelector("textarea");
				if (!editor) return false;
				const caption = node.getBoundingClientRect();
				const box = editor.getBoundingClientRect();
				// The first visible line cannot scroll into the caption straddling the top edge.
				return (
					Math.abs(caption.top + caption.height / 2 - box.top) < 1 &&
					caption.bottom + 1.5 <= box.top + editor.clientTop
				);
			},
			await instructions.elementHandle(),
		);
		const button = dialog.getByRole("button", { name: "Start task", exact: true });
		assert.deepEqual(
			await button.evaluate((node) => {
				const style = node.ownerDocument.defaultView?.getComputedStyle(node);
				return [style?.height, style?.fontSize, style?.fontWeight];
			}),
			["32px", "13px", "500"],
		);
		await assertWindowsGlyphs(page, {
			".kb-dialog-title": "Regular",
			".kb-prompt-composer textarea": "Regular",
			'.kb-task-options [aria-label="Starting model"] .truncate': "Semibold",
			".kb-task-options .kb-floating-picker > .kb-floating-label": "Regular",
			".kb-dialog-footer button[data-action-variant=primary]": "Semibold",
		});
		const pickers = await dialog.locator(".kb-floating-picker:visible").evaluateAll((fields) =>
			fields.map((field) => {
				const label = field.querySelector(".kb-floating-label");
				const trigger = field.querySelector("button[aria-haspopup],select");
				const control = trigger?.getBoundingClientRect();
				const text = label?.getBoundingClientRect();
				const view = field.ownerDocument.defaultView;
				const frame = trigger && view?.getComputedStyle(trigger);
				const caption = label && view?.getComputedStyle(label);
				const value = trigger?.querySelector(".truncate")?.getBoundingClientRect();
				return {
					name: label?.textContent,
					edgeLabel:
						!!text &&
						!!control &&
						!!value &&
						Math.abs(text.top + text.height / 2 - control.top) < 1 &&
						text.top >= field.getBoundingClientRect().top - 0.5 &&
						text.bottom + 1.5 <= value.top &&
						value.bottom <= control.bottom - 5,
					// Measure layout, not the dialog's opening scale transform.
					height: frame?.height,
					fits: !!label && label.scrollWidth <= label.clientWidth,
					clearNotch:
						!!frame &&
						frame.outlineStyle === "solid" &&
						!!caption &&
						caption.backgroundImage === "none" &&
						caption.backgroundColor !== "rgba(0, 0, 0, 0)" &&
						caption.backgroundColor === frame.backgroundColor,
				};
			}),
		);
		for (const name of ["Project", "Harness", "Starting model", "Reasoning level", "Base ref"]) {
			assert.deepEqual(
				pickers.find((picker) => picker.name === name),
				{ name, edgeLabel: true, height: "40px", fits: true, clearNotch: true },
			);
		}
		const footer = dialog.locator(".kb-dialog-footer");
		const assertSingleRow = async () => {
			const centers = await footer.locator("button:visible").evaluateAll((controls) =>
				controls.map((control) => {
					const rect = control.getBoundingClientRect();
					return rect.top + rect.height / 2;
				}),
			);
			assert.equal(centers.length, 5, "Expected three switches and two launch actions");
			assert(Math.max(...centers) - Math.min(...centers) <= 1, "New task footer wrapped at desktop width");
		};
		await assertSingleRow();
		const info = dialog.getByRole("button", { name: "Starting model availability" });
		await info.waitFor({ timeout: 5000 });
		await captureProductPage(page, driver, join(driver.fixture.manifest.artifactDir, "activity-create-task.png"));
		await info.hover();
		const explanation = page.getByRole("dialog", { name: "Model availability" });
		await explanation.waitFor();
		assert.match(await explanation.innerText(), /Model choices are unavailable/);
		await page.keyboard.press("Escape");
		await explanation.waitFor({ state: "hidden" });
		assert(await dialog.isVisible(), "Dismissing model details closed the draft");
		const branchSwitch = footer.getByRole("switch", { name: "Create feature branch" });
		await branchSwitch.click();
		const branch = dialog.getByRole("textbox", { name: "Feature branch name" });
		await branch.waitFor();
		await assertSingleRow();
		const branchRect = await branch.boundingBox();
		const baseRect = await dialog
			.locator(".kb-floating-picker")
			.filter({ hasText: "Base ref" })
			.locator("button[aria-haspopup]")
			.boundingBox();
		assert(
			branchRect &&
				baseRect &&
				branchRect.x > baseRect.x + baseRect.width &&
				Math.abs(branchRect.y - baseRect.y) <= 2,
			"Branch name should sit beside Base ref",
		);
		await branchSwitch.click();
		await branch.waitFor({ state: "hidden" });
	}
	const startingRow = panel.locator('[data-all-tasks-key][data-task-status="starting"]').filter({
		has: page.getByText("Starting…", { exact: true }),
	});
	let taskId: string;
	let rowKey: string;
	let taskCreatedAt: number;
	try {
		await dialog.getByRole("button", { name: "Start task", exact: true }).click();
		await dialog.waitFor({ state: "hidden" });
		await startingRow.waitFor();
		const key = await startingRow.getAttribute("data-all-tasks-key");
		assert(key);
		rowKey = key;
		const identity: unknown = JSON.parse(rowKey);
		assert(Array.isArray(identity) && identity[0] === primaryId && typeof identity[1] === "string");
		taskId = identity[1];
		const projectStateDir = join(driver.fixture.config.stateHome, "projects", primaryId);
		const journal: unknown = JSON.parse(await readFile(join(projectStateDir, LIFECYCLE_OPERATIONS_FILENAME), "utf8"));
		assert(journal && typeof journal === "object" && "operations" in journal);
		const operations = runtimeTaskLifecycleOperationSchema.array().parse(journal.operations);
		const operation = operations.find(
			(candidate) => candidate.projectId === primaryId && candidate.taskId === taskId,
		);
		assert(operation?.kind === "create_and_start" && operation.status === "pending");
		taskCreatedAt = operation.taskCreatedAt;
		const board = runtimePersistedBoardDataSchema.parse(
			JSON.parse(await readFile(join(projectStateDir, "board.json"), "utf8")),
		);
		assert(
			board.columns.some(
				(column) =>
					column.id !== "trash" &&
					column.cards.some((card) => card.id === taskId && card.createdAt === taskCreatedAt),
			),
			"The pending row appeared before the board accepted the exact card.",
		);
		if (!background) {
			assert.equal(
				await activity.getAttribute("aria-describedby"),
				null,
				"A pending start added an attention badge.",
			);
		}
		assert.equal((await readDesktopTaskSession(driver.fixture.config.stateHome, taskId))?.pid ?? null, null);
		assert.equal(selectedProjectId(new URL(page.url())), sourceProjectId, "Start task changed the active project.");
		if (!background) {
			await selectProject(page, secondaryId);
			await activity.click();
			await startingRow.waitFor();
		}
	} finally {
		await writeFile(setupReleasePath, "release\n");
	}
	const row = panel.locator(`[data-all-tasks-key=${JSON.stringify(rowKey)}]`);
	await row.locator('[data-attention="needs_input"]').waitFor();
	assert.equal(await row.count(), 1, "The session and pending start were not deduplicated.");
	assert.equal(await row.getByText("Starting…", { exact: true }).count(), 0);
	assert.equal(selectedProjectId(new URL(page.url())), secondaryId);
	const proofName = background ? "activity-background-start-proof.json" : "activity-start-proof.json";
	await writeJsonAtomic(join(driver.fixture.manifest.artifactDir, proofName), {
		projectId: primaryId,
		taskId,
		startedWithoutSwitchingProjects: true,
		pendingRowBeforeLaunch: true,
		...(!background ? { pendingRowSurvivedProjectSwitch: true } : { modalDismissedOnAcceptance: true }),
		taskCreatedAt,
		canonicalSessionReplacedPendingRow: true,
	});
	return taskId;
}

async function exerciseTaskSwitches(page: Page, primaryId: string, secondaryId: string, first: string, second: string) {
	const panel = page.getByRole("region", { name: "Activity", exact: true });
	const open = (projectId: string, taskId: string) => {
		const key = JSON.stringify([projectId, taskId]);
		const card = panel.locator(`[data-all-tasks-key=${JSON.stringify(key)}] button.kb-compact-task-trigger`);
		return timeActivityOpen(page, card, projectId, taskId);
	};
	await open(primaryId, first);
	const samples = [];
	for (let round = 0; round < 3; round++) {
		const sameProject = await open(primaryId, second);
		const crossProject = await open(secondaryId, TASK_ID);
		const switchBack = await open(primaryId, second);
		const sameProjectReturn = await open(primaryId, first);
		samples.push({ sameProject, crossProject, switchBack, sameProjectReturn });
	}
	return samples;
}

/** Hidden semantic check, using only synthetic projects and the bundled fake provider. */
export async function runDesktopAllTasks(appPath: string) {
	const fixture = await prepareDesktopLabFixture({ appPath, name: "desktop-all-tasks", agentMode: "fake" });
	const driver = new DesktopLabDriver(fixture);
	const { manifest, manifestPath } = fixture;
	let failure: unknown;
	let cleanupFailure: unknown;
	const interrupt = (error: unknown) => {
		failure ??= error;
		void driver.stop(failure).catch((stopError: unknown) => {
			cleanupFailure = stopError;
		});
	};
	const signals = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal) => {
		const handler = () => interrupt(new Error(`Activity Agent Lab interrupted by ${signal}.`));
		process.once(signal, handler);
		return { signal, handler };
	});
	process.on("unhandledRejection", interrupt);
	try {
		const { primaryId, secondaryId, setupReleasePath } = await driver.prepareFixture(() => seedProjects(fixture));
		const page = await driver.launch();
		page.setDefaultTimeout(15_000);
		await desktopSettingsButton(page).waitFor({ state: "visible", timeout: 45_000 });
		await openDesktopPrimaryProject(page);
		await assertRendererIsolation(page);
		await driver.markReady();
		await withDesktopDeadline(exerciseAllTasks(page, driver, primaryId, secondaryId), "Activity navigation", 70_000);
		const first = await withDesktopDeadline(
			exerciseAcceptedStart(page, driver, primaryId, secondaryId, setupReleasePath, false),
			"Activity accepted start",
			55_000,
		);
		await rm(setupReleasePath);
		const second = await withDesktopDeadline(
			exerciseAcceptedStart(page, driver, primaryId, secondaryId, setupReleasePath, true),
			"Activity background accepted start",
			55_000,
		);
		const switches = await withDesktopDeadline(
			exerciseTaskSwitches(page, primaryId, secondaryId, first, second),
			"Activity task switches",
			120_000,
		);
		await writeJsonAtomic(join(manifest.artifactDir, "activity-switch-timings.json"), { first, second, switches });
		await driver.inspect("completed");
	} catch (error) {
		failure ??= error;
		await withDesktopDeadline(driver.inspect("failed"), "Activity failure inspection", 5_000).catch(() => undefined);
	} finally {
		try {
			await driver.stop(failure);
		} catch (error) {
			cleanupFailure ??= error;
		} finally {
			for (const { signal, handler } of signals) process.removeListener(signal, handler);
			process.removeListener("unhandledRejection", interrupt);
		}
	}
	if (failure || cleanupFailure) {
		throw new Error([failure, cleanupFailure, `Activity evidence: ${manifestPath}`].filter(Boolean).join("\n"));
	}
	return { runId: manifest.runId, manifestPath, artifactDir: manifest.artifactDir };
}
