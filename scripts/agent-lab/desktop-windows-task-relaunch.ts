import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Page } from "playwright-core";
import { desktopDiagnosticRecordDataSchema } from "../../src/core/api/desktop-diagnostics";
import type { RuntimeTaskSessionSummary } from "../../src/core/api/task-session";
import { areFileSystemPathsEqual } from "../../src/core/path-comparison";
import { readDiagnosticJournal } from "../../src/diagnostics/journal";
import {
	getDiagnosticInstancesRootPath,
	readRuntimeDiagnosticDescriptor,
} from "../../src/diagnostics/runtime-instance";
import { discoverRuntimeOwner } from "../../src/server/runtime-ownership";
import { DesktopLabDriver } from "./desktop-driver";
import { readDesktopFakeHistory } from "./desktop-fake-history";
import { projectDesktopFakeReadiness } from "./desktop-fake-readiness";
import {
	assertDesktopFakeExactRecovery,
	assertDesktopFakeInvocationOwnership,
	type DesktopFakeLaunchEvidence,
	type HeldCodexLaunch,
} from "./desktop-fake-recovery";
import type { DesktopLabFixture } from "./desktop-fixture";
import { listDesktopProcesses, sameDesktopProcess } from "./desktop-processes";
import { readDesktopTaskSession } from "./desktop-session-evidence";
import { desktopSettingsButton, dismissDesktopOnboarding } from "./desktop-settings";
import { desktopTaskCardStatus } from "./desktop-task-card-status";
import { agentTerminalInput } from "./desktop-terminal-locators";
import { type DesktopLabManifest, DesktopProcessEvidenceSchema } from "./desktop-types";
import {
	confirmRelaunchWorkspaceShell,
	openRelaunchWorkspaceShell,
	type RelaunchWorkspaceShell,
} from "./desktop-windows-task-shell";
import {
	assertFakeInvocationReceipts,
	type FakeInvocationReceipt,
	readFakeInvocationReceipt,
} from "./fake-invocation-receipt";
import { writeJsonAtomic } from "./paths";

interface Chat<Launch = DesktopFakeLaunchEvidence> {
	taskCreatedAt: number;
	launch: Launch;
	receipt: FakeInvocationReceipt;
}

type ObservedChat = Chat<DesktopFakeLaunchEvidence | HeldCodexLaunch>;
const HOLD_RESUMES_CYCLE = 3;
const FINAL_CYCLE = HOLD_RESUMES_CYCLE + 1;

async function waitFor<T>(label: string, observe: () => Promise<T | null>, timeoutMs = 30_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	do {
		const value = await observe();
		if (value !== null) return value;
		await delay(100);
	} while (Date.now() < deadline);
	throw new Error(`Windows task relaunch timed out waiting for ${label}.`);
}

function selectedProject(url: URL) {
	return decodeURIComponent(url.pathname.split("/").filter(Boolean)[0] ?? "");
}

async function observeChat(
	fixture: DesktopLabFixture,
	projectId: string,
	taskId: string,
	original?: Chat,
	previous?: ObservedChat,
): Promise<Chat> {
	const { stateHome } = fixture.config;
	let stabilizing: DesktopFakeLaunchEvidence | undefined;
	return waitFor(
		`current SessionStart, invocation and completed durable handoff for ${taskId}`,
		async () => {
			const session = await readDesktopTaskSession(stateHome, taskId, projectId);
			const launch = session && projectDesktopFakeReadiness(session, taskId);
			if (
				stabilizing &&
				(launch?.sessionInstanceId !== stabilizing.sessionInstanceId ||
					launch.pid !== stabilizing.pid ||
					launch.hook.deliveryId !== stabilizing.hook.deliveryId)
			)
				throw new Error(`Automatic resume changed launch identity during stabilization for ${taskId}.`);
			if (!session || !launch || launch.sessionInstanceId === previous?.launch.sessionInstanceId) return null;
			const receipt = await readFakeInvocationReceipt({ stateHome, sessionInstanceId: launch.sessionInstanceId });
			if (!receipt) return null;
			if (session.taskCreatedAt === undefined) throw new Error(`Missing card generation for ${taskId}.`);
			const expectsPrompt = original === undefined;
			if (receipt.promptPresent !== expectsPrompt)
				throw new Error(`Unexpected launch prompt presence for ${taskId}.`);
			if (original) {
				// Always anchor targeted argv to the fresh invocation, including on the second cold start.
				assertDesktopFakeExactRecovery({
					before: original.launch,
					beforeReceipt: original.receipt,
					after: launch,
					afterReceipt: receipt,
				});
				if (
					launch.hook.deliveryId === previous?.launch.hook?.deliveryId ||
					session.taskCreatedAt !== original.taskCreatedAt ||
					session.state !== "awaiting_review" ||
					session.reviewReason !== "interrupted" ||
					session.nativeWorkEvidence
				)
					throw new Error(`Automatic resume lost the interrupted task or reused work evidence for ${taskId}.`);
				// SessionStart can be durable while startup recovery is still stabilizing this exact PTY.
				// Keep validating the same launch and Interrupted semantics until the coordinator clears the handoff.
				if (session.startupRecoveryRequired !== false) {
					stabilizing = launch;
					return null;
				}
			} else if (receipt.resumeKind !== "fresh") throw new Error(`Expected a fresh chat for ${taskId}.`);
			return { launch, receipt, taskCreatedAt: session.taskCreatedAt };
		},
		90_000,
	);
}

