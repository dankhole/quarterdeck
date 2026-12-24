import { z } from "zod";
import type { WorkWatch } from "../../../core/api/work.js";
import type { WorkSourceFailure } from "../../types.js";
import { type OutlookGraph, outlookVersion } from "./graph.js";
import {
	compareMail,
	MAIL_PREFER,
	type Mail,
	type MailCandidate,
	mailCandidate,
	mailListUrl,
	mailRankSchema,
	mailSchema,
	mailSourceKey,
	NEEDS_YOU,
	readInboxId,
	readTrackedMail,
} from "./mail.js";
import { nextLinkSchema, readOutlookPages } from "./pages.js";

const MAX_CONVERSATIONS = 1500;
const MAX_EVIDENCE_PER_CONVERSATION = 16;
const MAX_SCOPE_READS = 24;
const sourceKey = z.string().max(512);
const messageEvidence = z.object({ id: z.string().max(512), needsYou: z.boolean(), flagged: z.boolean() });
const conversationEvidence = z.object({
	attentionVersion: z.string().max(128),
	messages: z.array(messageEvidence).max(MAX_EVIDENCE_PER_CONVERSATION),
	// Never infer the entire conversation left scope if some messages couldn't be tracked.
	overflow: z.boolean(),
});
export const mailEvidenceSchema = z.array(z.tuple([sourceKey, conversationEvidence])).max(MAX_CONVERSATIONS);
const listProgressSchema = z.object({ next: nextLinkSchema.nullable() });
export const mailProgressSchema = z.object({
	since: z.number().nonnegative(),
	recent: listProgressSchema.nullable(),
	flagged: listProgressSchema.nullable(),
	flagsSeen: z.array(z.string().max(512)).max(MAX_CONVERSATIONS * MAX_EVIDENCE_PER_CONVERSATION),
	winners: z.array(z.tuple([sourceKey, mailRankSchema])).max(MAX_CONVERSATIONS),
	verifiedOutside: z.array(sourceKey).max(MAX_CONVERSATIONS),
});

type MailProgress = z.infer<typeof mailProgressSchema>;
type MailEvidence = z.infer<typeof mailEvidenceSchema>;
type Watch = WorkWatch["outlook"];

type MailScan = {
	candidates: MailCandidate[];
	evidence: MailEvidence;
	progress: MailProgress | null;
	complete: boolean;
	outOfScopeKeys: string[];
	warning: string | null;
	failure: WorkSourceFailure | null;
	httpStatus?: number;
};

