import type { WorkProfileSettings, WorkTrackedRepository } from "../../../core/api/work.js";
import type {
	WorkSourceConnector,
	WorkSourceContext,
	WorkSourceFailure,
	WorkSourceObservation,
	WorkSourceSyncResult,
} from "../../types.js";
import { WORK_REQUEST_BUDGET_MESSAGE } from "../../work-http-admission.js";
import { bitbucketIdentity, bitbucketRepository } from "./bitbucket.js";
import { githubIdentity, githubRepository } from "./github.js";
import { connectHost, type HostReader, trackRequestBudget } from "./http.js";
import { invalid, type PullRequest, type PullRequestEvidence, pullRequestEvidence, sameLogin } from "./model.js";
import { buildObservation, repositoryKey } from "./observation.js";
import { RepositoryRotation } from "./rotation.js";

const validIdentifier = /^(?!\.{1,2}$)[\w.~-]+$/;

function validRepository(repository: WorkTrackedRepository): boolean {
	return (
		validIdentifier.test(repository.namespace) &&
		!/^~\.{0,2}$/.test(repository.namespace) &&
		validIdentifier.test(repository.repo) &&
		repositoryKey(repository).length <= 495
	);
}

function priorNumbers(keys: readonly string[], repository: WorkTrackedRepository): Map<number, string[]> {
	const hostPrefix = `pr:${repository.hostId}:`;
	const prefix = `${repositoryKey(repository)}#`;
	const result = new Map<number, string[]>();
	for (const key of keys) {
		if (!key.startsWith(hostPrefix) || !key.toLowerCase().startsWith(prefix.toLowerCase())) continue;
		const id = key.slice(prefix.length);
		const number = Number(id);
		if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(number)) continue;
		const matches = result.get(number) ?? [];
		matches.push(key);
		result.set(number, matches);
	}
	return result;
}

function watchedRepositories(profile: WorkProfileSettings): WorkTrackedRepository[] {
	const unique = new Map<string, WorkTrackedRepository>();
	for (const repository of profile.watch.pullRequests.repositories) {
		const key = `${repository.hostId}:${repository.namespace.toLowerCase()}/${repository.repo.toLowerCase()}`;
		if (!unique.has(key)) unique.set(key, repository);
	}
	return [...unique.values()];
}

function observeKnown(
	host: HostReader,
	repository: WorkTrackedRepository,
	keys: readonly string[],
	evidence: PullRequestEvidence | null,
	excludedDraft: boolean,
	observations: WorkSourceObservation[],
): void {
	if (!evidence) return;
	for (const sourceKey of keys)
		observations.push(buildObservation(host, repository, evidence, { sourceKey, excludedDraft }));
}