function isPendingResume(session: RuntimeTaskSessionSummary) {
	return (
		session.agentId === "codex" &&
		session.startupRecoveryRequired === true &&
		session.state === "awaiting_review" &&
		session.reviewReason === "interrupted" &&
		!session.nativeWorkEvidence &&
		!session.recentProviderHookOrderObservations.some((hook) => hook.sessionInstanceId === session.sessionInstanceId)
	);
}

async function observeHeldChat(
	fixture: DesktopLabFixture,
	projectId: string,
	previous: ObservedChat,
): Promise<Chat<HeldCodexLaunch> & { acknowledgedBytes: null }> {
	const { stateHome } = fixture.config;
	const { taskId, providerSessionId } = previous.launch;
	return waitFor(`targeted resume held before SessionStart for ${taskId}`, async () => {
		const session = await readDesktopTaskSession(stateHome, taskId, projectId);
		if (
			!session?.pid ||
			!session.sessionInstanceId ||
			session.sessionInstanceId === previous.launch.sessionInstanceId
		)
			return null;
		const { pid, sessionInstanceId } = session;
		const receipt = await readFakeInvocationReceipt({ stateHome, sessionInstanceId });
		if (!receipt) return null;
		if (
			!receipt.heldBeforeSessionStart ||
			receipt.requestedSessionId !== providerSessionId ||
			receipt.promptPresent !== false ||
			session.taskCreatedAt !== previous.taskCreatedAt ||
			session.resumeSessionId !== providerSessionId ||
			!isPendingResume(session)
		)
			throw new Error(`Expected an in-flight targeted resume without a native hook for ${taskId}.`);
		return {
			taskCreatedAt: previous.taskCreatedAt,
			launch: { taskId, sessionInstanceId, providerSessionId, pid, hook: null },
			receipt,
			acknowledgedBytes: null,
		};
	});
}

function matchesChat(session: RuntimeTaskSessionSummary, chat: ObservedChat) {
	return (
		session.taskCreatedAt === chat.taskCreatedAt &&
		session.resumeSessionId === chat.launch.providerSessionId &&
		session.sessionInstanceId === chat.launch.sessionInstanceId
	);
}

function currentWork(session: RuntimeTaskSessionSummary | null, chat: ObservedChat) {
	const work = session?.nativeWorkEvidence;
	return session?.state === "running" &&
		matchesChat(session, chat) &&
		session.pid === chat.launch.pid &&
		work?.provider === "codex" &&
		work.sessionInstanceId === chat.launch.sessionInstanceId &&
		work.providerSessionId === chat.launch.providerSessionId &&
		work.hookEventName === "UserPromptSubmit"
		? work
		: null;
}

