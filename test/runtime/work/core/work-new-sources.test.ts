import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	type WorkProfileSettings,
	type WorkSourceKind,
	workListItemsResponseSchema,
} from "../../../../src/core/api/work.js";
import { createWorkActionExecutors } from "../../../../src/work/actions/index.js";
import { hashWorkActionPayload } from "../../../../src/work/actions/payload-hash.js";
import { buildWorkSuggestionPrompt, parseWorkSuggestion } from "../../../../src/work/suggestions/prompts/index.js";
import type {
	WorkActionExecutor,
	WorkHttpClient,
	WorkSourceConnector,
	WorkSuggestionRunRequest,
} from "../../../../src/work/types.js";
import { WorkCredentials } from "../../../../src/work/work-adapters.js";
import { WorkService, type WorkServiceDependencies } from "../../../../src/work/work-service.js";
import { WorkStore } from "../../../../src/work/work-store.js";
import { createSyntheticSourceConnector } from "../../../../src/work/work-synthetic-source.js";

const MS = 60_000;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.useRealTimers();
});

async function fixture(
	overrides: Partial<Pick<WorkServiceDependencies, "http" | "executors" | "connectors" | "runner" | "hasCommit">> = {},
) {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const stateHome = await mkdtemp(join(tmpdir(), "qd-work-new-sources-"));
	cleanups.push(() => rm(stateHome, { recursive: true, force: true }));
	const clock = { now: Date.now() };
	const secrets = new Map<string, string>();
	const credentials = new WorkCredentials({
		read: async (account) => {
			const secret = secrets.get(account);
			return secret ? { status: "found", secret } : { status: "missing" };
		},
		write: async (account, secret) => {
			secrets.set(account, secret);
			return { status: "ok" };
		},
		delete: async (account) => {
			secrets.delete(account);
			return { status: "ok" };
		},
	});
	const store = new WorkStore(stateHome);
	const publishNotification = vi.fn<NonNullable<WorkServiceDependencies["publishNotification"]>>();
	const service = new WorkService({
		store,
		stateHome,
		now: () => clock.now,
		credentials,
		publishNotification,
		connectors: (["jenkins", "pagerduty", "datadog", "outlook"] as const).map(createSyntheticSourceConnector),
		runner: { isAvailable: () => false, run: async () => ({ ok: false, error: "Synthetic fixture", costUsd: null }) },
		review: {
			diffFor: async () => ({ ok: false, error: "No diff" }),
			ensureReviewWorktree: async () => ({ ok: false, error: "No checkout" }),
			cleanup: async () => {},
		},
		executors: [],
		http: {
			request: async () => {
				throw new Error("No fixture matched this HTTP request");
			},
		},
		resolveProjectPath: async (id) => (id === "example-project" ? stateHome : null),
		listProjectTasks: async () => null,
		...overrides,
	});
	cleanups.push(() => service.close());
	let { profile } = await service.createProfile({ name: "ACME", template: null });
	const id = profile.id;
	profile.connections = {
		...profile.connections,
		jenkins: [
			{ id: "ci", username: "alice", baseUrl: "https://ci.example.com", commitAuthors: ["alice@example.com"] },
		],
		pagerduty: {
			email: "alice@example.com",
			apiBaseUrl: "https://api.example.com",
			webUrl: "https://alerts.example.com",
		},
		datadog: { site: "datadoghq.com" },
		outlook: { tenantId: "example.com", clientId: "example-client", account: "not-a-verified-label@example.com" },
	};
	profile.watch.jenkins.jobs.push({
		id: "readiness",
		hostId: "ci",
		jobPath: "ACME/readiness",
		scope: "all",
		branches: ["main"],
		repository: null,
		projectId: "example-project",
	});
	profile.ai.features.triage.mode = "off";
	profile.notifications = {
		desktop: true,
		kinds: ["build_failed", "monitor_alert", "incident_assigned", "meeting_soon"],
	};
	const save = async (update: (draft: WorkProfileSettings) => void) => {
		const { profile: draft } = await service.getProfile(id);
		update(draft);
		return service.saveProfile({ profile: draft, expectedUpdatedAt: draft.updatedAt });
	};
	({ profile } = await service.saveProfile({ profile, expectedUpdatedAt: profile.updatedAt }));
	return { service, profile, id, clock, save, store, secrets, credentials, stateHome, publishNotification };
}

