import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { RuntimeTaskIndicatorKind } from "../core";

export const commandSchema = z.strictObject({
	taskId: z.string().min(1).max(256),
	kind: z.enum(["start", "stop"]),
	operationId: z.uuid(),
	sessionInstanceId: z.string().min(1).max(256).nullable(),
});
export type CompanionCommand = z.infer<typeof commandSchema>;

// Parse into fresh allowlisted payloads. Never serialize adapter objects or lifecycle receipts directly.
export const snapshotResponse = z.object({
	projectName: z.string().max(1024),
	tasks: z.array(
		z.object({
			id: z.string().min(1).max(256),
			title: z.string().max(200),
			columnId: z.enum(["in_progress", "review"]),
			indicator: z
				.enum([
					"idle",
					"running",
					"unconfirmed",
					"approval_required",
					"response_pending",
					"interaction_unknown",
					"review_ready",
					"needs_input",
					"completed",
					"error",
					"stalled",
					"interrupted",
				] as const satisfies readonly RuntimeTaskIndicatorKind[])
				.nullable(),
			state: z.string().max(64),
			preview: z.string().max(500).nullable(),
			sessionInstanceId: z.string().min(1).max(256).nullable(),
			canStart: z.boolean(),
			canStop: z.boolean(),
		}),
	),
});
export const actionResponse = z.object({ ok: z.literal(true) });

export const cookieName = "__Host-quarterdeck-phone";

export function newCredential() {
	const token = randomBytes(32).toString("base64url");
	return { token, digest: createHash("sha256").update(token).digest() };
}

export function matches(token: unknown, digest: Buffer | null) {
	return (
		!!digest &&
		typeof token === "string" &&
		/^[\w-]{43}$/.test(token) &&
		timingSafeEqual(createHash("sha256").update(token).digest(), digest)
	);
}

export function phoneCookie(req: IncomingMessage) {
	const values = req.headers.cookie
		?.split(";")
		.map((item) => item.trim())
		.filter((item) => item.startsWith(`${cookieName}=`));
	return values?.length === 1 ? values[0]?.slice(cookieName.length + 1) : undefined;
}

// A single counter per budget, never keyed on untrusted proxy headers or client input.
export class MinuteBudget {
	private until = 0;
	private count = 0;
	constructor(private readonly max: number) {}
	take() {
		const now = Date.now();
		if (now >= this.until) {
			this.until = now + 60_000;
			this.count = 0;
		}
		if (this.count >= this.max) return false;
		this.count++;
		return true;
	}
}

export class HttpFailure extends Error {
	constructor(readonly status: number) {
		super();
	}
}

export async function jsonBody(req: IncomingMessage): Promise<unknown> {
	if (
		!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "") ||
		req.headers["content-encoding"]
	)
		throw new HttpFailure(415);
	const maxBytes = 4096;
	if (Number(req.headers["content-length"]) > maxBytes) throw new HttpFailure(413);
	let size = 0;
	const parts: Buffer[] = [];
	for await (const chunk of req.iterator({ destroyOnReturn: false })) {
		size += chunk.length;
		if (size > maxBytes) throw new HttpFailure(413);
		parts.push(chunk);
	}
	try {
		return JSON.parse(Buffer.concat(parts).toString("utf8"));
	} catch {
		throw new HttpFailure(400);
	}
}

export function secureHeaders(res: ServerResponse) {
	res.setHeader("Cache-Control", "no-store");
	res.setHeader("Connection", "close");
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("Referrer-Policy", "no-referrer");
	res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
	res.setHeader(
		"Content-Security-Policy",
		"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
	);
}

export function json(res: ServerResponse, status: number, data: unknown) {
	const body = JSON.stringify(data);
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
	res.end(body);
}
