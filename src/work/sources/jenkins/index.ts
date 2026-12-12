import { createHash } from "node:crypto";
import { z } from "zod";
import type { WorkItem, WorkJenkinsConnection, WorkJenkinsJob, WorkProfileSettings } from "../../../core/api/work.js";
import type {
	WorkSourceConnector,
	WorkSourceContext,
	WorkSourceFailure,
	WorkSourceObservation,
	WorkSourceSyncResult,
} from "../../types.js";
import { WORK_REQUEST_BUDGET_MESSAGE } from "../../work-http-admission.js";
import {
	JENKINS_CHECKPOINT_MESSAGE,
	type JenkinsBudget,
	JenkinsReadError,
	type JenkinsReader,
	jenkinsBase,
	jenkinsIdentity,
	jenkinsJobEndpoint,
	jenkinsReader,
	readError,
	sameJenkinsUser,
} from "./api.js";
import {
	BRANCH_PAGE,
	branchName,
	branchPrNumber,
	buildEvidence,
	buildFailures,
	buildObservation,
	completedAt,
	completedBuild,
	failedResult,
	failureStreak,
	jenkinsJobKey,
	jenkinsSourceKey,
	readJob,
	streakCheckpointSchema,
} from "./builds.js";
import { consoleTail } from "./console.js";

export { canonicalPrGroupKey } from "./grouping.js";

const REQUEST_BUDGET = 100;
const controllerProgress = z.object({
	stamp: z.string().length(64),
	index: z.int().nonnegative(),
	offset: z.int().nonnegative(),
	lastBranch: z.string().max(1000).nullable(),
	jobHadErrors: z.boolean(),
	hadErrors: z.boolean(),
	missingKeys: z.array(z.string().max(512)),
	streak: streakCheckpointSchema.nullable(),
});
const cursorSchema = z.object({ controllers: z.record(z.string(), controllerProgress) });
type Progress = z.infer<typeof controllerProgress>;
type Sync = Awaited<ReturnType<WorkSourceConnector["sync"]>>;
type LatestJob = Awaited<ReturnType<typeof readJob>>;
type ScanResult = {
	observations: WorkSourceObservation[];
	closedKeys: Set<string>;
	outOfScopeKeys: Set<string>;
};

function watchedJobs(profile: WorkProfileSettings): Map<string, WorkJenkinsJob[]> {
	const jobs = new Map<string, WorkJenkinsJob[]>();
	for (const job of profile.watch.jenkins.jobs) {
		const existing = jobs.get(job.hostId) ?? [];
		if (!existing.some(({ jobPath }) => jobPath === job.jobPath)) existing.push(job);
		jobs.set(job.hostId, existing);
	}
	return jobs;
}

function scopeFor(job: WorkJenkinsJob, branch: string, causedByMe: boolean, prNumber: number | null) {
	const watchedBranch = job.branches.includes(branch);
	return {
		watchedBranch,
		inScope: job.scope === "all" || watchedBranch || (job.scope === "mine" ? causedByMe : prNumber !== null),
	};
}

export function isJenkinsItemInWatch(item: Pick<WorkItem, "facet">, profile: WorkProfileSettings): boolean {
	const { facet } = item;
	if (facet.source !== "jenkins" || !profile.connections.jenkins.some(({ id }) => id === facet.hostId)) return false;
	if (facet.result === "UNSTABLE" && !profile.watch.jenkins.includeUnstable) return false;
	const split = facet.jobPath.lastIndexOf("/");
	const parent = facet.jobPath.slice(0, split);
	const branch = branchName(facet.jobPath.slice(split + 1));
	return profile.watch.jenkins.jobs.some(
		(job) =>
			job.hostId === facet.hostId &&
			(job.jobPath === facet.jobPath || (facet.branch !== null && split > 0 && job.jobPath === parent)) &&
			scopeFor(job, branch, facet.causedByMe, facet.prNumber).inScope,
	);
}

