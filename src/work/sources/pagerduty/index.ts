import type { WorkSourceConnector, WorkSourceContext, WorkSourceFailure, WorkSourceObservation } from "../../types.js";
import {
	connectPagerDuty,
	invalidPagerDutyResponse,
	type PagerDutyClient,
	pagerDutySettings,
	verifyPagerDutyUser,
} from "./api.js";
import { loadPagerDutyCursor, MAX_TRACKED_INCIDENTS, rememberShift, savePagerDutyCursor } from "./cursor.js";
import {
	assignedTo,
	hashPagerDutyData,
	incidentDetailSchema,
	incidentIdFromKey,
	incidentKey,
	incidentObservation,
	incidentSchema,
	notesSchema,
	onCallObservation,
	onCallSchema,
	onCallShift,
	type PagerDutyIncident,
	recentNotes,
	shiftKey,
	withPagerDutyNotes,
} from "./model.js";
import { DAY_MS, incidentScope, pagerDutyWatch, readPagerDutyPage } from "./scan.js";

export { preservePagerDutyNotes, shiftStatusAt } from "./model.js";

const MAX_CLOSURE_CHECKS = 24;
const BUDGET_WARNING =
	"The PagerDuty check reached its request limit. The next check will continue from saved progress.";

async function readNotes(client: PagerDutyClient, incidentId: string, userId: string) {
	const response = await client.get(`/incidents/${incidentId}/notes`);
	if (!response.ok) return response;
	const notes = notesSchema.safeParse(response.data);
	return notes.success
		? ({ ok: true, data: recentNotes(notes.data, userId) } as const)
		: invalidPagerDutyResponse("PagerDuty returned invalid incident notes.");
}

async function readIncident(client: PagerDutyClient, id: string, includeTeams: boolean) {
	const query = includeTeams ? new URLSearchParams({ "include[]": "teams" }) : undefined;
	const response = await client.get(`/incidents/${id}`, query);
	if (!response.ok) return response;
	const detail = incidentDetailSchema.safeParse(response.data);
	if (!detail.success || detail.data.incident.id !== id)
		return invalidPagerDutyResponse("PagerDuty returned invalid details for a previously open incident.");
	return { ok: true, data: detail.data.incident } as const;
}

