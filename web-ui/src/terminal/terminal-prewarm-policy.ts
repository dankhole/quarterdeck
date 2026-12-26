import { warmup } from "@/terminal/terminal-pool";

export interface TerminalPrewarmPolicy {
	requestTaskHoverPrewarm: (taskId: string, projectId: string) => void;
}

// The shared interaction owner handles dwell and cancellation. Only prepare local
// renderers here: even a read-only socket attachment can trigger session recovery.
const enabledTerminalPrewarmPolicy: TerminalPrewarmPolicy = { requestTaskHoverPrewarm: warmup };
const disabledTerminalPrewarmPolicy: TerminalPrewarmPolicy = { requestTaskHoverPrewarm: () => {} };
let currentTerminalPrewarmPolicy = enabledTerminalPrewarmPolicy;

export function getTerminalPrewarmPolicy(): TerminalPrewarmPolicy {
	return currentTerminalPrewarmPolicy;
}

export function createDisabledTerminalPrewarmPolicy(): TerminalPrewarmPolicy {
	return disabledTerminalPrewarmPolicy;
}

export function setTerminalPrewarmPolicyForTesting(policy: TerminalPrewarmPolicy | null): void {
	currentTerminalPrewarmPolicy = policy ?? enabledTerminalPrewarmPolicy;
}
