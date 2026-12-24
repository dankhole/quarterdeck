import { lstat, realpath, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { WorkItem, WorkProfileSettings } from "../../core/api/work.js";
import { areFileSystemPathsEqual } from "../../core/path-comparison.js";
import { assertRuntimeWriteAdmission, withRuntimeWriteOperation } from "../../state/runtime-write-admission.js";
import { withTaskWorktreeSetupLock } from "../../workdir/task-worktree-setup-lock.js";
import type { WorkReviewContextProvider } from "../types.js";
import { pendingReviewCheckoutCleanup } from "./custody.js";
import { ReviewRemovalError, WorkReviewCleanupError, type WorkReviewCleanupFailure } from "./review-cleanup-error.js";
import { checkoutFilterOverrides, gitOutput, type ReviewGit, ReviewGitError, reviewGit } from "./review-git.js";
import { reviewHead, reviewPullRequest, safeReviewId } from "./review-identity.js";
import { missingPath, type ReviewMetadata, ReviewWorktreeStore } from "./review-worktree-store.js";

const DAY_MS = 86_400_000;
const CLEANUP_TIMEOUT_MS = 5000;

export interface ReviewWorktreeDependencies {
	resolveProjectPath: (projectId: string) => Promise<string | null>;
	stateHome: string;
}

type ReviewWorktreeResult = Awaited<ReturnType<WorkReviewContextProvider["ensureReviewWorktree"]>>;

function refName(id: string): string {
	return `refs/quarterdeck-work/${id}`;
}

async function exists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if (missingPath(error)) return false;
		throw error;
	}
}

/** Detached checkout ownership: the persisted record owns the registration and private ref. */
export class ReviewWorktrees {
	private readonly store: ReviewWorktreeStore;
	private readonly operations = new Map<string, Promise<unknown>>();
	private readonly leases = new Map<string, number>();

	constructor(
		private readonly deps: ReviewWorktreeDependencies,
		private readonly git: ReviewGit = reviewGit(),
	) {
		this.store = new ReviewWorktreeStore(deps.stateHome);
	}

	async ensure(profile: WorkProfileSettings, item: WorkItem, signal: AbortSignal): Promise<ReviewWorktreeResult> {
		const fail = (error: string) => ({ ok: false as const, error });
		const pr = reviewPullRequest(profile, item);
		if (!pr || !safeReviewId(profile.id) || !safeReviewId(item.id))
			return fail("Invalid pull request review checkout identity.");
		const expected = reviewHead(pr.headCommit);
		if (!expected) return fail("The pull request head commit is unknown. Refresh the item and retry.");
		const projectId = profile.watch.pullRequests.repositories.find(
			(entry) =>
				entry.hostId === pr.hostId &&
				entry.namespace.toLowerCase() === pr.namespace.toLowerCase() &&
				entry.repo.toLowerCase() === pr.repo.toLowerCase(),
		)?.projectId;
		if (!projectId)
			return fail("Route this tracked repository to a Quarterdeck project before using a review checkout.");
		if (!profile.limits.reviewWorktreeCap) return fail("Review checkouts are disabled by this profile's limit.");
		return this.serialize(profile.id, async () => {
			try {
				signal.throwIfAborted();
				const project = await this.deps.resolveProjectPath(projectId);
				if (!project) return fail("Could not find the Quarterdeck project for this pull request.");
				const projectPath = await realpath(project);
				const folder = await this.store.folder(profile.id, true);
				const path = join(folder, item.id);
				if (pendingReviewCheckoutCleanup(path))
					return fail("This review checkout is held until the previous agent is confirmed stopped.");
				const record = await this.store.read(folder, item.id);
				const metadata = { projectPath, head: expected, lastUsedAt: Date.now(), ready: false };
				if (
					record?.ready &&
					areFileSystemPathsEqual(record.projectPath, projectPath) &&
					record.head === expected &&
					(await this.verify(projectPath, path, expected, signal))
				) {
					await this.store.prepareCheckout(folder, item.id);
					await this.store.save(folder, item.id, { ...metadata, ready: true });
					signal.throwIfAborted();
					return this.acquire(path);
				}
				if (this.leases.has(path)) return fail("Another review is using this checkout. Retry after it finishes.");
				if (!record && (await this.store.entries(folder)).length >= profile.limits.reviewWorktreeCap) {
					return fail(
						"This profile has reached its review checkout limit. Use a diff-only review or increase the limit.",
					);
				}
				if (record) await this.remove(folder, item.id, record, signal);
				if (await exists(path)) return fail("The review checkout path is already in use.");
				const sourceRef =
					pr.provider === "github" ? `refs/pull/${pr.number}/head` : `refs/pull-requests/${pr.number}/from`;
				await this.store.save(folder, item.id, metadata);
				try {
					await this.create(projectPath, path, item.id, sourceRef, expected, signal);
					signal.throwIfAborted();
					await this.store.save(folder, item.id, { ...metadata, ready: true });
					return this.acquire(path);
				} catch (error) {
					await this.remove(folder, item.id, metadata, AbortSignal.timeout(CLEANUP_TIMEOUT_MS)).catch(
						() => undefined,
					);
					throw error;
				}
			} catch (error) {
				return fail(
					signal.aborted
						? "Review checkout cancelled."
						: error instanceof ReviewGitError
							? error.message
							: "Could not prepare the review checkout.",
				);
			}
		});
	}