export async function scanMail(
	graph: OutlookGraph,
	account: string,
	watch: Watch,
	since: number,
	open: ReadonlySet<string>,
	previousEvidence: MailEvidence,
	previousProgress: MailProgress | null,
): Promise<MailScan> {
	const evidence = new Map(previousEvidence.filter(([key]) => open.has(key)));
	const progress = previousProgress ?? {
		since,
		recent: null,
		flagged: null,
		winners: [],
		flagsSeen: [],
		verifiedOutside: [],
	};
	const winners = new Map(progress.winners);
	const flagsSeen = new Set(progress.flagsSeen);
	const verifiedOutside = new Set(progress.verifiedOutside);
	const updated = new Map<string, MailCandidate>();
	let warning: string | null = null;
	let failure: WorkSourceFailure | null = null;
	let httpStatus: number | undefined;
	let resumable = true;

	function visit(mail: Mail): boolean {
		const key = mailSourceKey(mail.conversationId);
		const candidate = mailCandidate(mail, watch, account);
		let record = evidence.get(key);
		if (!record && candidate) {
			if (evidence.size >= MAX_CONVERSATIONS) {
				// Old open conversations must not use up all slots and prevent new mail from surfacing.
				const oldestUnseen = [...evidence.keys()].find((trackedKey) => !winners.has(trackedKey));
				if (!oldestUnseen) return false;
				evidence.delete(oldestUnseen);
			}
			record = { attentionVersion: "outlook-mail-passive", messages: [], overflow: false };
		}
		if (!record) return true;
		if (candidate) {
			evidence.delete(key);
			evidence.set(key, record);
		}
		const needsYou = candidate?.rank.priority === NEEDS_YOU;
		const flagged = candidate?.watchedFlag ?? false;
		const prior = record.messages.find(({ id }) => id === mail.id);
		let attentionChanged = false;
		if (flagged && (prior || record.messages.length < MAX_EVIDENCE_PER_CONVERSATION)) flagsSeen.add(mail.id);
		if (prior || (candidate && record.messages.length < MAX_EVIDENCE_PER_CONVERSATION)) {
			if ((needsYou && !prior?.needsYou) || (flagged && !prior?.flagged)) {
				// Record activations, not which message wins representation. Losing a flag cannot advance this version.
				record.attentionVersion = outlookVersion([record.attentionVersion, mail.id, candidate?.rank.at, flagged]);
				attentionChanged = true;
			}
			if (prior) Object.assign(prior, { needsYou, flagged });
			else record.messages.push({ id: mail.id, needsYou, flagged });
		} else if (candidate) record.overflow = true;
		if (!candidate) return true;
		const winner = winners.get(key);
		if (!winner || compareMail(candidate.rank, winner) < 0) {
			if (!winner && winners.size >= MAX_CONVERSATIONS) return false;
			winners.set(key, candidate.rank);
			updated.set(key, candidate);
		} else if (attentionChanged && !updated.has(key)) {
			// A newer activation in a continued page still matters if its representative was on a previous page.
			updated.set(key, candidate);
		}
		return true;
	}

	for (const lane of ["recent", "flagged"] as const) {
		if (lane === "flagged" && !watch.flagged) continue;
		if (progress[lane] && !progress[lane].next) continue;
		const scan = await readOutlookPages(graph, {
			initialUrl: mailListUrl(lane === "recent" ? progress.since : null),
			next: progress[lane]?.next ?? null,
			rowSchema: mailSchema,
			prefer: MAIL_PREFER,
			visit: (mail) => {
				const included =
					lane === "recent"
						? Date.parse(mail.receivedDateTime) >= progress.since
						: mail.flag?.flagStatus === "flagged";
				return !included || visit(mail);
			},
		});
		if (!scan.complete) {
			warning ??= scan.warning;
			if (!scan.next) resumable = false;
			if (scan.failure) {
				failure = scan.failure;
				httpStatus = scan.httpStatus;
			}
		}
		progress[lane] = scan.complete || scan.next ? { next: scan.complete ? null : scan.next } : null;
		if (failure) break;
	}

	const listsComplete =
		!!progress.recent && !progress.recent.next && (!watch.flagged || (!!progress.flagged && !progress.flagged.next));
	let complete = listsComplete;
	if (listsComplete) {
		// A complete flagged list can confirm these individual flags were cleared, even beyond the lookback.
		for (const record of evidence.values()) {
			for (const message of record.messages) {
				if (!watch.flagged || !flagsSeen.has(message.id)) message.flagged = false;
			}
		}
		const toVerify = [...evidence].flatMap(([key, record]) => {
			if (!open.has(key) || verifiedOutside.has(key)) return [];
			const winner = winners.get(key);
			if (!winner && record.overflow) return [];
			// An older unread message can still need action when a new passive message represents the conversation.
			const messages = !winner
				? record.messages
				: winner.priority < NEEDS_YOU
					? record.messages.filter((message) => message.needsYou)
					: [];
			return messages.length ? [{ key, messages }] : [];
		});
		let requests = 0;
		if (toVerify.length) {
			const inbox = await readInboxId(graph);
			if (!inbox.ok) {
				failure = inbox.failure;
				httpStatus = inbox.httpStatus;
				complete = false;
			} else {
				for (const { key, messages } of toVerify) {
					if (requests + messages.length > MAX_SCOPE_READS) {
						complete = false;
						warning ??= "Outlook has more inbox items to recheck on the next sync.";
						break;
					}
					for (const message of messages) {
						requests++;
						const reply = await readTrackedMail(graph, inbox.data, message.id);
						if (!reply.ok) {
							failure = reply.failure;
							httpStatus = reply.httpStatus;
							break;
						}
						if (reply.data && mailSourceKey(reply.data.conversationId) === key) visit(reply.data);
						else Object.assign(message, { needsYou: false, flagged: false });
					}
					if (failure) {
						complete = false;
						break;
					}
					if (!winners.has(key)) verifiedOutside.add(key);
				}
			}
		}
	}
	const candidates = [...updated.values()].sort((left, right) => compareMail(left.rank, right.rank));
	for (const { observation } of candidates)
		observation.attentionVersion = evidence.get(observation.sourceKey)?.attentionVersion;
	return {
		candidates,
		evidence: [...evidence],
		progress: resumable
			? { ...progress, winners: [...winners], flagsSeen: [...flagsSeen], verifiedOutside: [...verifiedOutside] }
			: null,
		complete,
		outOfScopeKeys: complete ? [...verifiedOutside] : [],
		warning: warning ?? failure?.message ?? null,
		failure,
		httpStatus,
	};
}
