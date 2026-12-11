// Shared contracts for optional per-project Git host (pull request / CI) and
// Jira integrations. Durable task links live on board cards; refreshable
// status never does. Settings never carry secrets; tokens live only in the OS
// credential store and never cross the runtime/browser boundary.
import { z } from "zod";

// ---------------------------------------------------------------------------
// Durable task links (stored on board cards through ProjectBoardCommandService)
// ---------------------------------------------------------------------------

export const RUNTIME_INTEGRATION_LINK_ID_MAX_LENGTH = 128;
export const RUNTIME_INTEGRATION_URL_MAX_LENGTH = 2048;

const linkIdSchema = z.string().trim().min(1).max(RUNTIME_INTEGRATION_LINK_ID_MAX_LENGTH);
const linkUrlSchema = z
	.string()
	.url()
	.max(RUNTIME_INTEGRATION_URL_MAX_LENGTH)
	.refine((value) => /^https?:\/\//i.test(value), "Link must be an http(s) URL");
/** Lowercase `hostname` or `hostname:port`, never a path. */
const linkHostSchema = z.string().trim().min(1).max(255);
const linkTimestampSchema = z.number().finite().nonnegative();

/**
 * `unknown` means a recognized pull request URL shape on a host that is not a
 * supported status provider. Such links are link-only: no status is fetched.
 */
export const runtimePullRequestProviderSchema = z.enum(["github", "bitbucket_server", "unknown"]);
export type RuntimePullRequestProvider = z.infer<typeof runtimePullRequestProviderSchema>;

export const runtimeTaskPullRequestLinkSchema = z.object({
	/** Client-generated identity for this link instance; replacing a link always issues a new ID. */
	linkId: linkIdSchema,
	/** Canonical PR URL as normalized by the runtime parser. */
	url: linkUrlSchema,
	provider: runtimePullRequestProviderSchema,
	host: linkHostSchema,
	/** GitHub owner, or Bitbucket Server project key (`~user` for personal repos). */
	namespace: z.string().trim().min(1).max(255),
	repo: z.string().trim().min(1).max(255),
	number: z.number().int().positive(),
	linkedAt: linkTimestampSchema,
});
export type RuntimeTaskPullRequestLink = z.infer<typeof runtimeTaskPullRequestLinkSchema>;

export const RUNTIME_JIRA_ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/;

export const runtimeTaskJiraLinkSchema = z.object({
	linkId: linkIdSchema,
	url: linkUrlSchema,
	host: linkHostSchema,
	key: z.string().regex(RUNTIME_JIRA_ISSUE_KEY_PATTERN).max(64),
	linkedAt: linkTimestampSchema,
});
export type RuntimeTaskJiraLink = z.infer<typeof runtimeTaskJiraLinkSchema>;

// ---------------------------------------------------------------------------
// Per-project settings (`<project state dir>/integrations.json`; no secrets)
// ---------------------------------------------------------------------------

export const runtimeRepoHostKindSchema = z.enum(["github", "bitbucket_server"]);
export type RuntimeRepoHostKind = z.infer<typeof runtimeRepoHostKindSchema>;

/** `https://github.com`, a GitHub Enterprise origin, or a Bitbucket Server/Data Center origin (+ optional context path). */
const integrationBaseUrlSchema = z.string().trim().url().max(512);

export const runtimeRepoHostSettingsSchema = z.object({
	kind: runtimeRepoHostKindSchema,
	baseUrl: integrationBaseUrlSchema,
});
export type RuntimeRepoHostSettings = z.infer<typeof runtimeRepoHostSettingsSchema>;

/** `bearer`: Jira Server/Data Center personal access token. `basic`: Jira Cloud email + API token. */
export const runtimeJiraAuthModeSchema = z.enum(["bearer", "basic"]);
export type RuntimeJiraAuthMode = z.infer<typeof runtimeJiraAuthModeSchema>;

export const runtimeJiraSettingsSchema = z.object({
	baseUrl: integrationBaseUrlSchema,
	authMode: runtimeJiraAuthModeSchema,
	/** Required for `basic`; ignored for `bearer`. */
	username: z.string().trim().min(1).max(320).nullable(),
});
export type RuntimeJiraSettings = z.infer<typeof runtimeJiraSettingsSchema>;

export const runtimeProjectIntegrationSettingsSchema = z.object({
	repoHost: runtimeRepoHostSettingsSchema.nullable(),
	jira: runtimeJiraSettingsSchema.nullable(),
});
export type RuntimeProjectIntegrationSettings = z.infer<typeof runtimeProjectIntegrationSettingsSchema>;

export const EMPTY_RUNTIME_PROJECT_INTEGRATION_SETTINGS: RuntimeProjectIntegrationSettings = {
	repoHost: null,
	jira: null,
};

export const runtimeIntegrationTargetSchema = z.enum(["repo_host", "jira"]);
export type RuntimeIntegrationTarget = z.infer<typeof runtimeIntegrationTargetSchema>;

/**
 * `saved`: a token exists in the OS credential store.
 * `cli_fallback`: no saved token, but a supported CLI login (`gh`) can supply one (github.com/GHE only).
 * `missing`: nothing usable. `unavailable`: the OS credential store cannot be used on this host.
 */
export const runtimeIntegrationCredentialStateSchema = z.enum(["saved", "cli_fallback", "missing", "unavailable"]);
export type RuntimeIntegrationCredentialState = z.infer<typeof runtimeIntegrationCredentialStateSchema>;

export const runtimeProjectIntegrationSettingsResponseSchema = z.object({
	settings: runtimeProjectIntegrationSettingsSchema,
	credentials: z.object({
		repoHost: runtimeIntegrationCredentialStateSchema,
		jira: runtimeIntegrationCredentialStateSchema,
	}),
	credentialStoreAvailable: z.boolean(),
	/** Present only on set/clear credential responses: whether that write actually took effect. */
	credentialWrite: z
		.object({
			target: runtimeIntegrationTargetSchema,
			status: z.enum(["ok", "failed"]),
			message: z.string().max(500).nullable(),
		})
		.nullable()
		.optional(),
});
export type RuntimeProjectIntegrationSettingsResponse = z.infer<typeof runtimeProjectIntegrationSettingsResponseSchema>;

export const runtimeProjectIntegrationSettingsSaveRequestSchema = z.object({
	settings: runtimeProjectIntegrationSettingsSchema,
});
export type RuntimeProjectIntegrationSettingsSaveRequest = z.infer<
	typeof runtimeProjectIntegrationSettingsSaveRequestSchema
>;

/** Tokens are write-only: accepted here, never returned by any endpoint. */
export const runtimeIntegrationCredentialSetRequestSchema = z.object({
	target: runtimeIntegrationTargetSchema,
	/**
	 * The base URL the client displayed for this target. The runtime rejects the
	 * write (credentialWrite.status "failed") when it no longer matches the saved
	 * settings, so a stale form can never store a token under a different host.
	 */
	expectedBaseUrl: integrationBaseUrlSchema,
	token: z
		.string()
		.min(1)
		.max(4096)
		.regex(/^[\x21-\x7e]+$/, "Token must be printable ASCII without spaces"),
});
export type RuntimeIntegrationCredentialSetRequest = z.infer<typeof runtimeIntegrationCredentialSetRequestSchema>;

export const runtimeIntegrationCredentialClearRequestSchema = z.object({
	target: runtimeIntegrationTargetSchema,
	/** See runtimeIntegrationCredentialSetRequestSchema.expectedBaseUrl. */
	expectedBaseUrl: integrationBaseUrlSchema,
});
export type RuntimeIntegrationCredentialClearRequest = z.infer<typeof runtimeIntegrationCredentialClearRequestSchema>;

// ---------------------------------------------------------------------------
// Fetch outcomes (shared by test-connection, preview, and status)
// ---------------------------------------------------------------------------

/**
 * Every non-`ok` outcome is a reason status is missing or stale. None of them
 * may ever be presented as success.
 */
export const runtimeIntegrationFetchOutcomeSchema = z.enum([
	"ok",
	"not_configured",
	"unsupported",
	"auth_missing",
	"auth_rejected",
	/** The OS credential store could not be read (locked keychain, timeout, policy). Not the same as "not signed in". */
	"credential_store_unavailable",
	"not_found",
	"unreachable",
	"rate_limited",
	/** TLS failed (for example an untrusted corporate certificate). Distinct from unreachable so users can act on it. */
	"certificate_error",
	/** Quarterdeck deferred the request locally (host probe or budget in use). Try again shortly; says nothing about the host. */
	"busy",
	"error",
]);
export type RuntimeIntegrationFetchOutcome = z.infer<typeof runtimeIntegrationFetchOutcomeSchema>;

export const runtimeIntegrationTestConnectionRequestSchema = z.object({
	target: runtimeIntegrationTargetSchema,
});
export type RuntimeIntegrationTestConnectionRequest = z.infer<typeof runtimeIntegrationTestConnectionRequestSchema>;

export const runtimeIntegrationTestConnectionResponseSchema = z.object({
	outcome: runtimeIntegrationFetchOutcomeSchema,
	/** Short, user-presentable, secret-free explanation. */
	message: z.string().max(500).nullable(),
	/** Authenticated account login/name when the host reports one. */
	account: z.string().max(320).nullable(),
	checkedAt: z.number(),
});
export type RuntimeIntegrationTestConnectionResponse = z.infer<typeof runtimeIntegrationTestConnectionResponseSchema>;

// ---------------------------------------------------------------------------
// Refreshable status (runtime memory + last-known cache file; never board.json)
// ---------------------------------------------------------------------------

export const runtimePullRequestStateSchema = z.enum(["draft", "open", "merged", "closed"]);
export type RuntimePullRequestState = z.infer<typeof runtimePullRequestStateSchema>;

/** `none`: the host reported zero checks for the commit. `unavailable`: the host could not tell us. */
export const runtimeChecksSummarySchema = z.enum(["pending", "failed", "passed", "none", "unavailable"]);
export type RuntimeChecksSummary = z.infer<typeof runtimeChecksSummarySchema>;

export const runtimeCheckItemStateSchema = z.enum(["pending", "failed", "passed", "skipped", "neutral"]);
export type RuntimeCheckItemState = z.infer<typeof runtimeCheckItemStateSchema>;

export const RUNTIME_CHECK_ITEMS_MAX = 100;

export const runtimeCheckItemSchema = z.object({
	name: z.string().max(300),
	state: runtimeCheckItemStateSchema,
	url: z.string().max(RUNTIME_INTEGRATION_URL_MAX_LENGTH).nullable(),
});
export type RuntimeCheckItem = z.infer<typeof runtimeCheckItemSchema>;

export const runtimePullRequestChecksSchema = z.object({
	summary: runtimeChecksSummarySchema,
	/** The remote commit these checks describe (the PR head when fetched). Null when unknown. */
	commitSha: z.string().max(64).nullable(),
	items: z.array(runtimeCheckItemSchema).max(RUNTIME_CHECK_ITEMS_MAX),
	/** True when the host returned more checks than `items` carries. */
	truncated: z.boolean(),
});
export type RuntimePullRequestChecks = z.infer<typeof runtimePullRequestChecksSchema>;

/** Exactly what the host reports. Never inferred from checks. */
export const runtimeReviewStateSchema = z.enum([
	"review_required",
	"approved",
	"changes_requested",
	"none",
	"unavailable",
]);
export type RuntimeReviewState = z.infer<typeof runtimeReviewStateSchema>;

export const runtimePullRequestStatusDataSchema = z.object({
	state: runtimePullRequestStateSchema,
	number: z.number().int().positive(),
	title: z.string().max(1000),
	url: z.string().max(RUNTIME_INTEGRATION_URL_MAX_LENGTH),
	/** Current remote head commit of the PR source branch. */
	headCommitSha: z.string().max(64).nullable(),
	headBranch: z.string().max(500).nullable(),
	baseBranch: z.string().max(500).nullable(),
	checks: runtimePullRequestChecksSchema,
	review: runtimeReviewStateSchema,
	/**
	 * Per-reviewer counts when the host reports individual reviewer verdicts
	 * (Bitbucket Server). Null when the host reports only an overall decision.
	 */
	reviewers: z
		.object({
			approved: z.number().int().nonnegative(),
			changesRequested: z.number().int().nonnegative(),
			pending: z.number().int().nonnegative(),
		})
		.nullable()
		.optional(),
});
export type RuntimePullRequestStatusData = z.infer<typeof runtimePullRequestStatusDataSchema>;

export const runtimeJiraStatusCategorySchema = z.enum(["todo", "in_progress", "done", "unknown"]);
export type RuntimeJiraStatusCategory = z.infer<typeof runtimeJiraStatusCategorySchema>;

export const runtimeJiraIssueStatusDataSchema = z.object({
	key: z.string().max(64),
	summary: z.string().max(1000),
	statusName: z.string().max(200),
	statusCategory: runtimeJiraStatusCategorySchema,
	issueType: z.string().max(200).nullable(),
	assignee: z.string().max(320).nullable(),
	url: z.string().max(RUNTIME_INTEGRATION_URL_MAX_LENGTH),
});
export type RuntimeJiraIssueStatusData = z.infer<typeof runtimeJiraIssueStatusDataSchema>;

export const runtimeIntegrationAttemptSchema = z.object({
	at: z.number(),
	outcome: runtimeIntegrationFetchOutcomeSchema,
	message: z.string().max(500).nullable(),
});
export type RuntimeIntegrationAttempt = z.infer<typeof runtimeIntegrationAttemptSchema>;

function statusEntrySchema<T extends z.ZodTypeAny>(data: T) {
	return z.object({
		taskId: z.string(),
		/** The link instance this entry describes. Clients must ignore entries whose linkId differs from the card's. */
		linkId: linkIdSchema,
		/** Last successful observation, retained across failures and runtime restarts. */
		lastSuccess: z.object({ fetchedAt: z.number(), data }).nullable(),
		lastAttempt: runtimeIntegrationAttemptSchema.nullable(),
		/** True when lastSuccess is absent, older than the freshness window, or the latest attempt failed. */
		stale: z.boolean(),
		/** A runtime fetch for this entry is in flight. */
		refreshing: z.boolean(),
		/** False for link-only entries (unsupported or unconfigured host); no status will be fetched. */
		tracked: z.boolean(),
	});
}

export const runtimePullRequestStatusEntrySchema = statusEntrySchema(runtimePullRequestStatusDataSchema);
export type RuntimePullRequestStatusEntry = z.infer<typeof runtimePullRequestStatusEntrySchema>;

export const runtimeJiraStatusEntrySchema = statusEntrySchema(runtimeJiraIssueStatusDataSchema);
export type RuntimeJiraStatusEntry = z.infer<typeof runtimeJiraStatusEntrySchema>;

export const RUNTIME_INTEGRATION_STATUS_REQUEST_MAX_TASKS = 200;

export const runtimeTaskIntegrationStatusRequestSchema = z.object({
	tasks: z
		.array(
			z.object({
				taskId: z.string().min(1),
				pullRequestLinkId: linkIdSchema.nullable(),
				jiraLinkId: linkIdSchema.nullable(),
			}),
		)
		.max(RUNTIME_INTEGRATION_STATUS_REQUEST_MAX_TASKS),
});
export type RuntimeTaskIntegrationStatusRequest = z.infer<typeof runtimeTaskIntegrationStatusRequestSchema>;

export const runtimeTaskIntegrationStatusResponseSchema = z.object({
	pullRequests: z.array(runtimePullRequestStatusEntrySchema),
	jiraIssues: z.array(runtimeJiraStatusEntrySchema),
	serverTime: z.number(),
	/**
	 * True when the runtime could not observe the board for this request, so
	 * entries may be missing or outdated. Clients must mark retained data stale.
	 */
	observationFailed: z.boolean().optional(),
});
export type RuntimeTaskIntegrationStatusResponse = z.infer<typeof runtimeTaskIntegrationStatusResponseSchema>;

export const runtimeTaskIntegrationRefreshRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type RuntimeTaskIntegrationRefreshRequest = z.infer<typeof runtimeTaskIntegrationRefreshRequestSchema>;

// ---------------------------------------------------------------------------
// Link preview (parse + optional confirmation fetch before the board command)
// ---------------------------------------------------------------------------

export const runtimePullRequestLinkPreviewRequestSchema = z.object({
	url: z.string().trim().min(1).max(RUNTIME_INTEGRATION_URL_MAX_LENGTH),
});
export type RuntimePullRequestLinkPreviewRequest = z.infer<typeof runtimePullRequestLinkPreviewRequestSchema>;

/** A parsed link minus the client-assigned identity fields. */
export const runtimeParsedPullRequestLinkSchema = runtimeTaskPullRequestLinkSchema.omit({
	linkId: true,
	linkedAt: true,
});
export type RuntimeParsedPullRequestLink = z.infer<typeof runtimeParsedPullRequestLinkSchema>;

export const runtimePullRequestLinkPreviewResponseSchema = z.discriminatedUnion("valid", [
	z.object({ valid: z.literal(false), message: z.string().max(500) }),
	z.object({
		valid: z.literal(true),
		link: runtimeParsedPullRequestLinkSchema,
		/** True when the link's host matches this project's configured repo host and its provider is supported. */
		tracked: z.boolean(),
		outcome: runtimeIntegrationFetchOutcomeSchema,
		message: z.string().max(500).nullable(),
		preview: runtimePullRequestStatusDataSchema.nullable(),
	}),
]);
export type RuntimePullRequestLinkPreviewResponse = z.infer<typeof runtimePullRequestLinkPreviewResponseSchema>;

export const runtimeJiraLinkPreviewRequestSchema = z.object({
	/** A full issue URL, or a bare key resolved against the project's configured Jira base URL. */
	input: z.string().trim().min(1).max(RUNTIME_INTEGRATION_URL_MAX_LENGTH),
});
export type RuntimeJiraLinkPreviewRequest = z.infer<typeof runtimeJiraLinkPreviewRequestSchema>;

export const runtimeParsedJiraLinkSchema = runtimeTaskJiraLinkSchema.omit({ linkId: true, linkedAt: true });
export type RuntimeParsedJiraLink = z.infer<typeof runtimeParsedJiraLinkSchema>;

export const runtimeJiraLinkPreviewResponseSchema = z.discriminatedUnion("valid", [
	z.object({ valid: z.literal(false), message: z.string().max(500) }),
	z.object({
		valid: z.literal(true),
		link: runtimeParsedJiraLinkSchema,
		tracked: z.boolean(),
		outcome: runtimeIntegrationFetchOutcomeSchema,
		message: z.string().max(500).nullable(),
		preview: runtimeJiraIssueStatusDataSchema.nullable(),
	}),
]);
export type RuntimeJiraLinkPreviewResponse = z.infer<typeof runtimeJiraLinkPreviewResponseSchema>;
