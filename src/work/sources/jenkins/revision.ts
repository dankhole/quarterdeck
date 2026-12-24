import { z } from "zod";
import type { WorkJenkinsJob, WorkProfileSettings } from "../../../core/api/work.js";
import { normalizeIntegrationBaseUrl } from "../../../integrations/host-normalization.js";

export const revisionFields = "_class,revision[hash,pullHash],remoteUrls{0,11},lastBuiltRevision[SHA1]";
const gitHash = z
	.string()
	.regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i)
	.transform((value) => value.toLowerCase());
const revision = z.object({ hash: gitHash.nullish(), pullHash: gitHash.nullish() });
const action = z.object({
	_class: z.string().optional(),
	revision: z.unknown().optional(),
	remoteUrls: z.unknown().optional(),
	lastBuiltRevision: z.unknown().optional(),
});
const buildData = z.object({ SHA1: gitHash });
const REMOTE_LIMIT = 10;
const remotes = z.array(z.string().min(1).max(2048)).max(REMOTE_LIMIT + 1);

function remoteLocation(remote: string): { hostname: string; port: string; pathname: string; ssh: boolean } | null {
	const scp = /^[\w.-]+@([a-z\d.-]+):([^\s?#]+)$/i.exec(remote);
	if (scp?.[1] && scp[2])
		return { hostname: scp[1].toLowerCase(), port: "", pathname: `/${scp[2].replace(/^\//, "")}`, ssh: true };
	const url = URL.parse(remote);
	if (!url || !["https:", "http:", "ssh:", "git:"].includes(url.protocol) || url.search || url.hash) return null;
	return {
		hostname: url.hostname.toLowerCase(),
		port: url.port,
		pathname: url.pathname,
		ssh: url.protocol === "ssh:" || url.protocol === "git:",
	};
}

function remoteMatcher(repository: WorkJenkinsJob["repository"], profile: WorkProfileSettings) {
	const host = repository && profile.connections.gitHosts.find(({ id }) => id === repository.hostId);
	const normalized = host && normalizeIntegrationBaseUrl(host.baseUrl);
	if (!repository || !host || !normalized) return null;
	const base = new URL(normalized.baseUrl);
	const basePath = base.pathname.replace(/\/$/, "");
	const context = host.provider === "github" ? basePath.replace(/\/api(?:\/v3)?$/, "") : basePath;
	const hostname = host.provider === "github" && base.hostname === "api.github.com" ? "github.com" : base.hostname;
	const expected = `${repository.namespace}/${repository.repo}`.toLowerCase();
	return (remote: string) => {
		const location = remoteLocation(remote);
		if (!location || location.hostname !== hostname.toLowerCase() || (!location.ssh && location.port !== base.port))
			return false;
		let path = location.pathname;
		if (context && path.startsWith(`${context}/`)) path = path.slice(context.length);
		else if (context && !location.ssh) return false;
		if (host.provider === "bitbucket_server") path = path.replace(/^\/scm\//i, "/");
		return (
			path
				.replace(/^\//, "")
				.replace(/\/$/, "")
				.replace(/\.git$/i, "")
				.toLowerCase() === expected
		);
	};
}

/** Prefer the branch source revision. Checkout records must identify the job's own repository, never a shared library. */
export function jenkinsCommit(
	actions: readonly unknown[],
	repository: WorkJenkinsJob["repository"],
	profile: WorkProfileSettings,
): string | null {
	const candidates = actions.flatMap((raw) => {
		const parsed = action.safeParse(raw);
		return parsed.success ? [parsed.data] : [];
	});
	const revisions = new Set<string>();
	for (const candidate of candidates) {
		if (!candidate.revision || (candidate._class && !/(?:^|\.)SCMRevisionAction$/.test(candidate._class))) continue;
		const fields = revision.safeParse(candidate.revision);
		if (!fields.success) return null;
		// For a PR, pullHash identifies the source head, which may differ from the checkout's merge commit.
		const hash = fields.data.pullHash ?? fields.data.hash;
		if (hash) revisions.add(hash);
	}
	if (revisions.size) return revisions.size === 1 ? (revisions.values().next().value ?? null) : null;
	const matchesOwnRemote = remoteMatcher(repository, profile);
	if (!matchesOwnRemote) return null;
	const matching = new Set<string>();
	for (const candidate of candidates) {
		if (candidate._class && candidate._class !== "hudson.plugins.git.util.BuildData") continue;
		const urls = remotes.safeParse(candidate.remoteUrls);
		if (!urls.success || !urls.data.some(matchesOwnRemote)) continue;
		const hash = buildData.safeParse(candidate.lastBuiltRevision);
		if (!hash.success || urls.data.length > REMOTE_LIMIT || !urls.data.every(matchesOwnRemote)) return null;
		matching.add(hash.data.SHA1);
	}
	return matching.size === 1 ? (matching.values().next().value ?? null) : null;
}