it("projects each synthetic source, groups counts, makes safe task drafts, and applies sender and service noise rules", async () => {
	const { service, id } = await fixture();
	service.setEnabled(true);
	await service.refresh({ profileId: id });
	const rows = await service.listItems({ profileId: id, tab: "builds" });
	expect(workListItemsResponseSchema.parse(rows).counts).toMatchObject({
		builds: 1,
		alerts: 3,
		calendar: 1,
		messages: 1,
		needs_you: 4,
	});
	const [build] = rows.items;
	const draft = await service.buildTaskDraft({ itemId: build.id, templateId: null });
	// The synthetic build commit isn't in the project repository, so the editor requires an explicit base.
	expect(draft).toMatchObject({
		projectId: "example-project",
		baseRef: null,
		fetchRequired: true,
		openEditor: true,
	});
	expect(draft.baseRefNote).toContain("isn’t in this project’s local repository");
	expect(draft.prompt).toContain("Failure: Readiness test");
	expect(draft.prompt).toContain("Assertion failed");
	for (const [tab, details] of [
		["alerts", ["Urgency: high", "Priority: 1", "Status: upcoming"]],
		["messages", ["From: bob@example.com"]],
		["calendar", ["Organizer: bob@example.com"]],
	] as const) {
		const drafts = await Promise.all(
			(await service.listItems({ profileId: id, tab })).items.map(({ id: itemId }) =>
				service.buildTaskDraft({ itemId, templateId: null }),
			),
		);
		expect(drafts).toHaveLength(details.length);
		for (const line of details)
			expect(drafts.some((item) => item.projectId === null && item.prompt.includes(line))).toBe(true);
	}
	await service.addNoiseRule({ profileId: id, rule: { kind: "sender", value: "@EXAMPLE.com", note: null } });
	await service.addNoiseRule({ profileId: id, rule: { kind: "service", value: "pagerduty:acme", note: null } });
	const hidden = await service.listItems({ profileId: id, tab: "hidden" });
	expect(hidden.items.map(({ kind }) => kind).sort()).toEqual(["incident_assigned", "mail"]);
	expect(hidden.counts).toMatchObject({ alerts: 2, messages: 0, calendar: 1, needs_you: 2 });
});

it("groups a Jenkins PR build under its pull request and publishes fresh build and alert notifications", async () => {
	const sources = ["pull_request", "jenkins", "pagerduty", "datadog"] as const;
	const connectors = sources.map((source): WorkSourceConnector => {
		const connector = createSyntheticSourceConnector(source);
		return {
			...connector,
			async sync(context) {
				const sync = await connector.sync(context);
				if (!sync.ok) return sync;
				return {
					...sync,
					result: {
						...sync.result,
						observations: sync.result.observations.map((item) => ({
							...item,
							groupKeys: source === "jenkins" ? item.groupKeys.map((key) => key.toLowerCase()) : item.groupKeys,
							freshForAutomation: true,
						})),
					},
				};
			},
		};
	});
	const { service, id, save, publishNotification } = await fixture({ connectors });
	await save(({ connections, watch }) => {
		connections.gitHosts.push({
			id: "repo-host",
			provider: "github",
			baseUrl: "https://git.example.com",
			username: "alice",
		});
		watch.pullRequests.repositories.push({
			hostId: "repo-host",
			namespace: "ACME",
			repo: "example",
			projectId: null,
			autoReview: false,
		});
		watch.jenkins.jobs[0].repository = { hostId: "repo-host", namespace: "ACME", repo: "example" };
	});
	service.setEnabled(true);
	await service.refresh({ profileId: id });
	const [build] = (await service.listItems({ profileId: id, tab: "builds" })).items;
	const [pr] = (await service.listItems({ profileId: id, tab: "pull_requests" })).items;
	expect(build.parentItemId).toBe(pr.id);
	expect(build.groupKeys[0]).toContain("/example#12");
	expect(await service.buildTaskDraft({ itemId: build.id, templateId: null })).toMatchObject({
		fetchRequired: true,
		pullRequestLink: { number: 12, namespace: "ACME", repo: "example" },
	});
	expect((await service.getItem(pr.id)).children.map(({ id }) => id)).toContain(build.id);
	expect(publishNotification.mock.calls.map(([event]) => event.kind).sort()).toEqual([
		"build_failed",
		"incident_assigned",
		"monitor_alert",
	]);
});

it("moves a meeting into preparation and then Done without a new Outlook sync; notifies only once", async () => {
	const outlook = createSyntheticSourceConnector("outlook");
	const sync = vi.fn(outlook.sync);
	const { service, id, clock, save, publishNotification } = await fixture({ connectors: [{ ...outlook, sync }] });
	await save((profile) => {
		profile.schedule.outlookMinutes = 12 * 60;
	});
	service.setEnabled(true);
	await service.refresh({ profileId: id, source: "outlook" });
	const list = () => service.listItems({ profileId: id, tab: "calendar" });
	expect((await list()).items).toMatchObject([{ state: "watching" }]);
	const initial = clock.now;
	clock.now = initial + 30 * MS;
	await vi.waitFor(async () => expect((await list()).items[0]?.state).toBe("needs_you"));
	expect(sync).toHaveBeenCalledTimes(1);
	const meetingId = (await list()).items[0].id;
	await vi.waitFor(() =>
		expect(publishNotification).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ kind: "meeting_soon", target: { profileId: id, itemId: meetingId } }),
		),
	);
	clock.now = initial + 90 * MS;
	await vi.advanceTimersByTimeAsync(15_000);
	await vi.waitFor(async () =>
		expect((await service.getItem(meetingId)).item).toMatchObject({ state: "done", sourceClosed: true }),
	);
	expect(sync).toHaveBeenCalledTimes(1);
	expect(publishNotification).toHaveBeenCalledTimes(1);
});