async function exerciseChat(
	page: Page,
	driver: DesktopLabDriver,
	projectId: string,
	chat: Chat,
	cycle: number,
	ordinal: number,
) {
	const { taskId } = chat.launch;
	await page.waitForURL((url) => selectedProject(url) === projectId && url.searchParams.get("task") === taskId);
	const input = agentTerminalInput(page);
	await input.waitFor({ state: "visible" });
	await page.getByRole("button", { name: "Resume chat", exact: true }).waitFor({ state: "hidden" });
	await page.getByText(/^(Starting agent|Connecting terminal)…$/u).waitFor({ state: "hidden" });
	await input.focus();
	if (!cycle) {
		await page.keyboard.insertText(`/progress relaunch-chat-${ordinal}`);
		await page.keyboard.press("Enter");
	}
	const marker = `relaunch-${cycle}-${ordinal}`;
	const output = driver.sockets.terminalOutputFence(
		projectId,
		taskId,
		new RegExp(`AGENT LAB NEW TURN: ${marker}`, "u"),
	);
	let acknowledgedBytes: number;
	try {
		await page.keyboard.insertText(`/new-turn ${marker}`);
		await page.keyboard.press("Enter");
		acknowledgedBytes = await waitFor(`terminal acknowledgement for ${taskId}`, async () => output.receipt());
	} finally {
		output.dispose();
	}
	await waitFor(`current native work hook for ${taskId}`, async () =>
		currentWork(await readDesktopTaskSession(driver.fixture.config.stateHome, taskId, projectId), chat),
	);
	await page.getByRole("button", { name: "Board", exact: true }).click();
	await desktopTaskCardStatus(
		page.locator(`section.kb-board section[data-column-id="in_progress"] [data-task-id="${taskId}"]`),
		"running",
		"Running",
	).waitFor({ state: "visible" });
	return { ...chat, acknowledgedBytes };
}

async function readRuntime(fixture: DesktopLabFixture, phase: "ready" | "stopped") {
	const { config, manifest } = fixture;
	const runtime = DesktopProcessEvidenceSchema.parse(JSON.parse(await readFile(config.processEvidencePath, "utf8")));
	const owner = await discoverRuntimeOwner(config.stateHome);
	if (
		owner?.claim.purpose !== "runtime" ||
		owner.claim.canonicalStateHome !== config.stateHome ||
		owner.claim.generation !== runtime.generation ||
		owner.claim.process.pid !== runtime.helperPid ||
		owner.released !== (phase === "stopped") ||
		owner.processState !== (phase === "stopped" ? "dead" : "live") ||
		runtime.phase !== phase ||
		runtime.appPid !== manifest.mainPid ||
		runtime.helperPid !== manifest.helperPid
	)
		throw new Error(`Windows task relaunch could not verify the ${phase} runtime owner.`);
	return { ...runtime, previousGeneration: owner.claim.previousGeneration, released: owner.released };
}