async function inspectLeaf(input: {
	reader: JenkinsReader;
	endpoint: string;
	job: WorkJenkinsJob;
	childName: string | null;
	leaf: LatestJob;
	settings: WorkJenkinsConnection;
	context: WorkSourceContext;
	open: ReadonlySet<string>;
	cursor: Progress;
}): Promise<{ observation?: WorkSourceObservation; closed?: string; outOfScope?: string }> {
	const { job, leaf, reader, childName, endpoint, settings, context } = input;
	const includeUnstable = context.profile.watch.jenkins.includeUnstable;
	const branch = childName === null ? null : branchName(childName);
	const executablePath = childName === null ? job.jobPath : `${job.jobPath}/${childName}`;
	const leafName = branch ?? branchName(job.jobPath.split("/").at(-1) ?? job.jobPath);
	const prNumber = branchPrNumber(leafName);
	const sourceKey = jenkinsSourceKey(job, branch);
	const existing = input.open.has(sourceKey);
	const build = await completedBuild(reader, endpoint, leaf);
	if (!build || build.building) return {};
	if (build.result === "SUCCESS") return existing ? { closed: sourceKey } : {};
	const result = failedResult(build, includeUnstable);
	if (!result) return existing && build.result === "UNSTABLE" ? { outOfScope: sourceKey } : {};
	const evidence = buildEvidence(build, settings, job, context.profile);
	const { watchedBranch, inScope } = scopeFor(job, leafName, evidence.causedByMe, prNumber);
	if (!inScope) return existing ? { outOfScope: sourceKey } : {};
	if (!existing && completedAt(build) < context.lookbackSince) return {};
	const buildPath = `${endpoint}/${build.number}`;
	let checkpoint = input.cursor.streak;
	if (checkpoint?.jobPath !== executablePath || checkpoint.buildNumber !== build.number) {
		checkpoint = {
			jobPath: executablePath,
			buildNumber: build.number,
			offset: 0,
			previous: null,
			count: 1,
			startedAtBuild: build.number,
			finished: false,
		};
		input.cursor.streak = checkpoint;
	}
	const streak = await failureStreak(reader, endpoint, build, leaf.builds, includeUnstable, checkpoint);
	const failures = await buildFailures(reader, buildPath);
	const body = evidence.causedByMe || watchedBranch ? await consoleTail(reader, buildPath) : null;
	return {
		observation: buildObservation({
			job,
			executablePath,
			displayName: leaf.displayName?.trim() || leafName,
			branch,
			prNumber,
			sourceKey,
			result,
			build,
			evidence,
			watchedBranch,
			url: `${reader.base}${buildPath}/`,
			failures,
			streak,
			body,
		}),
	};
}

function controllerCursor(
	jobs: WorkJenkinsJob[],
	settings: WorkJenkinsConnection | undefined,
	includeUnstable: boolean,
	previous?: Progress,
): Progress {
	const stamp = createHash("sha256")
		.update(JSON.stringify([jobs, settings, includeUnstable]))
		.digest("hex");
	return previous?.stamp === stamp && previous.index < jobs.length
		? previous
		: {
				stamp,
				index: 0,
				offset: 0,
				lastBranch: null,
				jobHadErrors: false,
				hadErrors: false,
				missingKeys: [],
				streak: null,
			};
}

