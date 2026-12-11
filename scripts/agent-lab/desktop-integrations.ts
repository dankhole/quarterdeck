import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import type { Locator, Page } from "playwright-core";
import { runtimePersistedBoardDataSchema } from "../../src/core/api/board";
import { runtimePullRequestStatusDataSchema } from "../../src/core/api/integrations";
import { runtimeTaskSessionSummarySchema } from "../../src/core/api/task-session";
import { isFileSystemPathWithin } from "../../src/core/path-comparison";
import { desktopResourcesPath } from "../../src/desktop-install/layout";
import { parseJiraLink, parsePullRequestLink } from "../../src/integrations/link-parsing";
import type { CachedIntegrationStatus } from "../../src/integrations/status-cache-store";
import { ensureProjectEntry } from "../../src/state/project-state-index";
import { DesktopLabDriver, withDesktopDeadline } from "./desktop-driver";
import { type DesktopLabFixture, prepareDesktopLabFixture } from "./desktop-fixture";
import {
	desktopSettingsButton,
	dismissDesktopOnboarding,
	openDesktopSettings,
	withDesktopOnboardingDismissal,
} from "./desktop-settings";
import { assertRendererIsolation } from "./desktop-smoke";
import { writeJsonAtomic } from "./paths";

const offlineHost = "https://127.0.0.1:9";
const authProblem =
	/Couldn't read the system keychain|credential store (?:unavailable|could not be read)|Not signed in/i;
const sizes = {
	desktop: { width: 1440, height: 900 },
	narrow: { width: 800, height: 900 },
};

async function assertClosedLoopbackPort() {
	const host = new URL(offlineHost);
	await assert.rejects(
		new Promise<void>((resolve, reject) => {
			const socket = createConnection({ host: host.hostname, port: Number(host.port), timeout: 2_000 });
			socket.once("connect", () => {
				socket.destroy();
				resolve();
			});
			socket.once("timeout", () => {
				socket.destroy();
				reject(new Error("Loopback connection timed out."));
			});
			socket.once("error", reject);
		}),
		{ code: "ECONNREFUSED" },
	);
}

async function seedReviewBoard({ config, environment }: DesktopLabFixture) {
	assert.equal(environment.QUARTERDECK_STATE_HOME, config.stateHome);
	assert(config.stateHome !== config.tempRoot && isFileSystemPathWithin(config.tempRoot, config.stateHome));
	const projects = join(config.stateHome, "projects");
	const { index, entry } = ensureProjectEntry(
		{ version: 1, entries: {}, repoPathToId: {}, projectOrder: [] },
		config.projectPath,
	);
	const project = join(projects, entry.projectId);
	const at = Date.now();
	const pr = parsePullRequestLink("https://github.com/example/repo/pull/144", null);
	const jira = parseJiraLink("https://jira.example.invalid/browse/DOCS-28", null);
	const offlinePr = parsePullRequestLink(`${offlineHost}/example/repo/pull/208`, {
		kind: "github",
		baseUrl: offlineHost,
	});
	assert(pr && jira && offlinePr, "Agent Lab board links must parse against the production schemas.");
	const staleLink = { ...offlinePr, linkId: "lab-pr-208", linkedAt: at - 360_000 };
	// A disconnected host cannot supply a last success, and the isolated credential store
	// preempts live lookups. Hydrate a past successful observation plus a refused probe.
	const cached: CachedIntegrationStatus = {
		kind: "pullRequest",
		taskId: "stale",
		linkId: staleLink.linkId,
		configurationId: createHash("sha256")
			.update(JSON.stringify(["github", offlineHost, staleLink.url]))
			.digest("hex"),
		lastAttempt: { at: at - 180_000, outcome: "unreachable", message: "Host could not be reached." },
		lastSuccess: {
			fetchedAt: at - 300_000,
			data: runtimePullRequestStatusDataSchema.parse({
				state: "open",
				number: staleLink.number,
				title: "Keep the last reported result",
				url: staleLink.url,
				headCommitSha: null,
				headBranch: null,
				baseBranch: null,
				review: "none",
				checks: { summary: "pending", commitSha: null, truncated: false, items: [] },
			}),
		},
	};
	const tasks = [
		{ id: "plain", title: "Update onboarding examples", prompt: "Update the examples in the guide." },
		{ id: "pr", title: "Polish release notes", prompt: "Check the release notes before publishing." },
		{
			id: "jira",
			title: "Clarify import instructions",
			prompt: "Clarify how to import a saved project.",
			jiraLink: { ...jira, linkId: "lab-docs-28", linkedAt: at },
		},
		{
			id: "fixture-links",
			title: "Validate retry messaging",
			prompt: "Review how failures are displayed.",
			pullRequestLink: { ...pr, linkId: "lab-pr-144", linkedAt: at },
		},
		{
			id: "stale",
			title: "Retain last check status",
			prompt: "Show the last reported checks when the host is unavailable.",
			pullRequestLink: staleLink,
		},
	];
	await mkdir(project, { recursive: true });
	await Promise.all([
		writeJsonAtomic(join(projects, "index.json"), index),
		writeJsonAtomic(join(project, "integration-status-cache.json"), { version: 1, entries: [cached] }),
		writeJsonAtomic(join(project, "sessions.json"), {
			"fixture-links": runtimeTaskSessionSummarySchema.parse({
				taskId: "fixture-links",
				taskCreatedAt: at,
				sessionInstanceId: "lab-reviewed-session",
				agentId: "codex",
				state: "awaiting_review",
				pid: null,
				startedAt: at,
				updatedAt: at,
				lastOutputAt: null,
				reviewReason: "exit",
				exitCode: 0,
			}),
		}),
		writeJsonAtomic(
			join(project, "board.json"),
			runtimePersistedBoardDataSchema.parse({
				columns: [
					{
						id: "review",
						title: "Review",
						cards: tasks.map((task) => ({
							...task,
							baseRef: "main",
							agentId: "codex",
							useWorktree: false,
							createdAt: at,
							updatedAt: at,
						})),
					},
				],
			}),
		),
	]);
}

