import assert from "node:assert/strict";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { runtimePersistedBoardDataSchema } from "../../src/core/api/board";
import { runtimeTaskLifecycleOperationSchema } from "../../src/core/api/task-lifecycle";
import { isFileSystemPathWithin } from "../../src/core/path-comparison";
import { createEmptyBoard, ensureProjectEntry } from "../../src/state/project-state-index";
import { LIFECYCLE_OPERATIONS_FILENAME } from "../../src/state/project-state-utils";
import { DesktopLabDriver, withDesktopDeadline } from "./desktop-driver";
import { type DesktopLabFixture, prepareDesktopLabFixture } from "./desktop-fixture";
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

async function exerciseAllTasks(page: Page, driver: DesktopLabDriver, primaryId: string, secondaryId: string) {
	const rail = page.getByRole("navigation", { name: "Views", exact: true });
	const panel = page.getByRole("region", { name: "Activity", exact: true });
	const allTasks = rail.getByRole("button", { name: "Activity", exact: true });
	const terminal = page.getByRole("region", { name: "Task terminal", exact: true });
	const input = agentTerminalInput(page);
	const rowKey = JSON.stringify([secondaryId, TASK_ID]);
	const row = panel.locator(`[data-all-tasks-key=${JSON.stringify(rowKey)}]`);
	const card = row.getByRole("button", { name: new RegExp(TASK_TITLE) });
	// Click the title area; focus and hover reveal separate actions over the footer.
	const openCard = () => card.click({ position: { x: 8, y: 8 } });
	const badge = (color: "orange" | "blue") => allTasks.locator(`.bg-status-${color}`);

	await selectProject(page, secondaryId);
	await page.locator(`section.kb-board [data-task-id="${TASK_ID}"]`).press("Enter");
	await terminal.getByRole("button", { name: "Start task", exact: true }).click();
	await badge("orange").waitFor();

	await selectProject(page, primaryId);
	await page.locator("section.kb-board").waitFor();
	await page.locator(`section.kb-board [data-task-id="${TASK_ID}"]`).waitFor({ state: "detached" });
	await badge("orange").waitFor();
	assert.equal(selectedProjectId(new URL(page.url())), primaryId);
	await allTasks.click();
	await row.locator('[data-attention="needs_input"]').waitFor();
	const originalPanel = await panel.elementHandle();
	await card.focus();
	const boardMounts = await page.evaluateHandle(() => {
		const selector = "section.kb-board";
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
		await openCard();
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
	await page.locator("section.kb-board").waitFor();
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
): Promise<void> {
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
	await dialog
		.getByPlaceholder("Describe the task")
		.fill(`${STARTING_TASK_PROMPT}${background ? " in the other project" : ""}`);
	await dialog.getByRole("button", { name: "Task harness", exact: true }).click();
	await page.getByRole("menuitem", { name: /Codex/ }).click();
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
		await withDesktopDeadline(
			exerciseAcceptedStart(page, driver, primaryId, secondaryId, setupReleasePath, false),
			"Activity accepted start",
			55_000,
		);
		await rm(setupReleasePath);
		await withDesktopDeadline(
			exerciseAcceptedStart(page, driver, primaryId, secondaryId, setupReleasePath, true),
			"Activity background accepted start",
			55_000,
		);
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
