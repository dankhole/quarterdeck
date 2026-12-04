import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
	actionResponse,
	type CompanionCommand,
	commandSchema,
	cookieName,
	HttpFailure,
	json,
	jsonBody,
	MinuteBudget,
	matches,
	newCredential,
	phoneCookie,
	secureHeaders,
	snapshotResponse,
} from "./gateway-http.js";

interface Adapter {
	snapshot(projectId: string): Promise<unknown>;
	// The adapter owns atomic task membership, lifecycle/session preconditions and operation deduplication.
	action(projectId: string, command: CompanionCommand, assertCurrent: () => void): Promise<unknown>;
}
interface ManagementGuard {
	generation: string;
}
interface Config {
	origin: string;
	port: number;
	projectId: string;
}
interface Listener extends Config {
	host: string;
	server: Server;
	phone: { digest: Buffer; expires: number } | null;
	invite: { digest: Buffer; expires: number } | null;
	requests: MinuteBudget;
	attempts: MinuteBudget;
	inFlight: number;
}
const phoneLifetimeSeconds = 24 * 60 * 60;
const assets = new Map([
	["/", ["text/html", "index.html"]],
	["/mobile.js", ["text/javascript", "mobile.js"]],
	["/mobile.css", ["text/css", "mobile.css"]],
] as const);
const pairSchema = z.strictObject({ token: z.string() });

export class CompanionGateway {
	private active: Listener | null = null;
	private management = Promise.resolve();
	private generation = randomUUID();
	constructor(
		private readonly adapter: Adapter,
		private readonly assetDirectory = process.env.QUARTERDECK_COMPANION_ASSETS_DIR ??
			fileURLToPath(
				new URL(
					import.meta.url.endsWith("/gateway.ts") ? "../../dist/companion-assets/" : "./companion-assets/",
					import.meta.url,
				),
			),
	) {
		if (!isAbsolute(assetDirectory) || (process.platform === "win32" && /^[\\/](?![\\/])/.test(assetDirectory)))
			throw new Error("Companion assets directory must be absolute.");
	}

	private rotate() {
		this.generation = randomUUID();
	}

	private expireCredentials() {
		const state = this.active;
		if (!state) return;
		const now = Date.now();
		if (state.phone && now >= state.phone.expires) {
			state.phone = null;
			this.rotate();
		}
		if (state.invite && now >= state.invite.expires) {
			state.invite = null;
			this.rotate();
		}
	}

	private checkGeneration(expected: string) {
		this.expireCredentials();
		if (expected !== this.generation) throw new Error("Companion changed. Refresh status before trying again.");
	}

	status() {
		this.expireCredentials();
		const state = this.active;
		return {
			generation: this.generation,
			enabled: !!state,
			origin: state?.origin ?? null,
			port: state?.port ?? null,
			projectId: state?.projectId ?? null,
			paired: !!state?.phone,
		};
	}