it("marks a positively cancelled rule-owned meeting Done even before its scheduled start", async () => {
	const outlook = createSyntheticSourceConnector("outlook");
	let cancelled = false;
	const { service, id } = await fixture({
		connectors: [
			{
				...outlook,
				async sync(context) {
					if (!cancelled) return outlook.sync(context);
					return {
						ok: true,
						result: {
							complete: true,
							cursor: null,
							warning: null,
							observations: [],
							closedKeys: ["outlook:meeting:example"],
						},
					};
				},
			},
		],
	});
	service.setEnabled(true);
	const refresh = () => service.refresh({ profileId: id, source: "outlook" });
	await refresh();
	const [meeting] = (await service.listItems({ profileId: id, tab: "calendar" })).items;
	cancelled = true;
	await refresh();
	expect((await service.getItem(meeting.id)).item).toMatchObject({
		state: "done",
		sourceClosed: true,
		changeNote: "This meeting was cancelled.",
	});
});

it("clears only origin-bound credentials, exports no personal identities, and retries auth after username/email changes", async () => {
	const sources = ["jenkins", "pagerduty", "datadog", "outlook"] as const;
	const connectors = sources.map(
		(source): WorkSourceConnector => ({
			source,
			isConfigured: () => true,
			sync: vi.fn(async () => ({
				ok: false as const,
				failure: { kind: "auth_required" as const, message: "Sign in again" },
			})),
			testConnection: async ({ credentials }) => {
				const reads = await Promise.all([
					credentials.read("datadog_api"),
					credentials.read("datadog_app"),
					credentials.read("jira"),
				]);
				return {
					ok: reads.map(({ status }) => status).join() === "found,found,missing",
					message: "Fixture",
					identity: null,
				};
			},
		}),
	);
	const { service, id, save, profile, secrets, store, credentials } = await fixture({ connectors });
	const expectedProfileUpdatedAt = profile.updatedAt;
	const slots = ["jenkins:ci", "pagerduty", "datadog_api", "datadog_app"];
	for (const slot of slots)
		await service.setCredential({ profileId: id, expectedProfileUpdatedAt, slot, secret: "synthetic-token" });
	await expect(service.testConnection({ profileId: id, slot: "datadog_api" })).resolves.toMatchObject({ ok: true });
	await credentials.set(id, "outlook", "synthetic-outlook");
	await store.update(id, (data) => {
		data.cursors.credentialSlots.push("outlook");
	});
	const { template } = await service.exportProfileTemplate(id);
	expect(template.settings.connections).toMatchObject({
		jenkins: [{ username: "" }],
		pagerduty: { email: "" },
		outlook: { account: "" },
	});
	expect(template.settings.watch.jenkins.jobs[0].projectId).toBeNull();
	service.setEnabled(true);
	await service.refresh({ profileId: id });
	await service.refresh({ profileId: id });
	for (const connector of connectors) expect(connector.sync).toHaveBeenCalledTimes(1);
	await save(({ connections }) => {
		connections.jenkins[0].username = "bob";
		if (connections.pagerduty) connections.pagerduty.email = "bob@example.com";
	});
	await service.refresh({ profileId: id });
	expect(connectors.map(({ sync }) => vi.mocked(sync).mock.calls.length)).toEqual([2, 2, 1, 1]);
	expect(secrets.size).toBe(5);
	const changed = await save(({ connections }) => {
		connections.jenkins[0].baseUrl = "https://ci2.example.com";
		if (connections.pagerduty) connections.pagerduty.apiBaseUrl = "https://api2.example.com";
		if (connections.datadog) connections.datadog.site = "datadoghq.eu";
		if (connections.outlook) connections.outlook.clientId = "example-client-two";
	});
	expect(secrets.size).toBe(0);
	expect(changed.credentials.every(({ status }) => status === "missing")).toBe(true);
	await service.refresh({ profileId: id });
	expect(connectors.map(({ sync }) => vi.mocked(sync).mock.calls.length)).toEqual([3, 3, 2, 2]);
});

const okHttp = (body: unknown) => ({ kind: "ok", status: 200, headers: {}, body }) as const;
const issueCode = () =>
	okHttp({
		device_code: "private-device-code",
		user_code: "PUBLIC1",
		verification_uri: "https://microsoft.com/devicelogin",
		expires_in: 180,
		interval: 5,
	});

it("strips personal identities from imported templates even when the input supplies them", async () => {
	const { profile, service, id } = await fixture();
	const { template } = await service.exportProfileTemplate(id);
	template.settings.connections.jenkins[0].commitAuthors = ["alice@example.com"];
	const outlook = template.settings.connections.outlook;
	if (!outlook) throw new Error("Expected template Outlook connection");
	outlook.account = "alice@example.com";
	outlook.verifiedAccountId = "unverified-import";
	template.settings.watch.outlook.mailRules = [
		{
			id: "example",
			name: "Progress",
			fromContains: ["private@example.com", "@example.com"],
			subjectContains: ["Progress"],
			state: "watching",
		},
	];
	template.settings.rules.push({ id: "sender", kind: "sender", value: "bob@example.com", note: null, createdAt: 0 });
	const imported = (await service.createProfile({ name: "Imported", template })).profile;
	expect(imported.connections.outlook).toMatchObject({
		tenantId: profile.connections.outlook?.tenantId,
		clientId: profile.connections.outlook?.clientId,
		account: "",
	});
	expect(imported.connections.outlook).not.toHaveProperty("verifiedAccountId");
	expect(imported.connections.jenkins[0].commitAuthors).toEqual([]);
	expect(imported.watch.outlook.mailRules[0].fromContains).toEqual(["@example.com"]);
	expect(imported.rules.some(({ kind }) => kind === "sender")).toBe(false);
});

