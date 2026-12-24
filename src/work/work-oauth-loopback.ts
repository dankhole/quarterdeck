import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

export type WorkOAuthCallback = { kind: "code"; code: string } | { kind: "denied" } | { kind: "failed" };
const closePage = "You can close this window.";
const headers = {
	"Content-Type": "text/plain; charset=utf-8",
	"Cache-Control": "no-store",
	"Referrer-Policy": "no-referrer",
	"Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
	"X-Content-Type-Options": "nosniff",
	Connection: "close",
};

/** Reject unrelated browser traffic without consuming the one valid callback. */
export function workOAuthCallback(
	request: { method?: string; host?: string; url?: string },
	port: number,
	state: string,
): WorkOAuthCallback | null {
	if (
		request.method !== "GET" ||
		request.host !== `127.0.0.1:${port}` ||
		!request.url?.startsWith("/?") ||
		request.url.length > 12_000
	)
		return null;
	const url = URL.parse(request.url, `http://127.0.0.1:${port}`);
	if (url?.pathname !== "/" || url.hash) return null;
	const states = url.searchParams.getAll("state");
	const supplied = Buffer.from(states[0] ?? "");
	const expected = Buffer.from(state);
	if (states.length !== 1 || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
	const codes = url.searchParams.getAll("code");
	const errors = url.searchParams.getAll("error");
	const code = codes[0];
	if (codes.length === 1 && errors.length === 0 && code && /^[\x21-\x7e]{1,8192}$/.test(code))
		return { kind: "code", code };
	if (codes.length === 0 && errors.length === 1 && errors[0] === "access_denied") return { kind: "denied" };
	return { kind: "failed" };
}

export async function listenWorkOAuthCallback(
	state: string,
	accept: (callback: WorkOAuthCallback) => void,
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	let port = 0;
	let used = false;
	const server = createServer(
		{ headersTimeout: 5_000, requestTimeout: 10_000, keepAliveTimeout: 1_000 },
		(request, response) => {
			const callback =
				!used &&
				!signal.aborted &&
				workOAuthCallback({ method: request.method, host: request.headers.host, url: request.url }, port, state);
			if (!callback) {
				response.writeHead(404, headers).end(closePage);
				return;
			}
			used = true;
			server.close();
			response.once("finish", () => server.closeAllConnections());
			response.writeHead(200, headers).end(closePage);
			accept(callback);
		},
	);
	server.maxConnections = 8;
	server.unref();
	const close = () => {
		server.close();
		server.closeAllConnections();
	};
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.once("close", () => reject(new Error("The Outlook callback listener was closed.")));
		server.once("listening", resolve);
		server.listen({ host: "127.0.0.1", port: 0, signal });
	}).catch((error: unknown) => {
		close();
		throw error;
	});
	const address = server.address();
	if (!address || typeof address === "string" || signal.aborted) {
		close();
		throw new Error("Could not start the Outlook callback listener.");
	}
	port = address.port;
	return { redirectUri: `http://127.0.0.1:${port}`, close };
}
