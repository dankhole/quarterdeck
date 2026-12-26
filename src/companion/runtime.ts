import { randomUUID } from "node:crypto";
import type { ConversationReadService } from "../conversation/conversation-read-service.js";
import { KeyedOperationCoordinator, type RuntimeProjectStateResponse } from "../core";
import { type AppThemeId, DEFAULT_APP_THEME } from "../core/app-themes.js";
import type { ProjectTaskLifecycleService } from "../server/project-task-lifecycle-service";
import type { ProjectBoardCommandService } from "../state";
import { fingerprintBoardCommandPayload } from "../state/legacy-backlog-command-receipts";
import { replayProjectBoardCommand } from "../state/project-state";
import type { TerminalSessionManager } from "../terminal";
import type { RuntimeTrpcContext, RuntimeTrpcProjectScope } from "../trpc/app-router-context";
import type { MobileLaunchCatalogSource } from "./mobile-launch-options.js";
import {
	type MobileGrant,
	MobileRuntimeDomain,
	type MobileRuntimeDomainDependencies,
} from "./mobile-runtime-domain.js";
import { RelayGateway } from "./relay-gateway.js";
import type { RelayDial } from "./relay-readiness.js";

interface Project {
	projectId: string;
	repoPath: string;
	displayName?: string;
}
interface Dependencies {
	preference: { enabled: boolean; save(enabled: boolean): Promise<void> };
	relayDial?: RelayDial;
	loadProject(id: string): Promise<Project | null>;
	listProjects(): Promise<readonly Project[]>;
	runProjectOperation: RuntimeTrpcContext["runProjectOperation"];
	loadState(id: string): Promise<RuntimeProjectStateResponse>;
	loadActivityState?: MobileRuntimeDomainDependencies["loadActivityState"];
	peekTaskUncommittedChanges?: MobileRuntimeDomainDependencies["peekTaskUncommittedChanges"];
	conversationReads?: Pick<ConversationReadService, "readRecent">;
	/** Project-scoped picker metadata; passive reads must not spawn a provider. */
	mobileLaunchCatalog?: MobileLaunchCatalogSource;
	liveSettings?: MobileRuntimeDomainDependencies["liveSettings"];
	boardCommands: Pick<ProjectBoardCommandService, "execute">;
	lifecycle: {
		execute(...args: Parameters<ProjectTaskLifecycleService["execute"]>): Promise<{ ok: boolean }>;
		getOperation?(
			...args: Parameters<ProjectTaskLifecycleService["getOperation"]>
		): ReturnType<ProjectTaskLifecycleService["getOperation"]>;
	};
	getTerminalManager(scope: RuntimeTrpcProjectScope): Promise<TerminalSessionManager>;
	sendInput(
		scope: RuntimeTrpcProjectScope,
		input: {
			taskId: string;
			text: string;
			appendNewline: boolean;
			intent: "write" | "submit";
			sessionInstanceId: string;
		},
		assertGrant: () => void,
	): Promise<{ ok: boolean }>;
	isClosing(): boolean;
	/** Runtime-owned presentation changes; a hint only asks the phone to read again. */
	subscribeMobileChanges?: (notify: () => void) => () => void;
}

