import type {
	WorkSourceConnector,
	WorkSourceContext,
	WorkSourceFailure,
	WorkSourceObservation,
	WorkSourceSyncResult,
} from "../../types.js";
import { CALENDAR_PREFER, calendarListUrl, EVENT_PREFIX, eventCandidate, eventSchema } from "./calendar.js";
import { connectOutlook } from "./client.js";
import { MAX_TRACKED_KEYS, readOutlookCursor } from "./cursor.js";
import { hasOutlookConnection } from "./device-login.js";
import { outlookError, outlookVersion } from "./graph.js";
import { MAIL_PREFIX, readMailBody, watchMail } from "./mail.js";
import { scanMail } from "./mail-sync.js";
import { readOutlookPages } from "./pages.js";

// Up to 60 collection pages, 24 scope checks, auth, and these body reads fit the shared sync budget.
const MAX_BODY_READS = 24;

function globalFailure(failure: WorkSourceFailure | null | undefined, status: number | undefined) {
	return failure?.kind === "rate_limited" || (failure?.kind === "auth_required" && status !== 403);
}

function laneWarning(lane: "mail" | "calendar", message: string, status?: number): string {
	if (status === 403)
		return `Outlook ${lane} could not be read. Check ${lane === "mail" ? "Mail.Read" : "Calendars.Read"} consent for this app.`;
	return `Outlook ${lane}: ${message}`;
}

