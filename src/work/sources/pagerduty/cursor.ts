import { z } from "zod";
import { pagerDutyId } from "./api.js";
import { type PagerDutyShift, pagerDutyShiftSchema, shiftKey } from "./model.js";
import { DAY_MS } from "./scan.js";

export const MAX_TRACKED_INCIDENTS = 20_000;
const MAX_TRACKED_SHIFTS = 2_000;
const timestamp = z
	.number()
	.nonnegative()
	.max(253402300799999 - 7 * DAY_MS);
const incidentIds = z.array(pagerDutyId).max(MAX_TRACKED_INCIDENTS);
const savedCursor = z.object({
	version: z.literal(2),
	account: z.string(),
	scope: z.string(),
	shifts: z.array(pagerDutyShiftSchema).max(MAX_TRACKED_SHIFTS),
	notes: incidentIds,
	progress: z
		.object({
			since: timestamp,
			partition: z.number().int().nonnegative(),
			offset: z.number().int().min(0).max(9999),
			onCallComplete: z.boolean(),
			seen: incidentIds,
			checked: incidentIds,
			outOfScope: incidentIds,
			problem: z.string().max(200).nullable(),
		})
		.nullable(),
});

export function loadPagerDutyCursor(saved: unknown, account: string, scope: string, now: number, open: Set<string>) {
	const parsed = savedCursor.safeParse(saved);
	const prior = parsed.success && parsed.data.account === account ? parsed.data : null;
	const sameScope = prior?.scope === scope ? prior : null;
	const resume = sameScope?.progress;
	const progress =
		resume && resume.since <= now && now - resume.since < DAY_MS
			? resume
			: {
					since: now,
					partition: 0,
					offset: 0,
					onCallComplete: false,
					seen: [],
					checked: [],
					outOfScope: [],
					problem: null,
				};
	const shifts = new Map<string, PagerDutyShift>();
	for (const shift of prior?.shifts ?? []) {
		const key = shiftKey(shift);
		if (open.has(key)) shifts.set(key, shift);
	}
	return {
		account,
		scope,
		progress,
		shifts,
		notes: new Set(sameScope?.notes),
		seen: new Set(progress.seen),
		checked: new Set(progress.checked),
		outOfScope: new Set(progress.outOfScope),
	};
}

export function savePagerDutyCursor(state: ReturnType<typeof loadPagerDutyCursor>, keepProgress: boolean) {
	return {
		version: 2,
		account: state.account,
		scope: state.scope,
		shifts: [...state.shifts.values()],
		notes: [...state.notes],
		progress: keepProgress
			? { ...state.progress, seen: [...state.seen], checked: [...state.checked], outOfScope: [...state.outOfScope] }
			: null,
	};
}

export function rememberShift(shifts: Map<string, PagerDutyShift>, key: string, shift: PagerDutyShift) {
	if (!shifts.has(key) && shifts.size >= MAX_TRACKED_SHIFTS) return false;
	shifts.set(key, shift);
	return true;
}