async function sync(context: WorkSourceContext): ReturnType<WorkSourceConnector["sync"]> {
	const { profile } = context;
	const { includeDrafts, reviewPolicies } = profile.watch.pullRequests;
	const policies = new Map(reviewPolicies?.map((policy) => [policy.hostId, policy]));
	const rotation = new RepositoryRotation(watchedRepositories(profile), context.cursor);
	const budget = trackRequestBudget(context.http);
	const connections = new Map<string, ReturnType<typeof connectHost>>();
	const closed = new Set<string>();
	const observations: WorkSourceObservation[] = [];
	const warnings: string[] = [];
	const failureKinds = new Map<WorkSourceFailure["kind"], WorkSourceFailure>();
	let repositoriesStarted = 0;
	let openSeen = 0;
	for (const [index, repository] of rotation.ordered.entries()) {
		if (context.signal.aborted) return invalid("Pull request check was cancelled.");
		const progress = rotation.forRepository(repository);
		const resumeAfter = progress.resumeAfter ?? 0;
		let repositoryFailed = false;
		const report = (failure: WorkSourceFailure): void => {
			repositoryFailed = true;
			progress.covered = false;
			const previous = failureKinds.get(failure.kind);
			if (
				!previous ||
				(failure.kind === "rate_limited" &&
					previous.kind === "rate_limited" &&
					(failure.retryAfterMs ?? 60_000) > (previous.retryAfterMs ?? 60_000))
			)
				failureKinds.set(failure.kind, failure);
			const warning = `${repository.namespace}/${repository.repo}: ${failure.message}`;
			if (warnings.length < 5 && !warnings.includes(warning)) warnings.push(warning);
		};
		rotation.resumeAt(index + 1);
		const settings = profile.connections.gitHosts.find((host) => host.id === repository.hostId);
		if (!settings?.username.trim() || !validRepository(repository)) {
			report(invalid("Check this repository's name, host and account in Work Settings.").failure);
			continue;
		}
		let connection = connections.get(settings.id);
		if (!connection) {
			connection = connectHost(settings, { ...context, http: budget.client });
			connections.set(settings.id, connection);
		}
		const opened = await connection;
		if (!opened.ok) {
			report(opened.failure);
			continue;
		}
		const host = opened.value;
		const policy = settings.provider === "bitbucket_server" ? policies.get(settings.id) : undefined;
		const ignoreDrafts = !policy && !includeDrafts;
		const reader =
			settings.provider === "github"
				? githubRepository(host, repository)
				: bitbucketRepository(host, repository, policy);
		const prior = priorNumbers(context.openSourceKeys, repository);
		const listed = await reader.list();
		if (listed.started) repositoriesStarted++;
		if (listed.failure && !budget.exhausted && !host.blockingFailure) report(listed.failure);
		const open = new Map<number, PullRequest>();
		for (const raw of listed.values) {
			const pr = reader.parseOpen(raw);
			if (!pr || open.has(pr.number))
				report(invalid("The repository returned invalid or repeated open pull requests.").failure);
			else open.set(pr.number, pr);
		}
		openSeen += open.size;
		let lastFinished = resumeAfter;
		const numbers = [...new Set([...open.keys(), ...prior.keys()])].sort((a, b) => a - b);
		for (const number of numbers) {
			if (context.signal.aborted) return invalid("Pull request check was cancelled.");
			if (budget.exhausted || host.blockingFailure) break;
			if (number <= resumeAfter) continue;
			let pr = open.get(number);
			const keys = prior.get(number) ?? [];
			if (!pr) {
				// A missing row (even on a complete list) is not evidence of closure.
				const result = await reader.state(number);
				if (budget.exhausted || host.blockingFailure) break;
				if (!result.ok) report(result.failure);
				else if (result.value.state !== "open") {
					for (const key of keys) closed.add(key);
					observeKnown(host, repository, keys, result.value.evidence, false, observations);
				} else {
					openSeen++;
					if (policy) {
						pr = result.value.evidence?.pr;
						if (!pr)
							report(
								invalid("Bitbucket could not verify the details of a previously seen pull request.").failure,
							);
					} else if (ignoreDrafts && result.value.evidence?.pr.draft) {
						observeKnown(host, repository, keys, result.value.evidence, true, observations);
					}
				}
			}
			if (pr?.draft && ignoreDrafts) {
				observeKnown(host, repository, keys, pullRequestEvidence(pr), true, observations);
			} else if (pr) {
				const evidence = await reader.read(pr);
				if (budget.exhausted || host.blockingFailure) break;
				if (evidence.pr.state !== "open") {
					for (const key of keys) closed.add(key);
					observeKnown(host, repository, keys, evidence, false, observations);
				} else if (evidence.pr.draft && ignoreDrafts) {
					observeKnown(
						host,
						repository,
						keys,
						pullRequestEvidence(evidence.pr, evidence.reviewers),
						true,
						observations,
					);
				} else if (keys.length) observeKnown(host, repository, keys, evidence, false, observations);
				else observations.push(buildObservation(host, repository, evidence));
				for (const failure of evidence.failures) report(failure);
			}
			lastFinished = number;
		}
		if (budget.exhausted || host.blockingFailure) {
			progress.covered = false;
			progress.resumeAfter = lastFinished;
			progress.hadErrors ||= repositoryFailed;
			if (budget.exhausted) {
				// A repository offered only the tail of a budget gets first chance next time.
				if (index > 0 && lastFinished === resumeAfter) rotation.resumeAt(index);
				break;
			}
			if (host.blockingFailure) report(host.blockingFailure);
			continue;
		}
		progress.covered = !repositoryFailed && !progress.hadErrors;
		progress.hadErrors = false;
		progress.resumeAfter = null;
		if (progress.covered) progress.lastFullCheckAt = context.now();
		if (rotation.covered && !failureKinds.size) break;
	}
	if (context.signal.aborted) return invalid("Pull request check was cancelled.");
	const complete = !budget.exhausted && !failureKinds.size && rotation.covered;
	const result: WorkSourceSyncResult = {
		observations,
		complete,
		closedKeys: [...closed],
		cursor: rotation.cursor(complete),
		prCoverage: {
			checked: rotation.ordered.filter((repository) => rotation.forRepository(repository).covered).length,
			total: rotation.ordered.length,
			open: openSeen,
		},
		warning: budget.exhausted
			? WORK_REQUEST_BUDGET_MESSAGE
			: warnings.join(" ").slice(0, 1000) ||
				(complete ? null : "The next check will continue the repository rotation."),
	};
	const cooldown = failureKinds.get("rate_limited") ?? failureKinds.get("auth_required");
	if (cooldown) return { ok: false, failure: cooldown, partialResult: result };
	if (rotation.ordered.length && !budget.exhausted && !repositoriesStarted && !closed.size) {
		return {
			ok: false,
			failure:
				failureKinds.get("unreachable") ??
				failureKinds.get("error") ??
				invalid("Could not read any configured pull request repositories.").failure,
			partialResult: result,
		};
	}
	return { ok: true, result };
}

export function createPullRequestSourceConnector(): WorkSourceConnector {
	return {
		source: "pull_request",
		isConfigured(profile) {
			return profile.watch.pullRequests.repositories.some((repository) =>
				profile.connections.gitHosts.some((host) => host.id === repository.hostId),
			);
		},
		sync,
		async testConnection(context, slot) {
			const settings = context.profile.connections.gitHosts.find((host) => slot === `git_host:${host.id}`);
			if (!settings)
				return { ok: false, message: "Configure this Git host in Work Settings first.", identity: null };
			const connection = await connectHost(settings, context);
			if (!connection.ok) return { ok: false, message: connection.failure.message, identity: null };
			const result =
				settings.provider === "github"
					? await githubIdentity(connection.value)
					: await bitbucketIdentity(connection.value);
			if (!result.ok) return { ok: false, message: result.failure.message, identity: null };
			const identity = result.value?.slice(0, 255) ?? null;
			if (!identity)
				return {
					ok: true,
					message: "Reached Bitbucket, but it did not report the authenticated username.",
					identity,
				};
			if (settings.username.trim() && !sameLogin(settings.username.trim(), identity)) {
				return {
					ok: true,
					message: "Connected, but the authenticated account differs from the username in Work Settings.",
					identity,
				};
			}
			return { ok: true, message: "Connected to the Git host.", identity };
		},
	};
}
