// Runtime-internal contracts between the Work service and its pluggable parts:
// source connectors (read-only), the AI suggestion runner (read-only), and
// action executors (the only outside writes, run only after approval).
// Wire shapes live in src/core/api/work.ts.
import type {
	WorkAction,
	WorkActionKind,
	WorkActionPayload,
	WorkAgentSettings,
	WorkCredentialSlot,
	WorkItem,
	WorkItemFacet,
	WorkItemKind,
	WorkItemMessage,
	WorkItemSource,
	WorkItemState,
	WorkProfileSettings,
	WorkSourceHealth,
	WorkSourceKind,
	WorkSuggestionFeature,
	WorkSuggestionOutput,
} from "../core/api/work.js";

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

export type WorkCredentialReadResult =
	| { status: "found"; secret: string }
	| { status: "missing" }
	| { status: "unavailable"; reason: string };

/** Per-profile credential access. Secrets never leave the runtime process. */
export interface WorkCredentialAccess {
	read(slot: WorkCredentialSlot, options?: { signal?: AbortSignal }): Promise<WorkCredentialReadResult>;
	/**
	 * Rotate a runtime-managed secret (only the `outlook` OAuth refresh token). Implementations reject every
	 * other slot. Absent when the caller must not write credentials.
	 */
	rotate?(slot: "outlook", secret: string, options?: { signal?: AbortSignal }): Promise<{ ok: boolean }>;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export interface WorkHttpRequest {
	method: "GET" | "POST" | "PUT" | "DELETE";
	url: string;
	headers?: Record<string, string>;
	/** JSON-serializable body. */
	body?: unknown;
	/** Form-encoded body (Slack Web API). Mutually exclusive with `body`. */
	form?: Record<string, string>;
	signal?: AbortSignal;
	timeoutMs?: number;
}

type WorkHttpTransportFailure = (
	| { kind: "unreachable"; message: string }
	| { kind: "timeout" }
	| { kind: "aborted" }
) & {
	/** Set only when the transport proves it did not send any request bytes. */
	notSent?: true;
};

export type WorkHttpResult =
	| { kind: "ok"; status: number; body: unknown; headers: Record<string, string> }
	| { kind: "http_error"; status: number; body: unknown; headers: Record<string, string> }
	| WorkHttpTransportFailure;

/**
 * Bounded HTTP client: no redirects to other hosts, response size limits, no
 * credential logging. Implementations wrap src/integrations/http-client.ts.
 */
export interface WorkHttpClient {
	request(request: WorkHttpRequest): Promise<WorkHttpResult>;
	/** Queued transports must check the guard after admission, immediately before dispatch. */
	requestGuarded?(request: WorkHttpRequest, beforeSend: () => Promise<boolean>): Promise<WorkHttpResult>;
}

// ---------------------------------------------------------------------------
// Sources (read-only)
// ---------------------------------------------------------------------------

/** One observed thing from a source. The service maps observations onto items by `sourceKey`. */
export interface WorkSourceObservation {
	source: WorkItemSource;
	sourceKey: string;
	kind: WorkItemKind;
	title: string;
	reason: string;
	url: string | null;
	/** Rule-based initial state. The service keeps a user-set state unless the item meaningfully changed. */
	suggestedState: WorkItemState;
	/** Version string; a change marks the item unread and makes earlier suggestions out of date. */
	sourceVersion: string;
	sourceUpdatedAt: number;
	messages: WorkItemMessage[];
	body: string | null;
	facet: WorkItemFacet;
	/** Cross-source grouping keys this observation refers to, e.g. `pr:<hostId>:<ns>/<repo>#<n>`, `jira:<KEY>`. */
	groupKeys: string[];
	/** The observation's own group key when it can be a group parent (PRs and Jira issues). */
	ownGroupKey: string | null;
	changeNote: string | null;
	sourceClosed: boolean;
	/**
	 * Optional version that should re-surface/mark unread (new head commit, reply to you). Defaults to
	 * sourceVersion. Bystander activity should change sourceVersion but not attentionVersion.
	 */
	attentionVersion?: string;
	/** Connector knowledge of whether this particular observation came from a live rather than catch-up read. */
	freshForAutomation?: boolean;
	/** Hints for noise rules: person/bot/channel IDs, repository, author. */
	ruleSubjects: {
		people: string[];
		bots: string[];
		channels: string[];
		repository: string | null;
		author: string | null;
	};
}

export type WorkSourceFailure =
	| { kind: "unreachable"; message: string }
	| { kind: "auth_required"; message: string }
	| { kind: "rate_limited"; message: string; retryAfterMs: number | null }
	| { kind: "error"; message: string };

export interface WorkSourceSyncResult {
	prCoverage?: WorkSourceHealth["prCoverage"];
	observations: WorkSourceObservation[];
	/** False when pagination limits, failures, or partial reads mean the list may be missing things. */
	complete: boolean;
	/** Opaque per-source cursor persisted by the service and returned on the next sync. */
	cursor: unknown;
	/**
	 * Source keys the connector has positively determined are gone/closed and not
	 * re-observed (e.g. PR merged). Keys merely absent from a partial sync must not be listed.
	 */
	closedKeys: string[];
	/**
	 * Keys positively known to have left the watched scope (issue left filter/unassigned, reviewer removed).
	 * Only from complete reads. The service moves such items to watching with a change note.
	 */
	outOfScopeKeys?: string[];
	/** Non-fatal problem to show in health (e.g. one repository failed). */
	warning: string | null;
	/** Failures available per Jenkins controller, so one failed partition cannot stop healthy controllers. */
	controllerFailures?: Record<string, WorkSourceFailure>;
}

export interface WorkSourceContext {
	profile: WorkProfileSettings;
	credentials: WorkCredentialAccess;
	http: WorkHttpClient;
	signal: AbortSignal;
	now: () => number;
	/** Soft checkpoint deadline. Return observations/cursor before the runtime's hard timeout. */
	checkpointAt?: number;
	/** Jenkins controllers temporarily blocked on credentials or backoff. */
	skipControllerIds?: readonly string[];
	/** Cursor from the previous committed read, or null on first sync. */
	cursor: unknown;
	/** Earliest time a first sync (cursor null) or catch-up should read back to. */
	lookbackSince: number;
	/** Source keys of currently open items for this source, so connectors can re-check them. */
	openSourceKeys: readonly string[];
}

export interface WorkSourceConnector {
	readonly source: WorkSourceKind;
	/** True when the profile has enough settings to try syncing (credentials are checked during sync). */
	isConfigured(profile: WorkProfileSettings): boolean;
	sync(context: WorkSourceContext): Promise<
		| { ok: true; result: WorkSourceSyncResult }
		| {
				ok: false;
				failure: WorkSourceFailure;
				/** Completed reads before a later failure. Persist these without clearing failure health/backoff. */
				partialResult?: WorkSourceSyncResult;
		  }
	>;
	/** Test the given connection slot; returns the identity the source reports. */
	testConnection(
		context: Omit<WorkSourceContext, "cursor" | "lookbackSince" | "openSourceKeys">,
		slot: WorkCredentialSlot,
	): Promise<{ ok: boolean; message: string; identity: string | null }>;
}

// ---------------------------------------------------------------------------
// Suggestions (read-only AI runs)
// ---------------------------------------------------------------------------

export interface WorkSuggestionContext {
	/** Bounded unified diff for PR features (diff_only mode). */
	diff: string | null;
	/** Read-only checkout path for review_worktree mode; the run's working directory. */
	reviewWorktreePath: string | null;
	/** Previous AI notes for follow-ups. */
	previousNotes: string[];
	/** Profile-wide item digest for daily_summary. */
	digest: string | null;
	/** Bounded, profile-local evidence selected for meeting prep. */
	relatedItems?: WorkMeetingRelatedItem[];
}

export type WorkMeetingRelatedItem = Pick<WorkItem, "id" | "title" | "source"> & { excerpt: string };

export interface WorkSuggestionRunRequest {
	feature: WorkSuggestionFeature;
	profile: WorkProfileSettings;
	/** Null for profile-wide features. */
	item: WorkItem | null;
	agent: WorkAgentSettings;
	promptNotes: string | null;
	question: string | null;
	context: WorkSuggestionContext;
	signal: AbortSignal;
	timeoutMs: number;
}

export type WorkSuggestionRunResult =
	| { ok: true; output: WorkSuggestionOutput; costUsd: number | null }
	| {
			ok: false;
			error: string;
			costUsd: number | null;
			/** Keep the run slot and checkout lease until a retry confirms the old process tree stopped. */
			retryUnconfirmedCleanup?: () => Promise<boolean>;
	  };

export interface WorkSuggestionRunner {
	/** True when the selected agent can run headless suggestions on this machine. */
	isAvailable(agent: WorkAgentSettings): boolean;
	/** Await a local, non-model capability check before queuing when the provider requires one. */
	checkAvailability?(agent: WorkAgentSettings): Promise<boolean>;
	/** Safe reason for a provider that cannot currently run a headless suggestion. */
	unavailableReason?(agent: WorkAgentSettings): string | null;
	run(request: WorkSuggestionRunRequest): Promise<WorkSuggestionRunResult>;
}

/** Supplies extra context for PR features (diffs, review worktrees). Owned by the suggestions module. */
export interface WorkReviewContextProvider {
	diffFor(
		profile: WorkProfileSettings,
		item: WorkItem,
		signal: AbortSignal,
	): Promise<{ ok: true; diff: string } | { ok: false; error: string }>;
	/** Ensure a detached review worktree at the PR head. Release it after the run so cleanup or a newer review can replace it. */
	ensureReviewWorktree(
		profile: WorkProfileSettings,
		item: WorkItem,
		signal: AbortSignal,
	): Promise<{ ok: true; path: string; release?: () => void } | { ok: false; error: string }>;
	/** Remove closed/idle worktrees and enforce caps; reject with per-artifact evidence if cleanup is incomplete. */
	cleanup(profiles: readonly WorkProfileSettings[], openPrItems: readonly WorkItem[]): Promise<void>;
}

// ---------------------------------------------------------------------------
// Actions (approved outside writes)
// ---------------------------------------------------------------------------

export interface WorkActionContext {
	profile: WorkProfileSettings;
	item: WorkItem;
	credentials: WorkCredentialAccess;
	http: WorkHttpClient;
	signal: AbortSignal;
}

export type WorkActionExecutionResult =
	| { status: "succeeded"; resultUrl: string | null; message: string | null }
	/** Definitely not applied (validation, 4xx before side effects). Safe to retry. */
	| { status: "failed"; message: string }
	/** May or may not have applied (timeout after send, 5xx). Never retried automatically. */
	| { status: "unknown_outcome"; message: string }
	/** Precondition failed (PR head moved, thread gone). Requires the user to look again. */
	| { status: "blocked"; message: string };

export interface WorkActionExecutor {
	readonly kinds: readonly WorkActionKind[];
	/** Plain-English preview of exactly what will happen. Pure. */
	describe(payload: WorkActionPayload, profile: WorkProfileSettings, item?: WorkItem): string;
	/** Whether practice mode can turn this into a draft; null when unsupported (action is then blocked in practice mode). */
	practiceVariant(payload: WorkActionPayload): "draft" | null;
	execute(action: WorkAction, context: WorkActionContext): Promise<WorkActionExecutionResult>;
	/**
	 * Optional read-only completion of a payload at proposal time (e.g. Jenkins captures the exact replayable
	 * parameters so the preview and payloadHash bind them). Called by the service on propose and when an edited
	 * payload is saved, before hashing. Returning `blocked` stores the action as blocked with that message.
	 */
	prepare?(
		payload: WorkActionPayload,
		context: Omit<WorkActionContext, "item"> & { item: WorkItem | null },
	): Promise<{ ok: true; payload: WorkActionPayload } | { ok: false; blocked: string }>;
	/** Read-only helper used by the UI to list Jira transitions. Optional per executor. */
	listJiraTransitions?(
		key: string,
		context: Omit<WorkActionContext, "item">,
	): Promise<
		{ ok: true; transitions: { id: string; name: string; toStatus: string }[] } | { ok: false; message: string }
	>;
}
