import type { WorkReviewPolicy, WorkTrackedRepository } from "../../../core/api/work.js";
import type { WorkSourceFailure } from "../../types.js";
import type { HostReader } from "./http.js";
import { invalid, type PullRequestEvidence, sameLogin } from "./model.js";
import { containsPath, readChangedPaths } from "./ownership-changes.js";
import {
	branchName,
	type CodeOwnerReport,
	canProveSatisfaction,
	codeOwnerApproval,
	MAX_CODEOWNERS_LENGTH,
	readCodeOwnerReport,
} from "./ownership-codeowners.js";

type Ownership = { verification: string | null; approval: "needed" | "satisfied" | null };
const NO_APPROVAL_PROOF: Ownership = { verification: null, approval: null };
const verify = (verification: string): Ownership => ({ verification, approval: null });

export async function readOwnership(
	host: HostReader,
	tracked: WorkTrackedRepository,
	evidence: PullRequestEvidence,
	policy: WorkReviewPolicy,
	fallback: boolean,
): Promise<Ownership> {
	if (
		host.connection.provider !== "bitbucket_server" ||
		tracked.hostId !== host.connection.id ||
		policy.hostId !== host.connection.id
	) {
		return NO_APPROVAL_PROOF;
	}
	const { pr } = evidence;
	const repository = `${tracked.namespace}/${tracked.repo}`.toLowerCase();
	const deployment = policy.deploymentRepositories.find((entry) => entry.repository.toLowerCase() === repository);
	let deploymentNote: string | null = null;
	if (deployment) {
		if (!policy.deploymentAuthors.some((author) => sameLogin(author, pr.author))) {
			deploymentNote = "Deployment author is not on the verified author list.";
		} else if (!deployment.paths.length) {
			deploymentNote = "No verified paths are configured for this deployment repository.";
		}
	}
	const fallbackConfigured =
		fallback &&
		policy.codeOwnersBot !== "" &&
		policy.codeOwnersRepositories.some((repo) => repo.toLowerCase() === repository);
	const excludeOnProof = policy.excludeSatisfied && policy.trustCodeOwnersFallback === true;
	if (deploymentNote && (!fallbackConfigured || !excludeOnProof)) return verify(deploymentNote);

	function verifyOwnership(message: string): Ownership {
		return verify(deploymentNote ?? message);
	}

	let fallbackInput: { source: string; targetRef: string; report: CodeOwnerReport } | null = null;
	if (fallbackConfigured) {
		const source = branchName(pr.sourceRef);
		if (!source || !pr.targetRef || !branchName(pr.targetRef)) {
			return verifyOwnership("Could not verify the pull request's source and target branch refs for CODEOWNERS.");
		}
		const report = readCodeOwnerReport(evidence.comments, policy.codeOwnersBot);
		if (!report.ok) return verifyOwnership(report.failure.message);
		fallbackInput = { source, targetRef: pr.targetRef, report: report.value };
	}
	if (!deployment && !fallbackInput) return NO_APPROVAL_PROOF;

	// A deployment we can't verify can still be excluded, but only with proof that
	// the approval minimum is met. Skip reads that can't possibly establish it.
	const mayExclude =
		deployment && excludeOnProof && fallbackInput && canProveSatisfaction(fallbackInput.report, evidence);
	if (deploymentNote && !mayExclude) return verify(deploymentNote);

	function readFailed(message: string, failure: WorkSourceFailure): Ownership {
		evidence.failures.push(failure);
		return verifyOwnership(message);
	}
	// The caller has validated the tracked repository. Keep the paths fixed and do
	// not follow endpoints or refs supplied by the policy, report, or pagination links.
	const repoPath = `/rest/api/1.0/projects/${encodeURIComponent(tracked.namespace)}/repos/${encodeURIComponent(tracked.repo)}`;
	const changes = await readChangedPaths(host, `${repoPath}/pull-requests/${pr.number}`);
	if (!changes.ok) return readFailed("Could not verify all changed paths for this pull request.", changes.failure);

	if (deployment && !deploymentNote) {
		const allowed = deployment.paths.map((path) => path.replace(/\/$/, ""));
		for (const path of changes.value) {
			if (!allowed.some((root) => containsPath(root, path))) {
				deploymentNote = "Deployment touches paths outside the verified deployment paths.";
				break;
			}
		}
	}
	if (deploymentNote && !mayExclude) return verify(deploymentNote);
	if (!fallbackInput) return NO_APPROVAL_PROOF;
	if (changes.value.has("CODEOWNERS")) return verifyOwnership("This pull request changes CODEOWNERS.");
	const query = new URLSearchParams({ at: fallbackInput.targetRef });
	const response = await host.request(`${repoPath}/raw/CODEOWNERS?${query}`, { accept: "*/*" });
	if (!response.ok) return readFailed("Could not read CODEOWNERS on the target branch.", response.failure);
	const text = response.value.body;
	if (typeof text !== "string" || text.length > MAX_CODEOWNERS_LENGTH || !text.trim()) {
		return readFailed(
			"Could not read CODEOWNERS on the target branch.",
			invalid("Bitbucket did not return a readable CODEOWNERS file within the size limit.").failure,
		);
	}
	const ownership = codeOwnerApproval(text, fallbackInput.source, changes.value, evidence, fallbackInput.report);
	if (!ownership.ok) return verifyOwnership(ownership.failure.message);
	if (deploymentNote && ownership.value !== "satisfied") return verify(deploymentNote);
	return { verification: null, approval: ownership.value };
}