it("keeps device codes and refresh tokens server-side, throttles polls, rotates only the saved Outlook token, and signs out", async () => {
	const request = vi
		.fn<WorkHttpClient["request"]>()
		.mockResolvedValueOnce(issueCode())
		.mockResolvedValueOnce({ kind: "http_error", status: 400, headers: {}, body: { error: "slow_down" } })
		.mockResolvedValueOnce(okHttp({ access_token: "private-access", refresh_token: "private-refresh" }))
		.mockResolvedValueOnce(okHttp({ userPrincipalName: "alice@example.com", id: "alice" }));
	const { service, id, profile, clock, secrets, credentials, stateHome, save } = await fixture({ http: { request } });
	expect(profile.connections.outlook?.account).toBe("");
	await expect(
		service.setCredential({
			profileId: id,
			slot: "outlook",
			expectedProfileUpdatedAt: profile.updatedAt,
			secret: "unsolicited",
		}),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	const start = await service.startDeviceLogin({
		profileId: id,
		connection: "outlook",
		expectedProfileUpdatedAt: profile.updatedAt,
	});
	expect(start).toMatchObject({ userCode: "PUBLIC1", intervalSeconds: 5 });
	expect(start).not.toHaveProperty("deviceCode");
	const poll = () => service.pollDeviceLogin({ profileId: id, loginId: start.loginId });
	await expect(poll()).resolves.toMatchObject({ status: "pending" });
	expect(request).toHaveBeenCalledTimes(1);
	clock.now += 5000;
	await expect(poll()).resolves.toMatchObject({ status: "pending" });
	expect(request.mock.calls[1][0].form).toMatchObject({ device_code: "private-device-code" });
	clock.now += 5_000;
	await expect(poll()).resolves.toMatchObject({ status: "pending" });
	expect(request).toHaveBeenCalledTimes(2);
	clock.now += 5_000;
	await expect(poll()).resolves.toEqual({ status: "succeeded", account: "alice@example.com", message: null });
	const signedIn = await service.getProfile(id);
	expect(signedIn.profile.connections.outlook).toMatchObject({
		account: "alice@example.com",
		verifiedAccountId: "alice",
	});
	await expect(service.cancelDeviceLogin({ profileId: id, loginId: start.loginId })).resolves.toEqual({
		status: "completed",
		account: "alice@example.com",
	});
	expect((await service.exportProfileTemplate(id)).template.settings.connections.outlook?.account).toBe("");
	expect(JSON.stringify(signedIn)).not.toMatch(/private-refresh|private-device-code|private-access/);
	for (const file of (await readdir(join(stateHome, "work"), { recursive: true, withFileTypes: true })).filter(
		(entry) => entry.isFile(),
	))
		expect(await readFile(join(file.parentPath, file.name), "utf8")).not.toMatch(
			/private-refresh|private-device-code|private-access/,
		);
	expect(secrets.get(`${id}:outlook`)).toBe("private-refresh");
	const one = credentials.forProfile(id, async () => true);
	const stale = credentials.forProfile(id, async () => true);
	await Promise.all([one.read("outlook"), stale.read("outlook")]);
	await expect(one.rotate?.("outlook", "rotated-token")).resolves.toEqual({ ok: true });
	await expect(stale.rotate?.("outlook", "stale-token")).resolves.toEqual({ ok: false });
	expect(secrets.get(`${id}:outlook`)).toBe("rotated-token");
	const same = await save(({ connections }) => {
		if (connections.outlook) connections.outlook.account = "bob@example.com";
	});
	expect(same.profile.connections.outlook?.account).toBe("alice@example.com");
	const cleared = await service.clearCredential({ profileId: id, slot: "outlook" });
	expect(cleared.profile.connections.outlook).toMatchObject({ account: "", verifiedAccountId: "alice" });
	expect(secrets.has(`${id}:outlook`)).toBe(false);
});

it("keeps Outlook history across sign-out and label changes, then retires it on a different verified account ID", async () => {
	let account = "alice@example.com";
	let accountId = "alice-stable";
	const request = vi.fn<WorkHttpClient["request"]>(async ({ url }) => {
		if (url.endsWith("/devicecode")) return issueCode();
		if (url.endsWith("/token")) return okHttp({ access_token: "private-access", refresh_token: "private-refresh" });
		return okHttp({ id: accountId, userPrincipalName: account });
	});
	const { service, id, clock } = await fixture({ http: { request } });
	const signIn = async () => {
		const { profile } = await service.getProfile(id);
		const { loginId } = await service.startDeviceLogin({
			profileId: id,
			connection: "outlook",
			expectedProfileUpdatedAt: profile.updatedAt,
		});
		clock.now += 5000;
		await expect(service.pollDeviceLogin({ profileId: id, loginId })).resolves.toMatchObject({
			status: "succeeded",
			account,
		});
	};
	await signIn();
	service.setEnabled(true);
	await service.refresh({ profileId: id, source: "outlook" });
	const [mail] = (await service.listItems({ profileId: id, tab: "messages" })).items;
	await service.clearCredential({ profileId: id, slot: "outlook" });
	account = "alice-renamed@example.com";
	await signIn();
	expect((await service.getItem(mail.id)).item).toMatchObject({ sourceClosed: false, sourceKey: mail.sourceKey });
	accountId = "other-id";
	await signIn();
	expect((await service.getItem(mail.id)).item).toMatchObject({ sourceClosed: true, sourceKey: `retired:${mail.id}` });
});

it("discards cancelled, expired, or profile-conflicted sign-ins before a token can be stored", async () => {
	const request = vi.fn<WorkHttpClient["request"]>().mockImplementation(async ({ url }) => {
		if (url.endsWith("/devicecode")) return issueCode();
		throw new Error("The sign-in was cancelled before token exchange");
	});
	const { service, id, clock, secrets, profile, save } = await fixture({ http: { request } });
	const start = (expected: number) =>
		service.startDeviceLogin({ profileId: id, connection: "outlook", expectedProfileUpdatedAt: expected });
	const first = await start(profile.updatedAt);
	await expect(service.cancelDeviceLogin({ profileId: id, loginId: first.loginId })).resolves.toEqual({
		status: "cancelled",
		account: null,
	});
	await expect(service.pollDeviceLogin({ profileId: id, loginId: first.loginId })).resolves.toMatchObject({
		status: "expired",
	});
	const second = await start(profile.updatedAt);
	clock.now += 4 * MS;
	await expect(service.pollDeviceLogin({ profileId: id, loginId: second.loginId })).resolves.toMatchObject({
		status: "expired",
	});
	clock.now = Date.now();
	const third = await start(profile.updatedAt);
	await save(({ connections }) => {
		if (connections.outlook) connections.outlook.tenantId = "example.net";
	});
	await expect(start(profile.updatedAt)).rejects.toMatchObject({ code: "CONFLICT" });
	await expect(service.pollDeviceLogin({ profileId: id, loginId: third.loginId })).resolves.toMatchObject({
		status: "expired",
	});
	expect(secrets.size).toBe(0);
	expect(request).toHaveBeenCalledTimes(3);
});

it("fences a sign-in result that arrives while the Outlook tenant is being changed", async () => {
	let exchange: ((result: Awaited<ReturnType<WorkHttpClient["request"]>>) => void) | undefined;
	const request = vi
		.fn<WorkHttpClient["request"]>()
		.mockResolvedValueOnce(issueCode())
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					exchange = resolve;
				}),
		);
	const { service, id, profile, clock, save, secrets } = await fixture({ http: { request } });
	const signIn = await service.startDeviceLogin({
		profileId: id,
		connection: "outlook",
		expectedProfileUpdatedAt: profile.updatedAt,
	});
	clock.now += 5000;
	const poll = service.pollDeviceLogin({ profileId: id, loginId: signIn.loginId });
	await vi.waitFor(() => expect(exchange).toBeDefined());
	await save(({ connections }) => {
		if (connections.outlook) connections.outlook.tenantId = "example.net";
	});
	exchange?.(okHttp({ access_token: "discarded-access", refresh_token: "discarded-refresh" }));
	await expect(poll).resolves.toMatchObject({ status: "expired" });
	expect(secrets.size).toBe(0);
	expect((await service.getProfile(id)).profile.connections.outlook).toMatchObject({
		tenantId: "example.net",
		account: "",
	});
});

