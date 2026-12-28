// Shared renderer/runtime contracts for the optional Work area: work profiles,
// work items from outside sources (Slack, Jira, pull requests), AI suggestions,
// approved actions, and task handoff. See docs/work-assistant-plan.md.
//
// Rules encoded here:
// - Profile settings never carry secrets. Credentials live only in the OS
//   credential store and never cross the runtime/browser boundary.
// - Work data never lives on project boards. Item -> task links are stored on
//   the Work side; tasks are created through the normal board command path.
// - Actions are the only outside writes. An action executes only after the
//   user approves its exact payload (`payloadHash`).
import { z } from "zod";
import { runtimeCodexOptionsSchema, runtimePersistedClaudeOptionsSchema, runtimePiOptionsSchema } from "./board.js";
import { runtimeTaskJiraLinkSchema, runtimeTaskPullRequestLinkSchema } from "./integrations.js";
import { runtimeMaintainedAgentIdSchema } from "./shared.js";
import { workNotificationKindSchema } from "./work-notification.js";
import { workReviewPolicySchema } from "./work-review-policy.js";

export * from "./work-notification.js";
export * from "./work-review-policy.js";

const idSchema = z.string().trim().min(1).max(128);
const timestampSchema = z.number().finite().nonnegative();
const shortTextSchema = z.string().max(500);
const urlSchema = z
	.string()
	.url()
	.max(2048)
	.refine((value) => /^https?:\/\//i.test(value), "Must be an http(s) URL");
const hhmmSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

// ---------------------------------------------------------------------------
// Profiles (settings only; no secrets)
// ---------------------------------------------------------------------------

export const workSourceKindSchema = z.enum([
	"slack",
	"jira",
	"pull_request",
	"jenkins",
	"pagerduty",
	"datadog",
	"outlook",
]);
export type WorkSourceKind = z.infer<typeof workSourceKindSchema>;

/** Agent choice for an AI feature or a Start task template. Options reuse task launch shapes. */
export const workAgentSettingsSchema = z.object({
	agentId: runtimeMaintainedAgentIdSchema,
	/** Persisted variant: an unknown effort token from a newer runtime must not make a profile unreadable. */
	claudeOptions: runtimePersistedClaudeOptionsSchema.optional(),
	codexOptions: runtimeCodexOptionsSchema.optional(),
	piOptions: runtimePiOptionsSchema.optional(),
});
export type WorkAgentSettings = z.infer<typeof workAgentSettingsSchema>;

export const workAutomationModeSchema = z.enum(["off", "on_click", "automatic"]);
export type WorkAutomationMode = z.infer<typeof workAutomationModeSchema>;

export const workSuggestionFeatureSchema = z.enum([
	"triage",
	"summary",
	"reply_draft",
	"pr_review",
	"suggested_task",
	"waiting_detection",
	"follow_up",
	"daily_summary",
	"meeting_prep",
]);
export type WorkSuggestionFeature = z.infer<typeof workSuggestionFeatureSchema>;

export const workFeatureSettingsSchema = z.object({
	mode: workAutomationModeSchema,
	/** Overrides the profile default agent for this feature. */
	agent: workAgentSettingsSchema.nullable().default(null),
	/** Optional extra instructions appended to the built-in prompt for this feature. */
	promptNotes: z.string().max(20_000).nullable().default(null),
});
export type WorkFeatureSettings = z.infer<typeof workFeatureSettingsSchema>;

export const workGitHostProviderSchema = z.enum(["github", "bitbucket_server"]);
export type WorkGitHostProvider = z.infer<typeof workGitHostProviderSchema>;

/** Runtime-generated connection/profile IDs; safe inside credential account names and slot strings. */
export const workSafeIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const workGitHostConnectionSchema = z.object({
	id: workSafeIdSchema,
	provider: workGitHostProviderSchema,
	/** Web/API base URL, normalized like project integrations (https, no credentials/query/fragment). */
	baseUrl: z.string().max(2048),
	/** Your username on the host; used to decide "needs my review" and "my PRs". */
	username: z.string().max(255),
});
export type WorkGitHostConnection = z.infer<typeof workGitHostConnectionSchema>;

export const workSlackConnectionSchema = z.object({
	/** Slack workspace URL such as https://example.slack.com, used for links. */
	workspaceUrl: z.string().max(2048),
	/** Your Slack user ID (U…), used to detect mentions and your own messages. */
	userId: z.string().max(64),
	/** Slack user-group IDs (S…) you belong to whose pings count as mentions. */
	userGroupIds: z.array(z.string().max(64)).max(200).default([]),
});
export type WorkSlackConnection = z.infer<typeof workSlackConnectionSchema>;

export const workJiraConnectionSchema = z.object({
	baseUrl: z.string().max(2048),
	/** Cloud uses email + API token (basic); Server/Data Center uses a personal access token (bearer). */
	authKind: z.enum(["cloud_basic", "bearer"]),
	/** Cloud account email (for basic auth). Empty for bearer. */
	email: z.string().max(320).default(""),
	/** Server/Data Center username to verify before sending an approved action. */
	username: z
		.string()
		.trim()
		.max(255)
		.regex(/^[^\p{Cc}]*$/u)
		.optional(),
});
export type WorkJiraConnection = z.infer<typeof workJiraConnectionSchema>;

/** Jenkins controller. Auth: username + API token (basic). Slot `jenkins:<id>`. */
export const workJenkinsConnectionSchema = z.object({
	id: workSafeIdSchema,
	baseUrl: z.string().max(2048),
	/** Your Jenkins user ID; used for "my builds" (culprits/started by) and to verify identity before writes. Case-insensitive. */
	username: z.string().trim().max(255),
	/** Commit author emails/names that count as you when Jenkins can't map commits to your user. Stripped on export. */
	commitAuthors: z.array(z.string().trim().max(320)).max(20).default([]),
});
export type WorkJenkinsConnection = z.infer<typeof workJenkinsConnectionSchema>;

/** PagerDuty account. Auth: REST API user token (`Authorization: Token token=…`). Slot `pagerduty`. */
export const workPagerDutyConnectionSchema = z.object({
	/** REST API base, normally https://api.pagerduty.com (EU: https://api.eu.pagerduty.com). */
	apiBaseUrl: z.string().max(2048).default("https://api.pagerduty.com"),
	/** Web URL for links, e.g. https://example.pagerduty.com. */
	webUrl: z.string().max(2048),
	/** Your PagerDuty login email; required as the From header on writes and to verify identity. */
	email: z.string().max(320),
});
export type WorkPagerDutyConnection = z.infer<typeof workPagerDutyConnectionSchema>;

/** Datadog organization. Auth: API key (slot `datadog_api`) + application key (slot `datadog_app`). */
/** Datadog sites. Hosts come from a fixed table (WORK_DATADOG_SITE_HOSTS); keys are never sent elsewhere. */
export const workDatadogSiteSchema = z.enum([
	"datadoghq.com",
	"us3.datadoghq.com",
	"us5.datadoghq.com",
	"datadoghq.eu",
	"ap1.datadoghq.com",
	"ap2.datadoghq.com",
	"ddog-gov.com",
]);
export type WorkDatadogSite = z.infer<typeof workDatadogSiteSchema>;

export const WORK_DATADOG_SITE_HOSTS: Readonly<Record<WorkDatadogSite, { api: string; web: string }>> = {
	"datadoghq.com": { api: "https://api.datadoghq.com", web: "https://app.datadoghq.com" },
	"us3.datadoghq.com": { api: "https://api.us3.datadoghq.com", web: "https://us3.datadoghq.com" },
	"us5.datadoghq.com": { api: "https://api.us5.datadoghq.com", web: "https://us5.datadoghq.com" },
	"datadoghq.eu": { api: "https://api.datadoghq.eu", web: "https://app.datadoghq.eu" },
	"ap1.datadoghq.com": { api: "https://api.ap1.datadoghq.com", web: "https://ap1.datadoghq.com" },
	"ap2.datadoghq.com": { api: "https://api.ap2.datadoghq.com", web: "https://ap2.datadoghq.com" },
	"ddog-gov.com": { api: "https://api.ddog-gov.com", web: "https://app.ddog-gov.com" },
};

export const workDatadogConnectionSchema = z.object({
	site: workDatadogSiteSchema,
});
export type WorkDatadogConnection = z.infer<typeof workDatadogConnectionSchema>;

/**
 * Microsoft 365 (Outlook mail + calendar) via Microsoft Graph with OAuth device-code sign-in.
 * Requires a public-client app registration the user's tenant allows. Slot `outlook` holds the refresh token.
 */
export const workOutlookConnectionSchema = z.object({
	/** Directory (tenant) ID or domain; `organizations` or `common` for multi-tenant apps. */
	tenantId: z
		.string()
		.trim()
		.regex(/^[A-Za-z0-9.-]{1,255}$/),
	/** Application (client) ID of a public-client app registration. */
	clientId: z
		.string()
		.trim()
		.regex(/^[A-Za-z0-9-]{1,64}$/),
	/** Signed-in account (user principal name), set by the runtime after sign-in; used to verify identity. */
	account: z.string().max(320).default(""),
	/**
	 * Runtime-managed, non-secret Graph user ID last verified via /me. Survives sign-out so signing back in with
	 * the same account keeps existing items; only a verified different ID retires them.
	 */
	verifiedAccountId: z.string().max(128).optional(),
});
export type WorkOutlookConnection = z.infer<typeof workOutlookConnectionSchema>;

export const workConnectionsSchema = z.object({
	slack: workSlackConnectionSchema.nullable().default(null),
	jira: workJiraConnectionSchema.nullable().default(null),
	gitHosts: z.array(workGitHostConnectionSchema).max(10).default([]),
	jenkins: z.array(workJenkinsConnectionSchema).max(10).default([]),
	pagerduty: workPagerDutyConnectionSchema.nullable().default(null),
	datadog: workDatadogConnectionSchema.nullable().default(null),
	outlook: workOutlookConnectionSchema.nullable().default(null),
});
export type WorkConnections = z.infer<typeof workConnectionsSchema>;

/** Credential slots per profile. `git_host:<hostId>` identifies a configured git host. */
export const workCredentialSlotSchema = z.union([
	z.literal("slack"),
	z.literal("jira"),
	z.literal("pagerduty"),
	z.literal("datadog_api"),
	z.literal("datadog_app"),
	/** Written only by the runtime after OAuth device-code sign-in (refresh token); never via setCredential. */
	z.literal("outlook"),
	z.string().regex(/^git_host:[A-Za-z0-9_-]{1,64}$/),
	z.string().regex(/^jenkins:[A-Za-z0-9_-]{1,64}$/),
]);
export type WorkCredentialSlot = z.infer<typeof workCredentialSlotSchema>;

export const workSlackChannelGroupSchema = z.object({
	id: idSchema,
	name: z.string().trim().min(1).max(120),
	channelIds: z.array(z.string().max(64)).max(200),
	intervalMinutes: z
		.number()
		.int()
		.min(1)
		.max(24 * 60),
	/** all: every new thread; questions: messages that look like asks; mentions: only mentions of you. */
	rule: z.enum(["all", "questions", "mentions"]),
});
export type WorkSlackChannelGroup = z.infer<typeof workSlackChannelGroupSchema>;

export const workTrackedRepositorySchema = z.object({
	hostId: idSchema,
	/** GitHub owner or Bitbucket project key (`~user` for personal repos). */
	namespace: z.string().trim().min(1).max(255),
	repo: z.string().trim().min(1).max(255),
	/** Quarterdeck project that owns this repository; used by Start task and review worktrees. */
	projectId: idSchema.nullable().default(null),
	/** Automatic first-pass review for new PRs/commits (subject to profile pr_review mode and limits). */
	autoReview: z.boolean().default(false),
});
export type WorkTrackedRepository = z.infer<typeof workTrackedRepositorySchema>;

export const workJiraBoardSchema = z.object({
	id: idSchema,
	name: z.string().trim().min(1).max(120),
	/** board: a Jira agile board ID; filter: a JQL query. */
	kind: z.enum(["board", "filter"]),
	boardId: z.number().int().positive().nullable().default(null),
	jql: z.string().max(4000).nullable().default(null),
});
export type WorkJiraBoard = z.infer<typeof workJiraBoardSchema>;

export const workJiraProjectRouteSchema = z.object({
	jiraProjectKey: z
		.string()
		.regex(/^[A-Z][A-Z0-9_]*$/)
		.max(32),
	projectId: idSchema,
	/** Default Start task template for issues in this Jira project. */
	templateId: idSchema.nullable().default(null),
});
export type WorkJiraProjectRoute = z.infer<typeof workJiraProjectRouteSchema>;

export const workJenkinsJobSchema = z.object({
	id: idSchema,
	hostId: workSafeIdSchema,
	/** Full job path as shown in Jenkins (folders separated by `/`), e.g. `team/service` or a multibranch `team/repo`. */
	jobPath: z.string().trim().min(1).max(1000),
	/** all: every failing branch/build; mine: builds you caused or started; pull_requests: PR branches only. */
	scope: z.enum(["all", "mine", "pull_requests"]).default("all"),
	/** Branches to always watch on a multibranch job (e.g. main). */
	branches: z.array(z.string().max(255)).max(50).default([]),
	/** Repository this job builds, used to group PR builds under PR items. */
	repository: z
		.object({ hostId: workSafeIdSchema, namespace: z.string().max(255), repo: z.string().max(255) })
		.nullable()
		.default(null),
	/** Quarterdeck project for Start task. */
	projectId: idSchema.nullable().default(null),
});
export type WorkJenkinsJob = z.infer<typeof workJenkinsJobSchema>;

export const workOutlookMailRuleSchema = z.object({
	id: idSchema,
	name: z.string().trim().min(1).max(120),
	/**
	 * Sender address match (never display name): an exact address, or `@domain` for a domain suffix match on the
	 * address's domain. Any match qualifies. Addresses are stripped on template export.
	 */
	fromContains: z.array(z.string().max(320)).max(50).default([]),
	subjectContains: z.array(z.string().max(255)).max(50).default([]),
	/** State for matching mail. */
	state: z.enum(["needs_you", "for_review", "watching"]).default("for_review"),
});
export type WorkOutlookMailRule = z.infer<typeof workOutlookMailRuleSchema>;

export const workWatchSchema = z.object({
	slack: z
		.object({
			directMessages: z.boolean().default(true),
			mentions: z.boolean().default(true),
			groupMentions: z.boolean().default(true),
			threads: z.boolean().default(true),
			channelGroups: z.array(workSlackChannelGroupSchema).max(50).default([]),
		})
		.prefault({}),
	pullRequests: z
		.object({
			repositories: z.array(workTrackedRepositorySchema).max(200).default([]),
			reviewPolicies: z.array(workReviewPolicySchema).max(10).optional(),
			includeDrafts: z.boolean().default(false),
			/** Skip your own PRs for automatic review. */
			skipOwnForReview: z.boolean().default(true),
			/** If non-empty, automatic review only for these author usernames. */
			autoReviewAuthors: z.array(z.string().max(255)).max(200).default([]),
			/** Skip automatic review above this many changed lines. Null = no limit. */
			autoReviewMaxChangedLines: z.number().int().positive().nullable().default(2000),
		})
		.prefault({}),
	jira: z
		.object({
			boards: z.array(workJiraBoardSchema).max(20).default([]),
			routes: z.array(workJiraProjectRouteSchema).max(100).default([]),
		})
		.prefault({}),
	jenkins: z
		.object({
			jobs: z.array(workJenkinsJobSchema).max(200).default([]),
			/** Also surface unstable (test failure) builds, not only failures. */
			includeUnstable: z.boolean().default(true),
		})
		.prefault({}),
	pagerduty: z
		.object({
			/** Incidents assigned to you (triggered/acknowledged) → needs you. */
			assignedToMe: z.boolean().default(true),
			/** Team or service incidents shown as watching. */
			teamIds: z.array(z.string().max(64)).max(50).default([]),
			serviceIds: z.array(z.string().max(64)).max(200).default([]),
			urgency: z.enum(["high", "all"]).default("all"),
			/** Upcoming and current on-call shifts as watching items. */
			onCallShifts: z.boolean().default(true),
		})
		.prefault({}),
	datadog: z
		.object({
			/** Monitors matching any of these monitor tags (e.g. team:payments). */
			monitorTags: z.array(z.string().max(200)).max(50).default([]),
			/** Optional monitor search query (Datadog monitor search syntax). */
			query: z.string().max(2000).nullable().default(null),
			states: z
				.array(z.enum(["Alert", "Warn", "No Data"]))
				.max(3)
				.default(["Alert", "Warn"]),
			/** Monitors at or above this priority (1 = highest) count as needs you; null = all alerting as needs you. */
			needsYouMaxPriority: z.number().int().min(1).max(5).nullable().default(2),
			/** State for alerting monitors with no priority set. */
			unprioritized: z.enum(["needs_you", "watching"]).default("needs_you"),
			includeMuted: z.boolean().default(false),
		})
		.prefault({}),
	outlook: z
		.object({
			mail: z.boolean().default(true),
			/** Only mail matching a rule becomes an item; flagged mail always does. */
			mailRules: z.array(workOutlookMailRuleSchema).max(50).default([]),
			flagged: z.boolean().default(true),
			calendar: z.boolean().default(true),
			/** Show meetings starting within this many hours. */
			calendarLookaheadHours: z.number().int().min(1).max(168).default(24),
			/** A meeting moves to Needs you this many minutes before it starts (for prep). */
			prepMinutesBefore: z
				.number()
				.int()
				.min(0)
				.max(24 * 60)
				.default(30),
			/** Skip meetings with no other attendees. Declined meetings are always skipped. */
			skipSolo: z.boolean().default(true),
			skipAllDay: z.boolean().default(true),
			/** Skip events shown as free. */
			skipShowAsFree: z.boolean().default(true),
		})
		.prefault({}),
});
export type WorkWatch = z.infer<typeof workWatchSchema>;

export const workTaskTemplateSchema = z
	.object({
		id: idSchema,
		name: z.string().trim().min(1).max(120),
		/** Item kinds this template is offered for (see workItemKindSchema). Empty = all. */
		appliesTo: z.array(z.string().max(64)).max(30).default([]),
		/** Null = use the item's routed project, or ask. */
		projectId: idSchema.nullable().default(null),
		/** Null = project default base branch. */
		baseRef: z.string().max(255).nullable().default(null),
		/** Placeholders: {issueKey} {shortTitle} {prNumber} {sourceBranch} {date}. Null = no new branch. */
		branchPattern: z.string().max(255).nullable().default(null),
		useWorktree: z.boolean().default(true),
		/** Placeholders: {title} {url} {body} {summary} {findings} {key} {author} {notes}. */
		promptTemplate: z.string().max(50_000),
		agent: workAgentSettingsSchema.nullable().default(null),
		/** Allow one-click start only when no prompt review is required. */
		startDirectly: z.boolean().optional(),
		startAgent: z.boolean().optional(),
		openEditor: z.boolean().optional(),
	})
	.transform(({ startDirectly, startAgent, openEditor, ...template }) => ({
		...template,
		// Previously both flags had to opt in; never turn a legacy save-only template into a direct start.
		startDirectly: startDirectly ?? (startAgent === true && openEditor === false),
	}));
export type WorkTaskTemplate = z.infer<typeof workTaskTemplateSchema>;

export const workQuietHoursSchema = z.object({
	start: hhmmSchema,
	end: hhmmSchema,
	/** 0 = Sunday. Days quiet hours apply; weekends can be fully quiet by listing them with 00:00-23:59. */
	days: z.array(z.number().int().min(0).max(6)).max(7),
});

export const workScheduleSchema = z.object({
	slackMinutes: z
		.number()
		.int()
		.min(1)
		.max(24 * 60)
		.default(5),
	jiraMinutes: z
		.number()
		.int()
		.min(1)
		.max(24 * 60)
		.default(15),
	pullRequestMinutes: z
		.number()
		.int()
		.min(1)
		.max(24 * 60)
		.default(5),
	jenkinsMinutes: z
		.number()
		.int()
		.min(1)
		.max(24 * 60)
		.default(5),
	pagerdutyMinutes: z
		.number()
		.int()
		.min(1)
		.max(24 * 60)
		.default(2),
	datadogMinutes: z
		.number()
		.int()
		.min(1)
		.max(24 * 60)
		.default(5),
	outlookMinutes: z
		.number()
		.int()
		.min(1)
		.max(24 * 60)
		.default(10),
	/** Multiplier applied to intervals while no window shows Work. */
	backgroundSlowdown: z.number().int().min(1).max(12).default(3),
	quietHours: workQuietHoursSchema.nullable().default(null),
	/** First sync reads only this far back. */
	initialLookbackHours: z
		.number()
		.int()
		.min(1)
		.max(24 * 30)
		.default(48),
});
export type WorkSchedule = z.infer<typeof workScheduleSchema>;

export const workLimitsSchema = z.object({
	dailyAutomaticRuns: z.number().int().min(0).max(10_000).default(50),
	maxConcurrentRuns: z.number().int().min(1).max(8).default(2),
	/** Automatic runs stop for the day once estimated cost reaches this. Null = no cap. */
	dailyCostCapUsd: z.number().nonnegative().max(10_000).nullable().default(10),
	reviewWorktreeCap: z.number().int().min(0).max(50).default(5),
	reviewWorktreeIdleDays: z.number().int().min(1).max(90).default(5),
	/** Days to keep done/hidden items before pruning. */
	closedRetentionDays: z.number().int().min(1).max(365).default(30),
});
export type WorkLimits = z.infer<typeof workLimitsSchema>;

export const workPrReviewModeSchema = z.enum(["diff_only", "review_worktree"]);

export const workAiSettingsSchema = z.object({
	defaultAgent: workAgentSettingsSchema.prefault({ agentId: "claude" }),
	features: z
		.object({
			triage: workFeatureSettingsSchema.prefault({ mode: "automatic" }),
			summary: workFeatureSettingsSchema.prefault({ mode: "on_click" }),
			reply_draft: workFeatureSettingsSchema.prefault({ mode: "on_click" }),
			pr_review: workFeatureSettingsSchema.prefault({ mode: "on_click" }),
			suggested_task: workFeatureSettingsSchema.prefault({ mode: "on_click" }),
			waiting_detection: workFeatureSettingsSchema.prefault({ mode: "off" }),
			follow_up: workFeatureSettingsSchema.prefault({ mode: "on_click" }),
			daily_summary: workFeatureSettingsSchema.prefault({ mode: "on_click" }),
			meeting_prep: workFeatureSettingsSchema.prefault({ mode: "on_click" }),
		})
		.prefault({}),
	/** Whether an AI triage result may move an item's state automatically. */
	applyTriageAutomatically: z.boolean().default(false),
	prReviewMode: workPrReviewModeSchema.default("diff_only"),
	/** Rerun an automatic review when a reviewed PR gets a new commit (otherwise mark it out of date). */
	rerunReviewOnNewCommit: z.boolean().default(false),
});
export type WorkAiSettings = z.infer<typeof workAiSettingsSchema>;

export const workNoiseRuleSchema = z.object({
	id: idSchema,
	kind: z.enum(["mute_person", "mute_channel", "mute_bot", "keyword", "repository", "author", "sender", "service"]),
	/**
	 * Person/bot/channel ID, keyword/regex text, `namespace/repo`, username, mail sender address/domain,
	 * or a service identity (`jenkins:<jobPath>`, `pagerduty:<serviceId>`, `datadog:<monitorId>`).
	 */
	value: z.string().trim().min(1).max(500),
	/** Optional note shown in "Why is this hidden". */
	note: z.string().max(500).nullable().default(null),
	createdAt: timestampSchema,
});
export type WorkNoiseRule = z.infer<typeof workNoiseRuleSchema>;

export const workNotificationSettingsSchema = z.object({
	desktop: z.boolean().default(false),
	kinds: z.array(workNotificationKindSchema).max(30).default(["pr_blocked", "direct_ask"]),
});

export const workProfileSettingsSchema = z.object({
	id: workSafeIdSchema,
	name: z.string().trim().min(1).max(80),
	paused: z.boolean().default(false),
	/** Approved actions become drafts/pending comments where the destination supports it. */
	practiceMode: z.boolean().default(false),
	connections: workConnectionsSchema.prefault({}),
	watch: workWatchSchema.prefault({}),
	templates: z.array(workTaskTemplateSchema).max(50).default([]),
	ai: workAiSettingsSchema.prefault({}),
	schedule: workScheduleSchema.prefault({}),
	limits: workLimitsSchema.prefault({}),
	rules: z.array(workNoiseRuleSchema).max(500).default([]),
	notifications: workNotificationSettingsSchema.prefault({}),
	createdAt: timestampSchema,
	updatedAt: timestampSchema,
});
export type WorkProfileSettings = z.infer<typeof workProfileSettingsSchema>;

/** Exported template: settings without credentials, item data, IDs of local projects, or personal identities. */
export const workProfileTemplateSchema = z.object({
	format: z.literal("quarterdeck-work-profile-template"),
	version: z.literal(1),
	name: z.string().max(80),
	settings: workProfileSettingsSchema
		.omit({ id: true, createdAt: true, updatedAt: true })
		.extend({ name: z.string().max(80).optional() }),
});
export type WorkProfileTemplate = z.infer<typeof workProfileTemplateSchema>;

export const workCredentialStatusSchema = z.object({
	slot: workCredentialSlotSchema,
	status: z.enum(["saved", "missing", "unavailable"]),
	message: z.string().max(500).nullable().default(null),
});
export type WorkCredentialStatus = z.infer<typeof workCredentialStatusSchema>;

// ---------------------------------------------------------------------------
// Source health
// ---------------------------------------------------------------------------

export const workSourceHealthStatusSchema = z.enum([
	"ok",
	"checking",
	"incomplete",
	"stale",
	"error",
	"unreachable",
	"auth_required",
	"rate_limited",
	"not_configured",
	"paused",
]);

export const workSourceHealthSchema = z.object({
	source: workSourceKindSchema,
	status: workSourceHealthStatusSchema,
	/** Repository coverage spans the current rotation; open is this check's listing count. */
	prCoverage: z
		.object({
			checked: z.number().int().nonnegative(),
			total: z.number().int().nonnegative(),
			open: z.number().int().nonnegative(),
		})
		.optional(),
	lastSuccessAt: timestampSchema.nullable(),
	lastAttemptAt: timestampSchema.nullable(),
	nextCheckAt: timestampSchema.nullable(),
	/** Plain-English summary and what to do ("Host could not be reached: connect to the VPN"). */
	message: z.string().max(1000).nullable(),
});
export type WorkSourceHealth = z.infer<typeof workSourceHealthSchema>;

// ---------------------------------------------------------------------------
// Work items
// ---------------------------------------------------------------------------

export const workItemSourceSchema = z.enum([
	"slack",
	"jira",
	"pull_request",
	"jenkins",
	"pagerduty",
	"datadog",
	"outlook",
	"waiting",
	"manual",
]);
export type WorkItemSource = z.infer<typeof workItemSourceSchema>;

export const workItemStateSchema = z.enum([
	"needs_you",
	"for_review",
	"watching",
	"waiting",
	"snoozed",
	"done",
	"hidden",
]);
export type WorkItemState = z.infer<typeof workItemStateSchema>;

/** Kinds drive templates, notifications, and labels. Sources may only emit these. */
export const workItemKindSchema = z.enum([
	"pr_review_requested",
	"pr_tracked",
	"pr_mine",
	"pr_reply_needed",
	"pr_waiting_for_replies",
	"pr_needs_verification",
	"jira_assigned",
	"jira_board",
	"slack_dm",
	"slack_mention",
	"slack_group_mention",
	"slack_thread",
	"slack_channel",
	"build_failed",
	"build_mine",
	"incident_assigned",
	"incident_watching",
	"oncall_shift",
	"monitor_alert",
	"mail",
	"meeting",
	"waiting",
	"manual",
]);
export type WorkItemKind = z.infer<typeof workItemKindSchema>;

export const workPullRequestQueueSchema = z.enum([
	"needs_my_review",
	"mine",
	"waiting_for_replies",
	"needs_verification",
	"tracked",
	"excluded",
	"recently_closed",
]);
export type WorkPullRequestQueue = z.infer<typeof workPullRequestQueueSchema>;

export const workPullRequestBlockerSchema = z.object({
	kind: z.enum([
		"failed_checks",
		"pending_checks",
		"conflicts",
		"changes_requested",
		"missing_approvals",
		"open_tasks",
		"unanswered_comments",
		"draft",
		"other",
	]),
	summary: shortTextSchema,
});

export const workPullRequestFacetSchema = z.object({
	source: z.literal("pull_request"),
	provider: workGitHostProviderSchema,
	hostId: idSchema,
	namespace: z.string().max(255),
	repo: z.string().max(255),
	number: z.number().int().positive(),
	author: z.string().max(255),
	authorDisplayName: z.string().max(255).nullable(),
	sourceBranch: z.string().max(255),
	targetBranch: z.string().max(255),
	headCommit: z.string().max(64),
	draft: z.boolean(),
	state: z.enum(["open", "merged", "declined"]),
	queues: z.array(workPullRequestQueueSchema),
	reviewers: z.array(
		z.object({
			username: z.string().max(255),
			displayName: z.string().max(255).nullable(),
			status: z.enum(["approved", "needs_work", "unapproved"]),
		}),
	),
	blockers: z.array(workPullRequestBlockerSchema),
	changedLines: z.number().int().nonnegative().nullable(),
	/** Threads awaiting your reply vs. threads where you await a reply. */
	threadsAwaitingYou: z.number().int().nonnegative(),
	threadsAwaitingOthers: z.number().int().nonnegative(),
	/** Why a PR is in Needs verification, if it is. */
	verificationNote: z.string().max(1000).nullable(),
	exclusionReason: z.string().max(1000).optional(),
	commentedByMe: z.boolean().optional(),
});
export type WorkPullRequestFacet = z.infer<typeof workPullRequestFacetSchema>;

export const workJiraFacetSchema = z.object({
	source: z.literal("jira"),
	key: z.string().max(64),
	projectKey: z.string().max(32),
	issueType: z.string().max(120),
	status: z.string().max(120),
	statusCategory: z.enum(["todo", "in_progress", "done", "unknown"]),
	priority: z.string().max(120).nullable(),
	assignee: z.string().max(255).nullable(),
	assignedToMe: z.boolean(),
	boardIds: z.array(idSchema),
	/** Column name on the board it came from, if any. */
	column: z.string().max(120).nullable(),
	labels: z.array(z.string().max(120)).max(50),
	epicKey: z.string().max(64).nullable(),
});
export type WorkJiraFacet = z.infer<typeof workJiraFacetSchema>;

export const workSlackFacetSchema = z.object({
	source: z.literal("slack"),
	channelId: z.string().max(64),
	channelName: z.string().max(255).nullable(),
	conversationKind: z.enum(["dm", "group_dm", "channel", "private_channel"]),
	/** Thread root timestamp; null for a DM conversation item without a thread. */
	threadTs: z.string().max(32).nullable(),
	latestTs: z.string().max(32),
	/** Latest message is from you (used for Waiting and to close "needs you"). */
	latestFromMe: z.boolean(),
	participants: z.array(z.object({ id: z.string().max(64), name: z.string().max(255).nullable() })).max(50),
	channelGroupId: idSchema.nullable(),
	edited: z.boolean(),
	deleted: z.boolean(),
});
export type WorkSlackFacet = z.infer<typeof workSlackFacetSchema>;

export const workWaitingFacetSchema = z.object({
	source: z.literal("waiting"),
	askedOf: z.string().max(255).nullable(),
	followUpAt: timestampSchema.nullable(),
	/** The originating item, when created from a message or comment. */
	originItemId: idSchema.nullable(),
});

export const workManualFacetSchema = z.object({ source: z.literal("manual") });

export const workJenkinsFacetSchema = z.object({
	source: z.literal("jenkins"),
	hostId: workSafeIdSchema,
	jobPath: z.string().max(1000),
	/** Display name of the job/branch. */
	jobName: z.string().max(500),
	buildNumber: z.number().int().nonnegative(),
	result: z.enum(["FAILURE", "UNSTABLE", "ABORTED", "SUCCESS", "RUNNING", "NOT_BUILT", "UNKNOWN"]),
	branch: z.string().max(255).nullable(),
	commit: z.string().max(64).nullable(),
	/** PR number for multibranch PR jobs (PR-123). */
	prNumber: z.number().int().positive().nullable(),
	culprits: z.array(z.string().max(255)).max(50),
	causedByMe: z.boolean(),
	startedAt: timestampSchema,
	durationMs: z.number().int().nonnegative().nullable(),
	/** Failed pipeline stages or failing test names, bounded. */
	failures: z.array(z.string().max(500)).max(50),
	/** Consecutive failing builds including this one. */
	failingStreak: z.number().int().nonnegative(),
});
export type WorkJenkinsFacet = z.infer<typeof workJenkinsFacetSchema>;

export const workPagerDutyFacetSchema = z.object({
	source: z.literal("pagerduty"),
	entity: z.enum(["incident", "oncall"]),
	/** Incident ID, or `oncall:<scheduleId>:<start>` for shifts. */
	id: z.string().max(200),
	incidentNumber: z.number().int().nonnegative().nullable(),
	status: z.enum(["triggered", "acknowledged", "resolved", "upcoming", "on_call", "ended"]),
	urgency: z.enum(["high", "low"]).nullable(),
	serviceId: z.string().max(64).nullable(),
	serviceName: z.string().max(255).nullable(),
	assignees: z.array(z.string().max(255)).max(20),
	assignedToMe: z.boolean(),
	escalationPolicy: z.string().max(255).nullable(),
	createdAt: timestampSchema,
	/** On-call shift window, for entity "oncall". */
	shiftStart: timestampSchema.nullable(),
	shiftEnd: timestampSchema.nullable(),
	scheduleName: z.string().max(255).nullable(),
});
export type WorkPagerDutyFacet = z.infer<typeof workPagerDutyFacetSchema>;

export const workDatadogFacetSchema = z.object({
	source: z.literal("datadog"),
	monitorId: z.number().int().positive(),
	monitorName: z.string().max(500),
	monitorType: z.string().max(120),
	state: z.enum(["Alert", "Warn", "No Data", "OK", "Unknown"]),
	priority: z.number().int().min(1).max(5).nullable(),
	tags: z.array(z.string().max(200)).max(100),
	/** Alerting groups (e.g. host:web-1), bounded. */
	groups: z.array(z.object({ name: z.string().max(500), status: z.string().max(40) })).max(50),
	lastTriggeredAt: timestampSchema.nullable(),
	muted: z.boolean(),
});
export type WorkDatadogFacet = z.infer<typeof workDatadogFacetSchema>;

export const workOutlookFacetSchema = z.object({
	source: z.literal("outlook"),
	entity: z.enum(["mail", "event"]),
	/** Graph message or event ID. */
	id: z.string().max(512),
	conversationId: z.string().max(512).nullable(),
	from: z.object({ name: z.string().max(255).nullable(), address: z.string().max(320) }).nullable(),
	receivedAt: timestampSchema.nullable(),
	importance: z.enum(["low", "normal", "high"]),
	isRead: z.boolean(),
	flagged: z.boolean(),
	categories: z.array(z.string().max(120)).max(20),
	matchedRuleId: idSchema.nullable(),
	/** Calendar fields for entity "event". */
	start: timestampSchema.nullable(),
	end: timestampSchema.nullable(),
	organizer: z.string().max(320).nullable(),
	attendeeCount: z.number().int().nonnegative().nullable(),
	location: z.string().max(500).nullable(),
	/** Join URL, validated https. */
	onlineMeetingUrl: z.string().max(2048).nullable(),
	responseStatus: z.enum(["organizer", "accepted", "tentative", "declined", "none", "unknown"]).nullable(),
	/** Actual sender when it differs from `from` (sent on behalf). */
	sender: z
		.object({ name: z.string().max(255).nullable(), address: z.string().max(320) })
		.nullable()
		.optional(),
	/** Sender's domain differs from the signed-in account's domain (possible phishing cue). */
	externalSender: z.boolean().nullable().optional(),
	isAllDay: z.boolean().nullable().optional(),
	showAs: z.enum(["free", "tentative", "busy", "oof", "workingElsewhere", "unknown"]).nullable().optional(),
	isCancelled: z.boolean().nullable().optional(),
});
export type WorkOutlookFacet = z.infer<typeof workOutlookFacetSchema>;

export const workItemFacetSchema = z.discriminatedUnion("source", [
	workPullRequestFacetSchema,
	workJiraFacetSchema,
	workSlackFacetSchema,
	workWaitingFacetSchema,
	workManualFacetSchema,
	workJenkinsFacetSchema,
	workPagerDutyFacetSchema,
	workDatadogFacetSchema,
	workOutlookFacetSchema,
]);
export type WorkItemFacet = z.infer<typeof workItemFacetSchema>;

export const workItemMessageSchema = z.object({
	id: z.string().max(128),
	author: z.string().max(255).nullable(),
	authorId: z.string().max(128).nullable(),
	fromMe: z.boolean(),
	at: timestampSchema,
	/** Markdown-ish source text. Rendered as safe text by the browser; never HTML. */
	text: z.string().max(40_000),
});
export type WorkItemMessage = z.infer<typeof workItemMessageSchema>;

export const workItemTaskLinkSchema = z.object({
	projectId: idSchema,
	taskId: idSchema,
	taskCreatedAt: timestampSchema,
	linkedAt: timestampSchema,
});
export type WorkItemTaskLink = z.infer<typeof workItemTaskLinkSchema>;

export const workItemSchema = z.object({
	id: idSchema,
	profileId: idSchema,
	source: workItemSourceSchema,
	/** Stable source identity used for dedupe, e.g. `pr:<hostId>:<ns>/<repo>#<n>`, `jira:<KEY>`, `slack:<channel>:<threadTs>`. */
	sourceKey: z.string().max(512),
	kind: workItemKindSchema,
	title: z.string().max(1000),
	/** One line: why this is here ("Direct question from Sam in a DM"). */
	reason: z.string().max(1000),
	url: urlSchema.nullable(),
	state: workItemStateSchema,
	/** Who last set `state`. */
	stateSource: z.enum(["rule", "ai", "user"]),
	snoozedUntil: timestampSchema.nullable(),
	/** Rule that hid the item, when state is hidden by a rule. */
	hiddenByRuleId: idSchema.nullable(),
	/** Grouping: items referring to the same subject share a group key; children point at the parent. */
	groupKeys: z.array(z.string().max(512)).max(20),
	parentItemId: idSchema.nullable(),
	/** Source version this item reflects (PR head commit, latest message ts, issue updated time). */
	sourceVersion: z.string().max(128),
	sourceUpdatedAt: timestampSchema,
	firstSeenAt: timestampSchema,
	updatedAt: timestampSchema,
	/** Plain-English note when the source changed underneath you ("Force-pushed", "Reassigned to Sam"). */
	changeNote: z.string().max(1000).nullable(),
	/** The source closed (merged, declined, issue done, message deleted); suggests Done. */
	sourceClosed: z.boolean(),
	messages: z.array(workItemMessageSchema).max(200),
	/** Description/body for PRs and issues. */
	body: z.string().max(100_000).nullable(),
	facet: workItemFacetSchema,
	taskLinks: z.array(workItemTaskLinkSchema).max(20),
	/** Unseen changes since the user last opened the item. */
	unread: z.boolean(),
	/** Snoozed until something new happens (attention version changes). */
	snoozeUntilChange: z.boolean().optional(),
	/**
	 * Version that matters for re-surfacing/unread (e.g. new reply to you, new head commit),
	 * as opposed to sourceVersion which changes on any activity.
	 */
	attentionVersion: z.string().max(128).optional(),
});
export type WorkItem = z.infer<typeof workItemSchema>;

/** Compact list row; full content via getItem. */
export const workItemSummarySchema = workItemSchema.omit({ messages: true, body: true }).extend({
	latestSuggestionFeatures: z.array(workSuggestionFeatureSchema),
	pendingActionCount: z.number().int().nonnegative(),
	preview: z.string().max(400),
});
export type WorkItemSummary = z.infer<typeof workItemSummarySchema>;

// ---------------------------------------------------------------------------
// AI suggestions
// ---------------------------------------------------------------------------

export const workReviewFindingSchema = z.object({
	path: z.string().max(1000).nullable(),
	line: z.number().int().positive().nullable(),
	severity: z.enum(["blocker", "major", "minor", "nit", "question"]),
	title: z.string().max(300),
	body: z.string().max(10_000),
});
export type WorkReviewFinding = z.infer<typeof workReviewFindingSchema>;

export const workSuggestionOutputSchema = z.discriminatedUnion("feature", [
	z.object({
		feature: z.literal("triage"),
		state: z.enum(["needs_you", "for_review", "watching", "waiting"]),
		reason: z.string().max(500),
	}),
	z.object({ feature: z.literal("summary"), summary: z.string().max(10_000) }),
	z.object({ feature: z.literal("reply_draft"), text: z.string().max(10_000), rationale: z.string().max(1000) }),
	z.object({
		feature: z.literal("pr_review"),
		summary: z.string().max(10_000),
		risks: z.array(z.string().max(2000)).max(20),
		findings: z.array(workReviewFindingSchema).max(50),
		verdict: z.enum(["approve", "needs_work", "comment"]).nullable(),
	}),
	z.object({
		feature: z.literal("suggested_task"),
		title: z.string().max(300),
		prompt: z.string().max(20_000),
		projectId: idSchema.nullable(),
	}),
	z.object({
		feature: z.literal("waiting_detection"),
		waits: z
			.array(
				z.object({
					messageId: z.string().max(128),
					askedOf: z.string().max(255).nullable(),
					summary: z.string().max(500),
				}),
			)
			.max(20),
	}),
	z.object({ feature: z.literal("follow_up"), question: z.string().max(5000), answer: z.string().max(20_000) }),
	z.object({ feature: z.literal("daily_summary"), markdown: z.string().max(40_000) }),
	z.object({
		feature: z.literal("meeting_prep"),
		/** What the meeting is likely about and what to bring, from the invite and related items. */
		brief: z.string().max(20_000),
		questions: z.array(z.string().max(1000)).max(20),
		/** Related work item IDs the brief drew on. */
		relatedItemIds: z.array(idSchema).max(20),
	}),
]);
export type WorkSuggestionOutput = z.infer<typeof workSuggestionOutputSchema>;

export const workSuggestionStatusSchema = z.enum([
	"queued",
	"running",
	"succeeded",
	"failed",
	"cancelled",
	"skipped_limit",
]);

export const workSuggestionSchema = z.object({
	id: idSchema,
	profileId: idSchema,
	/** Null for profile-wide features such as daily_summary. */
	itemId: idSchema.nullable(),
	feature: workSuggestionFeatureSchema,
	status: workSuggestionStatusSchema,
	trigger: z.enum(["automatic", "user"]),
	/** Item sourceVersion the run was based on. Current only while it matches the item. */
	basedOnVersion: z.string().max(128),
	agent: workAgentSettingsSchema,
	createdAt: timestampSchema,
	startedAt: timestampSchema.nullable(),
	completedAt: timestampSchema.nullable(),
	costUsd: z.number().nonnegative().nullable(),
	error: z.string().max(2000).nullable(),
	output: workSuggestionOutputSchema.nullable(),
	/** For follow_up: the user's question. */
	question: z.string().max(5000).nullable(),
});
export type WorkSuggestion = z.infer<typeof workSuggestionSchema>;

// ---------------------------------------------------------------------------
// Actions (the only outside writes)
// ---------------------------------------------------------------------------

export const workActionPayloadSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("pr_comment"),
		hostId: idSchema,
		namespace: z.string().max(255),
		repo: z.string().max(255),
		number: z.number().int().positive(),
		text: z.string().min(1).max(30_000),
		/** Inline anchor; null = general comment. */
		path: z.string().max(1000).nullable(),
		line: z.number().int().positive().nullable(),
		/** Commit the anchor refers to. */
		commit: z.string().max(64).nullable(),
	}),
	z.object({
		kind: z.literal("pr_reply"),
		hostId: idSchema,
		namespace: z.string().max(255),
		repo: z.string().max(255),
		number: z.number().int().positive(),
		parentCommentId: z.string().max(128),
		text: z.string().min(1).max(30_000),
	}),
	z.object({
		kind: z.literal("pr_task"),
		hostId: idSchema,
		namespace: z.string().max(255),
		repo: z.string().max(255),
		number: z.number().int().positive(),
		parentCommentId: z.string().max(128).nullable(),
		text: z.string().min(1).max(30_000),
	}),
	z.object({
		kind: z.literal("pr_review_status"),
		hostId: idSchema,
		namespace: z.string().max(255),
		repo: z.string().max(255),
		number: z.number().int().positive(),
		status: z.enum(["approved", "needs_work", "unapproved"]),
		/** Approval is tied to this commit; execution is blocked if the PR head moved. */
		commit: z.string().max(64),
	}),
	z.object({
		kind: z.literal("pr_resolve_thread"),
		hostId: idSchema,
		namespace: z.string().max(255),
		repo: z.string().max(255),
		number: z.number().int().positive(),
		commentId: z.string().max(128),
	}),
	z.object({ kind: z.literal("jira_comment"), key: z.string().max(64), text: z.string().min(1).max(30_000) }),
	z.object({
		kind: z.literal("jira_transition"),
		key: z.string().max(64),
		transitionId: z.string().max(64),
		transitionName: z.string().max(255),
	}),
	z.object({ kind: z.literal("jira_assign_self"), key: z.string().max(64) }),
	z.object({
		kind: z.literal("slack_reply"),
		channelId: z.string().max(64),
		threadTs: z.string().max(32).nullable(),
		text: z.string().min(1).max(30_000),
	}),
	z.object({
		kind: z.literal("slack_react"),
		channelId: z.string().max(64),
		messageTs: z.string().max(32),
		emoji: z.string().regex(/^[a-z0-9_+-]{1,64}$/),
	}),
	z.object({
		kind: z.literal("jenkins_rebuild"),
		hostId: workSafeIdSchema,
		jobPath: z.string().max(1000),
		/** The build being retried; rebuild is blocked if a newer build already started. */
		buildNumber: z.number().int().nonnegative(),
		/**
		 * Exact replayable parameters captured at proposal and shown in the preview. Execution is blocked if the
		 * build's parameters differ. Password/secret parameters are never captured; such jobs must be rebuilt in Jenkins.
		 */
		parameters: z.record(z.string().max(200), z.string().max(2000)).optional(),
		/** Commit build #N used, for the preview (multibranch rebuilds build the branch's current head). */
		commit: z.string().max(64).nullable().optional(),
	}),
	z.object({
		kind: z.literal("pagerduty_acknowledge"),
		incidentId: z.string().max(64),
	}),
	z.object({
		kind: z.literal("pagerduty_resolve"),
		incidentId: z.string().max(64),
	}),
	z.object({
		kind: z.literal("pagerduty_note"),
		incidentId: z.string().max(64),
		text: z.string().min(1).max(25_000),
	}),
]);
export type WorkActionPayload = z.infer<typeof workActionPayloadSchema>;
export type WorkActionKind = WorkActionPayload["kind"];

