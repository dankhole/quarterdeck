import { z } from "zod";
import type { WorkOutlookFacet, WorkWatch } from "../../../core/api/work.js";
import type { WorkSourceObservation } from "../../types.js";
import { emailPartySchema, graphUrl, outlookLink, outlookVersion } from "./graph.js";

export const EVENT_PREFIX = "outlook:event:";
export const CALENDAR_PREFER = 'outlook.timezone="UTC", IdType="ImmutableId"';
const EVENT_FIELDS =
	"id,iCalUId,type,seriesMasterId,originalStart,subject,start,end,organizer,attendees,location,onlineMeeting,onlineMeetingUrl,responseStatus,isAllDay,showAs,isCancelled,lastModifiedDateTime,bodyPreview,webLink";
const showAs = z.enum(["free", "tentative", "busy", "oof", "workingElsewhere", "unknown"]);
const responseSchema = z.object({ response: z.string().nullish() });
const eventDate = z
	.object({ dateTime: z.iso.datetime({ local: true, offset: true }), timeZone: z.string().nullish() })
	.transform(({ dateTime, timeZone }) => {
		if (/Z$|[+-]\d{2}:\d{2}$/i.test(dateTime)) return Date.parse(dateTime);
		return !timeZone || /^(?:utc|etc\/utc|gmt)$/i.test(timeZone) ? Date.parse(`${dateTime}Z`) : Number.NaN;
	})
	.pipe(z.number().nonnegative());
const eventIdentity = z.string().min(1).max(512);
export const eventSchema = z
	.object({
		id: eventIdentity,
		iCalUId: eventIdentity.nullish(),
		type: z.string().nullish(),
		seriesMasterId: eventIdentity.nullish(),
		originalStart: z.iso.datetime({ offset: true }).nullish(),
		subject: z.string().nullish(),
		start: eventDate,
		end: eventDate,
		organizer: emailPartySchema.nullish(),
		attendees: z.array(emailPartySchema).nullish(),
		location: z.object({ displayName: z.string().nullish() }).nullish(),
		onlineMeeting: z.object({ joinUrl: z.string().nullish() }).nullish(),
		onlineMeetingUrl: z.string().nullish(),
		responseStatus: responseSchema.nullish(),
		isAllDay: z.boolean().nullish(),
		showAs: showAs.catch("unknown").nullish(),
		isCancelled: z.boolean().nullish(),
		lastModifiedDateTime: z.iso
			.datetime({ offset: true })
			.refine((value) => Date.parse(value) >= 0)
			.nullish(),
		bodyPreview: z.string().nullish(),
		webLink: z.string().nullish(),
	})
	.refine(({ start, end }) => start <= end);

type Event = z.infer<typeof eventSchema>;
type EventCandidate =
	| { key: string; status: "closed" | "outside" }
	| { key: string; status: "active"; end: number; observation: WorkSourceObservation };

export function calendarListUrl(from: number, lookaheadHours: number): string {
	return graphUrl("/me/calendarView", {
		startDateTime: new Date(from).toISOString(),
		endDateTime: new Date(from + lookaheadHours * 3_600_000).toISOString(),
		$select: EVENT_FIELDS,
		$top: "50",
	});
}

function responseStatus(response: string | null | undefined): WorkOutlookFacet["responseStatus"] {
	switch (response?.toLowerCase()) {
		case "organizer":
			return "organizer";
		case "accepted":
			return "accepted";
		case "tentativelyaccepted":
			return "tentative";
		case "declined":
			return "declined";
		case "notresponded":
		case "none":
			return "none";
		case undefined:
			return null;
		default:
			return "unknown";
	}
}

function eventKey(event: Event): string {
	const recurring =
		!!event.originalStart || !!event.seriesMasterId || event.type === "occurrence" || event.type === "exception";
	const uid = recurring
		? event.iCalUId && event.originalStart
			? `occurrence:${outlookVersion([event.iCalUId, Date.parse(event.originalStart)])}`
			: `occurrence:${event.id}`
		: (event.iCalUId ?? event.id);
	return `${EVENT_PREFIX}${uid.length <= 512 - EVENT_PREFIX.length ? uid : outlookVersion(uid)}`;
}

