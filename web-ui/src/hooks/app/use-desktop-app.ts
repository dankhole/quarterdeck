import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { showAppToast } from "@/components/app-toaster";
import { getDesktopFileEditorRecoveryCommitStatus } from "@/hooks/git/desktop-file-editor-recovery";
import {
	getFileEditorDrafts,
	setFileEditorReviewTarget,
	subscribeFileEditorCache,
} from "@/hooks/git/file-editor-cache";
import { getRuntimeEnvironment } from "@/runtime/runtime-environment";
import type { RuntimeProjectNotificationStateMap } from "@/runtime/runtime-notification-projects";
import {
	type DesktopNotificationNavigation,
	desktopProjectOpenRequestSchema,
	desktopQuitPreflightRequestSchema,
} from "../../../../src/shared/desktop-bridge-contract";
import {
	type DesktopAppHandlers,
	deriveAppCommandAvailability,
	deriveDesktopFrontendStatus,
	dispatchDesktopAppCommand,
	parseDesktopNotificationTarget,
	resolveDesktopQuitPreflight,
} from "./desktop-app";
import { getDesktopProtectedDraftLabels } from "./desktop-draft-protection";
import { DesktopTransitionFreeze } from "./desktop-transition-freeze";

export interface UseDesktopAppInput {
	handlers: DesktopAppHandlers;
	projectActionsEnabled: boolean;
	runtimeConnected: boolean;
	selectedTask?: boolean;
	onboarding?: boolean;
	currentProjectId?: string | null;
	onNotificationTarget?: (target: DesktopNotificationNavigation) => void;
	onTransitionSealed?: () => void;
	notificationProjects: RuntimeProjectNotificationStateMap;
	/** Open task draft editors require their ordinary save or cancel flow. */
	taskDraftCount: number;
	openProjectByPath?: (path: string, canNavigate: () => boolean) => Promise<void>;
	cancelPendingProjectOpen?: () => void;
}

function desktopFileProjectLaunchReady(): boolean {
	const recovery = getDesktopFileEditorRecoveryCommitStatus();
	return recovery.ready || recovery.problem !== null || getFileEditorDrafts(null).length > 0;
}

