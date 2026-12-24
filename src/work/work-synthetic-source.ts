import { WORK_DATADOG_SITE_HOSTS, type WorkProfileSettings, type WorkSourceKind } from "../core/api/work.js";
import { isIsolatedIntegrationRuntime } from "../integrations/credential-store.js";
import { parseJiraLink } from "../integrations/link-parsing.js";
import { eventCandidate } from "./sources/outlook/calendar.js";
import { onCallObservation } from "./sources/pagerduty/model.js";
import { pullRequestHostBases } from "./sources/pull-requests/http.js";
import { pullRequestWebUrl, repositoryKey } from "./sources/pull-requests/observation.js";
import type { WorkSourceConnector, WorkSourceObservation } from "./types.js";
import { emptySubjects } from "./work-items.js";

const PR_NUMBER = 12;

function syntheticRepository(profile: WorkProfileSettings) {
	for (const host of profile.connections.gitHosts) {
		const repo = profile.watch.pullRequests.repositories.find(({ hostId }) => hostId === host.id);
		const bases = repo && pullRequestHostBases(host);
		if (repo && bases) return { host, repo, bases, key: `${repositoryKey(repo)}#${PR_NUMBER}` };
	}
	return null;
}

type OriginalSource = Extract<WorkSourceKind, "jira" | "pull_request" | "slack">;

function fixture(source: OriginalSource, profile: WorkProfileSettings, at: number): WorkSourceObservation | null {
	const projectKey = profile.watch.jira.routes[0]?.jiraProjectKey ?? "ACME";
	const issueKey = `${projectKey}-12`;
	const jiraKey = `jira:${issueKey}`;
	const repository = syntheticRepository(profile);
	const common = {
		sourceVersion: "example-v1",
		sourceUpdatedAt: at,
		sourceClosed: false,
		body: null,
		messages: [],
		changeNote: null,
		suggestedState: "needs_you" as const,
		ruleSubjects: emptySubjects,
	};
	if (source === "jira") {
		const jira = profile.connections.jira;
		if (!jira) return null;
		return {
			...common,
			source,
			sourceKey: jiraKey,
			kind: "jira_assigned",
			title: "Check the example issue",
			reason: "This example issue is assigned to you.",
			url: parseJiraLink(issueKey, { baseUrl: jira.baseUrl, authMode: "bearer", username: null })?.url ?? null,
			groupKeys: [jiraKey],
			ownGroupKey: jiraKey,
			facet: {
				source,
				key: issueKey,
				projectKey,
				issueType: "Task",
				status: "To do",
				statusCategory: "todo",
				priority: null,
				assignee: "alice",
				assignedToMe: true,
				boardIds: profile.watch.jira.boards.map(({ id }) => id),
				column: "To do",
				labels: [],
				epicKey: null,
			},
		};
	}
	if (source === "pull_request") {
		if (!repository) return null;
		const { host, repo, bases, key } = repository;
		return {
			...common,
			source,
			sourceKey: key,
			kind: "pr_review_requested",
			title: "Review the example change",
			reason: "Bob requested your review on this synthetic pull request.",
			url: pullRequestWebUrl(bases.web, host.provider, repo, PR_NUMBER),
			groupKeys: profile.connections.jira ? [key, jiraKey] : [key],
			ownGroupKey: key,
			facet: {
				source,
				provider: host.provider,
				hostId: host.id,
				namespace: repo.namespace,
				repo: repo.repo,
				number: PR_NUMBER,
				author: "bob",
				authorDisplayName: "Bob",
				sourceBranch: "example/change",
				targetBranch: "main",
				headCommit: "a".repeat(40),
				draft: false,
				state: "open",
				queues: ["needs_my_review"],
				reviewers: [],
				blockers: [],
				changedLines: 12,
				threadsAwaitingYou: 0,
				threadsAwaitingOthers: 0,
				verificationNote: null,
			},
		};
	}
	return {
		...common,
		source,
		sourceKey: "slack:C123:100.000001",
		kind: "slack_mention",
		title: "Question about the example change",
		reason: "Bob asked a question in an example thread.",
		url: "https://example.com/archives/C123/p100000001",
		groupKeys: repository ? [repository.key] : [],
		ownGroupKey: null,
		messages: [
			{
				id: "example-message",
				author: "Bob",
				authorId: "U123",
				at,
				text: "Could you check the example pull request?",
				fromMe: false,
			},
		],
		facet: {
			source,
			conversationKind: "channel",
			channelId: "C123",
			channelName: "examples",
			channelGroupId: null,
			threadTs: "100.000001",
			latestTs: "100.000001",
			latestFromMe: false,
			participants: [],
			edited: false,
			deleted: false,
		},
	};
}