export function meetingPhaseAt(
	facet: WorkOutlookFacet,
	watch: WorkWatch["outlook"],
	now: number,
): { state: "watching" | "needs_you" | "done"; attentionVersion: string } {
	if (facet.isCancelled || (facet.end !== null && now >= facet.end)) {
		return { state: "done", attentionVersion: "outlook-event-ended" };
	}
	if (
		watch.calendar &&
		facet.start !== null &&
		facet.end !== null &&
		facet.responseStatus !== "declined" &&
		!(watch.skipSolo && facet.attendeeCount === 0) &&
		!(watch.skipAllDay && facet.isAllDay) &&
		!(watch.skipShowAsFree && facet.showAs === "free") &&
		now >= facet.start - watch.prepMinutesBefore * 60_000
	)
		return { state: "needs_you", attentionVersion: outlookVersion([facet.start, "outlook-event-prep"]) };
	return { state: "watching", attentionVersion: "outlook-event-upcoming" };
}

export function eventCandidate(
	event: Event,
	addresses: ReadonlySet<string>,
	watch: WorkWatch["outlook"],
	now: number,
	until: number,
): EventCandidate {
	const { start, end } = event;
	const key = eventKey(event);
	const status = responseStatus(event.responseStatus?.response);
	if (end <= now || event.isCancelled) return { key, status: "closed" };
	const otherAttendees = new Set<string>();
	for (const attendee of event.attendees ?? []) {
		const address = attendee.emailAddress?.address?.trim().toLowerCase();
		if (address && !addresses.has(address)) otherAttendees.add(address);
	}
	if (
		start > until ||
		status === "declined" ||
		(watch.skipSolo && otherAttendees.size === 0) ||
		(watch.skipAllDay && event.isAllDay) ||
		(watch.skipShowAsFree && event.showAs === "free")
	) {
		return { key, status: "outside" };
	}
	const title = event.subject?.trim().slice(0, 1000) || "(No subject)";
	const body = event.bodyPreview?.slice(0, 16_000) || null;
	const url = outlookLink(event.webLink);
	const organizer = event.organizer?.emailAddress;
	const facet: WorkOutlookFacet = {
		source: "outlook",
		entity: "event",
		id: event.id,
		conversationId: null,
		from: null,
		receivedAt: null,
		importance: "normal",
		isRead: true,
		flagged: false,
		categories: [],
		matchedRuleId: null,
		start,
		end,
		organizer: (organizer?.name?.trim() || organizer?.address?.trim())?.slice(0, 320) || null,
		attendeeCount: otherAttendees.size,
		location: event.location?.displayName?.trim().slice(0, 500) || null,
		onlineMeetingUrl: outlookLink(event.onlineMeeting?.joinUrl) ?? outlookLink(event.onlineMeetingUrl),
		responseStatus: status,
		isAllDay: event.isAllDay ?? null,
		showAs: event.showAs ?? null,
		isCancelled: event.isCancelled ?? null,
	};
	const { state: suggestedState, attentionVersion } = meetingPhaseAt(facet, watch, now);
	return {
		key,
		status: "active",
		end,
		observation: {
			source: "outlook",
			sourceKey: key,
			kind: "meeting",
			title,
			reason:
				suggestedState === "watching"
					? "Upcoming Outlook meeting"
					: "Outlook meeting starts soon or is in progress",
			suggestedState,
			url,
			sourceVersion: outlookVersion([facet, title, url, body, suggestedState]),
			attentionVersion,
			sourceUpdatedAt: event.lastModifiedDateTime ? Date.parse(event.lastModifiedDateTime) : start,
			messages: [],
			body,
			facet,
			groupKeys: [],
			ownGroupKey: null,
			changeNote: null,
			sourceClosed: false,
			ruleSubjects: {
				people: [...otherAttendees].slice(0, 50),
				bots: [],
				channels: [],
				repository: null,
				author: organizer?.address?.slice(0, 320) || null,
			},
		},
	};
}
