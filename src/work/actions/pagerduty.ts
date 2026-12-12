import { z } from "zod";
import type { WorkActionPayload, WorkItem, WorkProfileSettings } from "../../core/api/work.js";
import {
	PAGERDUTY_ACCEPT,
	pagerDutyAuthorization,
	pagerDutyId,
	pagerDutyIncidentUrl,
	pagerDutySettings,
	parsePagerDutyUser,
	samePagerDutyEmail,
} from "../sources/pagerduty/api.js";
import { assignedTo, assignmentSchema, incidentStatus } from "../sources/pagerduty/model.js";
import type { WorkActionExecutor } from "../types.js";
import { actionHttp, blocked, credential, failed, succeeded } from "./http.js";

const incidentState = z.object({
	incident: z.object({
		id: pagerDutyId,
		status: incidentStatus,
		assignments: z.array(assignmentSchema),
	}),
});

function incidentFacet(item: WorkItem | undefined, incidentId: string) {
	const facet = item?.facet;
	return facet?.source === "pagerduty" && facet.entity === "incident" && facet.id === incidentId ? facet : null;
}

function describe(payload: WorkActionPayload, profile: WorkProfileSettings, item?: WorkItem): string {
	if (!("incidentId" in payload)) return "This is not a PagerDuty action.";
	const email = pagerDutySettings(profile.connections.pagerduty)?.email ?? "an unconfirmed PagerDuty account";
	const facet = incidentFacet(item, payload.incidentId);
	const incident =
		facet?.incidentNumber != null ? `incident #${facet.incidentNumber}` : `incident ${payload.incidentId}`;
	const service = facet?.serviceName ?? facet?.serviceId;
	const target = `PagerDuty ${incident}${service ? ` (${service})` : ""}`;
	switch (payload.kind) {
		case "pagerduty_acknowledge":
			return `Acknowledge as ${email} — stops escalation for ${target}.`;
		case "pagerduty_resolve":
			return `Resolve as ${email} — closes ${target}.`;
		case "pagerduty_note":
			return `Add a note to ${target} as ${email}.\n\n${payload.text}`;
	}
}

export function createPagerDutyActionExecutor() {
	return {
		kinds: ["pagerduty_acknowledge", "pagerduty_resolve", "pagerduty_note"],
		describe,
		practiceVariant: () => null,
		async execute(action, context) {
			const { payload } = action;
			if (!("incidentId" in payload) || !pagerDutyId.safeParse(payload.incidentId).success)
				return failed("The PagerDuty incident ID is invalid.");
			if (context.item.sourceKey.startsWith("retired:"))
				return blocked("The connection changed. Open the incident from the current PagerDuty connection first.");
			if (!incidentFacet(context.item, payload.incidentId))
				return blocked("The destination does not match this PagerDuty incident.");
			if (action.practice || context.profile.practiceMode)
				return blocked("PagerDuty does not support drafts for this action.");
			const settings = pagerDutySettings(context.profile.connections.pagerduty);
			if (!settings) return blocked("Set the PagerDuty HTTPS URLs and account email in Work Settings first.");
			if (payload.kind === "pagerduty_note" && !payload.text.trim())
				return failed("The PagerDuty note must not be blank.");
			const token = await credential(context, "pagerduty");
			if (!token.ok) return token.result;
			const http = actionHttp(
				{
					...context,
					http: {
						request: (request) =>
							context.http.request(
								request.method === "GET"
									? request
									: {
											...request,
											headers: { ...request.headers, From: settings.email },
										},
							),
					},
				},
				pagerDutyAuthorization(token.value),
				PAGERDUTY_ACCEPT,
			);
			const response = await http("read", { method: "GET", url: `${settings.api}/users/me` });
			if (!response.ok) return response.result;
			const user = parsePagerDutyUser(response.value);
			if (!user || !samePagerDutyEmail(user.email, settings.email))
				return blocked(
					"PagerDuty did not confirm the approved account. Check the email and saved user API token in Work Settings.",
				);
			const url = `${settings.api}/incidents/${payload.incidentId}`;
			const link = pagerDutyIncidentUrl(settings.web, payload.incidentId);
			const current = await http("read", { method: "GET", url });
			if (!current.ok) return current.result;
			const parsed = incidentState.safeParse(current.value);
			if (!parsed.success || parsed.data.incident.id !== payload.incidentId)
				return blocked("PagerDuty did not confirm the current state of this incident.");
			const incident = parsed.data.incident;
			if (incident.status === "resolved") return blocked("This PagerDuty incident is already resolved.");
			if (payload.kind === "pagerduty_note") {
				const note = await http("write", {
					method: "POST",
					url: `${url}/notes`,
					body: { note: { content: payload.text } },
				});
				return note.ok ? succeeded(link) : note.result;
			}
			if (!assignedTo(incident, user.id)) return blocked("This PagerDuty incident is no longer assigned to you.");
			if (payload.kind === "pagerduty_acknowledge" && incident.status !== "triggered")
				return blocked(
					"This PagerDuty incident is already acknowledged. Acknowledging it again would reset its timeout.",
				);
			const status = payload.kind === "pagerduty_acknowledge" ? "acknowledged" : "resolved";
			const write = await http("write", {
				method: "PUT",
				url,
				body: { incident: { type: "incident_reference", status } },
			});
			return write.ok ? succeeded(link) : write.result;
		},
	} satisfies WorkActionExecutor;
}
