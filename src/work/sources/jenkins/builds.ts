import { createHash } from "node:crypto";
import { z } from "zod";
import { RUNTIME_JIRA_ISSUE_KEY_PATTERN } from "../../../core/api/integrations.js";
import type { WorkJenkinsConnection, WorkJenkinsJob, WorkProfileSettings } from "../../../core/api/work.js";
import { safeIntegrationNavigationUrl } from "../../../integrations/link-parsing.js";
import type { WorkSourceObservation } from "../../types.js";
import {
	JenkinsReadError,
	type JenkinsReader,
	jenkinsApi,
	jenkinsBuildNumber,
	readError,
	sameJenkinsUser,
} from "./api.js";
import { jenkinsPlainText, redactJenkinsSecrets } from "./console.js";
import { canonicalPrGroupKey } from "./grouping.js";
import { jenkinsCommit, revisionFields } from "./revision.js";

export const BRANCH_PAGE = 25;
const HISTORY_PAGE = 30;
const branchList = z.array(z.object({ name: z.string().min(1).max(1000) })).max(BRANCH_PAGE);
const user = z.object({ id: z.string().nullish(), fullName: z.string().nullish() });
const changes = z.object({
	items: z
		.array(z.object({ authorEmail: z.string().nullish(), authorName: z.string().nullish(), author: user.nullish() }))
		.max(50),
});
const buildState = z.object({
	number: jenkinsBuildNumber,
	result: z.string().nullish(),
	building: z.boolean().optional(),
});
const buildSchema = buildState.extend({
	timestamp: z.int().nonnegative(),
	duration: z.int().nonnegative().nullish(),
	culprits: z.array(user).max(50).nullish(),
	changeSets: z.array(changes).max(10).nullish(),
	changeSet: changes.nullish(),
	actions: z
		.array(
			z.looseObject({
				causes: z
					.array(z.object({ userId: z.string().nullish() }))
					.max(50)
					.nullish(),
			}),
		)
		.max(30)
		.nullish(),
});
const jobSchema = z.object({
	displayName: z.string().nullish(),
	jobs: branchList.optional(),
	lastCompletedBuild: buildSchema.nullish(),
	lastBuild: buildState.nullish(),
	builds: z.array(buildState).max(HISTORY_PAGE).optional(),
});
type Build = z.infer<typeof buildSchema>;
type BuildState = z.infer<typeof buildState>;
type FailedResult = "FAILURE" | "UNSTABLE";
const stateFields = "number,result,building";
const changeFields = "authorEmail,authorName,author[id,fullName]";
const buildFields = `${stateFields},timestamp,duration,culprits[id,fullName]{0,50},changeSet[items[${changeFields}]{0,50}],changeSets[items[${changeFields}]{0,50}]{0,10},actions[causes[userId]{0,50},${revisionFields}]{0,30}`;

function parse<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
	const result = schema.safeParse(value);
	if (!result.success) throw readError(`Jenkins returned invalid ${label}.`);
	return result.data;
}

export async function readJob(reader: JenkinsReader, endpoint: string, branchOffset: number | null) {
	const fields =
		branchOffset === null
			? `displayName,lastBuild[${stateFields}],lastCompletedBuild[${buildFields}],builds[${stateFields}]{0,${HISTORY_PAGE}}`
			: `jobs[name]{${branchOffset},${branchOffset + BRANCH_PAGE}}${branchOffset === 0 ? `,displayName,lastBuild[${stateFields}],lastCompletedBuild[${buildFields}],builds[${stateFields}]{0,${HISTORY_PAGE}}` : ""}`;
	return parse(jobSchema, (await reader.get(jenkinsApi(endpoint, fields))).body, "job status");
}

export async function completedBuild(
	reader: JenkinsReader,
	endpoint: string,
	job: Awaited<ReturnType<typeof readJob>>,
) {
	if (job.lastCompletedBuild) return job.lastCompletedBuild;
	const last = job.lastBuild;
	if (last?.result && last.building !== true) {
		const build = parse(
			buildSchema,
			(await reader.get(jenkinsApi(`${endpoint}/${last.number}`, buildFields))).body,
			"build status",
		);
		if (build.number !== last.number) throw readError("Jenkins returned a different build than requested.");
		return build;
	}
	if (job.lastCompletedBuild === undefined && job.lastBuild === undefined) {
		throw readError("Jenkins did not return the latest build. Watch a build job or a multibranch project.");
	}
	return null;
}

export function completedAt(build: Build): number {
	return build.timestamp + (build.duration ?? 0);
}

export function failedResult(build: BuildState, includeUnstable: boolean): FailedResult | null {
	if (build.building || !build.result) return null;
	return build.result === "FAILURE" || (includeUnstable && build.result === "UNSTABLE") ? build.result : null;
}

