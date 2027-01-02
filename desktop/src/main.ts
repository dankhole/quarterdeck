import { randomUUID } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
	app,
	BrowserWindow,
	clipboard,
	dialog,
	ipcMain,
	Menu,
	Notification,
	powerMonitor,
	protocol,
	session,
} from "electron";
import originalFs from "original-fs";
import type { DesktopDiagnosticEvent, DesktopDiagnosticState } from "../../src/core/api/desktop-diagnostics.js";
import type { DesktopStartupFailureMessage } from "../../src/core/api/desktop-runtime-protocol.js";
import type { RuntimeShutdownOutcome } from "../../src/core/api/runtime-shutdown.js";
import { DesktopInstallationError } from "../../src/desktop-install/index.js";
import { desktopApplicationBundleId } from "../../src/desktop-install/receipt.js";
import { isolateWindowsAdmission } from "../../src/desktop-install/windows-admission-isolation.js";
import { type DesktopLaunchAppIdentity, readDesktopLaunchRequest } from "../../src/shared/desktop-launch-contract.js";
import { desktopAppRoot } from "./app-layout.js";
import { DesktopCompareWindows } from "./compare-windows.js";
import { installDesktopAppearance } from "./desktop-appearance.js";
import { createDesktopDiagnostics, type DesktopDiagnostics } from "./desktop-diagnostics.js";
import { DesktopDialogs } from "./desktop-dialogs.js";
import { DesktopHostEffectDispatcher } from "./desktop-host-effects.js";
import { assertDesktopGenerationIdentity, readDesktopLaunchAppIdentity } from "./desktop-launch-identity.js";
import { DesktopLaunchRequests, desktopInstanceRequest, desktopLaunchRefusal } from "./desktop-launch-requests.js";
import { type DesktopStartIntent, navigateDesktopDocument, prepareDesktopRuntimeStart } from "./desktop-navigation.js";
import { openDesktopExternalUrl } from "./desktop-shell-open.js";
import { createDesktopWindow, restoreDesktopWindow } from "./desktop-window.js";
import { createDesktopDiagnosticExporter } from "./diagnostic-export.js";
import { installEditorDraftSave } from "./editor-draft-save.js";
import { DesktopEnvironmentController, type DesktopEnvironmentRefreshResult } from "./environment-controller.js";
import { installDesktopEnvironmentIpc } from "./environment-ipc.js";
import {
	assertSameDesktopInstallation,
	type DesktopInstallationPreflight,
	preflightDesktopInstallation,
} from "./installation-preflight.js";
import { showInstallationProgress } from "./installation-progress.js";
import { type DesktopLaunchConfig, readDesktopLaunchConfig, validateDesktopLaunchRequest } from "./launch-config.js";
import type { DesktopLaunchEnvironmentResult } from "./launch-environment.js";
import { MarkdownOpenRequests } from "./markdown-open-requests.js";
import { DesktopMarkdownWindows } from "./markdown-windows.js";
import { desktopMenuTemplate } from "./native-menus.js";
import { DesktopNotifications } from "./notifications.js";
import { proxyRuntimeRequest } from "./protocol-proxy.js";
import { type DesktopCloseReason, DesktopQuitCoordinator } from "./quit-coordinator.js";
import {
	type ApprovedRenderer,
	DESKTOP_BOOTSTRAP_CHANNEL,
	installRendererAdmission,
	isBootstrapPayload,
	isBootstrapSender,
} from "./renderer-admission.js";
import { DesktopRendererCommands } from "./renderer-commands.js";
import { DesktopRendererRegistry } from "./renderer-registry.js";
import { type RuntimeBundle, readRuntimeBundle } from "./runtime-bundle.js";
import { resolveDesktopRuntimeEnvironment } from "./runtime-environment.js";
import { RuntimeSelection } from "./runtime-selection.js";
import {
	RuntimeStartupError,
	RuntimeSupervisor,
	type RuntimeSupervisorEvidence,
	type SupervisedRuntime,
} from "./runtime-supervisor.js";
import { DESKTOP_ORIGIN, desktopPartition, desktopUrl, isProductPage } from "./security-policy.js";
import {
	canRecoverDesktopSessions,
	DESKTOP_SESSION_RECOVERY_LAB_DIALOG,
	recoverDesktopSessions,
	showDesktopSessionRecoveryMessage,
} from "./session-recovery.js";
import { type DesktopSurface, startupSurface } from "./startup-surface.js";
import { DESKTOP_RELEASE_NOTES_URL, DesktopUpdateController } from "./update-controller.js";
import { installDesktopUpdateIpc } from "./update-ipc.js";
import { bindWindowState } from "./window-state.js";

// Electron's ordinary fs treats app.asar as a virtual directory; package identity
// must read the archive's actual bytes without changing process-wide ASAR policy.
const readDesktopArchive = promisify(originalFs.readFile);

const markdownOpens = new MarkdownOpenRequests();
// Finder can deliver its first Apple event before Electron's ready event or installation preflight.
if (process.platform === "darwin") {
	app.on("open-file", (event, path) => {
		event.preventDefault();
		markdownOpens.accept(path);
	});
}

protocol.registerSchemesAsPrivileged([
	{
		scheme: "app",
		privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
	},
]);