export const workActionStatusSchema = z.enum([
	"proposed",
	"executing",
	"succeeded",
	"failed",
	"unknown_outcome",
	"discarded",
	"blocked",
]);
export type WorkActionStatus = z.infer<typeof workActionStatusSchema>;

export const workActionSchema = z.object({
	id: idSchema,
	profileId: idSchema,
	itemId: idSchema,
	payload: workActionPayloadSchema,
	/** sha256 of the canonical payload JSON; approval must quote it exactly. */
	payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
	status: workActionStatusSchema,
	origin: z.enum(["user", "suggestion"]),
	suggestionId: idSchema.nullable(),
	/** Review fingerprint when proposed (head commit for PR review status; older proposals used sourceVersion). */
	basedOnVersion: z.string().max(128),
	/** Plain-English description of exactly what will happen ("Reply in #team thread as you"). */
	preview: z.string().max(2000),
	practice: z.boolean(),
	createdAt: timestampSchema,
	approvedAt: timestampSchema.nullable(),
	completedAt: timestampSchema.nullable(),
	resultUrl: urlSchema.nullable(),
	message: z.string().max(2000).nullable(),
});
export type WorkAction = z.infer<typeof workActionSchema>;

// ---------------------------------------------------------------------------
// Task handoff
// ---------------------------------------------------------------------------

