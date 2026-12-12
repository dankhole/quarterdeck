import { createHash } from "node:crypto";
import { z } from "zod";
import type { WorkItem, WorkItemMessage, WorkPagerDutyFacet } from "../../../core/api/work.js";
import type { WorkSourceObservation } from "../../types.js";
import { pagerDutyId, pagerDutyIncidentUrl } from "./api.js";

const timestamp = z.string().transform(Date.parse).pipe(z.number().finite().nonnegative());
const reference = z.object({ id: pagerDutyId, summary: z.string().nullish() });
export const assignmentSchema = z.object({ assignee: reference });
export const incidentStatus = z.enum(["triggered", "acknowledged", "resolved"]);
export const incidentSchema = z.object({
	id: pagerDutyId,
	incident_number: z.number().int().nonnegative().nullish(),
	title: z.string().nullish(),
	summary: z.string().nullish(),
	description: z.string().nullish(),
	body: z.object({ details: z.string().nullish() }).nullish(),
	status: incidentStatus,
	urgency: z.enum(["high", "low"]),
	service: reference.nullish(),
	priority: reference.nullish(),
	teams: z.array(reference).optional(),
	assignments: z.array(assignmentSchema),
	escalation_policy: reference.nullish(),
	created_at: timestamp,
	last_status_change_at: timestamp.nullish(),
	resolved_at: timestamp.nullish(),
});
export const incidentDetailSchema = z.object({ incident: incidentSchema });
export type PagerDutyIncident = z.infer<typeof incidentSchema>;

export const onCallSchema = z
	.object({
		schedule: reference.nullable(), // null means a direct escalation policy assignment, not a schedule shift.
		user: reference,
		start: timestamp.nullable(),
		end: timestamp.nullable(),
	})
	.refine(({ start, end }) => start === null || end === null || start < end);
export type PagerDutyOnCall = z.infer<typeof onCallSchema>;

const shiftTimestamp = z.number().nonnegative().max(253402300799999);
export const pagerDutyShiftSchema = z
	.object({
		scheduleId: pagerDutyId,
		scheduleName: z.string().max(255),
		userId: pagerDutyId,
		assignee: z.string().max(255),
		start: shiftTimestamp,
		end: shiftTimestamp,
	})
	.refine(({ start, end }) => start < end);
export type PagerDutyShift = z.infer<typeof pagerDutyShiftSchema>;

export const notesSchema = z.object({
	notes: z.array(z.object({ id: pagerDutyId, user: reference.nullish(), created_at: timestamp, content: z.string() })),
	more: z.literal(false).optional(),
});

type PagerDutyNotes = { messages: WorkItemMessage[]; version: string };
const PENDING_NOTES = ":notes_pending";

function notesVersion(count: number, latestId?: string) {
	return hashPagerDutyData([count, latestId ?? null]).slice(0, 32);
}

export function recentNotes(data: z.infer<typeof notesSchema>, userId: string): PagerDutyNotes {
	const notes = data.notes.sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
	const recent = new Map<string, WorkItemMessage>();
	for (const note of notes) {
		if (recent.size >= 10) break;
		if (recent.has(note.id)) continue;
		recent.set(note.id, {
			id: note.id,
			author: note.user?.summary?.slice(0, 255) || null,
			authorId: note.user?.id ?? null,
			fromMe: note.user?.id === userId,
			at: note.created_at,
			text: note.content.slice(0, 4000),
		});
	}
	return { messages: [...recent.values()].reverse(), version: notesVersion(notes.length, notes[0]?.id) };
}

export function withPagerDutyNotes(observation: WorkSourceObservation, notes: PagerDutyNotes): WorkSourceObservation {
	return {
		...observation,
		messages: notes.messages,
		sourceVersion: `${observation.sourceVersion.slice(0, -PENDING_NOTES.length)}:${notes.version}`,
		sourceUpdatedAt: Math.max(observation.sourceUpdatedAt, notes.messages.at(-1)?.at ?? 0),
	};
}

/** Normalize a base-only incident snapshot using notes from the currently stored item. */
export function preservePagerDutyNotes(
	observation: WorkSourceObservation,
	previous?: Pick<WorkItem, "messages" | "sourceVersion">,
): WorkSourceObservation {
	if (
		observation.facet.source !== "pagerduty" ||
		observation.facet.entity !== "incident" ||
		!observation.sourceVersion.endsWith(PENDING_NOTES)
	)
		return observation;
	const messages = previous?.messages ?? [];
	const restoredVersion = /^[a-f0-9]{32}:([a-f0-9]{32})$/.exec(previous?.sourceVersion ?? "")?.[1];
	return withPagerDutyNotes(observation, {
		messages,
		version: restoredVersion ?? notesVersion(messages.length, messages.at(-1)?.id),
	});
}

export function hashPagerDutyData(value: unknown) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function incidentKey(id: string) {
	return `pagerduty:incident:${id}`;
}

export function incidentIdFromKey(key: string) {
	const prefix = "pagerduty:incident:";
	if (!key.startsWith(prefix)) return null;
	const parsed = pagerDutyId.safeParse(key.slice(prefix.length));
	return parsed.success ? parsed.data : null;
}

export function assignedTo(incident: Pick<PagerDutyIncident, "assignments">, userId: string) {
	return incident.assignments.some(({ assignee }) => assignee.id === userId);
}

