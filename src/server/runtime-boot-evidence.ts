interface BootEvidence {
	platform: string;
	uuid: string;
	systemBirth?: string;
}

/** Canonical saved forms, including older Windows claims that only captured a loader GUID. */
export function parseBootEvidence(identity: string | null | undefined): BootEvidence | null {
	if (!identity) return null;
	const match =
		/^(linux|darwin|windows):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?::([0-7][0-9a-f]{15}))?$/u.exec(
			identity,
		);
	if (!match || match[2] === "00000000-0000-0000-0000-000000000000") return null;
	const [, platform, uuid, systemBirth] = match;
	if (systemBirth && (platform !== "windows" || systemBirth === "0000000000000000")) return null;
	return { platform, uuid, systemBirth };
}

export function differentBoot(prior: string | null | undefined, current: string | null): boolean {
	const before = parseBootEvidence(prior);
	const now = parseBootEvidence(current);
	if (!before || !now || before.platform !== now.platform) return false;
	// A format upgrade is not a reboot. Use only evidence available to both observations.
	if (before.systemBirth && now.systemBirth) return before.systemBirth !== now.systemBirth;
	return before.uuid !== now.uuid;
}

/** An older user confirmation still covers its exact predecessors, never a later dirty run. */
export function matchesAcknowledgedBoot(receipt: string, current: string | null): boolean {
	if (receipt === current) return true;
	const prior = parseBootEvidence(receipt);
	const now = parseBootEvidence(current);
	return prior?.platform === "windows" && !prior.systemBirth && now?.platform === "windows" && prior.uuid === now.uuid;
}