/** A ready-to-submit task draft built from an item and template. The browser creates the task through the normal path. */
export const workTaskDraftSchema = z.object({
	itemId: idSchema,
	templateId: idSchema.nullable(),
	projectId: idSchema.nullable(),
	title: z.string().max(300),
	prompt: z.string().max(100_000),
	baseRef: z.string().max(255).nullable(),
	branch: z.string().max(255).nullable(),
	useWorktree: z.boolean(),
	agent: workAgentSettingsSchema.nullable(),
	openEditor: z.boolean(),
	pullRequestLink: runtimeTaskPullRequestLinkSchema.nullable(),
	jiraLink: runtimeTaskJiraLinkSchema.nullable(),
	/** Why the project could not be chosen automatically, if projectId is null. */
	projectNote: z.string().max(500).nullable(),
	/** The PR head was not prepared. The editor requires a manual base ref and does not fetch. */
	fetchRequired: z.boolean().optional(),
	/** Why the editor needs an explicit base (e.g. a build commit missing locally). Shown beside the base picker. */
	baseRefNote: z.string().max(500).optional(),
	/** Full verified Git object ID, also used as the draft base so ref movement cannot retarget it. */
	pinnedCommit: z
		.string()
		.regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i)
		.optional(),
	/** True when the prompt includes text written by other people; the editor must open before an agent starts. */
	containsUntrustedContent: z.boolean().optional(),
});
export type WorkTaskDraft = z.infer<typeof workTaskDraftSchema>;