async function scanController(
	context: WorkSourceContext,
	jobs: WorkJenkinsJob[],
	settings: WorkJenkinsConnection | undefined,
	budget: JenkinsBudget,
	cursor: Progress,
	open: ReadonlySet<string>,
	output: ScanResult,
): Promise<{ cursor: Progress | null; failure: WorkSourceFailure | null }> {
	let failure: WorkSourceFailure | null = null;
	function record(error: unknown) {
		if (!(error instanceof JenkinsReadError)) throw error;
		if (
			context.signal.aborted ||
			[WORK_REQUEST_BUDGET_MESSAGE, JENKINS_CHECKPOINT_MESSAGE].includes(error.message) ||
			error.failure.kind === "auth_required" ||
			error.failure.kind === "rate_limited" ||
			error.failure.kind === "unreachable"
		)
			throw error;
		failure ??= error.failure;
		cursor.jobHadErrors = true;
		cursor.hadErrors = true;
	}

	try {
		if (!settings) throw readError("Configure this Jenkins controller in Work Settings.");
		const reader = await jenkinsReader(context, settings, budget);
		if (!sameJenkinsUser(await jenkinsIdentity(reader), settings.username)) {
			throw new JenkinsReadError({
				kind: "auth_required",
				message: "The Jenkins token does not match the account in Work Settings.",
			});
		}
		for (const job of jobs.slice(cursor.index)) {
			try {
				const endpoint = jenkinsJobEndpoint(job.jobPath);
				if (!endpoint) throw readError("Check the Jenkins job path in Work Settings.");
				const inspect = async (leaf: LatestJob, path: string, childName: string | null) => {
					const result = await inspectLeaf({
						reader,
						endpoint: path,
						job,
						childName,
						leaf,
						settings,
						context,
						open,
						cursor,
					});
					if (result.observation) output.observations.push(result.observation);
					if (result.closed) output.closedKeys.add(result.closed);
					if (result.outOfScope) output.outOfScopeKeys.add(result.outOfScope);
				};
				const prefix = `${jenkinsJobKey(job)}:`;
				const missing = new Set(
					(cursor.offset === 0 ? [...open].filter((key) => key.startsWith(prefix)) : cursor.missingKeys).filter(
						(key) => open.has(key),
					),
				);
				try {
					for (;;) {
						// Overlap one branch to detect shifted offsets before inferring that an unseen branch was deleted.
						const page = await readJob(reader, endpoint, Math.max(0, cursor.offset - 1));
						if (!page.jobs) {
							if (cursor.offset !== 0) throw readError("Jenkins did not return the next page of branches.");
							await inspect(page, endpoint, null);
							break;
						}
						if (
							(cursor.offset > 0 && page.jobs[0]?.name !== cursor.lastBranch) ||
							new Set(page.jobs.map(({ name }) => name)).size !== page.jobs.length
						) {
							throw readError("Jenkins branch membership changed while paging. The next check will rescan it.");
						}
						for (const { name } of cursor.offset ? page.jobs.slice(1) : page.jobs) {
							try {
								const child = !name.includes("/") && jenkinsJobEndpoint(`${job.jobPath}/${name}`);
								if (!child) throw readError("Jenkins returned an unsupported branch job name.");
								await inspect(await readJob(reader, child, null), child, name);
							} catch (error) {
								record(error);
							}
							missing.delete(jenkinsSourceKey(job, branchName(name)));
							cursor.offset++;
							cursor.lastBranch = name;
							cursor.streak = null;
						}
						if (page.jobs.length < BRANCH_PAGE) {
							if (!cursor.jobHadErrors) for (const key of missing) output.outOfScopeKeys.add(key);
							break;
						}
					}
				} finally {
					cursor.missingKeys = [...missing];
				}
			} catch (error) {
				record(error);
			}
			cursor.index++;
			cursor.offset = 0;
			cursor.lastBranch = null;
			cursor.jobHadErrors = false;
			cursor.missingKeys = [];
			cursor.streak = null;
		}
		return {
			cursor: null,
			failure:
				failure ??
				(cursor.hadErrors
					? { kind: "error", message: "Some Jenkins jobs could not be read; the next check will rescan them." }
					: null),
		};
	} catch (error) {
		if (!(error instanceof JenkinsReadError) || context.signal.aborted) throw error;
		return { cursor, failure: error.failure };
	}
}

