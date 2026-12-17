import { type WorkProfileTemplate, workProfileTemplateSchema, workSuggestionFeatureSchema } from "@runtime-contract";

const MAX_TEMPLATE_BYTES = 16 * 1024 * 1024;

export async function readWorkProfileTemplate(file: File): Promise<WorkProfileTemplate> {
	if (file.size > MAX_TEMPLATE_BYTES) throw new Error("Template too large");
	const template = workProfileTemplateSchema.parse(JSON.parse(await file.text()));
	const { settings } = template;
	settings.paused = true;
	for (const feature of workSuggestionFeatureSchema.options) {
		settings.ai.features[feature].mode = "off";
	}
	settings.ai.applyTriageAutomatically = false;
	settings.ai.rerunReviewOnNewCommit = false;
	for (const host of settings.connections.gitHosts) host.username = "";
	if (settings.connections.jira) settings.connections.jira.email = "";
	if (settings.connections.slack) {
		settings.connections.slack.userId = "";
		settings.connections.slack.userGroupIds = [];
	}
	for (const host of settings.connections.jenkins) {
		host.username = "";
		host.commitAuthors = [];
	}
	if (settings.connections.pagerduty) settings.connections.pagerduty.email = "";
	if (settings.connections.outlook) {
		settings.connections.outlook.account = "";
		delete settings.connections.outlook.verifiedAccountId;
	}
	for (const repository of settings.watch.pullRequests.repositories) repository.projectId = null;
	for (const job of settings.watch.jenkins.jobs) job.projectId = null;
	for (const taskTemplate of settings.templates) taskTemplate.projectId = null;
	settings.watch.jira.routes = [];
	settings.watch.pullRequests.autoReviewAuthors = [];
	for (const policy of settings.watch.pullRequests.reviewPolicies ?? []) {
		policy.deploymentAuthors = [];
		policy.codeOwnersBot = "";
		delete policy.trustCodeOwnersFallback;
	}
	settings.rules = settings.rules.filter(({ kind }) => !["mute_person", "author", "sender"].includes(kind));
	return template;
}

export function downloadWorkProfileTemplate(template: WorkProfileTemplate): void {
	const url = URL.createObjectURL(new Blob([JSON.stringify(template, null, 2)], { type: "application/json" }));
	const link = document.createElement("a");
	link.href = url;
	link.download = "quarterdeck-work-profile.json";
	link.click();
	window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
