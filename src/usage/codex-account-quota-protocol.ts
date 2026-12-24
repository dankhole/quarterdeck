import type { CodexAccountQuota } from "../core/api/task-usage";

function object(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The protocol can expose an email and workspace/account ID; keep them inside the helper read. */
export function readChatgptAccountIdentity(value: unknown): string | null {
	const response = object(value);
	const account = object(response?.account);
	if (
		response?.requiresOpenaiAuth !== true ||
		(response.authMode != null && response.authMode !== "chatgpt") ||
		account?.type !== "chatgpt" ||
		typeof account.email !== "string" ||
		!account.email.trim() ||
		account.email.length > 512 ||
		typeof account.planType !== "string" ||
		!account.planType.trim() ||
		account.planType.length > 128
	)
		return null;
	const optionalId = (id: unknown) => (typeof id === "string" && id.length <= 512 ? id : null);
	return JSON.stringify([
		account.email,
		account.planType,
		optionalId(account.accountId),
		optionalId(account.workspaceId),
	]);
}

export function projectCodexQuotaWindows(result: unknown): CodexAccountQuota["windows"] {
	const response = object(result);
	const buckets = object(response?.rateLimitsByLimitId);
	if (response?.rateLimitsByLimitId != null && !buckets) return [];
	const legacy = object(response?.rateLimits);
	const legacyIsAggregate =
		legacy && (legacy.limitId === "codex" || (!buckets && legacy.limitId == null && legacy.limitName == null));
	const bucket = buckets?.codex == null ? (legacyIsAggregate ? legacy : undefined) : object(buckets.codex);
	if (!bucket || (bucket.limitId != null && bucket.limitId !== "codex") || bucket.normalModelSlug != null) return [];

	const windows: CodexAccountQuota["windows"] = [];
	for (const value of [bucket.primary, bucket.secondary]) {
		const window = object(value);
		if (!window) continue;
		const { usedPercent, windowDurationMins, resetsAt } = window;
		if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100)
			continue;
		const projected: CodexAccountQuota["windows"][number] = { usedPercent };
		if (
			typeof windowDurationMins === "number" &&
			Number.isSafeInteger(windowDurationMins) &&
			windowDurationMins > 0
		) {
			projected.durationMinutes = windowDurationMins;
		}
		if (resetsAt != null) {
			if (
				typeof resetsAt !== "number" ||
				!Number.isSafeInteger(resetsAt) ||
				resetsAt <= 0 ||
				!Number.isSafeInteger(resetsAt * 1_000)
			)
				continue;
			projected.resetsAt = resetsAt * 1_000;
		}
		windows.push(projected);
	}
	return windows;
}

/** Even a ChatGPT login does not authenticate a custom provider, endpoint, or CLI profile. */
export function usesBuiltInCodexChatgptAuth(config: Record<string, unknown>): boolean {
	const configuredProviders = object(config.model_providers);
	return (
		(config.model_provider == null || config.model_provider === "openai") &&
		(config.model_providers == null ||
			(configuredProviders !== undefined && !Object.hasOwn(configuredProviders, "openai"))) &&
		config.profile == null &&
		config.openai_base_url == null &&
		config.chatgpt_base_url == null &&
		config.oss_provider == null &&
		(config.forced_login_method == null || config.forced_login_method === "chatgpt")
	);
}