// ---------------------------------------------------------------------------
// API requests/responses
// ---------------------------------------------------------------------------

export const workCostSummarySchema = z.object({
	day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
	automaticRuns: z.number().int().nonnegative(),
	totalRuns: z.number().int().nonnegative(),
	estimatedUsd: z.number().nonnegative(),
	/** Completed or attempted runs for which the provider reported no cost. */
	unknownCostRuns: z.number().int().nonnegative().optional(),
	/** Estimated budget held for automatic runs whose actual charge is not yet settled. */
	reservedUsd: z.number().nonnegative().optional(),
	costNote: z.string().max(500).optional(),
	byFeature: z.record(workSuggestionFeatureSchema, z.number().nonnegative()),
	/** Set when automatic runs stopped for the day. */
	automaticStoppedReason: z.string().max(500).nullable(),
});
export type WorkCostSummary = z.infer<typeof workCostSummarySchema>;

export const workProfileSummarySchema = z.object({
	id: idSchema,
	name: z.string(),
	paused: z.boolean(),
	needsYouCount: z.number().int().nonnegative(),
});

export const workStateResponseSchema = z.object({
	enabled: z.boolean(),
	activeProfileId: idSchema.nullable(),
	profiles: z.array(workProfileSummarySchema),
});
export type WorkStateResponse = z.infer<typeof workStateResponseSchema>;