async function tabTo(page: Page, target: Locator) {
	for (let i = 0; i < 12; i++) {
		if (await target.evaluate((node) => node === node.ownerDocument.activeElement)) return;
		await page.keyboard.press("Tab");
	}
	throw new Error("Target was not reachable by Tab.");
}

async function openLinkDialog(page: Page, card: Locator, title: string) {
	await card.getByRole("button", { name: "Manage task links", exact: true }).click();
	await page.getByRole("menuitem", { name: title, exact: true }).click();
	return page.getByRole("dialog", { name: title, exact: true });
}

async function previewLink(dialog: Locator, fieldLabel: string, value: string) {
	await dialog.getByRole("textbox", { name: fieldLabel, exact: true }).fill(value);
	await dialog.getByRole("button", { name: "Preview link", exact: true }).click();
	await dialog.getByRole("status").waitFor({ state: "visible" });
}

async function confirmLink(dialog: Locator, title: string) {
	await dialog.getByRole("button", { name: title, exact: true }).click();
	await dialog.waitFor({ state: "hidden" });
}

async function openIntegrations(page: Page) {
	const settings = await openDesktopSettings(page);
	await settings.getByRole("button", { name: "Integrations", exact: true }).click();
	return settings;
}

async function exerciseIntegrations(page: Page, driver: DesktopLabDriver) {
	const artifactDir = driver.fixture.manifest.artifactDir;
	const cdp = await page.context().newCDPSession(page);
	const screenshots: string[] = [];
	async function size(viewport: (typeof sizes)[keyof typeof sizes]) {
		await withDesktopDeadline(
			cdp.send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: 1, mobile: false }),
			"Set integration screenshot viewport",
			5_000,
		);
		await page.waitForFunction(
			({ width, height }) =>
				Reflect.get(globalThis, "innerWidth") === width && Reflect.get(globalThis, "innerHeight") === height,
			viewport,
			{ timeout: 5_000 },
		);
	}
	async function capture(name: string, anchor?: Locator) {
		for (const [label, viewport] of Object.entries(sizes)) {
			await size(viewport);
			await anchor?.scrollIntoViewIfNeeded();
			const path = join(artifactDir, `${name}-${label}.png`);
			const png = await page.screenshot({ path, animations: "disabled", scale: "css", timeout: 10_000 });
			assert.deepEqual({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) }, viewport);
			screenshots.push(path);
		}
		await size(sizes.desktop);
	}
	try {
		await size(sizes.desktop);
		const card = (id: string) => page.locator(`section[data-column-id="review"] [data-task-id="${id}"]`);
		const unlinked = card("plain");
		const pullRequest = card("pr");
		const tracked = card("fixture-links");
		await unlinked.waitFor();
		assert.equal(await unlinked.getByRole("link", { name: /Open pull request|Open Jira issue/ }).count(), 0);
		await capture("board-with-seeded-links", card("jira"));

		const manage = pullRequest.getByRole("button", { name: "Manage task links", exact: true });
		await pullRequest.focus();
		await tabTo(page, manage);
		assert(
			await manage.evaluate((node) => node.matches(":focus-visible")),
			"Manage task links lacks keyboard focus.",
		);
		await page.keyboard.press("Enter");
		const menuItem = page.getByRole("menuitem", { name: "Link pull request", exact: true });
		await menuItem.waitFor({ state: "visible" });
		assert(
			await menuItem.evaluate((node) => node === node.ownerDocument.activeElement),
			"Menu did not focus its first item.",
		);
		await capture("task-links-menu");
		await page.keyboard.press("Enter");
		const prDialog = page.getByRole("dialog", { name: "Link pull request", exact: true });
		const prUrl = prDialog.getByRole("textbox", { name: "Pull request URL", exact: true });
		await prUrl.waitFor({ state: "visible" });
		await tabTo(page, prUrl);
		assert(await prUrl.evaluate((node) => node.matches(":focus-visible")), "Pull request URL lacks keyboard focus.");
		await previewLink(prDialog, "Pull request URL", "https://github.com/example/repo/pull/142");
		await prDialog.getByText(/won’t fetch its status/).waitFor();
		await capture("link-pull-request-dialog");
		await confirmLink(prDialog, "Link pull request");
		await manage.and(page.locator(":focus")).waitFor();

		const settings = await openIntegrations(page);
		const repoHost = settings.getByRole("combobox", { name: "Repository host", exact: true });
		await repoHost.waitFor();
		await capture("settings-empty");
		await repoHost.selectOption("github");
		const repoUrl = settings.getByRole("textbox", { name: "Repository base URL", exact: true });
		await repoUrl.fill("http://repo.example.invalid");
		const save = settings.getByRole("button", { name: "Save integrations", exact: true });
		await save.click();
		await settings
			.getByRole("alert")
			.filter({ hasText: /Use HTTPS/ })
			.waitFor();
		assert.equal(await repoUrl.getAttribute("aria-invalid"), "true");
		assert(await settings.getByRole("button", { name: "Save changes", exact: true }).isDisabled());
		await capture("settings-validation-and-unsaved-token", save);
		await repoUrl.fill(offlineHost);
		await settings.getByRole("combobox", { name: "Jira authentication", exact: true }).selectOption("bearer");
		await settings.getByRole("textbox", { name: "Jira base URL", exact: true }).fill(offlineHost);
		await save.click();
		await settings.getByText("Integration settings saved.", { exact: true }).waitFor();
		assert.equal(await settings.getByText("Credential store unavailable", { exact: true }).count(), 2);
		assert(await settings.getByLabel("Repository token", { exact: true }).isDisabled());
		assert(await settings.getByLabel("Jira token", { exact: true }).isDisabled());
		const repo = settings.getByRole("group", { name: "Pull requests and checks", exact: true });
		await repo.getByRole("button", { name: "Test connection", exact: true }).click();
		await repo.getByRole("status").filter({ hasText: authProblem }).waitFor();
		await capture("settings-configured-tokens", settings.getByLabel("Jira token", { exact: true }));
		await settings.getByRole("button", { name: "Close dialog", exact: true }).click();
		await settings.waitFor({ state: "hidden" });

		const trackedDialog = await openLinkDialog(page, tracked, "Replace pull request");
		await previewLink(trackedDialog, "Pull request URL", `${offlineHost}/example/repo/pull/206`);
		await trackedDialog.getByText(authProblem).waitFor();
		await confirmLink(trackedDialog, "Replace pull request");
		const keyDialog = await openLinkDialog(page, tracked, "Link Jira issue");
		await previewLink(keyDialog, "Jira issue URL or key", "APP-123");
		await keyDialog.getByText(authProblem).waitFor();
		await capture("link-jira-key-dialog");
		await confirmLink(keyDialog, "Link Jira issue");
		await tracked.getByRole("link", { name: "Open Jira issue APP-123", exact: true }).waitFor();
		await tracked
			.getByTitle(/PR #206.*(?:system keychain|Credential store unavailable|Not signed in).*APP-123/)
			.waitFor();

		await tracked.press("Enter");
		await page.getByRole("button", { name: "Git", exact: true }).click();
		await page.locator("summary").filter({ hasText: "Task links" }).click();
		const details = page
			.locator("details[open]")
			.filter({ has: page.getByRole("button", { name: "Replace PR", exact: true }) });
		const refresh = details.getByRole("button", { name: "Refresh statuses", exact: true });
		await refresh.click();
		await details
			.getByText(/Last checked/)
			.first()
			.waitFor();
		await details.getByRole("button", { name: "Unlink PR", exact: true }).waitFor();
		await details.getByRole("button", { name: "Replace Jira", exact: true }).waitFor();
		await details.getByRole("button", { name: "Unlink Jira", exact: true }).waitFor();
		await page.getByText("No uncommitted changes", { exact: true }).waitFor();
		await capture("task-git-links");
		await details.getByRole("button", { name: "Replace PR", exact: true }).click();
		const replace = page.getByRole("dialog", { name: "Replace pull request", exact: true });
		await replace.waitFor();
		await page.keyboard.press("Escape");
		await replace.waitFor({ state: "hidden" });
		const backToBoard = page.getByRole("button", { name: "Board", exact: true });
		await backToBoard.click();
		await tracked.getByText("Credential error", { exact: false }).last().waitFor();
		await capture("board-card-states", card("jira"));
		await capture("board-configured-card", tracked);
		const stale = card("stale");
		await stale.getByTitle(/PR #208.*Stale.*Checks pending/).waitFor();
		await capture("board-stale-card", stale);

		await page.getByRole("button", { name: /^Inbox(?: \(|$)/ }).click();
		await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
		const inboxEntry = page.getByRole("button", { name: /Validate retry messaging/ });
		await inboxEntry.click();
		await capture("inbox-linked-task");
		await writeJsonAtomic(join(artifactDir, "integration-observations.json"), {
			sizes,
			screenshots,
			offlineHost,
			closedLoopbackProbe: "ECONNREFUSED",
			staleStatusSource: "seeded status cache",
		});
	} finally {
		await cdp.detach();
	}
}

/** Hidden macOS visual lane; deliberately uses the unavailable integration credential store. */
export async function runDesktopIntegrations(appPath: string) {
	if (process.platform !== "darwin") throw new Error("Desktop integration captures currently require macOS.");
	const fixture = await prepareDesktopLabFixture({ appPath, name: "desktop-integrations", agentMode: "fake" });
	const driver = new DesktopLabDriver(fixture);
	const { manifest, manifestPath } = fixture;
	let failure: unknown;
	let cleanupFailure: unknown;
	const handleInterruption = (error: unknown) => {
		failure ??= error;
		void driver.stop(failure).catch((error: unknown) => {
			cleanupFailure = error;
		});
	};
	const signals = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal) => {
		const handler = () => handleInterruption(new Error(`Desktop Integrations interrupted by ${signal}.`));
		process.once(signal, handler);
		return { signal, handler };
	});
	process.on("unhandledRejection", handleInterruption);
	try {
		process.stderr.write(`Integration evidence: ${manifestPath}\n`);
		await copyFile(
			join(desktopResourcesPath(manifest.appPath, "darwin"), "runtime/bundle-manifest.json"),
			join(manifest.artifactDir, "candidate-bundle-manifest.json"),
		);
		await driver.prepareFixture(async () => {
			await assertClosedLoopbackPort();
			await seedReviewBoard(fixture);
		});
		const page = await driver.launch();
		page.setDefaultTimeout(10_000);
		await desktopSettingsButton(page).waitFor({ state: "visible", timeout: 45_000 });
		await dismissDesktopOnboarding(page);
		await withDesktopOnboardingDismissal(page, async () => {
			await page.getByRole("button", { name: "Open project", exact: true }).click();
			const board = page.locator("section.kb-board");
			if (!(await board.isVisible())) await page.getByRole("button", { name: "Board", exact: true }).click();
			await board.waitFor();
		});
		await assertRendererIsolation(page);
		await driver.markReady();
		await exerciseIntegrations(page, driver);
		await driver.inspect("completed");
	} catch (error) {
		failure ??= error;
		await writeFile(
			join(manifest.artifactDir, "failure.txt"),
			error instanceof Error ? (error.stack ?? error.message) : String(error),
		);
		try {
			await withDesktopDeadline(driver.inspect("failed"), "Desktop integration failure inspection", 5_000);
		} catch {
			/* Keep the original error. The driver still drains admitted inspection on stop. */
		}
	} finally {
		try {
			await driver.stop(failure);
		} catch (error) {
			cleanupFailure ??= error;
		} finally {
			for (const { signal, handler } of signals) process.removeListener(signal, handler);
			process.removeListener("unhandledRejection", handleInterruption);
		}
	}
	if (failure || cleanupFailure)
		throw new Error([failure, cleanupFailure, `Integration evidence: ${manifestPath}`].filter(Boolean).join("\n"));
	return { runId: manifest.runId, manifestPath, artifactDir: manifest.artifactDir };
}