it("builds a meeting brief from bounded related items and rejects fabricated references", async () => {
	const run = vi.fn<WorkServiceDependencies["runner"]["run"]>(async (request: WorkSuggestionRunRequest) => {
		expect(buildWorkSuggestionPrompt(request)).toContain("<untrusted-related-items>");
		expect(buildWorkSuggestionPrompt(request)).toContain("Bring your latest readiness test results.");
		const relatedItemIds = request.context.relatedItems?.map(({ id }) => id) ?? [];
		expect(relatedItemIds.length).toBeGreaterThan(0);
		const output = {
			feature: "meeting_prep" as const,
			brief: "Bring the failing readiness build results.",
			questions: ["What changed?"],
			relatedItemIds,
		};
		expect(parseWorkSuggestion(request, JSON.stringify({ ...output, relatedItemIds: ["invented"] }))).toBeNull();
		return { ok: true, output, costUsd: null };
	});
	const { service, id } = await fixture({ runner: { isAvailable: () => true, run } });
	service.setEnabled(true);
	await service.refresh({ profileId: id });
	const [{ id: meetingId }] = (await service.listItems({ profileId: id, tab: "calendar" })).items;
	const [{ id: mailId }] = (await service.listItems({ profileId: id, tab: "messages" })).items;
	await expect(
		service.requestSuggestion({ profileId: id, itemId: mailId, feature: "meeting_prep" }),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	await service.requestSuggestion({ profileId: id, itemId: meetingId, feature: "meeting_prep" });
	await vi.waitFor(async () =>
		expect((await service.getItem(meetingId)).suggestions[0]).toMatchObject({
			status: "succeeded",
			output: { feature: "meeting_prep", relatedItemIds: expect.arrayContaining([mailId]) },
		}),
	);
});

it("registers the approved executors and binds requests to the exact incident or build", async () => {
	const executors = createWorkActionExecutors();
	const kinds = executors.flatMap((executor) => executor.kinds);
	expect(kinds).toEqual(
		expect.arrayContaining(["jenkins_rebuild", "pagerduty_acknowledge", "pagerduty_resolve", "pagerduty_note"]),
	);
	const execute = vi.fn<WorkActionExecutor["execute"]>(async () => ({
		status: "succeeded",
		message: null,
		resultUrl: null,
	}));
	const { service, id } = await fixture({ executors: executors.map((executor) => ({ ...executor, execute })) });
	service.setEnabled(true);
	await service.refresh({ profileId: id });
	const [{ id: buildId }] = (await service.listItems({ profileId: id, tab: "builds" })).items;
	const incident = (await service.listItems({ profileId: id, tab: "alerts" })).items.find(
		({ kind }) => kind === "incident_assigned",
	);
	if (!incident) throw new Error("Synthetic incident missing");
	const build = { kind: "jenkins_rebuild" as const, hostId: "ci", jobPath: "ACME/readiness", buildNumber: 12 };
	const acknowledge = { kind: "pagerduty_acknowledge" as const, incidentId: "ACME-12" };
	await expect(
		service.actions.propose({ itemId: buildId, payload: { ...build, buildNumber: 13 }, suggestionId: null }),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	await expect(
		service.actions.propose({
			itemId: incident.id,
			payload: { ...acknowledge, incidentId: "ACME-13" },
			suggestionId: null,
		}),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	const action = await service.actions.propose({ itemId: incident.id, payload: acknowledge, suggestionId: null });
	expect(action.preview).toContain("incident #12 (Example service)");
	const updated = await service.actions.update({
		actionId: action.id,
		payload: acknowledge,
		expectedPayloadHash: action.payloadHash,
	});
	expect(updated.preview).toBe(action.preview);
	expect(execute).not.toHaveBeenCalled();
	const { actionReviewVersion } = await service.getItem(incident.id);
	if (!actionReviewVersion) throw new Error("Expected a reviewable incident");
	await service.actions.approve({
		actionId: updated.id,
		payloadHash: updated.payloadHash,
		reviewedPreview: updated.preview,
		reviewedTargetId: incident.id,
		reviewedSourceVersion: actionReviewVersion,
	});
	await vi.waitFor(() =>
		expect(execute).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ payload: acknowledge }),
			expect.objectContaining({ item: expect.objectContaining({ id: incident.id }) }),
		),
	);
});

