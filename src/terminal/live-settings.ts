export interface LiveSettingsValue {
	agentId: "pi" | "claude" | "codex";
	provider?: string;
	model: string;
	thinking: string;
}

export interface LiveSettingsTarget {
	projectId: string;
	projectPath: string;
	taskId: string;
	sessionInstanceId: string;
	resumeSessionId: string;
	agentId: string;
}

export interface LiveSettingsChange {
	expected: LiveSettingsValue;
	choice: LiveSettingsValue;
}

export interface LiveSettingsResult {
	status: "ready" | "busy" | "unsupported" | "unknown" | "rejected";
	current?: LiveSettingsValue;
}

/** Never start, resume, or route to a different session to satisfy a settings request. */
export type LiveSettingsControl = (
	target: LiveSettingsTarget,
	change: LiveSettingsChange | undefined,
	beforeDispatch: () => void,
) => Promise<LiveSettingsResult>;