export function branchName(itemName: string): string {
	// Jenkins' Branch API name encodes '/' (and special characters) inside a single job name.
	try {
		const decoded = decodeURIComponent(itemName);
		return /[\p{Cc}\p{Cs}]/u.test(decoded) ? itemName : decoded;
	} catch {
		return itemName;
	}
}

// Escape separators while keeping ordinary job and branch names readable in diagnostics.
const escapeKeyPart = (value: string) => value.replaceAll("%", "%25").replaceAll(":", "%3A");

export function jenkinsJobKey(job: WorkJenkinsJob): string {
	return `jenkins:${job.hostId}:${escapeKeyPart(job.jobPath)}`;
}

export function jenkinsSourceKey(job: WorkJenkinsJob, branch: string | null): string {
	const jobKey = jenkinsJobKey(job);
	const key = branch === null ? jobKey : `${jobKey}:${escapeKeyPart(branch)}`;
	if (key.length <= 512) return key;
	const prefix = `jenkins:${job.hostId}:`;
	return `${prefix}:sha256:${digest(key.slice(prefix.length))}`;
}

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

export function branchPrNumber(branch: string): number | null {
	const number = Number(/^PR-([1-9]\d*)$/.exec(branch)?.[1]);
	return Number.isSafeInteger(number) ? number : null;
}

export const streakCheckpointSchema = z.object({
	jobPath: z.string().max(1000),
	buildNumber: jenkinsBuildNumber,
	offset: z.int().nonnegative(),
	previous: jenkinsBuildNumber.nullable(),
	count: z.int().positive(),
	startedAtBuild: jenkinsBuildNumber,
	finished: z.boolean(),
});
export type StreakCheckpoint = z.infer<typeof streakCheckpointSchema>;

export async function failureStreak(
	reader: JenkinsReader,
	endpoint: string,
	latest: Build,
	initialHistory: BuildState[] | undefined,
	includeUnstable: boolean,
	checkpoint: StreakCheckpoint,
): Promise<{ count: number; startedAtBuild: number }> {
	const historySchema = z.object({ builds: z.array(buildState).max(HISTORY_PAGE) });
	while (!checkpoint.finished) {
		// Include the prior page's last build to detect offsets shifted by newly queued builds or retention.
		const from = Math.max(0, checkpoint.offset - 1);
		const history =
			(checkpoint.offset === 0 && initialHistory) ||
			parse(
				historySchema,
				(await reader.get(jenkinsApi(endpoint, `builds[${stateFields}]{${from},${from + HISTORY_PAGE}}`))).body,
				"build history",
			).builds;
		if (checkpoint.offset && history[0]?.number !== checkpoint.previous) {
			throw readError("Jenkins build history changed while paging. The next check will rescan it.");
		}
		for (const build of checkpoint.offset ? history.slice(1) : history) {
			if (checkpoint.previous !== null && build.number >= checkpoint.previous) {
				throw readError("Jenkins returned repeated or unordered build history.");
			}
			checkpoint.previous = build.number;
			checkpoint.offset++;
			if (build.number >= latest.number || build.building || !build.result) continue;
			if (!failedResult(build, includeUnstable)) {
				checkpoint.finished = true;
				break;
			}
			checkpoint.count++;
			checkpoint.startedAtBuild = build.number;
		}
		checkpoint.finished ||= history.length < HISTORY_PAGE;
	}
	return { count: checkpoint.count, startedAtBuild: checkpoint.startedAtBuild };
}

async function optionalReport<T>(fn: () => Promise<T>): Promise<T | null> {
	try {
		return await fn();
	} catch (error) {
		if (error instanceof JenkinsReadError && [404, 405, 416, 501].includes(error.httpStatus ?? 0)) return null;
		throw error;
	}
}

const pipelineSchema = z.object({ stages: z.array(z.object({ name: z.string(), status: z.string() })) });
const testsSchema = z.object({
	suites: z
		.array(
			z.object({
				cases: z.array(z.object({ name: z.string(), className: z.string().nullish(), status: z.string() })).max(30),
			}),
		)
		.max(20),
});

export async function buildFailures(reader: JenkinsReader, endpoint: string): Promise<string[]> {
	const stages = await optionalReport(async () =>
		parse(pipelineSchema, (await reader.get(`${endpoint}/wfapi/describe`)).body, "pipeline stages"),
	);
	const tests = await optionalReport(async () =>
		parse(
			testsSchema,
			(await reader.get(jenkinsApi(`${endpoint}/testReport`, "suites[cases[className,name,status]{0,30}]{0,20}")))
				.body,
			"test results",
		),
	);
	const failures = [
		...(stages?.stages.filter(({ status }) => status === "FAILED" || status === "UNSTABLE").map(({ name }) => name) ??
			[]),
		...(tests?.suites.flatMap(({ cases }) =>
			cases
				.filter(({ status }) => status === "FAILED" || status === "REGRESSION")
				.map(({ className, name }) => (className ? `${className}.${name}` : name)),
		) ?? []),
	];
	return [
		...new Set(
			failures.map((name) => redactJenkinsSecrets(jenkinsPlainText(name)).trim().slice(0, 500)).filter(Boolean),
		),
	]
		.sort()
		.slice(0, 50);
}

