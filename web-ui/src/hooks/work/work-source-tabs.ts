import type { WorkListTab, WorkProfileSettings, WorkSourceKind } from "@runtime-contract";

const queueSources = {
	messages: ["slack", "outlook"],
	pull_requests: ["pull_request"],
	jira: ["jira"],
	builds: ["jenkins"],
	alerts: ["pagerduty", "datadog"],
	calendar: ["outlook"],
} as const satisfies Partial<Record<WorkListTab, readonly WorkSourceKind[]>>;

const sourceQueues = Object.keys(queueSources) as (keyof typeof queueSources)[];

export function getWorkSourceTabs(profile: WorkProfileSettings | undefined, tab: WorkListTab) {
	const configured = new Set<WorkSourceKind>();
	const connections = profile?.connections;
	if (connections?.slack) configured.add("slack");
	if (connections?.jira) configured.add("jira");
	if (connections?.gitHosts.length) configured.add("pull_request");
	if (connections?.jenkins.length) configured.add("jenkins");
	if (connections?.pagerduty) configured.add("pagerduty");
	if (connections?.datadog) configured.add("datadog");
	if (connections?.outlook) configured.add("outlook");

	const sourcesFor = (queue: keyof typeof queueSources) =>
		queueSources[queue].filter((source) => {
			if (!configured.has(source)) return false;
			if (source !== "outlook") return true;
			return queue === "messages" ? profile?.watch.outlook.mail : profile?.watch.outlook.calendar;
		});
	const tabs: WorkListTab[] = [
		"needs_you",
		...sourceQueues.filter((queue) => sourcesFor(queue).length > 0),
		"waiting",
		"hidden",
		"done",
	];
	const activeTab = tabs.includes(tab) ? tab : "needs_you";
	const scopedQueue = sourceQueues.find((queue) => queue === activeTab);
	const refreshSources = scopedQueue ? sourcesFor(scopedQueue) : null;
	return { tabs, activeTab, refreshSources, sourceScope: refreshSources ? new Set(refreshSources) : configured };
}