async function checkpoint<T extends ObservedChat & { acknowledgedBytes: number | null }>(
	driver: DesktopLabDriver,
	projectId: string,
	chats: T[],
	cycle: number,
	shell?: RelaunchWorkspaceShell,
) {
	const { manifest, config, environment } = driver.fixture;
	const held = cycle === HOLD_RESUMES_CYCLE;
	if (!held) {
		driver.sockets.assertTraffic();
		await driver.inspect(cycle === FINAL_CYCLE ? "completed" : `windows-task-relaunch-${cycle}`);
	}
	const runtime = await readRuntime(driver.fixture, "ready");
	const main = manifest.processes.find((row) => row.pid === runtime.appPid);
	const helper = manifest.processes.find((row) => row.pid === runtime.helperPid);
	// One census must contain both live PTYs and their workers, not two unrelated point observations.
	const processes = await listDesktopProcesses();
	if (!main || !helper || helper.parentPid !== main.pid || !processes.some((row) => sameDesktopProcess(main, row)))
		throw new Error("Lost the owned Windows app or helper before Quit.");
	if (new Set(chats.map(({ launch }) => launch.pid)).size !== 2)
		throw new Error("Expected two distinct live task PTYs.");
	const workspaceShell = shell ? confirmRelaunchWorkspaceShell(shell, processes) : null;
	if (
		cycle === 1 &&
		(!workspaceShell ||
			workspaceShell.parentPid !== helper.pid ||
			!chats.some(({ launch }) => launch.taskId === workspaceShell.taskId) ||
			chats.some(({ launch, receipt }) => launch.pid === workspaceShell.pid || receipt.pid === workspaceShell.pid))
	)
		throw new Error("Expected a separate task workspace shell alongside both live agents.");
	const tasks = await Promise.all(
		chats.map(async (chat, ordinal) => {
			const { launch, receipt } = chat;
			const owned = assertDesktopFakeInvocationOwnership({ launch, receipt, helper, processes });
			const session = await readDesktopTaskSession(config.stateHome, launch.taskId, projectId);
			const work = currentWork(session, chat);
			if (
				workspaceShell?.taskId === launch.taskId &&
				(!session?.sessionLaunchPath || !areFileSystemPathsEqual(workspaceShell.cwd, session.sessionLaunchPath))
			)
				throw new Error("Workspace shell and working agent used different task checkouts.");
			if (held) {
				if (
					launch.hook ||
					!session ||
					!matchesChat(session, chat) ||
					session.pid !== launch.pid ||
					!isPendingResume(session)
				)
					throw new Error(`Task ${launch.taskId} was no longer awaiting automatic resume before Quit.`);
			} else if (!work) throw new Error(`Task ${launch.taskId} was no longer working before Quit.`);
			const history = await readDesktopFakeHistory({
				environment,
				taskId: launch.taskId,
				marker: `relaunch-chat-${ordinal}`,
			});
			return { ...chat, work, history, ptyBirth: owned.pty.startedAt, workerBirth: owned.worker.startedAt };
		}),
	);
	const proof = {
		cycle,
		runtime,
		mainBirth: main.startedAt,
		helperBirth: helper.startedAt,
		projectId,
		tasks,
		workspaceShell,
	};
	const phase = held ? "resuming" : "active";
	await writeJsonAtomic(join(manifest.artifactDir, `windows-task-relaunch-${cycle}-${phase}.json`), proof);
	return proof;
}

type Checkpoint = Awaited<ReturnType<typeof checkpoint>>;

/** Lab acceptance only: read the isolated main journal, never the runtime projection or a live endpoint. */
async function readSystemShutdownRequest(stateHome: string, before: Checkpoint, attemptedAt: number) {
	const { appPid, helperPid, generation } = before.runtime;
	const root = getDiagnosticInstancesRootPath(stateHome);
	for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
		if (!entry.isDirectory()) continue;
		const directory = join(root, entry.name);
		const descriptor = await readRuntimeDiagnosticDescriptor(join(directory, "runtime.json")).catch(() => null);
		const journal = join(directory, "journal");
		if (
			descriptor?.processKind !== "desktop" ||
			descriptor.pid !== appPid ||
			descriptor.runtimeInstanceId !== entry.name ||
			(descriptor.creationIdentity && descriptor.creationIdentity !== before.mainBirth) ||
			!areFileSystemPathsEqual(descriptor.journalDirectory, journal) ||
			!(await lstat(journal).catch(() => null))?.isDirectory()
		)
			continue;
		const { records } = await readDiagnosticJournal(journal);
		for (const record of records) {
			if (
				record.name !== "desktop.shutdown" ||
				record.kind !== "event" ||
				record.source !== "runtime" ||
				record.timestamp < attemptedAt ||
				record.runtimeInstanceId !== entry.name ||
				record.context.operationId !== entry.name
			)
				continue;
			const parsed = desktopDiagnosticRecordDataSchema.safeParse(record.payload);
			if (!parsed.success) continue;
			const { event, state } = parsed.data;
			if (
				event.kind === "shutdown" &&
				event.phase === "requested" &&
				event.intent === "system_shutdown" &&
				state.runtime.generation === generation &&
				state.runtime.helperPid === helperPid &&
				state.runtime.ownership === "owned"
			) {
				return {
					name: record.name,
					phase: event.phase,
					intent: event.intent,
					desktopInstanceId: entry.name,
					sequence: record.sequence,
					appPid,
					helperPid,
					generation,
				};
			}
		}
	}
	throw new Error(
		"Refusing to relaunch without a desktop.shutdown system_shutdown request for the same app and runtime generation.",
	);
}