	private sequence<T>(work: () => Promise<T>) {
		const result = this.management.then(work);
		this.management = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	enable({ origin, port, projectId, generation }: Config & ManagementGuard) {
		return this.sequence(async () => {
			this.checkGeneration(generation);
			let url: URL;
			try {
				url = new URL(origin);
			} catch {
				throw new Error("Expected an HTTPS origin with a DNS hostname.");
			}
			if (
				url.protocol !== "https:" ||
				![url.origin, `${url.origin}/`].includes(origin) ||
				!url.hostname.includes(".") ||
				isIP(url.hostname) ||
				!/^[a-z0-9.-]+$/.test(url.hostname)
			)
				throw new Error("Expected an HTTPS origin with a DNS hostname.");
			if (!Number.isInteger(port) || (port !== 0 && port < 1024) || port > 65535 || !projectId.trim())
				throw new Error("Invalid companion configuration.");
			await this.close();
			const server = createServer(
				{ maxHeaderSize: 16384, requestTimeout: 10000, headersTimeout: 5000, connectionsCheckingInterval: 1000 },
				(req, res) => {
					secureHeaders(res);
					void this.handle(state, req, res).catch((error: unknown) => {
						if (!res.destroyed && !res.headersSent)
							json(res, error instanceof HttpFailure ? error.status : 500, { error: "Request rejected" });
					});
				},
			);
			server.maxConnections = 32;
			server.maxHeadersCount = 0; // Byte limit above; never silently discard duplicate authority headers.
			server.setTimeout(15000, (socket) => socket.destroy());
			const state: Listener = {
				server,
				origin: url.origin,
				host: url.host,
				port,
				projectId,
				phone: null,
				invite: null,
				requests: new MinuteBudget(240),
				attempts: new MinuteBudget(12),
				inFlight: 0,
			};
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
					server.off("error", reject);
					resolve();
				});
			});
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("Companion listener unavailable.");
			state.port = address.port;
			this.active = state;
			this.rotate();
			return this.status();
		});
	}

	pair({ generation }: ManagementGuard) {
		this.checkGeneration(generation);
		const state = this.active;
		if (!state) throw new Error("Companion is disabled.");
		this.invalidate();
		const credential = newCredential();
		state.invite = { digest: credential.digest, expires: Date.now() + 120000 };
		return { url: `${state.origin}/#pair=${credential.token}`, generation: this.generation };
	}

	revoke({ generation }: ManagementGuard) {
		this.checkGeneration(generation);
		this.invalidate();
	}

	private invalidate() {
		this.rotate();
		if (this.active) {
			this.active.phone = null;
			this.active.invite = null;
		}
	}

	disable({ generation }: ManagementGuard) {
		return this.sequence(() => {
			this.checkGeneration(generation);
			return this.close();
		});
	}

	shutdown() {
		return this.sequence(() => this.close());
	}

	private async close() {
		const state = this.active;
		this.invalidate();
		this.active = null;
		if (!state) return;
		await new Promise<void>((resolve, reject) => {
			state.server.close((err) => (err ? reject(err) : resolve()));
			state.server.closeAllConnections();
		});
	}

	private async handle(state: Listener, req: IncomingMessage, res: ServerResponse) {
		if (this.active !== state || req.headersDistinct.host?.length !== 1 || req.headers.host !== state.host)
			throw new HttpFailure(403);
		if (!state.requests.take()) throw new HttpFailure(429);
		if (req.method === "POST" && (req.headersDistinct.origin?.length !== 1 || req.headers.origin !== state.origin))
			throw new HttpFailure(403);
		if (req.method === "GET") {
			for (const [path, [mime, filename]] of assets)
				if (path === req.url) {
					const content = await readFile(join(this.assetDirectory, filename));
					res.writeHead(200, { "Content-Type": `${mime}; charset=utf-8` });
					res.end(content);
					return;
				}
		}
		if (req.method === "POST" && req.url === "/pair") {
			if (!state.attempts.take()) throw new HttpFailure(429);
			const invite = state.invite;
			const body = pairSchema.safeParse(await jsonBody(req));
			if (
				!invite ||
				this.active !== state ||
				state.invite !== invite ||
				Date.now() >= invite.expires ||
				!body.success ||
				!matches(body.data.token, invite.digest)
			)
				throw new HttpFailure(403);
			state.invite = null;
			const credential = newCredential();
			state.phone = { digest: credential.digest, expires: Date.now() + phoneLifetimeSeconds * 1000 };
			this.rotate();
			res.setHeader(
				"Set-Cookie",
				`${cookieName}=${credential.token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${phoneLifetimeSeconds}`,
			);
			json(res, 200, { ok: true });
			return;
		}
		const action = req.method === "POST" && req.url === "/action";
		if (!action && !(req.method === "GET" && req.url === "/tasks")) throw new HttpFailure(404);
		this.expireCredentials();
		const phone = state.phone;
		if (!phone || !matches(phoneCookie(req), phone.digest)) throw new HttpFailure(401);
		const assertCurrent = () => {
			this.expireCredentials();
			if (res.destroyed || this.active !== state || state.phone !== phone) throw new HttpFailure(403);
		};
		if (state.inFlight >= 4) throw new HttpFailure(429);
		state.inFlight++;
		try {
			let data: unknown;
			if (action) {
				const cmd = commandSchema.safeParse(await jsonBody(req));
				if (!cmd.success) throw new HttpFailure(400);
				assertCurrent();
				try {
					data = await this.adapter.action(state.projectId, cmd.data, assertCurrent);
				} catch {
					throw new HttpFailure(409);
				}
			} else {
				data = await this.adapter.snapshot(state.projectId);
			}
			assertCurrent();
			json(res, 200, (action ? actionResponse : snapshotResponse).parse(data));
		} finally {
			state.inFlight--;
		}
	}
}
