// @vitest-environment node

import { describe, expect, it } from "vitest";
import { shouldShowStartupOnboardingDialog } from "@/runtime/onboarding";

describe("startup onboarding", () => {
	it.each([
		[false, false, null, true],
		[true, false, null, false],
		[true, false, "open", true],
		[false, false, "dismissed", false],
		[false, true, null, false],
		[true, true, "open", false],
	] as const)(
		"shown=%s, waiting=%s, override=%s → open=%s",
		(hasShownOnboardingDialog, waitingForConfig, override, open) => {
			expect(shouldShowStartupOnboardingDialog({ hasShownOnboardingDialog, waitingForConfig, override })).toBe(open);
		},
	);
});