it("keeps healthy Jenkins controllers running while a different controller is initially rejected and then recovered", async () => {
	const synthetic = createSyntheticSourceConnector("jenkins");
	let rejectCi = true;
	let rateLimitOther = false;
	const sync = vi.fn<WorkSourceConnector["sync"]>(async (context) => {
		const result = await synthetic.sync(context);
		if (!result.ok) return result;
		const failures: NonNullable<typeof result.result.controllerFailures> = {};
		if (rejectCi && !context.skipControllerIds?.includes("ci"))
			failures.ci = { kind: "auth_required", message: "Sign in again" };
		if (rateLimitOther && !context.skipControllerIds?.includes("other"))
			failures.other = { kind: "rate_limited", message: "Later", retryAfterMs: MS };
		return { ...result, result: { ...result.result, controllerFailures: failures } };
	});
	const { service, id, save, clock } = await fixture({ connectors: [{ ...synthetic, sync }] });
	await save((profile) => {
		profile.connections.jenkins.push({
			id: "other",
			username: "bob",
			baseUrl: "https://ci2.example.com",
			commitAuthors: [],
		});
		profile.watch.jenkins.jobs.push({ ...profile.watch.jenkins.jobs[0], id: "second", hostId: "other" });
	});
	service.setEnabled(true);
	const refresh = () => service.refresh({ profileId: id, source: "jenkins" });
	const status = async () => (await service.getProfile(id)).health.find(({ source }) => source === "jenkins");
	await refresh();
	expect(await status()).toMatchObject({
		status: "incomplete",
		message: expect.stringContaining("1 Jenkins controller"),
	});
	rateLimitOther = true;
	await refresh();
	expect(sync.mock.calls[1][0].skipControllerIds).toEqual(["ci"]);
	expect(await status()).toMatchObject({ status: "rate_limited" });
	await refresh();
	expect(sync).toHaveBeenCalledTimes(2);
	clock.now += MS;
	rateLimitOther = false;
	await refresh();
	expect(sync.mock.calls[2][0].skipControllerIds).toEqual(["ci"]);
	rejectCi = false;
	await save(({ connections }) => {
		connections.jenkins[0].username = "bob";
	});
	await refresh();
	expect(sync.mock.calls[3][0].skipControllerIds).toEqual([]);
	expect(await status()).toMatchObject({ status: "ok" });
});

