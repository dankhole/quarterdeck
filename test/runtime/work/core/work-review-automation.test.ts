import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createWorkReviewPolicy, type WorkPullRequestQueue } from "../../../../src/core/api/work.js";
import type { WorkSuggestionRunner } from "../../../../src/work/types.js";
import { emptySubjects, reconcileWorkItems } from "../../../../src/work/work-items.js";
import { WorkStore } from "../../../../src/work/work-store.js";
import { WorkSuggestionJobs } from "../../../../src/work/work-suggestion-jobs.js";
import { createItem, createProfile, HEAD } from "../suggestions/fixtures.js";

const nextHead = "b".repeat(40);

async function fixture() {
	const home = await mkdtemp(join(tmpdir(), "qd-review-automation-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const store = new WorkStore(home);
	const profile = createProfile("bitbucket_server");
	profile.id = randomUUID();
	profile.ai.features.triage.mode = "off";
	profile.ai.features.pr_review.mode = "automatic";
	const watch = profile.watch.pullRequests;
	const policy = createWorkReviewPolicy("host-1");
	watch.reviewPolicies = [policy];
	for (const repo of watch.repositories) repo.autoReview = true;
	const run = vi.fn<WorkSuggestionRunner["run"]>().mockResolvedValue({
		ok: true,
		costUsd: 0,
		output: { feature: "pr_review", summary: "Ready", findings: [], risks: [], verdict: null },
	});
	const jobs = new WorkSuggestionJobs({
		store,
		runner: { isAvailable: () => true, run },
		review: {
			diffFor: async () => ({ ok: true, diff: "+ test" }),
			ensureReviewWorktree: vi.fn(),
			cleanup: vi.fn(),
		},
		now: () => 1000,
		allowed: () => true,
		mayPersist: () => true,
		resolveProjectPath: async () => null,
	});
	const data = await store.read(profile.id);
	function observe(head: string, queue: WorkPullRequestQueue = "needs_my_review", draft = false) {
		const item = createItem("bitbucket_server", head);
		if (item.facet.source !== "pull_request") throw new Error("Expected PR fixture");
		item.facet.author = "bob";
		item.facet.draft = draft;
		item.facet.queues = [queue];
		const observation = {
			...item,
			suggestedState: item.state,
			ownGroupKey: item.sourceKey,
			ruleSubjects: emptySubjects,
		};
		const sync = { observations: [observation], complete: true, closedKeys: [], cursor: null, warning: null };
		jobs.onObservations(data, profile, reconcileWorkItems(data, profile, "pull_request", sync, 1000));
	}
	async function claim() {
		await store.updateCatalog((catalog) => catalog.profiles.push(profile));
		await store.update(profile.id, (current) => Object.assign(current, data));
		jobs.kick(profile.id);
		await jobs.drain(profile.id);
		return store.readSuggestions(profile.id);
	}
	return { observe, profile, policy, watch, suggestions: data.suggestions, claim, run };
}

it.each([false, true])("rechecks the first same-head review at claim (revoked: %s)", async (revoked) => {
	const { observe, watch, suggestions, claim, run } = await fixture();
	observe(HEAD, "excluded");
	expect(suggestions).toHaveLength(0);
	observe(HEAD);
	expect(suggestions).toMatchObject([{ basedOnVersion: HEAD, status: "queued" }]);
	if (revoked) watch.autoReviewAuthors = ["another-author"];
	expect(await claim()).toMatchObject([{ status: revoked ? "cancelled" : "succeeded" }]);
	expect(run).toHaveBeenCalledTimes(revoked ? 0 : 1);
});

it.each(["succeeded", "queued", "running"] as const)("checks reruns after a %s review", async (status) => {
	for (const rerun of [false, true]) {
		const { observe, profile, suggestions } = await fixture();
		profile.ai.rerunReviewOnNewCommit = rerun;
		observe(HEAD);
		suggestions[0].status = status;
		observe(HEAD, "excluded");
		observe(nextHead);
		expect(suggestions.map((entry) => entry.basedOnVersion)).toEqual(rerun ? [HEAD, nextHead] : [HEAD]);
	}
});

it("requires the separate global draft opt-in for automatic reviews, even on an eligible host", async () => {
	const { observe, policy, watch, suggestions } = await fixture();
	policy.excludeDrafts = false;
	observe(HEAD, "needs_my_review", true);
	expect(suggestions).toHaveLength(0);
	watch.includeDrafts = true;
	observe(nextHead, "needs_my_review", true);
	expect(suggestions).toMatchObject([{ basedOnVersion: nextHead }]);
});

it("keeps the original automatic review trigger for hosts without a policy", async () => {
	const { observe, watch, suggestions } = await fixture();
	delete watch.reviewPolicies;
	observe(HEAD, "tracked");
	observe(nextHead);
	expect(suggestions).toMatchObject([{ basedOnVersion: HEAD }]);
});
