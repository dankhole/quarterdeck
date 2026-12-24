import { z } from "zod";
import type { WorkProfileSettings } from "../../../core/api/work.js";
import { invalidPagerDutyResponse, type PagerDutyClient, pagerDutyId } from "./api.js";
import { assignedTo, type PagerDutyIncident } from "./model.js";

export const DAY_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 25;
const MAX_OFFSET = 10_000; // PagerDuty's offset pagination does not go beyond 10,000 results.
const pageFields = {
	limit: z.number().int().positive().max(100),
	offset: z.number().int().nonnegative(),
	more: z.boolean(),
};
const incidentPage = z.object({ ...pageFields, incidents: z.array(z.unknown()).max(100) });
const onCallPage = z.object({ ...pageFields, oncalls: z.array(z.unknown()).max(100) });

type Watch = WorkProfileSettings["watch"]["pagerduty"];
type Partition = { kind: "oncall" } | { kind: "assigned" } | { kind: "team" | "service"; ids: string[] };

function chunks(ids: string[]) {
	const unique = [...new Set(ids)];
	const batches: string[][] = [];
	for (let index = 0; index < unique.length; index += 25) batches.push(unique.slice(index, index + 25));
	return batches;
}

export function pagerDutyWatch(settings: Watch) {
	const teams = z.array(pagerDutyId).safeParse(settings.teamIds.map((id) => id.trim()).filter(Boolean));
	const services = z.array(pagerDutyId).safeParse(settings.serviceIds.map((id) => id.trim()).filter(Boolean));
	if (!teams.success || !services.success) return null;
	const partitions: Partition[] = [];
	if (settings.onCallShifts) partitions.push({ kind: "oncall" });
	if (settings.assignedToMe) partitions.push({ kind: "assigned" });
	for (const ids of chunks(teams.data)) partitions.push({ kind: "team", ids });
	for (const ids of chunks(services.data)) partitions.push({ kind: "service", ids });
	return {
		partitions,
		teams: new Set(teams.data),
		services: new Set(services.data),
		highOnly: settings.urgency === "high",
		assigned: settings.assignedToMe,
	};
}

export type PagerDutyWatch = NonNullable<ReturnType<typeof pagerDutyWatch>>;

/** False is positive evidence of leaving scope; null means a response omitted needed membership fields. */
export function incidentScope(
	incident: PagerDutyIncident,
	watch: PagerDutyWatch,
	userId: string,
	partition?: Partition,
) {
	if (watch.highOnly && incident.urgency !== "high") return false;
	if (watch.assigned && assignedTo(incident, userId)) return true;
	if (incident.service && watch.services.has(incident.service.id)) return true;
	if (incident.teams?.some(({ id }) => watch.teams.has(id))) return true;
	// A filtered list can confirm team/service membership when the response omits those fields.
	if (partition?.kind === "team" && incident.teams === undefined) return true;
	if (partition?.kind === "service" && !incident.service) return true;
	if ((watch.teams.size && incident.teams === undefined) || (watch.services.size && !incident.service)) return null;
	return false;
}

export async function readPagerDutyPage(
	client: PagerDutyClient,
	watch: PagerDutyWatch,
	partition: Partition,
	userId: string,
	offset: number,
	since: number,
) {
	const onCall = partition.kind === "oncall";
	const query = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
	if (onCall) {
		query.set("since", new Date(since).toISOString());
		query.set("until", new Date(since + 7 * DAY_MS).toISOString());
		query.set("user_ids[]", userId);
	} else {
		query.set("date_range", "all"); // Include longstanding incidents that still need attention.
		query.append("statuses[]", "triggered");
		query.append("statuses[]", "acknowledged");
		if (watch.highOnly) query.set("urgencies[]", "high");
		if (partition.kind === "assigned") query.set("user_ids[]", userId);
		else for (const id of partition.ids) query.append(`${partition.kind}_ids[]`, id);
	}
	const response = await client.get(onCall ? "/oncalls" : "/incidents", query);
	if (!response.ok) return response;
	const page = (onCall ? onCallPage : incidentPage).safeParse(response.data);
	if (!page.success || page.data.offset !== offset)
		return invalidPagerDutyResponse("PagerDuty returned invalid pagination metadata.");
	const body = page.data;
	const rows = "oncalls" in body ? body.oncalls : body.incidents;
	if (rows.length > body.limit || (body.more && rows.length === 0))
		return invalidPagerDutyResponse("PagerDuty pagination did not advance.");
	return {
		ok: true,
		rows,
		nextOffset: body.more ? offset + body.limit : null,
		canContinue: offset + body.limit < MAX_OFFSET,
	} as const;
}