function extendedFixtures(
	source: Exclude<WorkSourceKind, OriginalSource>,
	profile: WorkProfileSettings,
	at: number,
	now: number,
): WorkSourceObservation[] {
	const common = {
		sourceVersion: "example-v1",
		sourceUpdatedAt: at,
		sourceClosed: false,
		url: null,
		body: null,
		messages: [],
		changeNote: null,
		suggestedState: "needs_you" as const,
		ruleSubjects: emptySubjects,
		ownGroupKey: null,
		groupKeys: [],
	};
	switch (source) {
		case "jenkins": {
			const job = profile.watch.jenkins.jobs.find(({ hostId }) =>
				profile.connections.jenkins.some(({ id }) => id === hostId),
			);
			if (!job) return [];
			const repository = syntheticRepository(profile);
			return [
				{
					...common,
					source,
					sourceKey: `jenkins:${job.hostId}:example`,
					kind: "build_failed",
					title: "Example Jenkins build #12 failed",
					reason: "An example build on a watched branch failed.",
					body: "[test] Assertion failed: expected ready, got pending.",
					groupKeys: repository ? [repository.key] : [],
					facet: {
						source,
						hostId: job.hostId,
						jobName: "Example build",
						jobPath: job.jobPath,
						buildNumber: 12,
						branch: "main",
						commit: "a".repeat(40),
						prNumber: repository ? PR_NUMBER : null,
						result: "FAILURE",
						culprits: ["alice"],
						causedByMe: false,
						failures: ["Readiness test"],
						failingStreak: 1,
						startedAt: at,
						durationMs: 500,
					},
				},
			];
		}
		case "pagerduty": {
			const pagerDuty = profile.connections.pagerduty;
			if (!pagerDuty) return [];
			const shift = profile.watch.pagerduty.onCallShifts
				? onCallObservation(
						{
							scheduleId: "ACME",
							scheduleName: "Example on-call schedule",
							userId: "ALICE",
							assignee: "Alice",
							start: at + 15 * 60_000,
							end: at + 45 * 60_000,
						},
						pagerDuty.webUrl,
						now,
					)
				: null;
			return [
				{
					...common,
					source,
					sourceKey: "pagerduty:ACME-12",
					kind: "incident_assigned",
					title: "Example service is slow",
					reason: "An example incident is assigned to you.",
					body: "Requests are timing out in the synthetic fixture.",
					facet: {
						source,
						entity: "incident",
						id: "ACME-12",
						incidentNumber: 12,
						status: "triggered",
						urgency: "high",
						serviceId: "ACME",
						serviceName: "Example service",
						assignees: ["alice"],
						assignedToMe: true,
						escalationPolicy: "Example responders",
						createdAt: at,
						shiftStart: null,
						shiftEnd: null,
						scheduleName: null,
					},
				},
				...(shift ? [shift] : []),
			];
		}
		case "datadog":
			return profile.connections.datadog
				? [
						{
							...common,
							source,
							sourceKey: "datadog:12",
							url: `${WORK_DATADOG_SITE_HOSTS[profile.connections.datadog.site].web}/monitors/12`,
							kind: "monitor_alert",
							title: "Example latency monitor",
							reason: "An example high-priority monitor is alerting.",
							body: "Example service latency is above its threshold.",
							facet: {
								source,
								monitorId: 12,
								monitorName: "Example latency monitor",
								monitorType: "query alert",
								state: "Alert",
								priority: 1,
								tags: ["service:example"],
								groups: [{ name: "host:example", status: "Alert" }],
								lastTriggeredAt: at,
								muted: false,
							},
						},
					]
				: [];
		case "outlook": {
			if (!profile.connections.outlook) return [];
			const { watch } = profile;
			const author = "bob@example.com";
			const shared = {
				...common,
				source,
				ruleSubjects: { ...emptySubjects, people: [author], author },
			};
			const facet = {
				source,
				conversationId: null,
				from: { name: "Bob", address: author },
				receivedAt: null,
				importance: "normal" as const,
				isRead: false,
				flagged: false,
				categories: [],
				matchedRuleId: null,
				start: null,
				end: null,
				organizer: null,
				attendeeCount: null,
				location: null,
				onlineMeetingUrl: null,
				responseStatus: null,
			};
			const fixture: WorkSourceObservation[] = [];
			if (watch.outlook.mail)
				fixture.push({
					...shared,
					sourceKey: "outlook:mail:example",
					kind: "mail",
					title: "Readiness test follow-up",
					reason: "This example mail is flagged.",
					body: "Can you send the latest readiness test results?",
					facet: { ...facet, entity: "mail", id: "example-mail", flagged: true, receivedAt: at },
				});
			if (watch.outlook.calendar)
				fixture.push({
					...shared,
					sourceKey: "outlook:meeting:example",
					kind: "meeting",
					title: "Readiness test review",
					reason: "An upcoming example meeting is on your calendar.",
					body: "Bring your latest readiness test results.",
					suggestedState: "watching",
					facet: {
						...facet,
						entity: "event",
						id: "example-meeting",
						from: null,
						start: at + 60 * 60_000,
						end: at + 90 * 60_000,
						organizer: author,
						attendeeCount: 2,
						responseStatus: "accepted",
					},
				});
			if (watch.outlook.calendar) {
				const free = eventCandidate(
					{
						id: "example-all-day",
						subject: "Example all-day free hold",
						start: at,
						end: at + 86_400_000,
						showAs: "free",
						isAllDay: true,
						organizer: { emailAddress: { address: author } },
						attendees: [{ emailAddress: { address: author } }],
					},
					new Set<string>(),
					watch.outlook,
					now,
					now + watch.outlook.calendarLookaheadHours * 3_600_000,
				);
				if (free.status === "active") fixture.push(free.observation);
			}
			return fixture;
		}
	}
}