function grouping(job: WorkJenkinsJob, branch: string, prNumber: number | null): string[] {
	const keys = new Set<string>();
	const repo = job.repository;
	if (prNumber && repo?.namespace && repo.repo) {
		const key = `pr:${repo.hostId}:${repo.namespace}/${repo.repo}#${prNumber}`;
		if (key.length <= 512 && canonicalPrGroupKey(key)) keys.add(key);
	}
	for (const { 0: key } of (prNumber ? "" : branch).matchAll(/\b[A-Z][A-Z0-9_]*-[1-9][0-9]*\b/g)) {
		if (key.length <= 64 && RUNTIME_JIRA_ISSUE_KEY_PATTERN.test(key)) keys.add(`jira:${key}`);
	}
	return [...keys].slice(0, 20);
}

export function buildEvidence(
	build: Build,
	settings: WorkJenkinsConnection,
	job: WorkJenkinsJob,
	profile: WorkProfileSettings,
) {
	const changes = [...(build.changeSet?.items ?? []), ...(build.changeSets ?? []).flatMap(({ items }) => items)];
	const culprits = [
		...new Set(build.culprits?.flatMap(({ id, fullName }) => id?.trim() || fullName?.trim() || []) ?? []),
	];
	const me = (id: string | null | undefined) => sameJenkinsUser(id, settings.username);
	const commitAuthors = new Set(settings.commitAuthors.map((author) => author.trim().toLowerCase()).filter(Boolean));
	const authored = (author: string | null | undefined) => !!author && commitAuthors.has(author.trim().toLowerCase());
	const causedByMe = !!(
		build.culprits?.some(({ id }) => me(id)) ||
		changes.some(
			({ author, authorEmail, authorName }) =>
				me(author?.id) || authored(authorEmail) || authored(authorName) || authored(author?.fullName),
		) ||
		build.actions?.some(({ causes }) => causes?.some(({ userId }) => me(userId)))
	);
	return {
		causedByMe,
		culprits: culprits.map((culprit) => jenkinsPlainText(culprit).slice(0, 255)),
		commit: jenkinsCommit(build.actions ?? [], job.repository, profile),
	};
}

export function buildObservation(input: {
	job: WorkJenkinsJob;
	executablePath: string;
	displayName: string;
	branch: string | null;
	prNumber: number | null;
	sourceKey: string;
	result: FailedResult;
	build: Build;
	evidence: ReturnType<typeof buildEvidence>;
	watchedBranch: boolean;
	url: string;
	failures: string[];
	streak: Awaited<ReturnType<typeof failureStreak>>;
	body: string | null;
}): WorkSourceObservation {
	const { job, build, evidence, branch, prNumber, result, displayName, failures } = input;
	const resultText = result === "UNSTABLE" ? "is unstable" : "failed";
	const reason = evidence.causedByMe
		? `A build you started or contributed to ${resultText}.`
		: input.watchedBranch
			? `A build on your watched branch ${branch ?? displayName} ${resultText}.`
			: `A build on a Jenkins job you watch ${resultText}.`;
	const attentionVersion = `${input.streak.startedAtBuild}:${digest(JSON.stringify(failures))}`;
	return {
		source: "jenkins",
		sourceKey: input.sourceKey,
		kind: evidence.causedByMe ? "build_mine" : "build_failed",
		title: `${displayName} #${build.number} ${resultText}`.slice(0, 1000),
		reason: reason.slice(0, 1000),
		url: input.url.length <= 2048 ? safeIntegrationNavigationUrl(input.url, true) : null,
		suggestedState: evidence.causedByMe || input.watchedBranch ? "needs_you" : "watching",
		sourceVersion: `${build.number}:${digest(JSON.stringify([result, failures, evidence, input.streak.count, input.body]))}`,
		attentionVersion,
		sourceUpdatedAt: completedAt(build),
		messages: [],
		body: input.body,
		facet: {
			source: "jenkins",
			hostId: job.hostId,
			jobPath: input.executablePath,
			jobName: displayName.slice(0, 500),
			buildNumber: build.number,
			result,
			branch: branch?.slice(0, 255) ?? null,
			prNumber,
			...evidence,
			startedAt: build.timestamp,
			durationMs: build.duration ?? null,
			failures,
			failingStreak: input.streak.count,
		},
		groupKeys: grouping(job, branch ?? displayName, prNumber),
		ownGroupKey: null,
		changeNote: null,
		sourceClosed: false,
		ruleSubjects: {
			people: evidence.culprits,
			channels: [],
			bots: [],
			repository: job.repository ? `${job.repository.namespace}/${job.repository.repo}` : null,
			author: null,
		},
	};
}