export const workProfileResponseSchema = z.object({
	profile: workProfileSettingsSchema,
	credentials: z.array(workCredentialStatusSchema),
	health: z.array(workSourceHealthSchema),
});
export type WorkProfileResponse = z.infer<typeof workProfileResponseSchema>;

export const workProfileIdRequestSchema = z.object({ profileId: idSchema });
export const workCreateProfileRequestSchema = z.object({
	name: z.string().trim().min(1).max(80),
	template: workProfileTemplateSchema.nullable().default(null),
});
export const workSaveProfileRequestSchema = z.object({
	profile: workProfileSettingsSchema,
	/** Optimistic concurrency: the updatedAt the edit started from. */
	expectedUpdatedAt: timestampSchema,
});
export const workDeleteProfileRequestSchema = z.object({
	profileId: idSchema,
	/** Must equal the profile name, typed by the user. */
	confirmName: z.string(),
});
export const workSetCredentialRequestSchema = z.object({
	profileId: idSchema,
	slot: workCredentialSlotSchema,
	/** Matches the integration credential store limit (printable ASCII, <= 4096). */
	secret: z.string().min(1).max(4096),
	/** Prevent a settings form from saving a token after its destination changed. */
	expectedProfileUpdatedAt: timestampSchema,
});
export const workClearCredentialRequestSchema = z.object({ profileId: idSchema, slot: workCredentialSlotSchema });
export const workTestConnectionResponseSchema = z.object({
	ok: z.boolean(),
	message: z.string().max(1000),
	/** Identity reported by the source (e.g. username), to confirm the right account. */
	identity: z.string().max(255).nullable(),
});