async function sync(context: WorkSourceContext): Promise<Sync> {
	const watched = watchedJobs(context.profile);
	const skip = new Set(context.skipControllerIds);
	const jobs = [...watched].filter(([id]) => !skip.has(id));
	const previous = cursorSchema.safeParse(context.cursor);
	const next = new Map(
		previous.success ? Object.entries(previous.data.controllers).filter(([id]) => watched.has(id)) : [],
	);
	const output: ScanResult = { observations: [], closedKeys: new Set(), outOfScopeKeys: new Set() };
	const warnings: string[] = [];
	const failures = new Map<string, WorkSourceFailure>();
	const open = new Set(context.openSourceKeys);
	let remaining = REQUEST_BUDGET;

	function result(complete: boolean): WorkSourceSyncResult {
		const observedKeys = new Set(output.observations.map(({ sourceKey }) => sourceKey));
		return {
			observations: output.observations,
			closedKeys: [...output.closedKeys],
			outOfScopeKeys: [...output.outOfScopeKeys].filter(
				(key) => !observedKeys.has(key) && !output.closedKeys.has(key),
			),
			complete,
			warning: warnings.length ? warnings.join(" ").slice(0, 1000) : null,
			cursor: next.size ? { controllers: Object.fromEntries(next) } : null,
			...(failures.size ? { controllerFailures: Object.fromEntries(failures) } : {}),
		};
	}
	try {
		for (const [position, [id, watches]] of jobs.entries()) {
			const settings = context.profile.connections.jenkins.find((entry) => entry.id === id);
			const cursor = controllerCursor(
				watches,
				settings,
				context.profile.watch.jenkins.includeUnstable,
				next.get(id),
			);
			next.set(id, cursor);
			// Reserve each controller a share, so a wide project never consumes the healthy controller's turn.
			const share = Math.floor(remaining / (jobs.length - position));
			const budget = { remaining: share };
			const scan = await scanController(context, watches, settings, budget, cursor, open, output);
			remaining -= share - budget.remaining;
			if (!scan.cursor) next.delete(id);
			if (scan.failure) {
				const { message } = scan.failure;
				const incomplete = [WORK_REQUEST_BUDGET_MESSAGE, JENKINS_CHECKPOINT_MESSAGE].includes(message);
				if (!incomplete) failures.set(id, scan.failure);
				warnings.push(`Jenkins controller ${id} (${incomplete ? "incomplete" : scan.failure.kind}): ${message}`);
			}
		}
	} catch (error) {
		if (!context.signal.aborted) throw error;
		return {
			ok: false,
			failure: { kind: "error", message: "Jenkins check was cancelled." },
			partialResult: result(false),
		};
	}
	return { ok: true, result: result(warnings.length === 0 && jobs.length === watched.size) };
}

export function createJenkinsSourceConnector(): WorkSourceConnector {
	return {
		source: "jenkins",
		isConfigured(profile) {
			return profile.watch.jenkins.jobs.some(
				({ hostId, jobPath }) =>
					jenkinsJobEndpoint(jobPath) &&
					profile.connections.jenkins.some((host) => host.id === hostId && jenkinsBase(host)),
			);
		},
		sync,
		async testConnection(context, slot) {
			const settings = context.profile.connections.jenkins.find(({ id }) => slot === `jenkins:${id}`);
			if (!settings) return { ok: false, message: "Select a Jenkins controller to test.", identity: null };
			try {
				const reader = await jenkinsReader(context, settings, { remaining: 1 });
				const identity = await jenkinsIdentity(reader);
				if (!sameJenkinsUser(identity, settings.username))
					return {
						ok: false,
						message: "The Jenkins token does not match the account in Work Settings.",
						identity,
					};
				return { ok: true, message: "Connected to Jenkins.", identity };
			} catch (error) {
				if (!(error instanceof JenkinsReadError)) throw error;
				return { ok: false, message: error.message, identity: null };
			}
		},
	};
}