export function createSyntheticSourceConnector(source: WorkSourceKind = "pull_request"): WorkSourceConnector {
	const isolated = isIsolatedIntegrationRuntime(process.env);
	return {
		source,
		isConfigured: (profile) =>
			isolated &&
			(source === "pull_request"
				? !!syntheticRepository(profile)
				: source === "jenkins"
					? profile.connections.jenkins.some(({ id }) =>
							profile.watch.jenkins.jobs.some(({ hostId }) => hostId === id),
						)
					: !!profile.connections[source]),
		async sync({ now, cursor, profile }) {
			if (!isolated)
				return {
					ok: false,
					failure: { kind: "error", message: "Synthetic Work sources require an isolated runtime." },
				};
			const at = typeof cursor === "number" ? cursor : now();
			const observations =
				source === "jira" || source === "slack" || source === "pull_request"
					? [fixture(source, profile, at)].filter((item): item is WorkSourceObservation => item !== null)
					: extendedFixtures(source, profile, at, now());
			return {
				ok: true,
				result: {
					complete: true,
					observations,
					cursor: at,
					warning: null,
					closedKeys: [],
				},
			};
		},
		async testConnection() {
			return isolated
				? { ok: true, message: "Using synthetic Work data.", identity: "alice" }
				: { ok: false, message: "This synthetic connection is unavailable.", identity: null };
		},
	};
}
