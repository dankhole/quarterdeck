import type { TaskDetailTerminalProps } from "@/components/task/task-detail-screen";
import { AGENT_TAB } from "@/hooks/terminal/task-workspace-tabs";

export function createTestTaskWorkspaceTabs(
	overrides: Partial<TaskDetailTerminalProps["workspace"]> = {},
): TaskDetailTerminalProps["workspace"] {
	return {
		activeTab: AGENT_TAB,
		tabs: [],
		configuredCommands: [],
		canAddShell: true,
		selectTab: () => {},
		saveShell: () => null,
		removeShell: () => {},
		startTab: () => {},
		stopTab: () => {},
		runShortcut: async () => {},
		...overrides,
	};
}
