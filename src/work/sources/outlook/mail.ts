import { z } from "zod";
import type { WorkOutlookMailRule, WorkWatch } from "../../../core/api/work.js";
import type { WorkSourceObservation } from "../../types.js";
import {
	emailPartySchema,
	graphUrl,
	type OutlookGraph,
	type OutlookResult,
	outlookError,
	outlookLink,
	outlookVersion,
} from "./graph.js";

export const MAIL_PREFIX = "outlook:mail:";
const MAIL_PATH = "/me/mailFolders/inbox/messages";
export const MAIL_PREFER = 'IdType="ImmutableId"';
const MAIL_FIELDS =
	"id,conversationId,subject,from,sender,receivedDateTime,importance,isRead,flag,categories,bodyPreview,webLink";
const BODY_LIMIT = 16_000;

const idField = z
	.string()
	.min(1)
	.max(512)
	.regex(/^[\x21-\x7e]+$/)
	.refine((value) => value !== "." && value !== "..");
export const mailSchema = z.object({
	id: idField,
	conversationId: idField,
	subject: z.string().nullish(),
	from: emailPartySchema.nullish(),
	sender: emailPartySchema.nullish(),
	receivedDateTime: z.iso.datetime({ offset: true }).refine((value) => Date.parse(value) >= 0),
	importance: z.enum(["low", "normal", "high"]).nullish(),
	isRead: z.boolean(),
	flag: z.object({ flagStatus: z.enum(["notFlagged", "complete", "flagged"]) }).nullish(),
	categories: z.array(z.string()).nullish(),
	bodyPreview: z.string().nullish(),
	webLink: z.string().nullish(),
});

export const mailRankSchema = z.object({
	id: z.string().max(512),
	at: z.number().nonnegative(),
	priority: z.number().int().min(1).max(3),
});
export type MailRank = z.infer<typeof mailRankSchema>;
export const NEEDS_YOU = 3;
const PRIORITIES = { watching: 1, for_review: 2, needs_you: NEEDS_YOU } as const;

type OutlookWatch = WorkWatch["outlook"];
export type Mail = z.infer<typeof mailSchema>;
export type MailCandidate = { observation: WorkSourceObservation; rank: MailRank; watchedFlag: boolean };

function nonemptyTerms(terms: readonly string[]): string[] {
	return terms.map((term) => term.trim().toLowerCase()).filter(Boolean);
}

export function watchMail(watch: OutlookWatch): boolean {
	return (
		watch.mail &&
		(watch.flagged ||
			watch.mailRules.some((rule) => nonemptyTerms([...rule.fromContains, ...rule.subjectContains]).length > 0))
	);
}

export function mailListUrl(since: number | null): string {
	return graphUrl(MAIL_PATH, {
		$select: MAIL_FIELDS,
		...(since === null
			? { $filter: "flag/flagStatus eq 'flagged'" }
			: { $filter: `receivedDateTime ge ${new Date(since).toISOString()}`, $orderby: "receivedDateTime desc" }),
		$top: "50",
	});
}

function domainOf(address: string | null): string | null {
	const domain = address
		?.trim()
		.toLowerCase()
		.match(/^[^\s@]+@([^\s@]+)$/)?.[1];
	return domain ?? null;
}

function matchesSender(term: string, address: string | null): boolean {
	const domain = domainOf(address);
	if (!domain) return false;
	if (!term.startsWith("@")) return term === address?.toLowerCase();
	const suffix = term.slice(1);
	return !!suffix && (domain === suffix || domain.endsWith(`.${suffix}`));
}

function bestMailRule(
	mail: Mail,
	address: string | null,
	rules: readonly WorkOutlookMailRule[],
): WorkOutlookMailRule | undefined {
	if (mail.isRead) return undefined;
	const subject = mail.subject?.toLowerCase() ?? "";
	let best: WorkOutlookMailRule | undefined;
	for (const rule of rules) {
		if (best && PRIORITIES[best.state] >= PRIORITIES[rule.state]) continue;
		if (
			nonemptyTerms(rule.fromContains).some((term) => matchesSender(term, address)) ||
			nonemptyTerms(rule.subjectContains).some((term) => subject.includes(term))
		)
			best = rule;
	}
	return best;
}

export function mailSourceKey(conversationId: string): string {
	return `${MAIL_PREFIX}${conversationId.length <= 512 - MAIL_PREFIX.length ? conversationId : outlookVersion(conversationId)}`;
}

function mailParty(party: Mail["from"]) {
	const address = party?.emailAddress?.address?.trim().slice(0, 320);
	return address ? { address, name: party?.emailAddress?.name?.trim().slice(0, 255) || null } : null;
}

