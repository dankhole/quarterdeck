import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import type { Page } from "playwright-core";
import { runtimeProjectsResponseSchema } from "../../src/core/api/project-state";
import { isFileSystemPathWithin } from "../../src/core/path-comparison";
import { MARKDOWN_DOCUMENT_URL } from "../../src/shared/markdown-document-contract";
import { type DesktopLabDriver, withDesktopDeadline } from "./desktop-driver";
import { writeJsonAtomic } from "./paths";

export function validateDesktopMarkdownSelection(options: {
	includeAgent?: boolean;
	showWindow?: boolean;
	agentMode?: string;
	nativeExperience?: boolean;
	performance?: boolean;
	fakePi?: boolean;
	mainLoss?: boolean;
	sessionRecovery?: boolean;
	windowsTerminalFocus?: boolean;
	npmLaunch?: boolean;
	manualShells?: boolean;
	compareWindow?: boolean;
	notifications?: boolean;
	reviewTask?: boolean;
}): void {
	if (
		process.platform !== "darwin" ||
		options.includeAgent !== false ||
		options.showWindow ||
		(options.agentMode ?? "fake") !== "fake" ||
		options.nativeExperience ||
		options.performance ||
		options.fakePi ||
		options.mainLoss ||
		options.sessionRecovery ||
		options.windowsTerminalFocus ||
		options.npmLaunch ||
		options.manualShells ||
		options.compareWindow ||
		options.notifications ||
		options.reviewTask
	) {
		throw new Error("Markdown document checks require macOS, --no-agent, a hidden window, and no other scenario.");
	}
}

interface MarkdownTestWindow {
	id: number;
	isVisible: () => boolean;
	isFocused: () => boolean;
	isDocumentEdited: () => boolean;
	close: () => void;
	destroy: () => void;
	webContents: { id: number; getURL: () => string };
}

interface MarkdownDialogProbe {
	allowDiscard: boolean;
	closeResponses: string[];
	quitResponses: string[];
	saveRequests: number;
	restore: () => void;
}

/** Test-only structural ports; root Agent Lab does not depend on the Electron package. */
interface MarkdownEvaluationModule {
	app: {
		emit: (event: "open-file", details: { preventDefault: () => void }, path: string) => boolean;
		quit: () => void;
		__quarterdeckLabMarkdownDialogs?: MarkdownDialogProbe;
	};
	BrowserWindow: { getAllWindows: () => MarkdownTestWindow[] };
	dialog: {
		showMessageBox: (
			window: MarkdownTestWindow,
			options: { buttons?: string[]; cancelId?: number },
		) => Promise<{ response: number; checkboxChecked: boolean }>;
		showSaveDialog: (
			window: MarkdownTestWindow,
			options: object,
		) => Promise<{ canceled: boolean; filePath?: string }>;
	};
	Menu: {
		getApplicationMenu: () => {
			getMenuItemById: (id: string) => MarkdownMenuItem | null;
		} | null;
	};
}

interface MarkdownMenuItem {
	enabled: boolean;
	click: (item: MarkdownMenuItem, window: undefined, event: { triggeredByAccelerator: boolean }) => void;
}

async function emitOpenFile(driver: DesktopLabDriver, filePath: string): Promise<void> {
	const result = await driver.app.evaluate(({ app }: MarkdownEvaluationModule, path) => {
		let prevented = false;
		const handled = app.emit(
			"open-file",
			{
				// Object methods avoid TSX's module-local __name helper in Playwright's serialized callback.
				preventDefault() {
					prevented = true;
				},
			},
			path,
		);
		return handled && prevented;
	}, filePath);
	if (!result) throw new Error("Packaged Quarterdeck did not claim the simulated macOS open-file event.");
}

function readMarkdownWindows(driver: DesktopLabDriver) {
	return driver.app.evaluate(
		({ BrowserWindow }: MarkdownEvaluationModule, url) =>
			BrowserWindow.getAllWindows()
				.filter((window) => window.webContents.getURL() === url)
				.map((window) => {
					if (window.isVisible() || window.isFocused()) throw new Error("Markdown lab window was not hidden.");
					return { id: window.id, webContentsId: window.webContents.id, dirty: window.isDocumentEdited() };
				}),
		MARKDOWN_DOCUMENT_URL,
	);
}