export function createCompanionRuntime(deps: Dependencies) {
	// Pairing generations change with ephemeral rooms; an observed preference must
	// still be safe to switch off while a Pair request is opening its socket.
	let preferenceGeneration = randomUUID();
	let preferenceSaveFailed = false;
	let closing = false;
	let theme: AppThemeId = DEFAULT_APP_THEME;
	const mobile = new MobileRuntimeDomain({
		getTheme: () => theme,
		listProjects: deps.listProjects,
		loadProject: deps.loadProject,
		runProjectOperation: deps.runProjectOperation,
		loadState: deps.loadState,
		loadActivityState: deps.loadActivityState,
		peekTaskUncommittedChanges: deps.peekTaskUncommittedChanges,
		conversationReads: deps.conversationReads,
		mobileLaunchCatalog: deps.mobileLaunchCatalog,
		liveSettings: deps.liveSettings,
		boardCommands: deps.boardCommands,
		findBoardReceipt: async (scope, commandId, command) => {
			const state = await deps.loadState(scope.projectId);
			const receipt = await replayProjectBoardCommand(scope.projectPath, state.sessions, {
				commandId,
				fingerprint: fingerprintBoardCommandPayload([command]),
			});
			return receipt ? { acceptedChange: receipt.acceptedChange } : null;
		},
		lifecycle: {
			execute: async (...args) =>
				(await deps.lifecycle.execute(...args)) as Awaited<ReturnType<ProjectTaskLifecycleService["execute"]>>,
			getOperation: deps.lifecycle.getOperation?.bind(deps.lifecycle),
		},
		getTerminalManager: deps.getTerminalManager,
		sendInput: deps.sendInput,
		isClosing: deps.isClosing,
	});
	const mobileGrants = new Map<string, MobileGrant>();
	const relay = new RelayGateway(
		{
			request: async (request, assertPhone, relayGrantId) => {
				assertPhone();
				let grant = mobileGrants.get(relayGrantId);
				if (!grant) {
					grant = mobile.createGrant();
					mobileGrants.set(relayGrantId, grant);
				}
				const response = await mobile.dispatch({ ...grant, assertAdmission: assertPhone }, request);
				assertPhone();
				return response;
			},
			onGrantInvalidated: (relayGrantId) => {
				const grant = mobileGrants.get(relayGrantId);
				if (grant) mobile.revokeGrant(grant);
				mobileGrants.delete(relayGrantId);
			},
		},
		undefined,
		deps.relayDial,
	);
	const unsubscribeMobileChanges = deps.subscribeMobileChanges?.(() => relay.notifyMobileChange());
	const coordinator = new KeyedOperationCoordinator();
	function assertOpen() {
		if (closing || deps.isClosing()) throw new Error("Companion request expired.");
	}
	if (deps.preference.enabled) relay.enable(relay.status());
	const status = () => {
		const value = relay.status();
		return {
			...value,
			preferenceGeneration,
			preferenceSaveFailed,
			transport: value.enabled ? ("relay" as const) : undefined,
		};
	};
	async function setPreference(enabled: boolean, generation: string) {
		assertOpen();
		if (generation !== preferenceGeneration) throw new Error("Companion preference changed. Refresh and try again.");
		const requested = randomUUID();
		preferenceGeneration = requested;
		preferenceSaveFailed = false;
		// Off takes effect before any disk or network await, even if an earlier write is pending.
		if (!enabled) relay.shutdown();
		await coordinator.run("preference", async () => {
			try {
				await deps.preference.save(enabled);
			} catch {
				if (requested === preferenceGeneration) {
					preferenceSaveFailed = true;
					relay.shutdown();
				}
				throw new Error("Could not save the companion preference. Companion is off for this runtime.");
			}
			if (requested !== preferenceGeneration || closing || deps.isClosing()) return;
			if (enabled && !relay.status().enabled) relay.enable(relay.status());
		});
		return status();
	}
	const management = {
		status,
		setTheme(next: AppThemeId) {
			assertOpen();
			if (theme === next) return;
			theme = next;
			relay.notifyMobileChange();
		},
		enable: async (input: { generation: string; transport: "relay" }) => {
			if (
				input.transport !== "relay" ||
				Object.keys(input).some((key) => key !== "transport" && key !== "generation")
			)
				throw new Error("Unsupported companion transport or configuration.");
			return await setPreference(true, input.generation);
		},
		pair: async (input: { generation: string }) => {
			assertOpen();
			return await relay.pair(input);
		},
		revoke: async (input: { generation: string }) => {
			assertOpen();
			relay.revoke(input);
			return status();
		},
		disable: (input: { generation: string }) => setPreference(false, input.generation),
	};
	const shutdown = async () => {
		closing = true;
		relay.shutdown();
		unsubscribeMobileChanges?.();
		mobile.close();
		mobileGrants.clear();
		await coordinator.waitForIdle();
	};
	return { management, mobile, shutdown };
}