async function closeAndVerify(driver: DesktopLabDriver, before: Checkpoint, prior: readonly FakeInvocationReceipt[]) {
	const { fixture } = driver;
	const { cycle } = before;
	const via = cycle === 0 ? "window_close" : cycle === 1 ? "query_session_end" : undefined;
	const attemptedAt = Date.now();
	await driver.stop(undefined, via);
	const { manifest, config } = fixture;
	const shutdown = manifest.shutdown;
	if (
		manifest.status !== "stopped" ||
		manifest.failure ||
		manifest.remainingPids.length ||
		!shutdown?.gracefulQuit.attempted ||
		shutdown.gracefulQuit.outcome !== "sdk_close_completed" ||
		shutdown.gracefulQuit.via !== via ||
		shutdown.fallbackUsed ||
		shutdown.remainingBeforeFallback?.length !== 0
	)
		throw new Error("Refusing to relaunch without a confirmed graceful Windows shutdown.");
	if (via === "query_session_end") {
		const query = shutdown.gracefulQuit.sessionQuery;
		if (
			query?.delivery !== "injected_win32_window_message" ||
			query.message !== "WM_QUERYENDSESSION" ||
			query.targetPid !== before.runtime.appPid ||
			query.result !== "vetoed"
		)
			throw new Error(
				"Refusing to relaunch without a synchronous WM_QUERYENDSESSION veto from the exact lab window.",
			);
	}
	const stopped = await readRuntime(fixture, "stopped");
	if (stopped.generation !== before.runtime.generation) throw new Error("Quit released a different runtime.");
	// Census only after all workers are gone, including any short-lived retry or launch during Quit.
	const receipts = [...prior, ...before.tasks.map(({ receipt }) => receipt)];
	await assertFakeInvocationReceipts(config.stateHome, receipts);
	const handoff = await Promise.all(
		before.tasks.map(async (chat) => {
			const { taskId } = chat.launch;
			const session = await readDesktopTaskSession(config.stateHome, taskId, before.projectId);
			if (
				!session ||
				!matchesChat(session, chat) ||
				session.pid !== null ||
				session.nativeWorkEvidence ||
				session.state !== "awaiting_review" ||
				session.reviewReason !== "interrupted" ||
				!session.startupRecoveryRequired
			)
				throw new Error(`Graceful shutdown lost the exact interrupted handoff for ${taskId}.`);
			return { taskId, resumeSessionId: session.resumeSessionId, startupRecoveryRequired: true };
		}),
	);
	const shell = before.workspaceShell;
	if (shell) {
		const current = (await listDesktopProcesses()).find((row) => row.pid === shell.pid);
		if (current && (!current.startedAt || current.startedAt === shell.birth))
			throw new Error("Graceful Quit did not confirm exit of the exact workspace shell.");
	}
	const systemShutdownRequest =
		via === "query_session_end" ? await readSystemShutdownRequest(config.stateHome, before, attemptedAt) : undefined;
	await writeJsonAtomic(join(manifest.artifactDir, `windows-task-relaunch-${cycle}-shutdown.json`), {
		manifest,
		stopped,
		systemShutdownRequest,
		handoff,
		invocations: { prior: prior.length, unseen: receipts.length - prior.length, total: receipts.length },
		workspaceShell: shell && { ...shell, exactProcessExited: true },
	});
	return receipts;
}

async function nextDriver(fixture: DesktopLabFixture, holdResumes: boolean) {
	// Retain the installation, provider history, state home and Electron profile. Only reset SDK launch evidence.
	const { config, manifest } = fixture;
	const next: DesktopLabManifest = {
		...manifest,
		status: "starting",
		mainPid: null,
		helperPid: null,
		rendererPids: [],
		processes: [],
		stoppedAt: null,
	};
	delete next.shutdown;
	await writeJsonAtomic(config.processEvidencePath, {
		version: 1,
		helperPid: null,
		generation: null,
		runtimeOrigin: null,
		phase: "starting",
	});
	await writeJsonAtomic(fixture.manifestPath, next);
	const environment = { ...fixture.environment };
	if (holdResumes) environment.QUARTERDECK_AGENT_LAB_HOLD_CODEX_RESUME = "1";
	else delete environment.QUARTERDECK_AGENT_LAB_HOLD_CODEX_RESUME;
	return new DesktopLabDriver({ ...fixture, manifest: next, environment });
}

