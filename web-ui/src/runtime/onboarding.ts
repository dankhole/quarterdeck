// Agent availability is a runtime condition, not evidence that setup was lost.
export function shouldShowStartupOnboardingDialog(input: {
	hasShownOnboardingDialog: boolean;
	waitingForConfig: boolean;
	override: "open" | "dismissed" | null;
}): boolean {
	if (input.waitingForConfig) return false;
	return input.override === null ? !input.hasShownOnboardingDialog : input.override === "open";
}