it("removes only a positively out-of-scope build from a partial Jenkins check", async () => {
	const jenkins = createSyntheticSourceConnector("jenkins");
	let demote = false;
	const { service, id } = await fixture({
		connectors: [
			{
				...jenkins,
				async sync(context) {
					if (!demote) return jenkins.sync(context);
					return {
						ok: true,
						result: {
							observations: [],
							closedKeys: [],
							outOfScopeKeys: [...context.openSourceKeys],
							complete: false,
							cursor: "fixture",
							warning: "Other jobs were incomplete",
						},
					};
				},
			},
		],
	});
	service.setEnabled(true);
	const refresh = () => service.refresh({ profileId: id, source: "jenkins" });
	await refresh();
	const [build] = (await service.listItems({ profileId: id, tab: "builds" })).items;
	demote = true;
	await refresh();
	expect((await service.listItems({ profileId: id, tab: "builds" })).counts.builds).toBe(0);
	expect((await service.getItem(build.id)).item).toMatchObject({ state: "watching", sourceClosed: false });
});

it("commits bookmark and completed reads from a soft timeout without recording a complete sync", async () => {
	const soft = new AbortController();
	const original = AbortSignal.timeout.bind(AbortSignal);
	const timeout = vi
		.spyOn(AbortSignal, "timeout")
		.mockImplementation((ms) => (ms === 270_000 ? soft.signal : original(ms)));
	try {
		const outlook = createSyntheticSourceConnector("outlook");
		const connector: WorkSourceConnector = {
			...outlook,
			async sync(context) {
				expect(context.checkpointAt).toBe(context.now() + 270_000);
				const reply = await outlook.sync(context);
				if (!reply.ok) return reply;
				soft.abort();
				return {
					ok: false,
					failure: { kind: "error", message: "Checkpointed" },
					partialResult: { ...reply.result, cursor: { next: "fixture-page-2" }, complete: false },
				};
			},
		};
		const { service, id, store } = await fixture({ connectors: [connector] });
		service.setEnabled(true);
		await service.refresh({ profileId: id, source: "outlook" });
		const result = await service.listItems({ profileId: id, tab: "messages" });
		expect(result.items).toHaveLength(1);
		expect(result.health.find(({ source }) => source === "outlook")).toMatchObject({
			status: "unreachable",
			lastSuccessAt: null,
		});
		expect((await store.readCursors(id)).cursors.sources.outlook?.cursor).toEqual({ next: "fixture-page-2" });
	} finally {
		timeout.mockRestore();
	}
});

it("does not re-open a meeting marked Done in prep when Outlook returns the same invite", async () => {
	const outlook = createSyntheticSourceConnector("outlook");
	const { service, id, clock, save } = await fixture({ connectors: [outlook] });
	await save(({ schedule }) => {
		schedule.outlookMinutes = 12 * 60;
	});
	service.setEnabled(true);
	const refresh = () => service.refresh({ profileId: id, source: "outlook" });
	await refresh();
	clock.now += 30 * MS;
	await vi.waitFor(async () =>
		expect((await service.listItems({ profileId: id, tab: "calendar" })).items[0]?.state).toBe("needs_you"),
	);
	const [meeting] = (await service.listItems({ profileId: id, tab: "calendar" })).items;
	await service.updateItemState({ itemId: meeting.id, state: "done", expectedUpdatedAt: meeting.updatedAt });
	await refresh();
	expect((await service.getItem(meeting.id)).item).toMatchObject({
		state: "done",
		attentionVersion: meeting.attentionVersion,
	});
});

it("does not promote stale calendar data, lets the all-day sample follow settings, and updates on-call shifts offline", async () => {
	const outlook = createSyntheticSourceConnector("outlook");
	let canReadCalendar = true;
	const read = vi.fn<WorkSourceConnector["sync"]>(async (context) =>
		canReadCalendar ? outlook.sync(context) : { ok: false, failure: { kind: "unreachable", message: "Offline" } },
	);
	const { service, id, clock, save, publishNotification } = await fixture({
		connectors: [{ ...outlook, sync: read }, createSyntheticSourceConnector("pagerduty")],
	});
	await save(({ schedule, watch }) => {
		schedule.outlookMinutes = 2;
		schedule.pagerdutyMinutes = 60;
		watch.outlook.skipAllDay = false;
		watch.outlook.skipShowAsFree = false;
	});
	service.setEnabled(true);
	await service.refresh({ profileId: id });
	const calendar = () => service.listItems({ profileId: id, tab: "calendar" });
	expect((await calendar()).items.some(({ title }) => title === "Example all-day free hold")).toBe(true);
	await save(({ watch }) => {
		watch.outlook.skipAllDay = true;
	});
	expect((await calendar()).counts.calendar).toBe(1);
	canReadCalendar = false;
	clock.now += 30 * MS;
	await vi.waitFor(async () => {
		const shifts = (await service.listItems({ profileId: id, tab: "alerts" })).items.filter(
			({ kind }) => kind === "oncall_shift",
		);
		expect(shifts[0]?.facet).toMatchObject({ status: "on_call" });
	});
	expect((await calendar()).items[0]?.state).toBe("watching");
	const count = publishNotification.mock.calls.length;
	clock.now += 15 * MS;
	await vi.advanceTimersByTimeAsync(15_000);
	await vi.waitFor(async () => {
		const shifts = (await service.listItems({ profileId: id, tab: "alerts" })).items.filter(
			({ kind }) => kind === "oncall_shift",
		);
		expect(shifts[0]).toMatchObject({ sourceClosed: true, facet: { status: "ended" } });
	});
	expect(publishNotification.mock.calls).toHaveLength(count);
});