/** Two ordinary cold starts, then Quit during both targeted resumes and prove the next start still works. */
export async function exerciseWindowsTaskRelaunch(
	page: Page,
	driver: DesktopLabDriver,
	options: {
		createTask: (label: string) => Promise<string>;
		assertRendererIsolation: (page: Page) => Promise<void>;
		setCleanupOwner: (replacement: DesktopLabDriver) => void;
	},
): Promise<void> {
	const { fixture } = driver;
	const projectId = selectedProject(new URL(page.url()));
	if (
		!projectId ||
		!fixture.keepTemp ||
		!fixture.windowsInstallation ||
		fixture.manifest.agent.mode !== "fake" ||
		fixture.config.showWindow
	)
		throw new Error("Windows relaunch requires the retained hidden synthetic installation.");
	const initial = [];
	for (const ordinal of [0, 1]) {
		const taskId = await options.createTask(`Windows relaunch ${ordinal}`);
		const chat = await observeChat(fixture, projectId, taskId);
		initial.push(await exerciseChat(page, driver, projectId, chat, 0, ordinal));
	}
	const original = await checkpoint(driver, projectId, initial, 0);
	let previous: Checkpoint = original;
	let receipts: FakeInvocationReceipt[] = [];
	for (let cycle = 1; cycle <= FINAL_CYCLE; cycle++) {
		receipts = await closeAndVerify(driver, previous, receipts);
		const holdResumes = cycle === HOLD_RESUMES_CYCLE;
		driver = await nextDriver(driver.fixture, holdResumes);
		options.setCleanupOwner(driver);
		page = await driver.launch();
		const recover = page.getByRole("link", { name: "Recover sessions…", exact: true });
		await desktopSettingsButton(page).or(recover).first().waitFor({ state: "visible", timeout: 60_000 });
		if (await recover.isVisible()) throw new Error("Ordinary relaunch required manual session recovery.");
		await options.assertRendererIsolation(page);
		await driver.markReady();
		const active: (ObservedChat & { acknowledgedBytes: number | null })[] = [];
		if (holdResumes) {
			// No viewer, input, diagnostics or artificial sleep before issuing Quit.
			for (const task of previous.tasks) active.push(await observeHeldChat(driver.fixture, projectId, task));
		} else {
			// Prove both automatic resumes before opening either viewer or sending any input.
			const chats = [];
			for (const [ordinal, first] of original.tasks.entries()) {
				chats.push(
					await observeChat(driver.fixture, projectId, first.launch.taskId, first, previous.tasks[ordinal]),
				);
			}
			await page.waitForURL((url) => selectedProject(url) === projectId);
			await dismissDesktopOnboarding(page);
			await page.getByRole("button", { name: "Board", exact: true }).click();
			for (const [ordinal, chat] of chats.entries()) {
				const card = page.locator(
					`section.kb-board section[data-column-id="review"] [data-task-id="${chat.launch.taskId}"]`,
				);
				await desktopTaskCardStatus(card, "idle", "Interrupted").waitFor({ state: "attached" });
				await card.press("Enter");
				active.push(await exerciseChat(page, driver, projectId, chat, cycle, ordinal));
			}
		}
		// Exercise mixed custody on the injected native session query; keep the in-flight Quit free of extra actions.
		const target = active.at(-1);
		const shell =
			cycle === 1 && target
				? await openRelaunchWorkspaceShell(page, driver, projectId, target.launch.taskId, target.taskCreatedAt)
				: undefined;
		const current = await checkpoint(driver, projectId, active, cycle, shell);
		if (
			current.runtime.previousGeneration !== previous.runtime.generation ||
			current.runtime.generation === previous.runtime.generation ||
			(current.runtime.appPid === previous.runtime.appPid && current.mainBirth === previous.mainBirth) ||
			(current.runtime.helperPid === previous.runtime.helperPid && current.helperBirth === previous.helperBirth)
		)
			throw new Error("Relaunch did not create a fresh app and direct successor runtime.");
		for (const [ordinal, task] of current.tasks.entries()) {
			const history = original.tasks[ordinal].history;
			if (task.history.sha256 !== history.sha256 || task.history.bytes !== history.bytes)
				throw new Error(`Relaunch changed the seeded history of ${task.launch.taskId}.`);
		}
		previous = current;
	}
	await closeAndVerify(driver, previous, receipts);
}