export const workListTabSchema = z.enum([
	"needs_you",
	"messages",
	"pull_requests",
	"jira",
	"builds",
	"alerts",
	"calendar",
	"waiting",
	"hidden",
	"done",
]);
export type WorkListTab = z.infer<typeof workListTabSchema>;

export const workListItemsRequestSchema = z.strictObject({
	profileId: idSchema,
	tab: workListTabSchema,
	query: z.string().max(500).optional(),
	prQueue: workPullRequestQueueSchema.optional(),
	prRepository: workTrackedRepositorySchema.pick({ hostId: true, namespace: true, repo: true }).optional(),
	jiraBoardId: idSchema.optional(),
	/** Include snoozed items whose snooze is active (default false). */
	includeSnoozed: z.boolean().optional(),
});
export const workListItemsResponseSchema = z.object({
	items: z.array(workItemSummarySchema),
	counts: z.record(workListTabSchema, z.number().int().nonnegative()),
	health: z.array(workSourceHealthSchema),
	cost: workCostSummarySchema,
	/** Latest profile-wide daily summary (including its queued/running state), if requested. */
	dailySummary: workSuggestionSchema.optional(),
	/** Monotonic revision of the profile's item store; clients may skip re-render when unchanged. */
	revision: z.number().int().nonnegative(),
	/** Ordered board columns for the Jira tab (board ID -> column names in board order). */
	jiraColumns: z
		.array(z.object({ boardId: idSchema, name: z.string().max(120), columns: z.array(z.string().max(120)).max(50) }))
		.optional(),
	/** Runtime-assigned IDs of new notification-worthy events, so several windows do not notify twice. */
	notifications: z
		.array(
			z.object({
				eventId: idSchema,
				itemId: idSchema,
				kind: workNotificationKindSchema,
				title: z.string().max(300),
				at: timestampSchema,
			}),
		)
		.optional(),
});
export type WorkListItemsResponse = z.infer<typeof workListItemsResponseSchema>;