	async cleanup(profiles: readonly WorkProfileSettings[], openItems: readonly WorkItem[]): Promise<void> {
		const settings = new Map(profiles.map((profile) => [profile.id, profile.limits]));
		const open = new Map<string, Set<string>>();
		for (const item of openItems) {
			if (!item.sourceClosed && item.facet.source === "pull_request" && item.facet.state === "open") {
				const ids = open.get(item.profileId) ?? new Set<string>();
				ids.add(item.id);
				open.set(item.profileId, ids);
			}
		}
		let profileIds: string[];
		try {
			profileIds = await this.store.profileIds();
		} catch (error) {
			if (missingPath(error)) return;
			throw new WorkReviewCleanupError([
				{ profileId: null, itemId: null, artifact: "directory", reason: "not_readable" },
			]);
		}
		const reports = await Promise.all(
			profileIds.map((profileId) =>
				this.serialize(profileId, async () => {
					const failures: WorkReviewCleanupFailure[] = [];
					const note = (
						itemId: string | null,
						artifact: WorkReviewCleanupFailure["artifact"],
						reason: WorkReviewCleanupFailure["reason"],
					) => failures.push({ profileId, itemId, artifact, reason });
					try {
						const folder = await this.store.folder(profileId);
						const limits = settings.get(profileId);
						const entries = (await this.store.entries(folder)).sort(
							(a, b) => (a.metadata?.lastUsedAt ?? 0) - (b.metadata?.lastUsedAt ?? 0),
						);
						let count = entries.length;
						for (const { id, metadata } of entries) {
							if (!metadata) {
								note(id, "metadata", "not_readable");
								continue;
							}
							const expired =
								!limits || Date.now() - metadata.lastUsedAt >= limits.reviewWorktreeIdleDays * DAY_MS;
							if (!expired && open.get(profileId)?.has(id) && count <= (limits?.reviewWorktreeCap ?? 0))
								continue;
							const path = join(folder, id);
							const pending = pendingReviewCheckoutCleanup(path);
							if (pending && !(await pending())) {
								note(id, "checkout", "unconfirmed_stop");
								continue;
							}
							if (this.leases.has(path)) {
								note(id, "checkout", "in_use");
								continue;
							}
							try {
								await this.remove(folder, id, metadata, AbortSignal.timeout(CLEANUP_TIMEOUT_MS));
								count--;
							} catch (error) {
								note(id, error instanceof ReviewRemovalError ? error.artifact : "checkout", "not_removed");
							}
						}
					} catch {
						note(null, "directory", "not_readable");
					}
					return failures;
				}),
			),
		);
		const failures = reports.flat();
		if (failures.length) throw new WorkReviewCleanupError(failures);
	}

	private acquire(path: string): ReviewWorktreeResult {
		this.leases.set(path, (this.leases.get(path) ?? 0) + 1);
		let released = false;
		return {
			ok: true,
			path,
			release: () => {
				if (released) return;
				released = true;
				const count = this.leases.get(path) ?? 1;
				if (count === 1) this.leases.delete(path);
				else this.leases.set(path, count - 1);
			},
		};
	}

	private async serialize<T>(profileId: string, operation: () => Promise<T>): Promise<T> {
		const key = profileId.toLowerCase();
		const previous = this.operations.get(key) ?? Promise.resolve();
		const pending = previous.then(operation, operation);
		this.operations.set(key, pending);
		try {
			return await pending;
		} finally {
			if (this.operations.get(key) === pending) this.operations.delete(key);
		}
	}