async function syncPagerDuty(context: WorkSourceContext): ReturnType<WorkSourceConnector["sync"]> {
	const watch = pagerDutyWatch(context.profile.watch.pagerduty);
	if (!watch) return invalidPagerDutyResponse("Use valid PagerDuty team and service IDs in Work Settings.");
	const { assigned } = watch;
	const connection = await connectPagerDuty(context);
	if (!connection.ok) return connection;
	const client = connection.data;
	const identity = await verifyPagerDutyUser(client);
	if (!identity.ok) return identity;
	const userId = identity.data.id;
	const now = context.now();
	const open = new Set(context.openSourceKeys);
	const account = hashPagerDutyData([client.api, userId, client.email.toLowerCase()]);
	const scope = hashPagerDutyData([watch.partitions, watch.highOnly]);
	const state = loadPagerDutyCursor(context.cursor, account, scope, now, open);
	const { progress, shifts, notes, seen, checked, outOfScope } = state;
	const observations = new Map<string, WorkSourceObservation>();
	const closedKeys = new Set<string>();

	function finish(baseFinished: boolean, warning: string | null, failure?: WorkSourceFailure) {
		// Wait until the list has had a chance to extend the end time of a known shift.
		if (progress.onCallComplete || !context.profile.watch.pagerduty.onCallShifts) {
			for (const [key, shift] of shifts) {
				if (shift.end > now) continue;
				if (open.has(key)) {
					observations.set(key, onCallObservation(shift, client.web, now));
					closedKeys.add(key);
				}
				shifts.delete(key);
			}
		}
		const complete = baseFinished && !failure && !progress.problem && !warning && notes.size === 0;
		const result = {
			observations: [...observations.values()],
			closedKeys: [...closedKeys],
			outOfScopeKeys: complete ? [...outOfScope].map(incidentKey) : [],
			cursor: savePagerDutyCursor(state, !baseFinished),
			complete,
			warning: progress.problem ?? warning,
		};
		return failure ? ({ ok: false, failure, partialResult: result } as const) : ({ ok: true, result } as const);
	}

	function observe(incident: PagerDutyIncident) {
		const key = incidentKey(incident.id);
		const observation = incidentObservation(incident, userId, assigned && assignedTo(incident, userId), client.web);
		observations.set(key, observation);
		if (observation.sourceClosed) closedKeys.add(key);
		if (notes.has(incident.id) || notes.size < MAX_TRACKED_INCIDENTS) notes.add(incident.id);
		else progress.problem ??= "PagerDuty reached the incident note tracking limit.";
		return observation;
	}

	function nextPartition() {
		progress.partition++;
		progress.offset = 0;
	}

	for (
		let partition = watch.partitions[progress.partition];
		partition;
		partition = watch.partitions[progress.partition]
	) {
		if (!client.remaining()) return finish(false, BUDGET_WARNING);
		const scan = await readPagerDutyPage(client, watch, partition, userId, progress.offset, progress.since);
		if (!scan.ok) {
			if (scan.failure.kind !== "error" || context.signal.aborted)
				return finish(false, scan.failure.message, scan.failure);
			progress.problem ??= scan.failure.message;
			nextPartition();
			continue;
		}
		for (const row of scan.rows) {
			if (partition.kind === "oncall") {
				const parsed = onCallSchema.safeParse(row);
				if (!parsed.success) {
					progress.problem ??= "PagerDuty returned an invalid on-call shift.";
					continue;
				}
				const shift = onCallShift(parsed.data, userId);
				if (!shift || shift.start >= progress.since + 7 * DAY_MS) continue;
				const key = shiftKey(shift);
				if (shift.end > now || open.has(key)) {
					if (!rememberShift(shifts, key, shift))
						progress.problem ??= "PagerDuty reached the on-call shift tracking limit.";
					if (shift.end > now) observations.set(key, onCallObservation(shift, client.web, now));
				}
				continue;
			}
			const parsed = incidentSchema.safeParse(row);
			if (!parsed.success) {
				progress.problem ??= "PagerDuty returned an invalid incident.";
				continue;
			}
			const incident = parsed.data;
			const key = incidentKey(incident.id);
			if (incident.status === "resolved") {
				if (open.has(key) || seen.has(incident.id)) observe(incident);
				continue;
			}
			const inScope = incidentScope(incident, watch, userId, partition);
			if (inScope === null) progress.problem ??= "PagerDuty did not return incident team or service membership.";
			if (!inScope || closedKeys.has(key)) continue;
			if (!seen.has(incident.id) && seen.size >= MAX_TRACKED_INCIDENTS) {
				progress.problem ??= "PagerDuty reached the incident tracking limit.";
				continue;
			}
			observe(incident);
			seen.add(incident.id);
		}
		if (scan.nextOffset === null || !scan.canContinue) {
			if (scan.nextOffset !== null) progress.problem ??= "PagerDuty pagination reached the API offset limit.";
			if (partition.kind === "oncall" && !progress.problem) progress.onCallComplete = true;
			nextPartition();
		} else progress.offset = scan.nextOffset;
	}

	// A missing key is not resolution or reassignment. Read the incident itself before changing it.
	let checks = 0;
	for (const key of open) {
		const id = incidentIdFromKey(key);
		if (!id || closedKeys.has(key) || seen.has(id) || checked.has(id)) continue;
		if (checked.size >= MAX_TRACKED_INCIDENTS) {
			progress.problem ??= "PagerDuty reached the incident tracking limit.";
			break;
		}
		if (!client.remaining() || checks++ >= MAX_CLOSURE_CHECKS) return finish(false, BUDGET_WARNING);
		const detail = await readIncident(client, id, watch.teams.size > 0);
		if (!detail.ok && (detail.failure.kind !== "error" || context.signal.aborted))
			return finish(false, detail.failure.message, detail.failure);
		if (!detail.ok) progress.problem ??= "PagerDuty could not confirm the status of a previously open incident.";
		else {
			const incident = detail.data;
			const inScope = incidentScope(incident, watch, userId);
			if (incident.status === "resolved" || inScope === true) observe(incident);
			else if (inScope === false) {
				outOfScope.add(id);
				notes.delete(id);
			} else progress.problem ??= "PagerDuty did not return incident team or service membership.";
		}
		checked.add(id);
	}

	// Base reads and notes have independent checkpoints. Start the next check with fresh incident reads
	// even if a note endpoint is unavailable; a denied note cannot hide other incidents or block the queue.
	let noteWarning: string | null = null;
	for (const id of [...notes]) {
		const key = incidentKey(id);
		let observation = observations.get(key);
		if (client.remaining() < (observation ? 1 : 2)) return finish(true, noteWarning ?? BUDGET_WARNING);
		if (!observation) {
			const detail = await readIncident(client, id, watch.teams.size > 0);
			if (!detail.ok) {
				if (detail.failure.kind !== "error" || context.signal.aborted)
					return finish(true, detail.failure.message, detail.failure);
				noteWarning ??= "PagerDuty could not read an incident queued for notes.";
				notes.delete(id);
				continue;
			}
			const inScope = incidentScope(detail.data, watch, userId);
			if (detail.data.status === "resolved" || inScope === true) observation = observe(detail.data);
			else {
				if (inScope === null) noteWarning ??= "PagerDuty did not return incident team or service membership.";
				notes.delete(id);
				continue;
			}
		}
		const result = await readNotes(client, id, userId);
		if (!result.ok) {
			if (result.failure.kind !== "error" || context.signal.aborted)
				return finish(true, result.failure.message, result.failure);
			noteWarning ??= result.failure.message;
			// A persistent denial must not keep later entries behind it when there is a request limit.
			notes.delete(id);
			notes.add(id);
			continue;
		}
		observations.set(key, withPagerDutyNotes(observation, result.data));
		notes.delete(id);
	}
	return finish(true, noteWarning);
}

export function createPagerDutySourceConnector(): WorkSourceConnector {
	return {
		source: "pagerduty",
		isConfigured(profile) {
			return (
				!!pagerDutySettings(profile.connections.pagerduty) &&
				!!pagerDutyWatch(profile.watch.pagerduty)?.partitions.length
			);
		},
		sync: syncPagerDuty,
		async testConnection(context, slot) {
			if (slot !== "pagerduty")
				return { ok: false, message: "Select the PagerDuty credential to test.", identity: null };
			const connection = await connectPagerDuty(context);
			if (!connection.ok) return { ok: false, message: connection.failure.message, identity: null };
			const identity = await verifyPagerDutyUser(connection.data);
			return identity.ok
				? { ok: true, message: "PagerDuty confirmed the account.", identity: identity.data.email }
				: { ok: false, message: identity.failure.message, identity: null };
		},
	};
}