export function incidentObservation(
	incident: PagerDutyIncident,
	userId: string,
	needsYou: boolean,
	web: string,
): WorkSourceObservation {
	const closed = incident.status === "resolved";
	const assignees = new Map(
		incident.assignments.map(({ assignee }) => [assignee.id, assignee.summary || assignee.id]),
	);
	const assignmentIds = [...assignees.keys()].sort();
	const facet: WorkPagerDutyFacet = {
		source: "pagerduty",
		entity: "incident",
		id: incident.id,
		incidentNumber: incident.incident_number ?? null,
		status: incident.status,
		urgency: incident.urgency,
		serviceId: incident.service?.id ?? null,
		serviceName: incident.service?.summary?.slice(0, 255) || null,
		assignees: assignmentIds.slice(0, 20).map((id) => (assignees.get(id) ?? id).slice(0, 255)),
		assignedToMe: assignees.has(userId),
		escalationPolicy: incident.escalation_policy?.summary?.slice(0, 255) || null,
		createdAt: incident.created_at,
		shiftStart: null,
		shiftEnd: null,
		scheduleName: null,
	};
	const title = (
		incident.title?.trim() ||
		incident.summary?.trim() ||
		`Incident #${incident.incident_number ?? incident.id}`
	).slice(0, 1000);
	const body =
		[...new Set([incident.description?.trim().slice(0, 8000), incident.body?.details?.trim().slice(0, 12000)])]
			.filter(Boolean)
			.join("\n\n") || null;
	const updatedAt = Math.max(incident.created_at, incident.last_status_change_at ?? 0, incident.resolved_at ?? 0);
	const attention = [incident.status, assignmentIds, incident.urgency];
	const version = hashPagerDutyData([attention, incident.priority?.id ?? null, title]).slice(0, 32);
	return {
		source: "pagerduty",
		sourceKey: incidentKey(incident.id),
		kind: needsYou ? "incident_assigned" : "incident_watching",
		title,
		reason: closed
			? "PagerDuty incident resolved"
			: needsYou
				? "PagerDuty incident assigned to you"
				: "Incident on a watched PagerDuty team or service",
		url: pagerDutyIncidentUrl(web, incident.id),
		suggestedState: needsYou && !closed ? "needs_you" : "watching",
		sourceVersion: `${version}${PENDING_NOTES}`,
		attentionVersion: hashPagerDutyData(attention),
		sourceUpdatedAt: updatedAt,
		messages: [],
		body,
		facet,
		groupKeys: [],
		ownGroupKey: null,
		changeNote: closed ? "This incident was resolved in PagerDuty." : null,
		sourceClosed: closed,
		ruleSubjects: { people: assignmentIds, bots: [], channels: [], repository: null, author: null },
	};
}

export function onCallShift(row: PagerDutyOnCall, userId: string): PagerDutyShift | null {
	const { start, end, schedule, user } = row;
	if (start === null || end === null || !schedule || user.id !== userId) return null;
	return {
		start,
		end,
		scheduleId: schedule.id,
		scheduleName: (schedule.summary || schedule.id).slice(0, 255),
		userId,
		assignee: user.summary?.slice(0, 255) || user.id,
	};
}

function shiftId(shift: PagerDutyShift) {
	return `oncall:${shift.scheduleId}:${new Date(shift.start).toISOString()}`;
}

export function shiftKey(shift: PagerDutyShift) {
	return `pagerduty:${shiftId(shift)}`;
}

export function shiftStatusAt(
	facet: Pick<WorkPagerDutyFacet, "entity" | "status" | "shiftStart" | "shiftEnd">,
	now: number,
): WorkPagerDutyFacet["status"] {
	if (facet.entity !== "oncall") return facet.status;
	if (facet.shiftEnd !== null && now >= facet.shiftEnd) return "ended";
	if (facet.shiftStart === null) return facet.status;
	return now >= facet.shiftStart ? "on_call" : "upcoming";
}

export function onCallObservation(shift: PagerDutyShift, web: string, now: number): WorkSourceObservation {
	const { start, end, scheduleName, userId, assignee } = shift;
	const id = shiftId(shift);
	const status = shiftStatusAt({ entity: "oncall", status: "upcoming", shiftStart: start, shiftEnd: end }, now);
	const sourceClosed = status === "ended";
	return {
		source: "pagerduty",
		sourceKey: shiftKey(shift),
		kind: "oncall_shift",
		title: `On call: ${scheduleName}`,
		reason: sourceClosed
			? "PagerDuty on-call shift ended"
			: status === "on_call"
				? "You are on call now"
				: "You are on call in the next 7 days",
		url: `${web}/schedules`,
		suggestedState: "watching",
		sourceVersion: hashPagerDutyData([id, end, scheduleName, status]),
		attentionVersion: id,
		sourceUpdatedAt: sourceClosed ? end : start,
		messages: [],
		body: null,
		facet: {
			source: "pagerduty",
			entity: "oncall",
			id,
			incidentNumber: null,
			status,
			urgency: null,
			serviceId: null,
			serviceName: null,
			assignees: [assignee],
			assignedToMe: true,
			escalationPolicy: null,
			createdAt: start,
			shiftStart: start,
			shiftEnd: end,
			scheduleName,
		},
		groupKeys: [],
		ownGroupKey: null,
		changeNote: sourceClosed ? "Your PagerDuty on-call shift ended." : null,
		sourceClosed,
		ruleSubjects: { people: [userId], bots: [], channels: [], repository: null, author: null },
	};
}