async function syncOutlook(context: WorkSourceContext): ReturnType<WorkSourceConnector["sync"]> {
	const connected = await connectOutlook(context);
	if (!connected.ok) return connected;
	const { id, account, addresses, graph } = connected.data;
	const { profile } = context;
	const now = context.now();
	const watch = profile.watch.outlook;
	const mailEnabled = watchMail(watch);
	const outlook = profile.connections.outlook;
	const identity = outlookVersion([profile.id, outlook?.tenantId, outlook?.clientId, id]);
	const settings = outlookVersion([watch, profile.schedule.initialLookbackHours]);
	const cursor = readOutlookCursor(context.cursor, identity, settings, now);
	const pending = cursor.pending ?? { settings, startedAt: now, mail: null, calendar: null };
	const open = new Set(context.openSourceKeys);
	const knownEnds = new Map(cursor.knownEventEnds.filter(([key]) => open.has(key)));
	const events = new Map<string, WorkSourceObservation>();
	const closed = new Set<string>();
	const warnings: string[] = [];

	const mail = mailEnabled
		? await scanMail(graph, account, watch, context.lookbackSince, open, cursor.knownMail, pending.mail)
		: null;
	if (mail?.warning) warnings.push(laneWarning("mail", mail.warning, mail.httpStatus));
	pending.mail = mail?.complete ? null : (mail?.progress ?? null);
	const mailGlobal = globalFailure(mail?.failure, mail?.httpStatus);

	const eventEnds = new Map(pending.calendar?.ends);
	let calendarComplete = !watch.calendar;
	let calendarFailure: WorkSourceFailure | null = null;
	let calendarStatus: number | undefined;
	if (watch.calendar && !mailGlobal) {
		const from = pending.calendar?.from ?? now;
		const scan = await readOutlookPages(graph, {
			initialUrl: calendarListUrl(from, watch.calendarLookaheadHours),
			next: pending.calendar?.next ?? null,
			prefer: CALENDAR_PREFER,
			rowSchema: eventSchema,
			visit(event) {
				const candidate = eventCandidate(
					event,
					addresses,
					watch,
					now,
					from + watch.calendarLookaheadHours * 3_600_000,
				);
				const { key } = candidate;
				if (candidate.status !== "active") {
					eventEnds.delete(key);
					knownEnds.delete(key);
					events.delete(key);
					if (candidate.status === "closed" && open.has(key)) closed.add(key);
					return true;
				}
				if (!eventEnds.has(key) && eventEnds.size >= MAX_TRACKED_KEYS) return false;
				closed.delete(key);
				eventEnds.set(key, candidate.end);
				knownEnds.set(key, candidate.end);
				events.set(key, candidate.observation);
				return true;
			},
		});
		calendarComplete = scan.complete;
		if (!scan.complete) {
			calendarFailure = scan.failure;
			calendarStatus = scan.httpStatus;
			warnings.push(laneWarning("calendar", scan.warning, scan.httpStatus));
		}
		pending.calendar = !scan.complete && scan.next ? { from, next: scan.next, ends: [...eventEnds] } : null;
	}

	// Missing permissions for one list do not stop future polling of the other list.
	const mailHealthy = mail && (mail.complete || (!mail.failure && mail.candidates.length > 0));
	const calendarHealthy = watch.calendar && (calendarComplete || (!calendarFailure && events.size > 0));
	let failure = mailGlobal
		? mail?.failure
		: globalFailure(calendarFailure, calendarStatus)
			? calendarFailure
			: (!calendarHealthy && mail?.failure) || (!mailHealthy && calendarFailure) || null;
	const observations = [...events.values(), ...(mail?.candidates.map(({ observation }) => observation) ?? [])];
	let bodyIncomplete = false;
	for (const { observation, rank } of mail?.candidates.slice(0, MAX_BODY_READS) ?? []) {
		if (failure) break;
		const body = await readMailBody(graph, rank.id);
		if (!body.ok && body.failure.kind !== "error") {
			warnings.push(laneWarning("mail", body.failure.message, body.httpStatus));
			bodyIncomplete = true;
			if (globalFailure(body.failure, body.httpStatus)) failure = body.failure;
			break;
		}
		if (body.ok && body.data !== null) observation.body = body.data;
	}
	if (context.signal.aborted) return outlookError("The Outlook request was cancelled.");

	const complete = (!mailEnabled || mail?.complete === true) && calendarComplete && !bodyIncomplete && !failure;
	const outOfScopeKeys = complete ? [...(mail?.outOfScopeKeys ?? [])] : [];
	if (calendarComplete) {
		for (const key of open) {
			if (!key.startsWith(EVENT_PREFIX) || closed.has(key)) continue;
			// calendarView omits past events. Expiry uses an end we actually read, never just absence.
			const end = knownEnds.get(key);
			if (end !== undefined && end <= now) closed.add(key);
			else if (complete && !eventEnds.has(key)) outOfScopeKeys.push(key);
		}
	}
	if (complete && !mailEnabled) for (const key of open) if (key.startsWith(MAIL_PREFIX)) outOfScopeKeys.push(key);
	for (const key of [...closed, ...outOfScopeKeys]) knownEnds.delete(key);

	const result: WorkSourceSyncResult = {
		observations,
		complete,
		cursor: {
			identity,
			knownMail: mail?.evidence ?? cursor.knownMail,
			knownEventEnds: [...knownEnds].sort((a, b) => a[1] - b[1]).slice(0, MAX_TRACKED_KEYS),
			pending: pending.mail || pending.calendar ? pending : null,
		},
		closedKeys: [...closed],
		outOfScopeKeys,
		warning: warnings.length ? warnings.join(" ") : null,
	};
	return failure ? { ok: false, failure, partialResult: result } : { ok: true, result };
}

export function createOutlookSourceConnector(): WorkSourceConnector {
	return {
		source: "outlook",
		isConfigured(profile) {
			const watch = profile.watch.outlook;
			return hasOutlookConnection(profile.connections.outlook) && (watch.calendar || watchMail(watch));
		},
		sync: syncOutlook,
		async testConnection(context, slot) {
			if (slot !== "outlook")
				return { ok: false, message: "Select Outlook to test the connection.", identity: null };
			const connected = await connectOutlook(context);
			return connected.ok
				? { ok: true, message: "Connected to Outlook.", identity: connected.data.account }
				: { ok: false, message: connected.failure.message, identity: null };
		},
	};
}