async function launchDesktop(
	launch: DesktopLaunchConfig,
	appIdentity: DesktopLaunchAppIdentity | null,
	{ installation, admission }: DesktopInstallationPreflight,
	closeInstallationProgress: () => void,
	windowsShutdownOrderConfigured: boolean | undefined,
): Promise<void> {
	if (process.platform === "win32") app.setAppUserModelId(desktopApplicationBundleId);
	const showWindow = launch.lab?.showWindow ?? true;
	if (launch.synthetic) {
		// Electron 44.4+ uses this same Chromium switch for its own isolated macOS app tests.
		app.commandLine.appendSwitch("use-mock-keychain");
		if (!showWindow && process.platform === "darwin") app.setActivationPolicy("accessory");
	}
	app.setPath("userData", launch.userDataPath);
	app.setPath("sessionData", launch.userDataPath);
	const launchIdentity = appIdentity ? { ...appIdentity, stateHome: launch.stateHome } : null;
	if (!app.requestSingleInstanceLock({ quarterdeckLaunch: desktopInstanceRequest(launch.request, launchIdentity) })) {
		app.quit();
		return;
	}
	let renderer: ApprovedRenderer | null = null;
	const rendererRegistry = new DesktopRendererRegistry(() => renderer);
	let compareWindows: DesktopCompareWindows | null = null;
	let markdownWindows: DesktopMarkdownWindows | null = null;
	let showInitialBoard: (() => void) | undefined;
	let quitRequestPending = false;
	let supervisor: RuntimeSupervisor | null = null;
	let commands: DesktopRendererCommands | null = null;
	let coordinator: DesktopQuitCoordinator | null = null;
	let diagnostics: DesktopDiagnostics | null = null;
	let notifications: DesktopNotifications | null = null;
	let notificationCleanup = Promise.resolve();
	let exporter: (() => Promise<void>) | null = null;
	let runtimeIdentity: SupervisedRuntime | null = null;
	let bundle: RuntimeBundle | null = null;
	let environment: DesktopLaunchEnvironmentResult | null = null;
	let executableEnvironment: NodeJS.ProcessEnv | null = null;
	let updates: DesktopUpdateController | null = null;
	let appliedDirectories: string[] = [];
	let appliedImportLoginShellEnvironment: boolean | undefined;
	let currentProjectId: string | null = null;
	let runtimeEvidence: RuntimeSupervisorEvidence = {
		phase: "stopped",
		helperPid: null,
		generation: null,
		runtimeOrigin: null,
	};
	let surface: DesktopSurface | "product" = "starting";
	let starting = false;
	let stopping = false;
	let navigating = false;
	let reloading = false;
	let refreshing = false;
	let recovering = false;
	let documentCommitEpoch = 0;
	let shutdownConfirmed = false;
	let loadedGeneration: string | null = null;
	let startupFailureCode: DesktopStartupFailureMessage["code"] = "startup_failed";
	let preparation: Promise<void> | null = null;
	let environmentCleanupUnconfirmed = false;
	const windowsLauncher =
		process.platform === "win32" && installation ? join(installation.appPath, "Quarterdeck.exe") : undefined;
	// Even probing Electron's WinRT presenter would retarget the installed shortcut into this generation.
	const windowsBannerLauncher = admission?.installId ? windowsLauncher : undefined;
	const nativeNotifications = !launch.synthetic && (windowsBannerLauncher !== undefined || Notification.isSupported());
	const selection = new RuntimeSelection({ desktop: true, nativeDialogs: !launch.synthetic, nativeNotifications });
	const getWindow = (): BrowserWindow | null =>
		renderer && !renderer.contents.isDestroyed() ? BrowserWindow.fromWebContents(renderer.contents) : null;
	const record = (event: DesktopDiagnosticEvent): void => {
		diagnostics?.record(event);
	};
	const getDiagnostics = (): DesktopDiagnostics | null => diagnostics;
	const getEnvironment = (): DesktopLaunchEnvironmentResult | null => environment;
	const getRuntimeIdentity = (): SupervisedRuntime | null => runtimeIdentity;
	const flushEvidence = async (): Promise<void> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				getDiagnostics()
					?.flush()
					.catch(() => undefined),
				new Promise<void>((done) => {
					timer = setTimeout(done, 2000);
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	};
	const restoreWindow = (): void => {
		if (!quitRequestPending && !shutdownConfirmed) showInitialBoard?.();
		if (showWindow) {
			restoreDesktopWindow(renderer);
			record({ kind: "lifecycle", action: "window_restored" });
		}
	};
	const dialogs = new DesktopDialogs(getWindow, launch.synthetic, () => {
		const focused = BrowserWindow.getFocusedWindow();
		return markdownWindows?.isDocumentWindow(focused) ? focused : getWindow();
	});
	const checkInstallationForRuntimeWork = async (): Promise<boolean> => {
		if (!installation) return true;
		try {
			const current = await prepareDesktopInstallation(launch);
			assertSameDesktopInstallation({ installation, admission }, current.installation);
			return true;
		} catch (error: unknown) {
			await dialogs.message({
				type: "warning",
				buttons: ["OK"],
				message: "Quarterdeck installation needs repair",
				detail:
					error instanceof DesktopInstallationError
						? error.message
						: "The app could not verify its owning npm package. Quit Quarterdeck, then run quarterdeck desktop install from the owning npm prefix or npm run link from its checkout.",
			});
			return false;
		}
	};
	const hostEffects = new DesktopHostEffectDispatcher({
		getIdentity: () => supervisor?.hostEffectIdentity() ?? null,
		getParentWindow: getWindow,
	});
	const productReady = (): boolean =>
		Boolean(
			renderer?.documentId &&
				loadedGeneration &&
				!renderer.contents.isDestroyed() &&
				isProductPage(renderer.contents.getURL()) &&
				!starting &&
				!stopping &&
				!navigating &&
				!reloading &&
				!refreshing &&
				!recovering &&
				!updates?.isBusy() &&
				!quitRequestPending &&
				!shutdownConfirmed,
		);
	const canUpdate = (): boolean =>
		Boolean(
			coordinator &&
				executableEnvironment &&
				!starting &&
				!stopping &&
				!navigating &&
				!reloading &&
				!refreshing &&
				!recovering &&
				!preparation &&
				!supervisor?.isRecoveryRunning() &&
				!coordinator.isPending() &&
				!coordinator.isNormalQuitPending() &&
				!quitRequestPending &&
				!shutdownConfirmed,
		);
	const connectedProduct = (): boolean => productReady() && renderer?.generation === selection.get()?.generation;
	const launchRequests = new DesktopLaunchRequests(
		launchIdentity,
		(projectPath) => {
			// A Markdown-only window may have deferred board startup during its quit prompt.
			if (!quitRequestPending && !shutdownConfirmed) showInitialBoard?.();
			const runtime = selection.get();
			const availability = commands?.availability();
			if (connectedProduct() && availability?.runtimeConnected && availability.projectLaunchReady === undefined)
				return "unsupported";
			return Boolean(
				runtime &&
					connectedProduct() &&
					commands?.openProject({ runtimeGeneration: runtime.generation, projectPath }),
			);
		},
		(message) => dialog.showErrorBox("Project launch refused", message),
	);
	if (launch.request) launchRequests.accept(launch.request);
	const environmentController = new DesktopEnvironmentController({
		userDataPath: launch.userDataPath,
		getStatus: () => ({
			ownership: supervisor?.isRunning() ? (runtimeIdentity?.ownership ?? "none") : "none",
			source: environment?.source ?? "unresolved",
			failureReason: environment?.source === "fallback" ? environment.failureReason : undefined,
			appliedDirectories,
			appliedImportLoginShellEnvironment,
		}),
		showMessage: (options) => dialogs.message(options),
		showFolders: (options) => dialogs.chooseFolders(options),
		requestRefresh: () => refreshEnvironment(),
		canMutate: () =>
			!starting &&
			!stopping &&
			!navigating &&
			!reloading &&
			!refreshing &&
			!recovering &&
			!supervisor?.isRecoveryRunning() &&
			!coordinator?.isPending() &&
			!updates?.isBusy() &&
			!shutdownConfirmed,
	});
	const rebuildMenu = (): void => {
		const update = updates?.getSnapshot();
		const documentFocused = markdownWindows?.isDocumentWindow(BrowserWindow.getFocusedWindow()) ?? false;
		Menu.setApplicationMenu(
			Menu.buildFromTemplate(
				desktopMenuTemplate({
					appName: app.getName(),
					productReady: productReady(),
					markdown: markdownWindows
						? {
								focused: documentFocused,
								newDocument: () => {
									void markdownWindows?.newDocument();
								},
								openDocument: () => {
									void markdownWindows?.chooseOpen();
								},
								dispatch: (command) => markdownWindows?.dispatch(command),
								showBoard: restoreWindow,
							}
						: undefined,
					availableCommands: commands?.availability()?.commands ?? [],
					runtimeConnected:
						connectedProduct() &&
						commands?.availability()?.runtimeConnected === true &&
						(commands?.availability()?.commands.length ?? 0) > 0,
					updateGuidanceAvailable: installation !== null && !launch.synthetic,
					updateBusy: updates?.isBusy() || update?.phase === "checking" || !canUpdate(),
					updateLabel:
						installation?.owner.kind === "link"
							? "Update from Linked Checkout…"
							: update?.phase === "available"
								? `Update available · v${update.availableVersion}…`
								: update?.phase === "checking"
									? "Checking for Updates…"
									: "Check for Updates…",
					dispatch: (command) => {
						if (productReady() && !markdownWindows?.isDocumentWindow(BrowserWindow.getFocusedWindow()))
							commands?.dispatch(command);
					},
					showUpdateGuidance: () => {
						void updates?.request(update?.phase === "available" ? "details" : "check");
					},
					reloadWindow: () => {
						void reloadWindow();
					},
					runtimeFailed:
						(surface === "runtime_failed" || surface === "renderer_failed") &&
						!starting &&
						!stopping &&
						!navigating &&
						!reloading &&
						!refreshing &&
						!recovering &&
						!updates?.isBusy(),
					restartRuntime: () => {
						void startRuntime("restart");
					},
					exportDiagnostics: exporter
						? () => {
								void exporter?.();
							}
						: undefined,
				}),
			),
		);
	};
	const clearRuntime = (): Promise<void> => {
		try {
			diagnostics?.disconnect();
		} catch {
			/* Diagnostic teardown cannot retain runtime authority or block the final update commit. */
		}
		try {
			if (notifications) {
				notificationCleanup = Promise.allSettled([notificationCleanup, notifications.stop()]).then(() => undefined);
			}
		} catch {
			/* Native presentation cannot retain runtime authority. */
		}
		notifications = null;
		selection.clear();
		compareWindows?.closeAll();
		currentProjectId = null;
		return notificationCleanup;
	};
	const retainStoppedBoard = (): void => {
		// Cleanup can succeed before a final draft check vetoes the transition.
		// Keep that document intact, but revoke its dead transport and enable Restart.
		if (runtimeIdentity && loadedGeneration && (!supervisor?.isRunning() || !selection.get())) {
			surface = "runtime_failed";
			void clearRuntime();
		}
	};
	const navigate = async (url: string, nextSurface?: DesktopSurface): Promise<void> => {
		const current = renderer;
		const product = nextSurface ? undefined : commands;
		if (!current || current.contents.isDestroyed() || navigating || product === null)
			throw new Error("Desktop navigation is unavailable.");
		const previous = {
			generation: current.generation,
			documentId: current.documentId,
			loadedGeneration,
			surface,
			currentProjectId,
			commitEpoch: documentCommitEpoch,
		};
		let restored = false;
		navigating = true;
		if (nextSurface) surface = nextSurface;
		rebuildMenu();
		try {
			await navigateDesktopDocument({
				product,
				load: () => current.contents.loadURL(url),
				stop: () => current.contents.stop(),
				hasCommitted: () =>
					current !== renderer || current.contents.isDestroyed() || documentCommitEpoch !== previous.commitEpoch,
				restoreSurvivingDocument: () => {
					current.generation = previous.generation;
					current.documentId = previous.documentId;
					loadedGeneration = previous.loadedGeneration;
					surface =
						previous.loadedGeneration && selection.get()?.generation !== previous.generation
							? "runtime_failed"
							: previous.surface;
					currentProjectId = previous.currentProjectId;
					restored = true;
				},
				releaseTransition: () => commands?.releasePreflight(),
			});
			if (product) loadedGeneration = current.generation;
		} catch {
			if (!restored) {
				commands?.clearDocument();
				commands?.forgetRetiredNavigation();
				if (renderer === current) {
					current.generation = null;
					current.documentId = null;
					loadedGeneration = null;
					currentProjectId = null;
				}
			}
			throw new Error("Desktop navigation did not complete.");
		} finally {
			navigating = false;
			rebuildMenu();
		}
	};
	const showSurface = async (next: DesktopSurface): Promise<void> => {
		if (renderer && !renderer.contents.isDestroyed()) {
			await navigate(`${DESKTOP_ORIGIN}/__desktop/${next === "starting" ? "startup" : "error"}`, next);
		} else surface = next;
		record({ kind: "lifecycle", action: "surface_changed", surface: next });
		rebuildMenu();
	};
	const loadProduct = async (): Promise<boolean> => {
		const runtime = selection.get();
		if (!renderer || renderer.contents.isDestroyed() || !runtime || stopping || shutdownConfirmed) return false;
		let loaded = false;
		try {
			await navigate(`${DESKTOP_ORIGIN}/`);
			loaded = true;
		} catch {
			record({ kind: "lifecycle", action: "renderer_failed" });
		}
		if (renderer.contents.isDestroyed() || stopping || shutdownConfirmed) return false;
		if (!loaded || runtime !== selection.get()) {
			// Preserve surviving drafts. If the helper exited during navigation, its exit
			// handler could not navigate to the failure surface until this load settled.
			if (loadedGeneration) retainStoppedBoard();
			else {
				const failure = selection.get() === runtime ? "renderer_failed" : "runtime_failed";
				await showSurface(failure).catch(() => undefined);
			}
			return false;
		}
		surface = "product";
		record({ kind: "lifecycle", action: "surface_changed", surface });
		rebuildMenu();
		return true;
	};
	const reloadWindow = async (): Promise<void> => {
		if (!connectedProduct() || navigating || reloading || refreshing || coordinator?.isPending() || updates?.isBusy())
			return;
		const runtime = selection.get();
		reloading = true;
		rebuildMenu();
		try {
			const preflight = await commands?.requestPreflight("reload", true, "navigation");
			if (
				preflight?.decision === "ready" &&
				commands?.isSealValid(preflight) &&
				runtime === selection.get() &&
				!stopping &&
				!shutdownConfirmed
			)
				await loadProduct();
		} catch {
			// An unavailable preflight never authorizes replacing a surviving document.
		} finally {
			commands?.releasePreflight();
			reloading = false;
			rebuildMenu();
			launchRequests.deliver();
		}
	};
	const evidence = (value: RuntimeSupervisorEvidence): void => {
		runtimeEvidence = value;
		record({
			kind: "generation",
			phase: value.phase,
			helperPid: value.helperPid,
			generation: value.generation,
			ownership: runtimeIdentity?.ownership,
		});
		if (!launch.lab) return;
		const path = launch.lab.processEvidencePath;
		const temporary = `${path}.${process.pid}.tmp`;
		try {
			writeFileSync(temporary, `${JSON.stringify({ version: 1, appPid: process.pid, ...value })}\n`, {
				mode: 0o600,
			});
			renameSync(temporary, path);
		} catch {
			/* Lab evidence never controls runtime ownership. */
		}
	};
	const startRuntime = async (intent: DesktopStartIntent = "retry"): Promise<void> => {
		if (
			starting ||
			stopping ||
			navigating ||
			reloading ||
			recovering ||
			supervisor?.isRecoveryRunning() ||
			coordinator?.isPending() ||
			updates?.isBusy() ||
			shutdownConfirmed ||
			(quitRequestPending && intent !== "initial") ||
			!coordinator ||
			!supervisor ||
			environmentCleanupUnconfirmed
		)
			return;
		starting = true;
		rebuildMenu();
		try {
			const action = await prepareDesktopRuntimeStart({
				intent,
				selected: selection.get() !== null,
				supervisor,
				coordinator,
				verifyInstallation: checkInstallationForRuntimeWork,
			});
			if (action === "cancelled" || stopping || shutdownConfirmed || coordinator.isNormalQuitPending()) return;
			if (action === "start") {
				// Drain may outlast the bounded seal. Hold the old document until replacement commits.
				if (loadedGeneration !== null) {
					const reply = await commands?.requestPreflight("reload", true, "navigation");
					if (reply?.decision !== "ready" || !commands?.isSealValid(reply)) return;
				}
				await clearRuntime();
				runtimeIdentity = null;
				await showSurface("starting");
				if (stopping || shutdownConfirmed) return;
				const ready = await supervisor.start();
				if (stopping || shutdownConfirmed) return;
				runtimeIdentity = ready;
				selection.select(ready);
				diagnostics?.connect((payload) => supervisor?.sendDiagnostics(payload) ?? false);
				installNotifications();
			}
			if (!(await loadProduct())) return;
			await diagnostics?.markReady().catch(() => undefined);
			record({ kind: "startup", phase: "ready" });
		} catch (error: unknown) {
			startupFailureCode = error instanceof RuntimeStartupError ? error.code : "startup_failed";
			record({
				kind: "startup",
				phase: "failed",
				failureCode:
					startupFailureCode === "incompatible_runtime"
						? "protocol_incompatible"
						: startupFailureCode === "ownership_unavailable"
							? "ownership_unavailable"
							: "helper_failed",
			});
			if (!stopping && !shutdownConfirmed) {
				await diagnostics?.markFailed();
				if (renderer?.documentId && loadedGeneration && isProductPage(renderer.contents.getURL())) {
					surface = "runtime_failed";
					record({ kind: "lifecycle", action: "surface_changed", surface });
				} else await showSurface("startup_failed").catch(() => undefined);
			}
		} finally {
			commands?.releasePreflight();
			retainStoppedBoard();
			starting = false;
			rebuildMenu();
			launchRequests.deliver();
		}
	};
	const recoverSessions = async (sender: ApprovedRenderer): Promise<void> => {
		if (recovering || !supervisor) return;
		const recoverySupervisor = supervisor;
		const commitEpoch = documentCommitEpoch;
		const isAllowed = (): boolean =>
			canRecoverDesktopSessions({
				surface,
				failureCode: startupFailureCode,
				documentUrl: sender.contents.isDestroyed() ? "" : sender.contents.getURL(),
				senderIsCurrent: sender === renderer && documentCommitEpoch === commitEpoch,
				busy:
					starting ||
					stopping ||
					navigating ||
					reloading ||
					refreshing ||
					Boolean(coordinator?.isPending()) ||
					Boolean(updates?.isBusy()) ||
					shutdownConfirmed ||
					environmentCleanupUnconfirmed ||
					supervisor !== recoverySupervisor ||
					recoverySupervisor.isRecoveryRunning(),
				runtimeRunning: recoverySupervisor.isRunning(),
			});
		if (!isAllowed()) return;
		recovering = true;
		rebuildMenu();
		try {
			await recoverDesktopSessions({
				isAllowed,
				showMessage: (options) =>
					showDesktopSessionRecoveryMessage(options, {
						syntheticLab: launch.synthetic && launch.lab !== null,
						showMessage: (message) => dialogs.message(message),
						labDialog: async (message): Promise<unknown> => {
							const callback: unknown = Reflect.get(app, DESKTOP_SESSION_RECOVERY_LAB_DIALOG);
							return typeof callback === "function" ? await callback(message) : 0;
						},
					}),
				runHelper: async () =>
					(await checkInstallationForRuntimeWork()) && isAllowed()
						? await recoverySupervisor.recoverPriorSessions()
						: "unavailable",
				retryRuntime: async () => {
					recovering = false;
					await startRuntime();
				},
			});
		} finally {
			recovering = false;
			rebuildMenu();
		}
	};
	const createSupervisor = (environmentForHelper: NodeJS.ProcessEnv): RuntimeSupervisor => {
		if (!bundle) throw new Error("Runtime bundle is unavailable.");
		return new RuntimeSupervisor({
			bundle,
			launch,
			environment: environmentForHelper,
			installationAdmission: admission,
			onEvidence: evidence,
			onPrivateMessage: (message, sender) => {
				void hostEffects
					.handleMessage(message, sender)
					.then((result) => {
						if (result && sender.connected) sender.send(result, () => undefined);
					})
					.catch(() => undefined);
			},
			onLateCleanExit: () => {
				// A retry may already be sealing the offline document. Clearing the
				// selection aborts its preflight; let that transition retire it instead.
				if (coordinator?.isPending() || stopping || shutdownConfirmed) return;
				if (loadedGeneration) retainStoppedBoard();
				else void clearRuntime();
				rebuildMenu();
			},
			onUnexpectedExit: () => {
				clearRuntime();
				if (stopping || shutdownConfirmed) return;
				if (renderer && isProductPage(renderer.contents.getURL())) {
					surface = "runtime_failed";
					record({ kind: "lifecycle", action: "surface_changed", surface });
					rebuildMenu();
				} else if (!navigating) void showSurface("runtime_failed").catch(() => undefined);
			},
		});
	};
	const installNotifications = (): void => {
		const runtime = selection.get();
		if (!runtime || !bundle) return;
		notifications?.stop();
		notifications = new DesktopNotifications({
			runtime,
			buildId: bundle.buildId,
			synthetic: launch.synthetic,
			nativeNotifications,
			windowsBannerLauncher,
			isCurrent: () => runtime === selection.get() && !stopping && !shutdownConfirmed,
			onAudioFailure: (eventType) => record({ kind: "notification_audio", eventType, outcome: "failed" }),
			getFocus: () => ({
				focused: Boolean(
					renderer?.documentId &&
						loadedGeneration === runtime.generation &&
						isProductPage(renderer.contents.getURL()) &&
						getWindow()?.isFocused(),
				),
				currentProjectId,
			}),
			onBadge: (count) => {
				if (!launch.synthetic && process.platform === "darwin") app.dock?.setBadge(count > 0 ? String(count) : "");
			},
			onClick: (target) => {
				restoreWindow();
				commands?.notificationTarget({ runtimeGeneration: runtime.generation, ...target });
			},
		});
	};
	const resolveEnvironment = async (): Promise<NodeJS.ProcessEnv> => {
		if (!bundle) throw new Error("Runtime bundle is unavailable.");
		const startedAt = performance.now();
		const resolved = await resolveDesktopRuntimeEnvironment({
			userDataPath: launch.userDataPath,
			nodePath: bundle.nodePath,
			inheritedEnvironment: process.env,
			isolatedLab: launch.synthetic,
		});
		environment = resolved;
		appliedDirectories = resolved.preferences.extraExecutableDirectories;
		appliedImportLoginShellEnvironment = resolved.preferences.importLoginShellEnvironment;
		environmentCleanupUnconfirmed = environment.source === "fallback" && environment.processCleanup === "unconfirmed";
		record({
			kind: "startup",
			phase: "environment_resolved",
			environmentSource: environment.source,
			durationMs: Math.round(performance.now() - startedAt),
			...(environment.source === "fallback"
				? {
						failureCode: "environment_fallback",
						environmentFailureReason: environment.failureReason,
						shellExitedBeforeTimeout: environment.shellExitedBeforeTimeout,
						shellCleanup: environment.processCleanup,
					}
				: {}),
		});
		executableEnvironment = environment.environment;
		return executableEnvironment;
	};
	const refreshEnvironment = async (): Promise<DesktopEnvironmentRefreshResult> => {
		if (
			!coordinator ||
			!bundle ||
			starting ||
			stopping ||
			navigating ||
			reloading ||
			refreshing ||
			recovering ||
			supervisor?.isRecoveryRunning() ||
			coordinator.isPending() ||
			updates?.isBusy() ||
			shutdownConfirmed ||
			runtimeIdentity?.ownership === "attached"
		)
			return "cancelled";
		refreshing = true;
		rebuildMenu();
		try {
			if (!(await checkInstallationForRuntimeWork())) return "cancelled";
			const result = await coordinator.request("restart");
			if (result.kind !== "clean") return "incomplete";
			if (coordinator.isNormalQuitPending() || shutdownConfirmed) return "cancelled";
			if (loadedGeneration) {
				const finalSeal = await commands?.requestPreflight("reload", true, "navigation");
				if (finalSeal?.decision !== "ready" || !commands?.isSealValid(finalSeal)) return "cancelled";
			}
			await clearRuntime();
			runtimeIdentity = null;
			await showSurface("starting");
			commands?.releasePreflight();
			if (stopping || shutdownConfirmed) return "cancelled";
			preparation = (async () => {
				const refreshed = await resolveEnvironment();
				if (!stopping && !shutdownConfirmed && !environmentCleanupUnconfirmed)
					supervisor = createSupervisor(refreshed);
			})();
			await preparation;
			preparation = null;
			if (stopping || shutdownConfirmed) return "cancelled";
			if (environmentCleanupUnconfirmed) {
				await showSurface("startup_failed");
				return "incomplete";
			}
			await startRuntime();
			return selection.get() ? (getRuntimeIdentity()?.ownership === "owned" ? "refreshed" : "cancelled") : "failed";
		} catch {
			preparation = null;
			if (!stopping && !shutdownConfirmed && !loadedGeneration)
				await showSurface("startup_failed").catch(() => undefined);
			return "failed";
		} finally {
			commands?.releasePreflight();
			retainStoppedBoard();
			refreshing = false;
			rebuildMenu();
			launchRequests.deliver();
		}
	};
	const requestQuit = async (reason: DesktopCloseReason): Promise<boolean> => {
		const systemShutdown = reason === "system_shutdown";
		if (systemShutdown) record({ kind: "shutdown", phase: "requested", intent: reason });
		const refuse = (): false => {
			if (systemShutdown) record({ kind: "shutdown", phase: "cancelled", intent: reason });
			return false;
		};
		if (!coordinator || stopping || quitRequestPending || updates?.isBusy()) return refuse();
		// Provisional navigation temporarily clears document authority; no lifecycle action may use that gap.
		if (recovering || supervisor?.isRecoveryRunning() || (systemShutdown && coordinator.isPending())) return refuse();
		if (navigating || reloading || ((refreshing || starting) && loadedGeneration !== null)) {
			if (!systemShutdown) await dialogs.inform("frontend_unavailable");
			return refuse();
		}
		quitRequestPending = true;
		try {
			if (markdownWindows && !(await markdownWindows.beginQuit())) return false;
			// The document prompt can run while the board is finishing a navigation or recovery.
			if (stopping || recovering || supervisor?.isRecoveryRunning() || navigating || reloading) return false;
			if (!systemShutdown) record({ kind: "shutdown", phase: "requested", intent: reason });
			const result = await coordinator.request(reason);
			if (result.kind === "cancelled") {
				retainStoppedBoard();
				// Startup may have unwound while the shutdown refusal dialog was open.
				if (surface === "starting" && !starting && !preparation && !refreshing && !navigating)
					await showSurface("startup_failed").catch(() => undefined);
				if (!systemShutdown) {
					record({ kind: "shutdown", phase: "cancelled", intent: reason });
					// On ordinary Quit, bring a blocked draft review back into view.
					restoreWindow();
				}
				return false;
			}
			stopping = true;
			markdownWindows?.commitQuit();
			shutdownConfirmed = true;
			rebuildMenu();
			if (systemShutdown) {
				// Finalization runs before the coordinator's last seal check. Record the
				// exit decision only after that check, without awaiting a journal write.
				try {
					record({ kind: "shutdown", phase: "completed", intent: reason, exitMode: "clean" });
				} catch {
					/* Evidence cannot veto a verified exit. */
				}
			}
			return true;
		} finally {
			quitRequestPending = false;
			if (!shutdownConfirmed) {
				coordinator.cancelNormalQuit();
				markdownWindows?.cancelQuit();
				if (systemShutdown) record({ kind: "shutdown", phase: "cancelled", intent: reason });
				rebuildMenu();
				launchRequests.deliver();
			}
		}
	};

	app.on("second-instance", (_event, _args, _cwd, additionalData: unknown) => {
		record({ kind: "lifecycle", action: "second_instance" });
		if (!launchIdentity?.installId) restoreWindow();
		if (!additionalData || typeof additionalData !== "object" || Array.isArray(additionalData)) return;
		const envelope = additionalData as Record<string, unknown>;
		if (Object.keys(envelope).length !== 1 || (!launchIdentity?.installId && envelope.quarterdeckLaunch == null))
			return;
		void (async () => {
			const refusal = await launchRequests.acceptSecondInstance(
				envelope.quarterdeckLaunch,
				async (request) => {
					await validateDesktopLaunchRequest(request, launch.lab);
					if (!launchIdentity?.installId) return true;
					return (await checkInstallationForRuntimeWork()) && !stopping && !shutdownConfirmed;
				},
				launchIdentity?.installId ? restoreWindow : undefined,
			);
			if (refusal)
				await dialogs.message({
					type: "warning",
					buttons: ["OK"],
					message: "Desktop launch refused",
					detail: refusal,
				});
		})().catch(() => undefined);
	});
	app.on("activate", (_event, hasVisibleWindows) => {
		record({ kind: "lifecycle", action: "activate" });
		if (
			!markdownOpens.hasPending() &&
			!(hasVisibleWindows && markdownWindows?.hasVisibleDocuments()) &&
			!markdownWindows?.isDocumentWindow(BrowserWindow.getFocusedWindow())
		)
			restoreWindow();
	});
	const guardedQuit = (reason: DesktopCloseReason = "quit"): void => {
		void requestQuit(reason)
			.then((allowed) => {
				if (allowed) app.quit();
			})
			.catch(() => undefined);
	};
	app.on("before-quit", (event) => {
		if (shutdownConfirmed) return;
		event.preventDefault();
		guardedQuit();
	});
	await app.whenReady();
	app.setAboutPanelOptions({
		applicationName: "Quarterdeck",
		applicationVersion: app.getVersion(),
		copyright: "Copyright © 2026 Quarterdeck contributors",
	});
	const partition = desktopPartition(launch.stateHome);
	const desktopSession = session.fromPartition(partition);
	installRendererAdmission(desktopSession, rendererRegistry.get, selection);
	const appearance = installDesktopAppearance({
		ipc: ipcMain,
		userDataPath: launch.userDataPath,
		registry: rendererRegistry,
		getGeneration: () => selection.get()?.generation ?? null,
	});
	compareWindows = new DesktopCompareWindows({
		ipc: ipcMain,
		registry: rendererRegistry,
		selection,
		getMainRenderer: () => renderer,
		canOpen: () => connectedProduct() && !coordinator?.isPending(),
		partition,
		preloadPath: join(import.meta.dirname, "preload.cjs"),
		isSynthetic: launch.synthetic,
		showWindow,
	});
	desktopSession.protocol.handle("app", async (request) => {
		const url = desktopUrl(request.url);
		if (!url) return new Response("Forbidden", { status: 403 });
		if (url.pathname === "/__desktop/startup" || url.pathname === "/__desktop/error")
			return startupSurface(
				surface === "product" ? "starting" : surface,
				environmentCleanupUnconfirmed ? "shell_cleanup_unconfirmed" : startupFailureCode,
			);
		return await proxyRuntimeRequest(request, selection, fetch, { syntheticLaunch: launch.synthetic });
	});
	ipcMain.on(DESKTOP_BOOTSTRAP_CHANNEL, (event, payload: unknown) => {
		const sender = rendererRegistry.get(event.sender.id);
		event.returnValue =
			isBootstrapPayload(payload) &&
			isBootstrapSender(event, sender, selection) &&
			sender?.generation &&
			sender.documentId
				? {
						bootstrap: selection.bootstrap(sender.generation),
						documentId: sender.documentId,
						macWindowFullscreen: sender.getMacWindowFullscreen?.(),
						classicStyle: appearance.getClassicStyle(),
						...(sender.role === "compare" ? { role: "compare" } : {}),
					}
				: null;
	});
	commands = new DesktopRendererCommands(ipcMain, () => renderer, selection, 5000, {
		onAvailability: () => {
			rebuildMenu();
			launchRequests.deliver();
		},
		onContext: (context) => {
			currentProjectId = context.currentProjectId;
			notifications?.refreshFocus();
		},
	});
	const disposeDraftSave = installEditorDraftSave({
		ipc: ipcMain,
		getRenderer: () => renderer,
		choosePath: (request) => dialogs.chooseDraftPath(request),
	});
	const documentLaunch = process.platform === "darwin" && markdownOpens.hasPending() && !launch.request;
	if (process.platform === "darwin") {
		markdownWindows = new DesktopMarkdownWindows({
			ipc: ipcMain,
			session: session.fromPartition("quarterdeck-markdown"),
			assetsPath: join(import.meta.dirname, "markdown"),
			preloadPath: join(import.meta.dirname, "markdown-preload.cjs"),
			showWindow,
			synthetic: launch.synthetic,
			syntheticRoot: launch.lab?.tempRoot,
			onFocusChanged: rebuildMenu,
		});
	}
	const createWindow = (): void => {
		renderer = createDesktopWindow({
			partition,
			preloadPath: join(import.meta.dirname, "preload.cjs"),
			isSynthetic: launch.synthetic,
			showWindow: showWindow && !documentLaunch,
			integratedTitleBar: !appearance.getClassicStyle(),
			...(windowsLauncher && {
				windowsAppDetails: {
					appId: desktopApplicationBundleId,
					appIconPath: windowsLauncher,
					relaunchCommand: `"${windowsLauncher}"`,
					relaunchDisplayName: "Quarterdeck",
				},
			}),
			isQuitting: () => shutdownConfirmed,
			closeBehavior: process.platform === "win32" ? "quit" : "hide",
			onQuitRequested: guardedQuit,
			onSurfaceAction: (action, sender) => {
				if (
					sender !== renderer ||
					sender.contents.isDestroyed() ||
					sender.contents.getURL() !== `${DESKTOP_ORIGIN}/__desktop/error`
				)
					return;
				if (action === "recover") {
					void recoverSessions(sender).catch(() => undefined);
					return;
				}
				if (
					(action === "reload" && surface === "renderer_failed") ||
					(action === "retry" && (surface === "runtime_failed" || surface === "startup_failed"))
				)
					void startRuntime("retry");
			},
			onDocumentNavigation: () => {
				void reloadWindow();
			},
			onRendererFailed: () => {
				record({ kind: "lifecycle", action: "renderer_failed" });
				// A crash ends the old document's lifetime even when WebContents survives.
				documentCommitEpoch += 1;
				commands?.clearDocument();
				commands?.forgetRetiredNavigation();
				if (renderer) {
					renderer.generation = null;
					renderer.documentId = null;
				}
				loadedGeneration = null;
				currentProjectId = null;
				surface = selection.get() ? "renderer_failed" : "runtime_failed";
				if (navigating) {
					try {
						renderer?.contents.stop();
					} catch {
						/* A destroyed renderer has no live navigation. */
					}
				} else void showSurface(surface).catch(() => undefined);
			},
		});
		renderer.contents.on("did-start-navigation", (event) => {
			if (!event.isMainFrame || event.isSameDocument || !renderer) return;
			commands?.clearDocument();
			renderer.generation = null;
			renderer.documentId = null;
			loadedGeneration = null;
			currentProjectId = null;
			const runtime = selection.get();
			if (runtime && isProductPage(event.url) && !stopping && !shutdownConfirmed) {
				renderer.generation = runtime.generation;
				renderer.documentId = randomUUID();
			}
		});
		renderer.contents.on("did-navigate", () => {
			documentCommitEpoch += 1;
			commands?.forgetRetiredNavigation();
		});
		const window = getWindow();
		if (window) {
			bindWindowState(window, join(launch.userDataPath, "window-state.json"), { deferUntilShown: documentLaunch });
			window.on("focus", () => {
				notifications?.refreshFocus();
				if (markdownWindows) rebuildMenu();
			});
			window.on("blur", () => notifications?.refreshFocus());
			window.on("hide", () => {
				record({ kind: "lifecycle", action: "window_hidden" });
				notifications?.refreshFocus();
			});
		}
	};
	createWindow();
	closeInstallationProgress();
	coordinator = new DesktopQuitCoordinator({
		needsFrontendPreflight: () => loadedGeneration !== null,
		cleanupState: () =>
			supervisor?.isRunning()
				? runtimeIdentity
					? supervisor.exitCleanupState()
					: "not_started"
				: environmentCleanupUnconfirmed
					? "unconfirmed"
					: (supervisor?.exitCleanupState() ?? "not_started"),
		canForceQuit: () =>
			supervisor?.isRunning()
				? supervisor.canForceQuit()
				: environmentCleanupUnconfirmed || (supervisor?.canForceQuit() ?? false),
		preflight: async (reason, seal) =>
			(await commands?.requestPreflight(
				reason === "restart" ? "reload" : reason === "system_shutdown" ? "quit" : reason,
				seal,
			)) ?? null,
		isSealValid: (response) => commands?.isSealValid(response) ?? false,
		releasePreflight: () => commands?.releasePreflight(),
		getSummary: async () => {
			const result = await supervisor?.control("get-quit-summary");
			return result?.method === "get-quit-summary" ? result : null;
		},
		stop: async () => {
			await preparation;
			const outcome =
				(await supervisor?.stop()) ??
				({ status: "clean", safeToExit: true, safeToReleaseOwnership: true } as const);
			const actual: RuntimeShutdownOutcome =
				outcome.status === "clean" && environmentCleanupUnconfirmed
					? {
							status: "incomplete",
							safeToExit: false,
							safeToReleaseOwnership: false,
							reasons: ["processes_unconfirmed"],
						}
					: outcome;
			record({ kind: "shutdown", phase: actual.status === "clean" ? "completed" : "failed", outcome: actual });
			return actual;
		},
		confirmSessions: (summary, reason) => dialogs.confirmSessions(summary, reason),
		confirmUnconfirmedExit: () => dialogs.confirmUnconfirmedExit(),
		inform: (reason) => dialogs.inform(reason),
		finalize: async (result, reason) => {
			// Notification teardown may outlast the draft lease. Drain it before
			// the coordinator's final seal check, not between approval and app.quit().
			if (reason !== "restart" || coordinator?.isNormalQuitPending()) await clearRuntime();
			try {
				if (reason !== "system_shutdown")
					record({
						kind: "shutdown",
						phase: "completed",
						intent: reason === "restart" ? "retry" : reason,
						exitMode: result.kind === "clean" ? "clean" : "forced_unconfirmed",
					});
				await flushEvidence();
			} catch {
				/* Evidence cannot reverse verified process cleanup. */
			}
		},
		onStopping: (value) => {
			stopping = value;
			rebuildMenu();
		},
	});
	const updateController = new DesktopUpdateController({
		installation,
		installedVersion: app.getVersion(),
		synthetic: launch.synthetic,
		dialogs,
		clipboard,
		openReleaseNotes: () => openDesktopExternalUrl(DESKTOP_RELEASE_NOTES_URL),
		getEnvironment: () => executableEnvironment,
		canTransition: canUpdate,
		requestQuit: async (authorize) => {
			if (!coordinator || !canUpdate() || (markdownWindows && !(await markdownWindows.beginQuit())))
				return { kind: "cancelled" };
			if (!canUpdate()) return { kind: "cancelled" };
			record({ kind: "shutdown", phase: "requested", intent: "update" });
			return await coordinator.request("update", async () => {
				if (admission?.installId && !(await checkInstallationForRuntimeWork()))
					throw new Error("The selected desktop installation changed before update.");
				await authorize();
			});
		},
		onCancelledQuit: () => {
			markdownWindows?.cancelQuit();
			retainStoppedBoard();
			try {
				commands?.releasePreflight();
			} catch {
				/* A retired document cannot prevent runtime recovery. */
			}
			record({ kind: "shutdown", phase: "cancelled", intent: "update" });
			if (!markdownWindows?.isDocumentWindow(BrowserWindow.getFocusedWindow())) restoreWindow();
		},
		quit: () => {
			markdownWindows?.commitQuit();
			shutdownConfirmed = true;
			app.quit();
		},
	});
	updates = updateController;
	updateController.subscribe(() => rebuildMenu());
	updateController.subscribeToIdle(() => launchRequests.deliver());
	const disposeUpdateIpc = installDesktopUpdateIpc({
		ipc: ipcMain,
		getRenderer: () => renderer,
		getSnapshot: () => updateController.getSnapshot(),
		subscribe: (listener) => updateController.subscribe(listener),
		request: (intent) => updateController.request(intent),
	});
	const disposeEnvironmentIpc = installDesktopEnvironmentIpc({
		ipc: ipcMain,
		getRenderer: () => renderer,
		controller: environmentController,
	});
	app.once("will-quit", () => {
		markdownWindows?.dispose();
		compareWindows?.dispose();
		updates?.dispose();
		disposeUpdateIpc();
		disposeEnvironmentIpc();
		commands?.dispose();
		disposeDraftSave();
		appearance.dispose();
		hostEffects.dispose();
		notifications?.stop();
		void diagnostics?.close();
	});
	powerMonitor.on("suspend", () => record({ kind: "lifecycle", action: "sleep" }));
	powerMonitor.on("resume", () => record({ kind: "lifecycle", action: "wake" }));
	// A cold Finder open can edit and quit without booting a project runtime. If the user
	// asks for the board (or a CLI launch arrives), continue through its existing startup.
	const initialBoard = documentLaunch
		? new Promise<void>((show) => {
				showInitialBoard = show;
			})
		: null;
	if (markdownWindows) {
		const documents = markdownWindows;
		let revealBoardIfOpenFails = documentLaunch;
		markdownOpens.attach(
			(path) => documents.open(path),
			() => {
				if (revealBoardIfOpenFails && !documents.hasDocuments() && !quitRequestPending && !shutdownConfirmed)
					restoreWindow();
				revealBoardIfOpenFails = false;
			},
		);
	}
	if (initialBoard) {
		rebuildMenu();
		await initialBoard;
		showInitialBoard = undefined;
	}
	if (stopping || shutdownConfirmed) return;
	try {
		await showSurface("starting");
		if (stopping || shutdownConfirmed) return;
		preparation = (async () => {
			diagnostics = await createDesktopDiagnostics({
				stateHome: launch.stateHome,
				quarterdeckVersion: app.getVersion(),
				getState: (): DesktopDiagnosticState => ({
					surface,
					quitting: stopping || shutdownConfirmed,
					window: {
						present: getWindow() !== null,
						visible: getWindow()?.isVisible() ?? false,
						focused: getWindow()?.isFocused() ?? false,
					},
					runtime: {
						phase: supervisor ? runtimeEvidence.phase : "not_started",
						helperPid: runtimeEvidence.helperPid,
						generation: runtimeEvidence.generation,
						ownership: runtimeIdentity?.ownership ?? null,
					},
					update: {
						phase:
							updates?.getSnapshot().phase === "disabled"
								? "disabled"
								: updates?.getSnapshot().phase === "checking"
									? "checking"
									: updates?.getSnapshot().phase === "failed"
										? "error"
										: updates?.isBusy()
											? "restarting"
											: "idle",
						pending: updates?.isBusy() ?? false,
						reason: launch.synthetic ? "synthetic" : "npm_managed",
					},
				}),
			});
			record({ kind: "startup", phase: "configured", windowsShutdownOrderConfigured });
			record({ kind: "lifecycle", action: "window_created" });
			const exportAction = createDesktopDiagnosticExporter({
				stateHome: launch.stateHome,
				desktopInstanceId: diagnostics.instanceId,
				flushDesktop: () => diagnostics?.flush() ?? Promise.resolve(),
				getRuntime: () => {
					const runtime = selection.get();
					return runtime && runtimeIdentity
						? {
								diagnosticInstanceId: runtimeIdentity.diagnosticInstanceId,
								origin: runtime.origin,
								generation: runtime.generation,
								ownership: runtimeIdentity.ownership,
							}
						: null;
				},
				chooseParentDirectory: async () =>
					(
						await dialogs.chooseFolders({
							title: "Export Quarterdeck diagnostics",
							buttonLabel: "Export Here",
							properties: ["openDirectory", "createDirectory"],
						})
					)?.[0] ?? null,
			});
			exporter = async () => {
				const result = await exportAction();
				if (result.status === "cancelled") return;
				await dialogs.message({
					type: result.status === "exported" ? "info" : "warning",
					buttons: ["OK"],
					message: result.status === "exported" ? "Diagnostics exported" : "Diagnostics could not be exported",
					detail:
						result.status === "exported"
							? `${result.source === "desktop" ? "The bundle contains app evidence; the runtime was unavailable or owned by the CLI." : "The bundle contains the selected runtime and app evidence."}${result.partial ? " Some evidence was unavailable." : ""}\n\n${result.path}`
							: "Choose a writable destination and retry while the app remains open.",
				});
			};
			const resourceRoot = app.isPackaged
				? join(process.resourcesPath, "runtime")
				: resolve(import.meta.dirname, "..", ".stage", process.arch, "runtime");
			bundle = readRuntimeBundle(resourceRoot, app.getVersion(), process.arch, process.platform);
			if (admission?.installId && (bundle.root !== resourceRoot || bundle.buildId !== appIdentity?.buildId))
				throw new Error("The bundled runtime changed after installation validation.");
			record({ kind: "startup", phase: "bundle_validated" });
			const environmentForHelper = await resolveEnvironment();
			if (stopping || shutdownConfirmed || environmentCleanupUnconfirmed) return;
			supervisor = createSupervisor(environmentForHelper);
		})();
		await preparation;
		preparation = null;
		if (stopping || shutdownConfirmed) return;
		if (environmentCleanupUnconfirmed) {
			await showSurface("startup_failed");
			return;
		}
		// This launch already verified the pair under native shared admission.
		// Explicit retries and restarts still check it again.
		await startRuntime("initial");
		// The workspace shows a nonblocking link to Runtime environment. Keep native recovery
		// for failed startup, when the user cannot reach Settings.
		if (
			getEnvironment()?.source === "fallback" &&
			!connectedProduct() &&
			!stopping &&
			!shutdownConfirmed &&
			!launch.synthetic
		)
			void environmentController.open();
	} catch {
		preparation = null;
		record({ kind: "startup", phase: "failed", failureCode: "bundle_invalid" });
		if (!stopping && !shutdownConfirmed) {
			await getDiagnostics()
				?.markFailed()
				.catch(() => undefined);
			// A failed board renderer must not tear down live standalone editors.
			await showSurface("startup_failed").catch(() => undefined);
		}
	} finally {
		updateController.start();
	}
}

async function prepareDesktopInstallation(launch: DesktopLaunchConfig) {
	const request = launch.request;
	const preflight = app.isPackaged
		? await preflightDesktopInstallation({
				appPath: desktopAppRoot(app.getAppPath()),
				version: app.getVersion(),
				synthetic: launch.synthetic,
				...(launch.lab ? { syntheticRoot: launch.lab.tempRoot } : {}),
			})
		: { installation: null, admission: null };
	const resourceRoot = app.isPackaged
		? join(process.resourcesPath, "runtime")
		: resolve(import.meta.dirname, "..", ".stage", process.arch, "runtime");
	const appIdentity = app.isPackaged
		? await readDesktopLaunchAppIdentity(
				app.getAppPath(),
				resourceRoot,
				app.getVersion(),
				process.arch,
				readDesktopArchive,
			).catch(() => null)
		: null;
	if (preflight.installation?.physicalAppPath)
		assertDesktopGenerationIdentity(preflight.installation, appIdentity, process.execPath);
	if (request) {
		const refusal = desktopLaunchRefusal(
			request,
			appIdentity ? { ...appIdentity, stateHome: request.stateHome } : null,
		);
		if (refusal) throw new Error(refusal);
	}
	return { appIdentity, installation: preflight };
}

function refuseDesktopLaunch(error: unknown): void {
	dialog.showErrorBox(
		"Desktop launch refused",
		error instanceof DesktopInstallationError ||
			(error instanceof Error &&
				(error.message.startsWith("The running Quarterdeck app") ||
					error.message.startsWith("A different Quarterdeck app")))
			? error.message
			: `Quarterdeck desktop could not validate its launch configuration. Run quarterdeck --desktop again, or reopen the app from ${process.platform === "win32" ? "the Start menu" : "Finder"}.`,
	);
	console.error("Quarterdeck desktop could not initialize its launch configuration.");
	app.exit(1);
}

// Hold Electron's ready event only until the canonical profile is known.
const launchConfig = await (async () => {
	const request = readDesktopLaunchRequest(process.argv);
	return readDesktopLaunchConfig(process.env.QUARTERDECK_DESKTOP_LAB_CONFIG, app.getPath("userData"), request);
})().catch((error: unknown) => {
	refuseDesktopLaunch(error);
	return null;
});
if (launchConfig) {
	app.setPath("userData", launchConfig.userDataPath);
	app.setPath("sessionData", launchConfig.userDataPath);
	const prepare = async () => {
		let closeProgress: () => void = () => {};
		try {
			const { appIdentity, installation } = await prepareDesktopInstallation(launchConfig);
			const selected = installation.installation;
			let windowsShutdownOrderConfigured: boolean | undefined;
			if (selected?.physicalAppPath) {
				// Even the progress renderer must not start before the inherited
				// descriptor has been restricted to explicit helper handoffs.
				windowsShutdownOrderConfigured = await isolateWindowsAdmission(
					selected.physicalAppPath,
					selected.windowsAdmissionIsolationSha256,
					198,
				);
				if (!launchConfig.synthetic) closeProgress = showInstallationProgress();
			}
			void launchDesktop(
				launchConfig,
				appIdentity,
				installation,
				closeProgress,
				windowsShutdownOrderConfigured,
			).catch((error: unknown) => {
				closeProgress();
				refuseDesktopLaunch(error);
			});
		} catch (error) {
			closeProgress();
			refuseDesktopLaunch(error);
		}
	};
	if (process.platform === "win32") void prepare();
	else await prepare();
}