it("removes newly unwatched feeds from rows and counts, retaining their linked history and demoting snooze resume", async () => {
	const { service, id, clock, save, store } = await fixture();
	service.setEnabled(true);
	await service.refresh({ profileId: id });
	const [build] = (await service.listItems({ profileId: id, tab: "builds" })).items;
	await service.updateItemState({
		itemId: build.id,
		state: "snoozed",
		snoozedUntil: clock.now + MS,
		expectedUpdatedAt: build.updatedAt,
	});
	await store.update(id, (data) => {
		const record = data.items.records.find(({ item }) => item.id === build.id);
		record?.item.taskLinks.push({
			projectId: "example-project",
			taskId: "example-task",
			taskCreatedAt: 1,
			linkedAt: 2,
		});
	});
	await save(({ watch }) => {
		watch.jenkins.jobs = [];
		watch.outlook.mail = false;
		watch.outlook.calendar = false;
		watch.pagerduty.assignedToMe = false;
		watch.pagerduty.onCallShifts = false;
		watch.datadog.states = ["Warn"];
	});
	const list = await service.listItems({ profileId: id, tab: "builds", includeSnoozed: true });
	expect(list.items).toEqual([]);
	expect(list.counts).toMatchObject({ needs_you: 0, builds: 0, alerts: 0, messages: 0, calendar: 0 });
	expect((await service.getItem(build.id)).item).toMatchObject({
		sourceClosed: false,
		taskLinks: [{ taskId: "example-task" }],
	});
	expect((await store.read(id)).items.records.find(({ item }) => item.id === build.id)?.resumeState).toBe("watching");
});

it("prepares a read-only rebuild payload before hashing, re-prepares edits, and stores a blocked result", async () => {
	const prepare = vi.fn<NonNullable<WorkActionExecutor["prepare"]>>();
	prepare.mockImplementationOnce(async (payload, { http }) => {
		if (payload.kind !== "jenkins_rebuild") throw new Error("Unexpected payload");
		const rejected = await http.request({ method: "POST", url: "https://ci.example.com/build" });
		expect(rejected).toMatchObject({ notSent: true });
		return { ok: true, payload: { ...payload, parameters: { COLOR: "blue" }, commit: "a".repeat(40) } };
	});
	prepare.mockResolvedValueOnce({ ok: false, blocked: "This build is no longer replayable." });
	const execute = vi.fn<WorkActionExecutor["execute"]>();
	const { service, id } = await fixture({
		executors: [
			{ kinds: ["jenkins_rebuild"], describe: ({ kind }) => kind, practiceVariant: () => null, prepare, execute },
		],
	});
	service.setEnabled(true);
	await service.refresh({ profileId: id });
	const [build] = (await service.listItems({ profileId: id, tab: "builds" })).items;
	const payload = { kind: "jenkins_rebuild" as const, hostId: "ci", jobPath: "ACME/readiness", buildNumber: 12 };
	const proposal = await service.actions.propose({ itemId: build.id, payload, suggestionId: null });
	expect(proposal.payload).toMatchObject({ parameters: { COLOR: "blue" }, commit: "a".repeat(40) });
	expect(proposal.payloadHash).toBe(hashWorkActionPayload(proposal.payload));
	const edit = await service.actions.update({
		actionId: proposal.id,
		payload: { ...payload, parameters: { COLOR: "tampered" }, commit: "b".repeat(40) },
		expectedPayloadHash: proposal.payloadHash,
	});
	expect(edit).toMatchObject({ status: "blocked", message: "This build is no longer replayable." });
	expect(edit.payloadHash).not.toBe(proposal.payloadHash);
	expect(edit.payload).toEqual(payload);
	expect(execute).not.toHaveBeenCalled();
});

it.each<WorkSourceKind>(["jenkins", "pagerduty", "datadog", "outlook"])(
	"records fresh %s health using its own cadence",
	async (source) => {
		const connector = createSyntheticSourceConnector(source);
		const { service, id, clock } = await fixture({ connectors: [connector] });
		service.setEnabled(true);
		await service.refresh({ profileId: id, source });
		const intervals = { jenkins: 5, pagerduty: 2, datadog: 5, outlook: 10 };
		if (!(source in intervals)) throw new Error("Expected a new source");
		const minutes = intervals[source as keyof typeof intervals];
		expect((await service.getProfile(id)).health.find((entry) => entry.source === source)).toMatchObject({
			status: "ok",
			lastSuccessAt: clock.now,
			nextCheckAt: clock.now + minutes * 3 * MS,
		});
	},
);

test("a Jenkins draft starts from the build commit only when it exists locally", async () => {
	const checked: string[] = [];
	const { service, id } = await fixture({
		hasCommit: async (_path, commit) => {
			checked.push(commit);
			return true;
		},
	});
	service.setEnabled(true);
	await service.refresh({ profileId: id });
	const [build] = (await service.listItems({ profileId: id, tab: "builds" })).items;
	const draft = await service.buildTaskDraft({ itemId: build.id, templateId: null });
	expect(checked).toEqual(["a".repeat(40)]);
	expect(draft).toMatchObject({ baseRef: "a".repeat(40), pinnedCommit: "a".repeat(40), fetchRequired: false });
	expect(draft.baseRefNote).toBeUndefined();
});