export const workItemIdRequestSchema = z.object({ itemId: idSchema });
export const workItemDetailResponseSchema = z.object({
	item: workItemSchema,
	/** Waiting actions target the origin, read in the same snapshot as the proposals. */
	waitingOrigin: workItemSchema.optional(),
	/** Fingerprint of the effective target's reviewable content, not just the provider's activity timestamp. */
	actionReviewVersion: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.nullable(),
	children: z.array(workItemSummarySchema),
	suggestions: z.array(workSuggestionSchema),
	actions: z.array(workActionSchema),
	templates: z.array(workTaskTemplateSchema),
	/** Rule matches or plain-English reasons explaining why the item appeared. */
	why: z.array(z.string().max(500)),
});
export type WorkItemDetailResponse = z.infer<typeof workItemDetailResponseSchema>;

export const workUpdateItemStateRequestSchema = z.object({
	itemId: idSchema,
	state: workItemStateSchema,
	snoozedUntil: timestampSchema.nullable().optional(),
	/** Snooze until something new happens, in addition to (or instead of) a time. */
	snoozeUntilChange: z.boolean().optional(),
	expectedUpdatedAt: timestampSchema,
});
export const workMarkSeenRequestSchema = z.object({
	itemId: idSchema,
	/** The exact version shown in the reader. Newer attention remains unread. */
	attentionVersion: z.string().max(128).optional(),
});
export const workCreateWaitingRequestSchema = z.object({
	profileId: idSchema,
	title: z.string().trim().min(1).max(500),
	askedOf: z.string().max(255).nullable(),
	followUpAt: timestampSchema.nullable(),
	originItemId: idSchema.nullable(),
});
export const workRefreshRequestSchema = z.object({
	profileId: idSchema,
	source: workSourceKindSchema.optional(),
});
export const workRequestSuggestionSchema = z.object({
	profileId: idSchema,
	itemId: idSchema.nullable(),
	feature: workSuggestionFeatureSchema,
	question: z.string().max(5000).optional(),
});
export const workSuggestionIdRequestSchema = z.object({ suggestionId: idSchema });
export const workProposeActionRequestSchema = z.object({
	itemId: idSchema,
	payload: workActionPayloadSchema,
	suggestionId: idSchema.nullable().default(null),
});
export const workUpdateActionRequestSchema = z.object({
	actionId: idSchema,
	payload: workActionPayloadSchema,
	/** Hash the editor started from; a mismatch is rejected with CONFLICT instead of overwriting another edit. */
	expectedPayloadHash: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
});
export const workApproveActionRequestSchema = z.object({
	actionId: idSchema,
	/** Must equal the current action payloadHash; any edit requires re-approval. */
	payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
	/** The destination preview and exact source shown at review, never the waiting wrapper. */
	reviewedPreview: workActionSchema.shape.preview,
	reviewedTargetId: idSchema,
	reviewedSourceVersion: workItemDetailResponseSchema.shape.actionReviewVersion.unwrap(),
	/** Explicit “Send anyway” applies only to this reviewed version, never a later sync. */
	acknowledgeSourceChange: z.boolean().optional(),
});
export const workActionIdRequestSchema = z.object({ actionId: idSchema });
export const workResolveUnknownActionRequestSchema = z.object({
	actionId: idSchema,
	resolution: z.enum(["mark_sent", "mark_failed"]),
});
export const workJiraTransitionsResponseSchema = z.object({
	transitions: z.array(z.object({ id: z.string().max(64), name: z.string().max(255), toStatus: z.string().max(255) })),
});
export const workLinkTaskRequestSchema = z.object({
	itemId: idSchema,
	projectId: idSchema,
	taskId: idSchema,
	taskCreatedAt: timestampSchema,
});
export const workUnlinkTaskRequestSchema = workLinkTaskRequestSchema;
export const workBuildTaskDraftRequestSchema = z.object({
	itemId: idSchema,
	templateId: idSchema.nullable(),
});
export const workTaskLinksRequestSchema = z.object({ projectId: idSchema });
export const workTaskLinksResponseSchema = z.object({
	links: z.array(
		z.object({
			taskId: idSchema,
			/** Match the live card's creation identity before showing its Work origin. */
			taskCreatedAt: timestampSchema.optional(),
			itemId: idSchema,
			profileId: idSchema,
			title: z.string().max(1000),
			url: urlSchema.nullable(),
			sourceClosed: z.boolean(),
			source: workItemSourceSchema,
		}),
	),
});
export type WorkTaskLinksResponse = z.output<typeof workTaskLinksResponseSchema>;
export const workFeedbackRequestSchema = z.object({
	itemId: idSchema,
	suggestionId: idSchema.nullable(),
	kind: z.enum(["not_useful", "should_have_shown"]),
	note: z.string().max(2000).nullable(),
});
export const workFeedbackResponseSchema = z.object({
	/** A proposed rule the user may add. Never applied automatically. */
	proposedRule: workNoiseRuleSchema.nullable(),
	message: z.string().max(1000),
});
export const workActionHistoryRequestSchema = z.object({
	profileId: idSchema,
	limit: z.number().int().min(1).max(500).default(100),
});
export const workActionHistoryResponseSchema = z.object({
	actions: z.array(workActionSchema),
	quarantinedCount: z.number().int().nonnegative().optional(),
});
export const workExportTemplateResponseSchema = z.object({
	template: workProfileTemplateSchema,
	note: z.string().max(500).optional(),
});
export const workDeleteAllDataRequestSchema = z.object({ confirm: z.literal("DELETE") });
export const workSetActiveProfileRequestSchema = z.object({ profileId: idSchema });
export const workSetProfilePausedRequestSchema = z.object({ profileId: idSchema, paused: z.boolean() });
/** Browser reports whether any window shows Work, so checks can speed up or slow down. */
export const workSetVisibilityRequestSchema = z.object({
	visible: z.boolean(),
	/** Per-window identity; reports are heartbeats with a TTL so one window cannot hide Work for others. */
	clientId: z.string().max(128).optional(),
});
export const workOkResponseSchema = z.object({ ok: z.literal(true) });
export const workTestConnectionRequestSchema = z.object({ profileId: idSchema, slot: workCredentialSlotSchema });
export const workJiraTransitionsRequestSchema = z.object({ profileId: idSchema, key: z.string().max(64) });
export const workListSuggestionsRequestSchema = z.object({
	profileId: idSchema,
	itemId: idSchema.nullable().optional(),
	feature: workSuggestionFeatureSchema.optional(),
	limit: z.number().int().min(1).max(100).default(20),
});
export const workListSuggestionsResponseSchema = z.object({ suggestions: z.array(workSuggestionSchema) });
export const workAddNoiseRuleRequestSchema = z.object({
	profileId: idSchema,
	rule: workNoiseRuleSchema.omit({ id: true, createdAt: true }),
});

