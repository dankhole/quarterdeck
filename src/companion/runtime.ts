import type { ConversationReadService } from "../conversation/conversation-read-service.js";
import { KeyedOperationCoordinator, type RuntimeProjectStateResponse } from "../core";
import type { ProjectTaskLifecycleService } from "../server/project-task-lifecycle-service";
import type { ProjectBoardCommandService } from "../state";
import { fingerprintBoardCommandPayload } from "../state/legacy-backlog-command-receipts";
import { replayProjectBoardCommand } from "../state/project-state";
import type { TerminalSessionManager } from "../terminal";
import type { RuntimeTrpcContext, RuntimeTrpcProjectScope } from "../trpc/app-router-context";
import type { MobileLaunchCatalogSource } from "./mobile-launch-options.js";
import { type MobileGrant, MobileRuntimeDomain } from "./mobile-runtime-domain.js";
import { RelayGateway } from "./relay-gateway.js";

interface Project {
	projectId: string;
	repoPath: string;
	displayName?: string;
}
interface Dependencies {
	loadProject(id: string): Promise<Project | null>;
	listProjects(): Promise<readonly Project[]>;
	runProjectOperation: RuntimeTrpcContext["runProjectOperation"];
	loadState(id: string): Promise<RuntimeProjectStateResponse>;
	loadActivityState?: (
		id: string,
	) => Promise<Pick<RuntimeProjectStateResponse, "repoPath" | "board" | "sessions" | "availability">>;
	conversationReads?: Pick<ConversationReadService, "readRecent">;
	/** Project-scoped picker metadata; passive reads must not spawn a provider. */
	mobileLaunchCatalog?: MobileLaunchCatalogSource;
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
	let epoch = 0;
	let closing = false;
	const mobile = new MobileRuntimeDomain({
		listProjects: deps.listProjects,
		loadProject: deps.loadProject,
		runProjectOperation: deps.runProjectOperation,
		loadState: deps.loadState,
		loadActivityState: deps.loadActivityState,
		conversationReads: deps.conversationReads,
		mobileLaunchCatalog: deps.mobileLaunchCatalog,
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
	const relay = new RelayGateway({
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
	});
	const unsubscribeMobileChanges = deps.subscribeMobileChanges?.(() => relay.notifyMobileChange());
	const coordinator = new KeyedOperationCoordinator();
	const serialize = <T>(operation: () => Promise<T>) => coordinator.run("companion", operation);
	function assertCurrent(expected: number) {
		if (expected !== epoch || closing || deps.isClosing()) throw new Error("Companion request expired.");
	}
	const status = () => {
		const value = relay.status();
		return { ...value, transport: value.enabled ? ("relay" as const) : undefined, relayAvailable: relay.available };
	};
	const fenceManagement = (input: { generation: string }) => {
		assertCurrent(epoch);
		if (input.generation !== relay.status().generation)
			throw new Error("Companion settings changed. Refresh and try again.");
		epoch++;
	};
	const management = {
		status,
		enable: (input: { generation: string; transport: "relay" }) =>
			serialize(async () => {
				if (
					input.transport !== "relay" ||
					Object.keys(input).some((key) => key !== "transport" && key !== "generation")
				)
					throw new Error("Unsupported companion transport or configuration.");
				fenceManagement(input);
				if (!relay.available) throw new Error("Relay origins are not configured.");
				relay.enable({ generation: relay.status().generation });
				return status();
			}),
		pair: (input: { generation: string }) =>
			serialize(async () => {
				fenceManagement(input);
				return await relay.pair(input);
			}),
		revoke: (input: { generation: string }) =>
			serialize(async () => {
				fenceManagement(input);
				relay.revoke(input);
				return status();
			}),
		disable: (input: { generation: string }) =>
			serialize(async () => {
				fenceManagement(input);
				relay.disable(input);
				return status();
			}),
	};
	const shutdown = async () => {
		closing = true;
		epoch++;
		unsubscribeMobileChanges?.();
		mobile.close();
		mobileGrants.clear();
		await serialize(async () => relay.shutdown());
	};
	return { management, mobile, shutdown };
}
