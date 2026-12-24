import { createHash, createHmac, randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import packageJson from "../../package.json" with { type: "json" };
import type { CodexAccountQuota } from "../core/api/task-usage";
import { CodexAppServerClient, spawnCodexAppServerTransport } from "../execution/codex-app-server-client";
import {
	projectCodexQuotaWindows,
	readChatgptAccountIdentity,
	usesBuiltInCodexChatgptAuth,
} from "./codex-account-quota-protocol";
import {
	type CodexAccountQuotaInput,
	type PreparedCodexQuotaLaunch,
	prepareCodexQuotaLaunch,
	readCodexQuotaProfileRevision,
} from "./codex-quota-launch";

export type { CodexAccountQuotaInput, CodexAccountQuotaLaunchContext } from "./codex-quota-launch";

const MAX_ACTIVE_HELPERS = 2;
const MAX_ACTIVE_READS = 16;
const MAX_PROFILE_ENTRIES = 32;
const READ_DEADLINE_MS = 7_000;
const REQUEST_TIMEOUT_MS = 3_000;
const FRESH_MS = 60_000;
const MAX_STALE_AGE_MS = 5 * FRESH_MS;
const RETRY_DELAY_MS = 15_000;

type ProfileRevision = Awaited<ReturnType<typeof readCodexQuotaProfileRevision>>;
interface Snapshot {
	observedAt: number;
	windows: CodexAccountQuota["windows"];
	account: string;
	state: "available" | "stale";
}
interface ProfileEntry {
	signature: string;
	revision: ProfileRevision;
	nextCheckAt: number;
	snapshot?: Snapshot;
	pending?: Promise<CodexAccountQuota>;
	busy: boolean;
}

function unavailable(): CodexAccountQuota {
	return { state: "unavailable", observedAt: null, windows: [] };
}

function visibleSnapshot(snapshot: Snapshot | undefined, now: number): CodexAccountQuota {
	if (!snapshot || now < snapshot.observedAt || now - snapshot.observedAt >= MAX_STALE_AGE_MS) return unavailable();
	const windows = snapshot.windows.filter(({ resetsAt }) => resetsAt === undefined || resetsAt > now);
	return windows.length ? { state: snapshot.state, observedAt: snapshot.observedAt, windows } : unavailable();
}

function sameRevision(a: ProfileRevision, b: ProfileRevision): boolean {
	return a.auth === b.auth && a.config === b.config;
}

/** Opt-in, account-scoped OpenAI Codex quota. No timers run between caller reads. */
export class CodexAccountQuotaService {
	private readonly profileEntries = new Map<string, ProfileEntry>();
	private readonly readOperations = new Map<
		string,
		{ controller: AbortController; result: Promise<CodexAccountQuota> }
	>();
	private readonly accountHashKey = randomBytes(32);
	private readonly now: () => number;
	private readonly spawnTransport: typeof spawnCodexAppServerTransport;
	private readonly deadlineMs: number;
	private activeHelpers = 0;
	private closed = false;

	constructor(
		dependencies: {
			now?: () => number;
			spawnTransport?: typeof spawnCodexAppServerTransport;
			deadlineMs?: number;
		} = {},
	) {
		this.now = dependencies.now ?? Date.now;
		this.spawnTransport = dependencies.spawnTransport ?? spawnCodexAppServerTransport;
		this.deadlineMs = dependencies.deadlineMs ?? READ_DEADLINE_MS;
	}

	async read(input: CodexAccountQuotaInput): Promise<CodexAccountQuota> {
		if (this.closed || !input.launchContext) return unavailable();
		const key = createHash("sha256").update(JSON.stringify(input)).digest("hex");
		const existing = this.readOperations.get(key);
		if (existing) return this.copyResult(await existing.result);
		if (this.readOperations.size >= MAX_ACTIVE_READS) return unavailable();
		const controller = new AbortController();
		const budget = setTimeout(() => controller.abort(), this.deadlineMs);
		const aborted = new Promise<CodexAccountQuota>((resolve) => {
			controller.signal.addEventListener("abort", () => resolve(unavailable()), { once: true });
		});
		const operation = this.readPrepared(input, controller.signal).catch(() => unavailable());
		const result = Promise.race([operation, aborted]);
		this.readOperations.set(key, { controller, result });
		void operation.finally(() => {
			clearTimeout(budget);
			// A timeout does not cancel a filesystem syscall. Keep its slot until it actually settles.
			this.readOperations.delete(key);
		});
		return this.copyResult(await result);
	}

	close(): void {
		this.closed = true;
		for (const { controller } of this.readOperations.values()) controller.abort();
		this.profileEntries.clear();
	}

	private copyResult(result: CodexAccountQuota): CodexAccountQuota {
		return this.closed ? unavailable() : { ...result, windows: result.windows.map((window) => ({ ...window })) };
	}

	private async readPrepared(input: CodexAccountQuotaInput, signal: AbortSignal): Promise<CodexAccountQuota> {
		const launch = await prepareCodexQuotaLaunch(input, signal);
		if (!launch || signal.aborted) return unavailable();
		const revision = await readCodexQuotaProfileRevision(launch.profile);
		if (signal.aborted) return unavailable();
		const current = this.profileEntries.get(launch.profile);
		const matches = current?.signature === launch.signature && sameRevision(current.revision, revision);
		if (current?.busy) return matches ? (current.pending ?? unavailable()) : unavailable();
		if (current) {
			this.profileEntries.delete(launch.profile);
			if (matches) {
				this.profileEntries.set(launch.profile, current);
				if (this.now() < current.nextCheckAt) return visibleSnapshot(current.snapshot, this.now());
			}
		}
		if (this.activeHelpers >= MAX_ACTIVE_HELPERS) return unavailable();
		if (this.profileEntries.size >= MAX_PROFILE_ENTRIES) {
			const oldest = [...this.profileEntries].find(([, entry]) => !entry.busy);
			if (!oldest) return unavailable();
			this.profileEntries.delete(oldest[0]);
		}
		const entry: ProfileEntry = {
			signature: launch.signature,
			revision,
			nextCheckAt: this.now() + RETRY_DELAY_MS,
			busy: true,
		};
		this.profileEntries.set(launch.profile, entry);
		this.activeHelpers++;
		entry.pending = this.refresh(launch, entry, matches ? current.snapshot : undefined, signal);
		return entry.pending;
	}

	private async refresh(
		launch: PreparedCodexQuotaLaunch,
		entry: ProfileEntry,
		prior: Snapshot | undefined,
		signal: AbortSignal,
	): Promise<CodexAccountQuota> {
		let transport: ReturnType<typeof spawnCodexAppServerTransport> | undefined;
		const stop = () => transport?.requestStop();
		try {
			signal.throwIfAborted();
			transport = this.spawnTransport(launch.transport);
			signal.addEventListener("abort", stop, { once: true });
			const client = new CodexAppServerClient(transport, {
				clientVersion: packageJson.version,
				requestTimeoutMs: REQUEST_TIMEOUT_MS,
			});
			const initialized = await client.initialize();
			if (!isAbsolute(initialized.codexHome) || (await realpath(initialized.codexHome)) !== launch.profile)
				return unavailable();
			signal.throwIfAborted();
			const { config } = await client.readConfig(launch.transport.cwd, false);
			if (!usesBuiltInCodexChatgptAuth(config)) return unavailable();
			signal.throwIfAborted();
			const account = await this.readAccountFingerprint(client);
			if (!account) return unavailable();
			signal.throwIfAborted();
			let windows: CodexAccountQuota["windows"] | undefined;
			try {
				windows = projectCodexQuotaWindows(await client.readAccountRateLimits());
			} catch {
				// The prior reading is eligible only after this attempt independently verifies the same account.
			}
			signal.throwIfAborted();
			if ((await this.readAccountFingerprint(client)) !== account) return unavailable();
			if (!sameRevision(await readCodexQuotaProfileRevision(launch.profile), entry.revision) || signal.aborted)
				return unavailable();
			const now = this.now();
			const fileBacked = entry.revision.auth !== null && config.cli_auth_credentials_store === "file";
			const snapshot: Snapshot | undefined = windows
				? { state: "available", account, observedAt: now, windows }
				: fileBacked && prior?.account === account
					? { ...prior, state: "stale" }
					: undefined;
			const result = visibleSnapshot(snapshot, now);
			// Keyring and auto storage are mutable without file evidence, even when auth.json also exists.
			// Never retain their quota/identity for reuse. Only confirmed file storage is cacheable.
			if (fileBacked && result.state !== "unavailable") {
				entry.snapshot = snapshot;
				if (result.state === "available") {
					const earliestReset = Math.min(Infinity, ...result.windows.map((window) => window.resetsAt ?? Infinity));
					entry.nextCheckAt = Math.max(now + RETRY_DELAY_MS, Math.min(now + FRESH_MS, earliestReset));
				}
			}
			return result;
		} catch {
			// Never propagate App Server exceptions or account/config data to diagnostics or the renderer.
			return unavailable();
		} finally {
			signal.removeEventListener("abort", stop);
			// The request can resolve promptly. The slot isn't reusable until this exact process is reaped.
			// Defer clearing the published promise so even a synchronous spawn failure is covered.
			queueMicrotask(() => {
				entry.pending = undefined;
			});
			const reaped = transport?.stopAndReap(250) ?? Promise.resolve();
			void reaped
				.then(() => {
					this.activeHelpers--;
					entry.busy = false;
				})
				.catch(() => {
					// A failed cleanup cannot prove that the helper capacity is free.
				});
		}
	}

	private async readAccountFingerprint(client: CodexAppServerClient): Promise<string | null> {
		const identity = readChatgptAccountIdentity(await client.readAccount());
		return identity === null ? null : createHmac("sha256", this.accountHashKey).update(identity).digest("hex");
	}
}
