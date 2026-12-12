import type { WorkActionExecutor } from "../types.js";
import { createJenkinsActionExecutor } from "./jenkins.js";
import { jiraExecutor } from "./jira.js";
import { createPagerDutyActionExecutor } from "./pagerduty.js";
import { pullRequestExecutor } from "./pull-request.js";
import { slackExecutor } from "./slack.js";

export function createWorkActionExecutors(): WorkActionExecutor[] {
	return [
		pullRequestExecutor,
		jiraExecutor,
		slackExecutor,
		createJenkinsActionExecutor(),
		createPagerDutyActionExecutor(),
	];
}