/** Version a suggestion must match to be current: PR reviews follow the head commit, others the source version. */
export function workSuggestionVersion(item: Pick<WorkItem, "facet" | "sourceVersion">, feature: string): string {
	return feature === "pr_review" && item.facet.source === "pull_request" ? item.facet.headCommit : item.sourceVersion;
}

// ---------------------------------------------------------------------------
// OAuth device-code sign-in (Outlook). Tokens never cross to the browser.
// ---------------------------------------------------------------------------

export const workDeviceLoginStartRequestSchema = z.object({
	profileId: idSchema,
	/** Only Outlook uses device-code sign-in today. */
	connection: z.literal("outlook"),
	/** Profile revision the connection settings (tenant/client ID) were loaded from. */
	expectedProfileUpdatedAt: timestampSchema,
});
export const workDeviceLoginStartResponseSchema = z.object({
	loginId: idSchema,
	/** Code the user enters at verificationUri. */
	userCode: z.string().max(64),
	verificationUri: urlSchema,
	expiresAt: timestampSchema,
	intervalSeconds: z.number().int().min(1).max(60),
	message: z.string().max(1000),
});
export const workDeviceLoginPollRequestSchema = z.object({ profileId: idSchema, loginId: idSchema });
export const workDeviceLoginPollResponseSchema = z.object({
	status: z.enum(["pending", "succeeded", "expired", "denied", "failed"]),
	/** Signed-in account on success. */
	account: z.string().max(320).nullable(),
	message: z.string().max(1000).nullable(),
});
export const workDeviceLoginCancelRequestSchema = workDeviceLoginPollRequestSchema;

/** Browser (authorization code + PKCE, loopback redirect) sign-in for Outlook; works where device-code is blocked. */
export const workBrowserLoginStartRequestSchema = workDeviceLoginStartRequestSchema;
export const workBrowserLoginStartResponseSchema = z.object({
	loginId: idSchema,
	/** Microsoft authorize URL to open in the system browser (https, login.microsoftonline.com). */
	authorizeUrl: urlSchema,
	expiresAt: timestampSchema,
	message: z.string().max(1000),
});
/** Poll and cancel reuse workDeviceLoginPoll/Cancel schemas with the browser loginId. */