export function useDesktopApp(input: UseDesktopAppInput): boolean {
	const fileProjectLaunchReady = useSyncExternalStore(
		subscribeFileEditorCache,
		desktopFileProjectLaunchReady,
		desktopFileProjectLaunchReady,
	);
	const [frozen, setFrozen] = useState(false);
	const latest = useRef(input);
	latest.current = input;
	const projectLaunch = useRef(0);
	useLayoutEffect(() => {
		if (!input.runtimeConnected || input.onboarding) {
			projectLaunch.current++;
			latest.current.cancelPendingProjectOpen?.();
		}
	}, [input.runtimeConnected, input.onboarding]);
	useEffect(() => {
		const environment = getRuntimeEnvironment();
		const bridge = window.quarterdeckDesktop;
		let subscribed = true;
		const freeze = new DesktopTransitionFreeze(setFrozen);
		const offCommand = bridge?.onCommand?.((command) => {
			if (freeze.active) return;
			const current = latest.current;
			dispatchDesktopAppCommand(
				command,
				environment.runtimeGeneration,
				current.handlers,
				deriveAppCommandAvailability({
					...current,
					selectedTask: current.selectedTask ?? false,
					onboarding: current.onboarding ?? false,
				}),
			);
		});
		const offOpenProject = bridge?.onOpenProject?.((request) => {
			const parsed = desktopProjectOpenRequestSchema.safeParse(request);
			if (!parsed.success || parsed.data.runtimeGeneration !== environment.runtimeGeneration) return;
			// Even a newer launch refused for dirty work supersedes a pending registration.
			const launch = ++projectLaunch.current;
			const canNavigate = (): boolean => {
				if (launch !== projectLaunch.current) return false;
				const current = latest.current;
				if (!subscribed || freeze.active || !current.runtimeConnected || current.onboarding) return false;
				const files = getFileEditorDrafts(null);
				if (
					files.length > 0 ||
					current.taskDraftCount > 0 ||
					getDesktopProtectedDraftLabels().length > 0 ||
					!getDesktopFileEditorRecoveryCommitStatus().ready
				) {
					if (files.length > 0) setFileEditorReviewTarget("all");
					showAppToast({
						intent: "warning",
						message:
							"Save or cancel your unsaved work, then run quarterdeck --desktop again to open this project.",
						timeout: 7_000,
					});
					return false;
				}
				return true;
			};
			if (canNavigate()) void latest.current.openProjectByPath?.(parsed.data.projectPath, canNavigate);
			else latest.current.cancelPendingProjectOpen?.();
		});
		const offNotification = bridge?.onNotificationTarget?.((target) => {
			const current = latest.current;
			if (freeze.active || current.onboarding || !current.runtimeConnected) return;
			const request = parseDesktopNotificationTarget(target, environment.runtimeGeneration);
			if (request) current.onNotificationTarget?.(request);
		});
		const offPreflight = bridge?.onQuitPreflight?.((request) => {
			const current = latest.current;
			const fileDrafts = getFileEditorDrafts(null);
			const protectedDraftLabels = getDesktopProtectedDraftLabels();
			const status = deriveDesktopFrontendStatus(
				current.notificationProjects,
				fileDrafts.length + current.taskDraftCount + protectedDraftLabels.length,
				current.runtimeConnected,
			);
			const recovery = getDesktopFileEditorRecoveryCommitStatus();
			const response = resolveDesktopQuitPreflight(request, environment.runtimeGeneration, status, recovery.ready);
			if (!response) return;
			const parsed = desktopQuitPreflightRequestSchema.safeParse(request);
			if (response.decision === "ready" && parsed.success && !freeze.seal(parsed.data))
				response.decision = "blocked";
			if (freeze.active) {
				projectLaunch.current++;
				current.cancelPendingProjectOpen?.();
				current.onTransitionSealed?.();
			}
			if (!recovery.ready)
				showAppToast({
					intent: "warning",
					message: recovery.problem
						? "Recovery storage is not ready. Retry recovery, save or export your work, and resolve the storage problem before continuing."
						: "Wait for file recovery storage to finish loading or saving before continuing.",
					timeout: 6_000,
				});
			if (fileDrafts.length > 0) setFileEditorReviewTarget("all");
			if (current.taskDraftCount > 0)
				showAppToast({
					intent: "warning",
					message: "Save or cancel your task draft before continuing.",
					timeout: 6_000,
				});
			if (protectedDraftLabels.length > 0)
				showAppToast({
					intent: "warning",
					message: `Save or cancel ${protectedDraftLabels.join(" and ")} before continuing.`,
					timeout: 6_000,
				});
			bridge?.respondQuitPreflight?.(response);
		});
		const offRelease = bridge?.onPreflightReleased?.((release) => freeze.acceptRelease(release));
		return () => {
			subscribed = false;
			bridge?.publishCommandAvailability?.({
				runtimeGeneration: environment.runtimeGeneration,
				runtimeConnected: false,
				commands: [],
			});
			offCommand?.();
			offOpenProject?.();
			offNotification?.();
			offPreflight?.();
			offRelease?.();
			freeze.release();
		};
	}, []);
	useEffect(() => {
		window.quarterdeckDesktop?.reportNotificationContext?.({
			currentProjectId: input.runtimeConnected ? (input.currentProjectId ?? null) : null,
		});
	}, [input.currentProjectId, input.runtimeConnected]);
	const commands = deriveAppCommandAvailability({
		...input,
		selectedTask: input.selectedTask ?? false,
		onboarding: input.onboarding ?? false,
		frozen,
	});
	const commandKey = commands.join(",");
	// Clean initial recovery loading may outlast runtime startup. Known dirty work
	// and storage errors must instead receive and refuse one intent immediately.
	const projectLaunchReady =
		fileProjectLaunchReady || input.taskDraftCount > 0 || getDesktopProtectedDraftLabels().length > 0;
	useEffect(() => {
		const environment = getRuntimeEnvironment();
		window.quarterdeckDesktop?.publishCommandAvailability?.({
			runtimeGeneration: environment.runtimeGeneration,
			runtimeConnected: input.runtimeConnected,
			commands: deriveAppCommandAvailability({
				...latest.current,
				selectedTask: latest.current.selectedTask ?? false,
				onboarding: latest.current.onboarding ?? false,
				frozen,
			}),
			...(window.quarterdeckDesktop?.onOpenProject && latest.current.openProjectByPath
				? { projectLaunchReady }
				: {}),
		});
	}, [commandKey, frozen, input.runtimeConnected, input.openProjectByPath, projectLaunchReady]);

	return frozen;
}