async function installDialogProbe(driver: DesktopLabDriver, saveAsPath: string): Promise<void> {
	await driver.app.evaluate(
		({ app, dialog }: MarkdownEvaluationModule, { url, path }) => {
			if (app.__quarterdeckLabMarkdownDialogs) throw new Error("Markdown dialog probe is already installed.");
			const { showMessageBox, showSaveDialog } = dialog;
			const probe: MarkdownDialogProbe = {
				allowDiscard: false,
				closeResponses: [],
				quitResponses: [],
				saveRequests: 0,
				restore() {
					dialog.showMessageBox = showMessageBox;
					dialog.showSaveDialog = showSaveDialog;
					delete app.__quarterdeckLabMarkdownDialogs;
				},
			};
			dialog.showMessageBox = async (window, options) => {
				// Never show an unscripted native panel in the hidden lab, including parentless open errors.
				const cancel = options?.cancelId ?? 0;
				const buttons = options?.buttons ?? [];
				if (window?.webContents?.getURL() !== url) return { response: cancel, checkboxChecked: false };
				if (buttons.includes("Discard and Quit")) {
					probe.quitResponses.push(buttons[cancel] ?? "");
					return { response: cancel, checkboxChecked: false };
				}
				const discard = buttons.indexOf("Discard Changes");
				if (discard < 0) return { response: cancel, checkboxChecked: false };
				const response = probe.allowDiscard ? discard : cancel;
				probe.closeResponses.push(buttons[response] ?? "");
				return { response, checkboxChecked: false };
			};
			dialog.showSaveDialog = async (window) => {
				if (window?.webContents?.getURL() !== url) return { canceled: true };
				probe.saveRequests += 1;
				return { canceled: false, filePath: path };
			};
			app.__quarterdeckLabMarkdownDialogs = probe;
		},
		{ url: MARKDOWN_DOCUMENT_URL, path: saveAsPath },
	);
}

async function closeMarkdownWindow(driver: DesktopLabDriver, id: number, allowDiscard: boolean): Promise<void> {
	await driver.app.evaluate(
		({ app, BrowserWindow }: MarkdownEvaluationModule, request) => {
			const probe = app.__quarterdeckLabMarkdownDialogs;
			const window = BrowserWindow.getAllWindows().find((entry) => entry.id === request.id);
			if (!probe || window?.webContents.getURL() !== request.url)
				throw new Error("Expected the owned Markdown window to close.");
			probe.allowDiscard = request.allowDiscard;
			window.close();
		},
		{ url: MARKDOWN_DOCUMENT_URL, id, allowDiscard },
	);
}

async function dialogEvidence(driver: DesktopLabDriver) {
	return driver.app.evaluate(({ app }: MarkdownEvaluationModule) => {
		const probe = app.__quarterdeckLabMarkdownDialogs;
		if (!probe) throw new Error("Markdown dialog probe was lost.");
		return {
			closeResponses: probe.closeResponses,
			quitResponses: probe.quitResponses,
			saveRequests: probe.saveRequests,
		};
	});
}

const editor = (page: Page) => page.locator('.cm-content[role="textbox"][contenteditable="true"]');
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function waitFor(condition: () => Promise<boolean>, label: string): Promise<void> {
	const deadline = Date.now() + 10_000;
	do {
		if (await condition()) return;
		await setTimeout(50);
	} while (Date.now() < deadline);
	throw new Error(`Markdown scenario timed out waiting for ${label}.`);
}

async function openDocument(driver: DesktopLabDriver, action: () => Promise<void>): Promise<Page> {
	const [page] = await Promise.all([driver.app.waitForEvent("window", { timeout: 15_000 }), action()]);
	await page.waitForURL(MARKDOWN_DOCUMENT_URL, { timeout: 15_000 });
	await editor(page).waitFor({ state: "visible", timeout: 15_000 });
	return page;
}

async function typeDocument(page: Page, text: string): Promise<void> {
	await editor(page).press("Meta+a");
	await page.keyboard.insertText(text);
	await waitFor(async () => (await editor(page).textContent()) === text, "the edited Markdown source");
}

async function readDiskExactly(path: string, text: string): Promise<boolean> {
	try {
		return (await readFile(path)).equals(Buffer.from(text, "utf8"));
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
		throw error;
	}
}

async function projectPaths(page: Page): Promise<string[]> {
	const raw: unknown = await page.evaluate(async () => {
		const response = await fetch("/api/trpc/projects.list", { signal: AbortSignal.timeout(5_000) });
		if (!response.ok) throw new Error("Could not read the isolated app's registered projects.");
		const envelope: unknown = await response.json();
		if (!envelope || typeof envelope !== "object") throw new Error("Invalid registered projects response.");
		const result: unknown = Reflect.get(envelope, "result");
		return result && typeof result === "object" ? (Reflect.get(result, "data") as unknown) : null;
	});
	return runtimeProjectsResponseSchema
		.parse(raw)
		.projects.map((project) => project.path)
		.sort();
}

