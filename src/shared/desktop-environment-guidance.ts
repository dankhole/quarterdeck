import type { DesktopEnvironmentSnapshot } from "./desktop-environment-contract.js";

/** The native recovery dialog and Settings describe the same capture outcome. */
export const shellImportGuidance: Record<NonNullable<DesktopEnvironmentSnapshot["failureReason"]>, string> = {
	unsupported_shell:
		"This login shell isn’t supported. Disable login-shell import or choose a supported shell, then refresh.",
	capture_failed: "Shell import failed. Check your startup files for errors or prompts, then refresh.",
	capture_timeout:
		"Shell import timed out. Check your startup files for slow commands or prompts. If you don’t need shell exports, disable login-shell import and refresh to skip the shell.",
	capture_output_limit:
		"The shell returned too much data. Reduce the variables exported by your startup files, then refresh.",
	capture_invalid: "The shell returned invalid environment data. Check your startup files, then refresh.",
};