export function mailCandidate(mail: Mail, watch: OutlookWatch, account: string): MailCandidate | null {
	const at = Date.parse(mail.receivedDateTime);
	const from = mailParty(mail.from);
	const sender = mailParty(mail.sender);
	const differentSender = sender && sender.address.toLowerCase() !== from?.address.toLowerCase() ? sender : null;
	const address = sender?.address ?? from?.address ?? null;
	const senderDomain = domainOf(address);
	const accountDomain = domainOf(account);
	const rule = bestMailRule(mail, address, watch.mailRules);
	const flagged = mail.flag?.flagStatus === "flagged";
	const watchedFlag = flagged && watch.flagged;
	if (!rule && !watchedFlag) return null;
	const suggestedState = watchedFlag ? "needs_you" : (rule?.state ?? "watching");
	const rank = { id: mail.id, at, priority: PRIORITIES[suggestedState] };
	const title = mail.subject?.trim().slice(0, 1000) || "(No subject)";
	const url = outlookLink(mail.webLink);
	const body = mail.bodyPreview?.slice(0, BODY_LIMIT) || null;
	const facet = {
		source: "outlook",
		entity: "mail",
		id: mail.id,
		conversationId: mail.conversationId,
		from,
		sender: differentSender,
		externalSender: senderDomain && accountDomain ? senderDomain !== accountDomain : null,
		receivedAt: at,
		importance: mail.importance ?? "normal",
		isRead: mail.isRead,
		flagged,
		categories: (mail.categories ?? []).slice(0, 20).map((category) => category.slice(0, 120)),
		matchedRuleId: rule?.id ?? null,
		start: null,
		end: null,
		organizer: null,
		attendeeCount: null,
		location: null,
		onlineMeetingUrl: null,
		responseStatus: null,
	} as const;
	return {
		rank,
		watchedFlag,
		observation: {
			source: "outlook",
			sourceKey: mailSourceKey(mail.conversationId),
			kind: "mail",
			title,
			reason: watchedFlag ? "Flagged Outlook mail" : `Outlook mail matches “${rule?.name}”`,
			url,
			suggestedState,
			sourceVersion: outlookVersion([facet, title, url, body, suggestedState]),
			sourceUpdatedAt: at,
			messages: [],
			body,
			facet,
			groupKeys: [],
			ownGroupKey: null,
			changeNote: null,
			sourceClosed: false,
			ruleSubjects: { people: address ? [address] : [], bots: [], channels: [], repository: null, author: address },
		},
	};
}

/** Highest attention first, then newest, with stable tie-breaking across pages. */
export function compareMail(left: MailRank, right: MailRank): number {
	return right.priority - left.priority || right.at - left.at || left.id.localeCompare(right.id);
}

const bodySchema = z.object({ uniqueBody: z.object({ content: z.string(), contentType: z.string() }).nullish() });
const folderSchema = z.object({ id: idField });
const statusSchema = mailSchema.extend({ parentFolderId: idField });

export async function readInboxId(graph: OutlookGraph): Promise<OutlookResult<string>> {
	const response = await graph.get(graphUrl("/me/mailFolders/inbox", { $select: "id" }), MAIL_PREFER);
	if (!response.ok) return response;
	const folder = folderSchema.safeParse(response.data).data;
	return folder ? { ok: true, data: folder.id } : outlookError("Outlook did not return an inbox folder ID.");
}

export async function readTrackedMail(
	graph: OutlookGraph,
	inboxId: string,
	id: string,
): Promise<OutlookResult<Mail | null>> {
	const response = await graph.get(
		graphUrl(`/me/messages/${encodeURIComponent(id)}`, { $select: `${MAIL_FIELDS},parentFolderId` }),
		MAIL_PREFER,
	);
	if (!response.ok) {
		if (response.httpStatus === 404 || response.httpStatus === 410) return { ok: true, data: null };
		return response;
	}
	const message = statusSchema.safeParse(response.data).data;
	if (!message || message.id !== id) return outlookError("Outlook returned invalid message status data.");
	return { ok: true, data: message.parentFolderId === inboxId ? message : null };
}

export async function readMailBody(graph: OutlookGraph, id: string): Promise<OutlookResult<string | null>> {
	const response = await graph.get(
		graphUrl(`/me/messages/${encodeURIComponent(id)}`, { $select: "uniqueBody" }),
		`outlook.body-content-type="text", ${MAIL_PREFER}`,
	);
	if (!response.ok) return response;
	const body = bodySchema.safeParse(response.data).data?.uniqueBody;
	// Use the preview if Graph ignored the requested content type. Never keep HTML.
	return { ok: true, data: body?.contentType.toLowerCase() === "text" ? body.content.slice(0, BODY_LIMIT) : null };
}