/** Exercise the packaged macOS surface, without OS document association, visible UI or a provider. */
export async function exerciseDesktopMarkdown(page: Page, driver: DesktopLabDriver): Promise<void> {
	const fixture = driver.fixture;
	const markdownRoot = join(fixture.config.tempRoot, "standalone-markdown");
	const originalPath = join(markdownRoot, "synthetic.md");
	const saveAsPath = join(markdownRoot, "created.markdown");
	const initialText = "# Synthetic original";
	const savedText = "# Packaged Markdown café";
	const draftText = "# Unsaved conflict draft";
	const externalText = "# External writer\n";
	const newText = "# New standalone note";
	const mainUrl = page.url();
	const registered = await projectPaths(page);
	if (registered.length === 0 || registered.some((path) => isFileSystemPathWithin(path, markdownRoot)))
		throw new Error("Markdown fixture must be outside the app's registered projects.");
	await mkdir(markdownRoot, { mode: 0o700 });
	await writeFile(originalPath, initialText, { flag: "wx", mode: 0o600 });
	await installDialogProbe(driver, saveAsPath);
	try {
		const viewer = await openDocument(driver, () => emitOpenFile(driver, originalPath));
		const opened = await readMarkdownWindows(driver);
		const identity = opened[0];
		if (opened.length !== 1 || !identity || identity.dirty || (await editor(viewer).textContent()) !== initialText)
			throw new Error("Simulated open-file did not load the exact independent Markdown document.");
		const isolation = await viewer.evaluate(() => {
			const bridge: unknown = Reflect.get(globalThis, "quarterdeckMarkdownDocument");
			return {
				bridgeKeys: bridge && typeof bridge === "object" ? Object.getOwnPropertyNames(bridge).sort() : [],
				extraGlobals: [
					"quarterdeckDesktop",
					"quarterdeckDesktopCompare",
					"quarterdeckDesktopEnvironment",
					"quarterdeckDesktopUpdates",
					"require",
					"process",
				].filter((key) => Reflect.has(globalThis, key)),
			};
		});
		if (
			isolation.extraGlobals.length !== 0 ||
			isolation.bridgeKeys.join(",") !== "load,onCommand,reload,save,setDirty"
		)
			throw new Error(
				`Standalone Markdown bridge did not match its isolated contract: ${JSON.stringify(isolation)}.`,
			);
		await typeDocument(viewer, savedText);
		await button(viewer, "Save").click();
		await waitFor(
			async () =>
				(await readDiskExactly(originalPath, savedText)) && (await readMarkdownWindows(driver))[0]?.dirty === false,
			"exact saved bytes and a clean document",
		);
		await button(viewer, "Preview").click();
		await viewer.getByRole("heading", { name: "Packaged Markdown café", exact: true }).waitFor({ state: "visible" });
		await button(viewer, "Preview").click();
		await editor(viewer).waitFor({ state: "visible" });

		await typeDocument(viewer, draftText);
		await writeFile(originalPath, externalText);
		await button(viewer, "Save").click();
		await viewer
			.getByRole("alert")
			.filter({ hasText: "The file changed on disk" })
			.waitFor({ state: "visible", timeout: 10_000 });
		await emitOpenFile(driver, originalPath);
		const reopened = await readMarkdownWindows(driver);
		if (
			reopened.length !== 1 ||
			reopened[0]?.id !== identity.id ||
			reopened[0].webContentsId !== identity.webContentsId ||
			!reopened[0].dirty ||
			(await editor(viewer).textContent()) !== draftText ||
			!(await readDiskExactly(originalPath, externalText))
		)
			throw new Error("Conflict or repeated open replaced the document, its draft, or the external edit.");

		await closeMarkdownWindow(driver, identity.id, false);
		await waitFor(async () => (await dialogEvidence(driver)).closeResponses.length === 1, "a dirty-close prompt");
		// After the cancelled close guard unlocks, CodeMirror must still be editable.
		await editor(viewer).waitFor({ state: "visible", timeout: 10_000 });
		if ((await editor(viewer).textContent()) !== draftText || (await readMarkdownWindows(driver))[0]?.dirty !== true)
			throw new Error("Cancelling dirty close did not preserve the live draft.");
		await driver.app.evaluate(({ app }: MarkdownEvaluationModule) => app.quit());
		await waitFor(async () => (await dialogEvidence(driver)).quitResponses.length === 1, "a dirty-Quit prompt");
		await editor(viewer).waitFor({ state: "visible", timeout: 10_000 });
		if (
			(await editor(viewer).textContent()) !== draftText ||
			JSON.stringify(await projectPaths(page)) !== JSON.stringify(registered)
		)
			throw new Error("Cancelling Quit changed the live draft or interrupted the board runtime.");
		await Promise.all([
			viewer.waitForEvent("close", { timeout: 10_000 }),
			closeMarkdownWindow(driver, identity.id, true),
		]);
		if (!(await readDiskExactly(originalPath, externalText)))
			throw new Error("Discarding the dirty document changed the file on disk.");

		const untitled = await openDocument(driver, () =>
			driver.app.evaluate(({ Menu }: MarkdownEvaluationModule) => {
				const item = Menu.getApplicationMenu()?.getMenuItemById("desktop.markdownNew");
				if (!item?.enabled) throw new Error("Native New Markdown Document menu item is unavailable.");
				item.click(item, undefined, { triggeredByAccelerator: false });
			}),
		);
		const newWindows = await readMarkdownWindows(driver);
		const untitledWindow = newWindows[0];
		if (newWindows.length !== 1 || !untitledWindow || untitledWindow.id === identity.id || untitledWindow.dirty)
			throw new Error("New Markdown did not create a fresh clean document.");
		await untitled.getByRole("heading", { name: "Untitled.md", exact: true }).waitFor({ state: "visible" });
		await typeDocument(untitled, newText);
		await button(untitled, "Save As").click();
		await waitFor(
			async () =>
				(await readDiskExactly(saveAsPath, newText)) && (await readMarkdownWindows(driver))[0]?.dirty === false,
			"exact Save As bytes and a clean document",
		);
		await untitled.getByRole("heading", { name: "created.markdown", exact: true }).waitFor({ state: "visible" });
		const dialogs = await dialogEvidence(driver);
		if (
			dialogs.saveRequests !== 1 ||
			JSON.stringify(dialogs.closeResponses) !== '["Keep Open","Discard Changes"]' ||
			JSON.stringify(dialogs.quitResponses) !== '["Keep Open"]'
		)
			throw new Error("Markdown did not request the expected Save As, dirty-close, and dirty-Quit dialogs.");
		await Promise.all([
			untitled.waitForEvent("close", { timeout: 10_000 }),
			closeMarkdownWindow(driver, untitledWindow.id, false),
		]);
		if ((await dialogEvidence(driver)).closeResponses.length !== dialogs.closeResponses.length)
			throw new Error("A saved Markdown window prompted on close.");
		if ((await readMarkdownWindows(driver)).length !== 0)
			throw new Error("Markdown cleanup found an unexpected duplicate window.");
		if (page.url() !== mainUrl || JSON.stringify(await projectPaths(page)) !== JSON.stringify(registered))
			throw new Error("Standalone Markdown changed the main product route or registered projects.");
		await writeJsonAtomic(join(fixture.manifest.artifactDir, "markdown-document-proof.json"), {
			openFileDelivery: "simulated Electron app.open-file event (warm); not Finder or LaunchServices",
			nativeFocus: "not assessed in hidden mode",
			dialogs: { ...dialogs, presentation: "simulated responses at the Electron native dialog boundary" },
			windowId: identity.id,
			webContentsId: identity.webContentsId,
			standaloneOrigin: MARKDOWN_DOCUMENT_URL,
			isolation,
			outsideRegisteredProjects: true,
			projectRegistrationUnchanged: true,
			exactOriginalSave: true,
			previewRendered: true,
			externalConflictAndDraftPreserved: true,
			duplicateOpenKeptDocument: true,
			cancelledQuitPreservedDraftAndRuntime: true,
			newAndSaveAs: true,
		});
	} catch (error) {
		// Capture the editor's state before local cleanup removes its window.
		await withDesktopDeadline(driver.inspect("markdown-failed"), "Markdown failure inspection", 5_000).catch(
			() => undefined,
		);
		throw error;
	} finally {
		await driver.app.evaluate(({ app, BrowserWindow }: MarkdownEvaluationModule, url) => {
			// Failure cleanup only: do not let an abandoned synthetic draft raise a real modal during Quit.
			for (const window of BrowserWindow.getAllWindows()) {
				if (window.webContents.getURL() === url) window.destroy();
			}
			app.__quarterdeckLabMarkdownDialogs?.restore();
		}, MARKDOWN_DOCUMENT_URL);
	}
}
