import { stripVTControlCharacters } from "node:util";
import { JenkinsReadError, type JenkinsReader, jenkinsHeader } from "./api.js";

const CONSOLE_BYTES = 64 * 1024;
const CONSOLE_LINES = 200;
const PEM_END = /-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const PEM_BEGIN = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const REDACTED = "[redacted]";

export function jenkinsPlainText(value: string): string {
	return stripVTControlCharacters(value)
		.replace(/\r\n?/g, "\n")
		.replace(/[^\P{Cc}\n\t]/gu, "");
}

/** Common CI secrets are never stored verbatim. This is a heuristic, not a complete secret scanner. */
export function redactJenkinsSecrets(value: string): string {
	// An offset into a PEM block can omit the BEGIN marker. Drop that leading fragment too.
	const end = PEM_END.exec(value);
	const begin = PEM_BEGIN.exec(value);
	const complete =
		end && (!begin || end.index < begin.index) ? `${REDACTED}${value.slice(end.index + end[0].length)}` : value;
	return complete
		.replace(
			/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g,
			REDACTED,
		)
		.replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, REDACTED)
		.replace(/\b(?:gh[op]_|github_pat_)[A-Za-z0-9_]{8,}\b/g, REDACTED)
		.replace(/\bxox[abposr]-[A-Za-z0-9-]{8,}\b/g, REDACTED)
		.replace(/\b(Bearer +)[A-Za-z0-9._~+/=-]+/gi, `$1${REDACTED}`)
		.replace(
			/(\b[\w.-]*(?:password|token|secret)["']?\s*[=:]\s*)(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|[^\s,;]+)/gi,
			`$1${REDACTED}`,
		);
}

function progressiveStatus(headers: Record<string, string>) {
	const size = jenkinsHeader(headers, "x-text-size");
	if (!size || !/^\d+$/.test(size) || !Number.isSafeInteger(Number(size))) return null;
	return { end: Number(size), more: jenkinsHeader(headers, "x-more-data")?.toLowerCase() === "true" };
}

export async function consoleTail(reader: JenkinsReader, endpoint: string): Promise<string | null> {
	try {
		const path = `${endpoint}/logText/progressiveText`;
		const read = (start: number, probe = false) =>
			reader.get(`${path}?start=${start}`, {
				Accept: "text/plain",
				...(probe ? { Range: "bytes=0-0" } : {}),
			});
		// Jenkins reports the raw log offset in X-Text-Size even if the HTTP adapter omits an oversized body.
		const total = progressiveStatus((await read(0, true)).headers);
		if (!total?.end) return null;
		let start = Math.max(0, total.end - CONSOLE_BYTES);
		let tail = await read(start);
		let status = progressiveStatus(tail.headers);
		// A completed build can still be flushing its log. Take at most one newer tail, not a live log stream.
		if (status?.more && status.end > total.end) {
			start = Math.max(0, status.end - CONSOLE_BYTES);
			tail = await read(start);
			status = progressiveStatus(tail.headers);
		}
		const contentType = jenkinsHeader(tail.headers, "content-type");
		if (
			!status ||
			status.end <= start ||
			typeof tail.body !== "string" ||
			(contentType && !/^text\/plain\b/i.test(contentType))
		)
			return null;
		const bytes = Buffer.from(tail.body, "utf8");
		const offset = Math.max(0, bytes.length - CONSOLE_BYTES);
		let text = jenkinsPlainText(bytes.subarray(offset).toString("utf8"));
		// Redact before dropping lines, so the last 200 lines never contain part of a key block.
		text = redactJenkinsSecrets(text);
		if (start > 0 || offset > 0) {
			const newline = text.indexOf("\n");
			if (newline < 0) return null;
			text = text.slice(newline + 1);
		}
		return text.trimEnd().split("\n").slice(-CONSOLE_LINES).join("\n") || null;
	} catch (error) {
		if (error instanceof JenkinsReadError && [404, 405, 416, 501].includes(error.httpStatus ?? 0)) return null;
		throw error;
	}
}