	private async registration(project: string, path: string, signal: AbortSignal): Promise<string[] | null> {
		const entries = await gitOutput(
			this.git,
			project,
			["worktree", "list", "--porcelain", "-z"],
			signal,
			"Could not inspect Git review checkouts.",
		);
		return (
			entries
				.split("\0\0")
				.map((entry) => entry.split("\0"))
				.find(([start]) => start?.startsWith("worktree ") && areFileSystemPathsEqual(start.slice(9), path)) ?? null
		);
	}

	private async verify(project: string, path: string, expected: string, signal: AbortSignal): Promise<boolean> {
		if (!(await exists(path))) return false;
		if (!(await lstat(path)).isDirectory()) return false;
		const record = await this.registration(project, path, signal);
		if (!record?.includes("detached") || !record.includes(`HEAD ${expected}`)) return false;
		const actual = await gitOutput(
			this.git,
			path,
			["rev-parse", "--verify", "HEAD"],
			signal,
			"Could not verify the review checkout's head commit.",
		);
		return reviewHead(actual.trim()) === expected;
	}

	private async create(
		project: string,
		path: string,
		id: string,
		sourceRef: string,
		expected: string,
		signal: AbortSignal,
	): Promise<void> {
		const ref = refName(id);
		await withRuntimeWriteOperation([path], async () => {
			assertRuntimeWriteAdmission(path);
			await gitOutput(
				this.git,
				project,
				[
					"fetch",
					"--no-tags",
					"--no-prune",
					"--no-prune-tags",
					"--no-recurse-submodules",
					"--no-auto-maintenance",
					"--no-write-fetch-head",
					"--no-write-commit-graph",
					"--upload-pack=git-upload-pack",
					"--refmap=",
					"origin",
					`+${sourceRef}:${ref}`,
				],
				signal,
				"Could not fetch the pull request head ref from the linked project's origin.",
			);
			const fetched = await gitOutput(
				this.git,
				project,
				["rev-parse", "--verify", ref],
				signal,
				"Could not verify the fetched pull request head.",
			);
			if (reviewHead(fetched.trim()) !== expected)
				throw new ReviewGitError("The pull request head changed. Refresh the item and retry.");
			await withTaskWorktreeSetupLock(project, async () => {
				// Install the checkout DACL before Git writes even its .git marker.
				await this.store.prepareCheckout(dirname(path), id);
				assertRuntimeWriteAdmission(path);
				await gitOutput(
					this.git,
					project,
					["worktree", "add", "--detach", "--no-checkout", "--", path, expected],
					signal,
					"Could not create a detached review checkout.",
				);
				if (!(await this.verify(project, path, expected, signal)))
					throw new ReviewGitError("The review checkout does not match the requested pull request head.");
				// includeIf.gitdir can load checkout-specific filters. Discover and disable them before checkout.
				const filters = await checkoutFilterOverrides(this.git, path, signal);
				assertRuntimeWriteAdmission(path);
				await gitOutput(
					this.git,
					path,
					[...filters, "read-tree", "--reset", "-u", expected],
					signal,
					"Could not populate the detached review checkout.",
				);
			});
		});
	}

	private async remove(folder: string, id: string, record: ReviewMetadata, signal: AbortSignal): Promise<void> {
		const path = join(folder, id);
		let artifact: "checkout" | "ref" | "metadata" = "checkout";
		try {
			await withRuntimeWriteOperation([path], async () => {
				await withTaskWorktreeSetupLock(record.projectPath, async () => {
					const registered = await this.registration(record.projectPath, path, signal);
					if (registered) {
						if (!registered.includes("detached"))
							throw new ReviewGitError("Refusing to remove a checkout attached to a branch.");
						assertRuntimeWriteAdmission(path);
						await gitOutput(
							this.git,
							record.projectPath,
							["worktree", "remove", "--force", "--", path],
							signal,
							"Could not remove the review checkout.",
						);
					} else if (await exists(path)) {
						if (record.ready || !(await lstat(path)).isDirectory())
							throw new ReviewGitError("The review checkout path is already in use.");
						// A crash after private-directory creation may leave a known empty placeholder.
						assertRuntimeWriteAdmission(path);
						await rmdir(path);
					}
					artifact = "ref";
					assertRuntimeWriteAdmission(path);
					await gitOutput(
						this.git,
						record.projectPath,
						["update-ref", "--no-deref", "-d", refName(id)],
						signal,
						"Could not remove the private review ref.",
					);
				});
				artifact = "metadata";
				await this.store.delete(folder, id);
			});
		} catch (cause) {
			throw new ReviewRemovalError(artifact, { cause });
		}
	}
}
