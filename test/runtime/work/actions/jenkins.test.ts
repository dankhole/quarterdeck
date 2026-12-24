import { describe, expect, it, vi } from "vitest";
import { type WorkAction, workItemSchema, workProfileSettingsSchema } from "../../../../src/core/api/work.js";
import { createJenkinsActionExecutor } from "../../../../src/work/actions/jenkins.js";
import { hashWorkActionPayload } from "../../../../src/work/actions/payload-hash.js";
import type { WorkActionContext, WorkHttpResult } from "../../../../src/work/types.js";

const base = "https://ci.example.com/jenkins";
const path = "/jenkins/job/acme/job/sample/job/feature%252FACME-17";
const executor = createJenkinsActionExecutor();
const payload = {
	kind: "jenkins_rebuild",
	hostId: "ci",
	jobPath: "acme/sample/feature%2FACME-17",
	buildNumber: 7,
} as const;
const ok = (body: unknown, status = 200, headers: Record<string, string> = {}): WorkHttpResult => ({
	kind: "ok",
	status,
	headers,
	body,
});
const error = (status: number, headers: Record<string, string> = {}): WorkHttpResult => ({
	kind: "http_error",
	status,
	headers,
	body: null,
});
const original = { number: 7, building: false, result: "FAILURE", actions: [] };
const job = {
	lastBuild: { number: 7, building: false, result: "FAILURE" },
	buildable: true,
	inQueue: false,
	property: [],
};

function setup(
	opts: {
		identity?: string;
		original?: unknown;
		crumb?: WorkHttpResult;
		job?: unknown;
		post?: WorkHttpResult;
		practice?: boolean;
	} = {},
) {
	const profile = workProfileSettingsSchema.parse({
		id: "profile",
		name: "Example",
		createdAt: 1,
		updatedAt: 1,
		practiceMode: opts.practice,
		connections: { jenkins: [{ id: "ci", baseUrl: base, username: "alice" }] },
		watch: { jenkins: { jobs: [{ id: "job", hostId: "ci", jobPath: "acme/sample" }] } },
	});
	const item = workItemSchema.parse({
		id: "item",
		profileId: "profile",
		source: "jenkins",
		sourceKey: "jenkins:ci:acme/sample:feature/ACME-17",
		kind: "build_failed",
		title: "Example failed",
		reason: "A build on a watched job failed.",
		url: null,
		state: "watching",
		stateSource: "rule",
		snoozedUntil: null,
		hiddenByRuleId: null,
		groupKeys: [],
		parentItemId: null,
		sourceVersion: "7",
		sourceUpdatedAt: 1,
		firstSeenAt: 1,
		updatedAt: 1,
		changeNote: null,
		sourceClosed: false,
		messages: [],
		body: null,
		taskLinks: [],
		unread: false,
		facet: {
			source: "jenkins",
			hostId: "ci",
			jobPath: payload.jobPath,
			jobName: "Sample",
			buildNumber: 7,
			result: "FAILURE",
			branch: "feature/ACME-17",
			commit: null,
			prNumber: null,
			culprits: [],
			causedByMe: false,
			startedAt: 1,
			durationMs: 1,
			failures: [],
			failingStreak: 1,
		},
	});
	const request = vi.fn<WorkActionContext["http"]["request"]>(async ({ method, url }) => {
		const endpoint = new URL(url);
		expect(endpoint.origin).toBe(new URL(base).origin);
		if (method === "POST") return opts.post ?? ok(null, 201, { Location: "/jenkins/queue/item/52/" });
		if (endpoint.pathname === "/jenkins/me/api/json") return ok({ id: opts.identity ?? "alice" });
		if (endpoint.pathname === `${path}/7/api/json`) return ok(opts.original ?? original);
		if (endpoint.pathname === "/jenkins/crumbIssuer/api/json") return opts.crumb ?? error(404);
		if (endpoint.pathname === `${path}/api/json`) return ok(opts.job ?? job);
		throw Error(`Unexpected endpoint ${url}`);
	});
	const read = vi.fn<WorkActionContext["credentials"]["read"]>(async () => ({
		status: "found",
		secret: "synthetic-token",
	}));
	const signal = new AbortController().signal;
	const context: WorkActionContext = { profile, item, signal, credentials: { read }, http: { request } };
	const approved = { ...payload, parameters: {}, commit: null };
	const preview = executor.describe(approved, profile, item);
	const action: WorkAction = {
		id: "action",
		profileId: profile.id,
		itemId: item.id,
		payload: approved,
		payloadHash: hashWorkActionPayload(approved),
		status: "executing",
		origin: "user",
		suggestionId: null,
		basedOnVersion: item.sourceVersion,
		preview,
		practice: profile.practiceMode,
		createdAt: 1,
		approvedAt: 2,
		completedAt: null,
		resultUrl: null,
		message: null,
	};
	return {
		action,
		context,
		read,
		request,
		execute: () => executor.execute(action, context),
		prepare: (draft = payload) => {
			if (!executor.prepare) throw Error("Expected Jenkins prepare");
			return executor.prepare(draft, context);
		},
		approvePrepared: (prepared: WorkAction["payload"]) => {
			action.payload = prepared;
			action.payloadHash = hashWorkActionPayload(prepared);
			action.preview = executor.describe(prepared, profile, item);
		},
	};
}

describe("Jenkins rebuild", () => {
	it("previews the branch and actor, then enqueues a new build with the original parameters and Jenkins crumb", async () => {
		const commit = "a".repeat(40);
		const test = setup({
			identity: "ALICE",
			original: {
				...original,
				actions: [
					{ _class: "jenkins.scm.api.SCMRevisionAction", revision: { hash: commit } },
					{
						parameters: [
							{ name: "PROFILE", value: "linux + arm", _class: "hudson.model.StringParameterValue" },
							{ name: "FAST", value: false },
						],
					},
				],
			},
			job: {
				...job,
				property: [
					{
						parameterDefinitions: [
							{ name: "PROFILE", type: "ChoiceParameterDefinition" },
							{ name: "FAST", type: "BooleanParameterDefinition" },
						],
					},
				],
			},
			crumb: ok({ crumbRequestField: "Jenkins-Crumb", crumb: "synthetic-crumb" }, 200, {
				"Set-Cookie": "JSESSIONID.acme=synthetic-session; Path=/jenkins; Secure, SESSION=unused; Secure",
			}),
		});
		const prepared = await test.prepare();
		expect(prepared).toMatchObject({
			ok: true,
			payload: { parameters: { FAST: "false", PROFILE: "linux + arm" }, commit },
		});
		expect(test.request.mock.calls.map(([{ method }]) => method)).toEqual(["GET", "GET", "GET"]);
		if (!prepared.ok) throw Error(prepared.blocked);
		const oldHash = test.action.payloadHash;
		test.approvePrepared(prepared.payload);
		expect(test.action.payloadHash).not.toBe(oldHash);
		expect(test.action.preview).toContain("acme/sample (branch feature/ACME-17) as you (alice)");
		expect(test.action.preview).toContain("build #7's original parameters");
		expect(test.action.preview).toContain(
			`Build #7 used commit ${commit}. This rebuild uses the branch's current head`,
		);
		expect(test.action.preview).toContain('FAST="false"\nPROFILE="linux + arm"');
		test.request.mockClear();
		test.read.mockClear();
		expect(await test.execute()).toMatchObject({ status: "succeeded", resultUrl: `${base}/queue/item/52/` });
		expect(test.read).toHaveBeenCalledExactlyOnceWith("jenkins:ci", { signal: test.context.signal });
		const calls = test.request.mock.calls.map(([entry]) => entry);
		expect(calls.map(({ url }) => new URL(url).pathname)).toEqual([
			"/jenkins/me/api/json",
			`${path}/7/api/json`,
			"/jenkins/crumbIssuer/api/json",
			`${path}/api/json`,
			`${path}/buildWithParameters`,
		]);
		expect(calls.slice(0, -1).map(({ method }) => method)).toEqual(["GET", "GET", "GET", "GET"]);
		expect(calls.at(-1)).toMatchObject({
			method: "POST",
			form: { PROFILE: "linux + arm", FAST: "false" },
			headers: {
				"Jenkins-Crumb": "synthetic-crumb",
				Cookie: "JSESSIONID.acme=synthetic-session",
				Authorization: `Basic ${Buffer.from("alice:synthetic-token").toString("base64")}`,
			},
		});
	});

	it("uses the plain build endpoint when the original job has no parameters and CSRF issuer is disabled", async () => {
		const test = setup({ post: error(303, { location: "queue/item/18/" }) });
		expect(await test.execute()).toMatchObject({ status: "succeeded", resultUrl: `${base}/queue/item/18/` });
		expect(test.request.mock.lastCall?.[0]).toMatchObject({
			method: "POST",
			url: `https://ci.example.com${path}/build`,
		});
		expect(test.request.mock.lastCall?.[0].form).toBeUndefined();
	});

	it.each([
		["another account", { identity: "bob" }],
		["a newer successful build", { job: { ...job, lastBuild: { number: 8, building: false, result: "SUCCESS" } } }],
		["a running build", { job: { ...job, lastBuild: { number: 8, building: true, result: null } } }],
		["a queued build", { job: { ...job, inQueue: true } }],
		[
			"parameter drift",
			{
				job: {
					...job,
					property: [{ parameterDefinitions: [{ name: "PROFILE", type: "StringParameterDefinition" }] }],
				},
			},
		],
		[
			"a job with a managed file parameter",
			{
				original: { ...original, actions: [{ parameters: [{ name: "INPUT", value: "path" }] }] },
				job: { ...job, property: [{ parameterDefinitions: [{ name: "INPUT", type: "FileParameterDefinition" }] }] },
			},
		],
		["practice mode", { practice: true }],
	] as const)("blocks %s without writing", async (_, options) => {
		const test = setup(options);
		expect(await test.execute()).toMatchObject({ status: "blocked" });
		expect(test.request.mock.calls.some(([{ method }]) => method === "POST")).toBe(false);
	});

	it("blocks when original parameter values change after the preview was approved", async () => {
		const build = { ...original, actions: [{ parameters: [{ name: "PROFILE", value: "linux" }] }] };
		const test = setup({
			original: build,
			job: {
				...job,
				property: [{ parameterDefinitions: [{ name: "PROFILE", type: "StringParameterDefinition" }] }],
			},
		});
		const prepared = await test.prepare();
		if (!prepared.ok) throw Error(prepared.blocked);
		test.approvePrepared(prepared.payload);
		build.actions = [{ parameters: [{ name: "PROFILE", value: "mac" }] }];
		expect(await test.execute()).toMatchObject({
			status: "blocked",
			message: expect.stringContaining("differ from the approved preview"),
		});
		expect(test.request.mock.calls.some(([{ method }]) => method === "POST")).toBe(false);
	});

	it.each([
		"PasswordParameterDefinition",
		"CredentialsParameterDefinition",
		"FileParameterDefinition",
		"PluginParameterDefinition",
		"StringParameterDefinition",
	])("does not capture undisplayable %s values", async (type) => {
		const test = setup({
			original: { ...original, actions: [{ parameters: [{ name: "CONFIG", value: "ghp_exampleonly0123456789" }] }] },
			job: { ...job, property: [{ parameterDefinitions: [{ name: "CONFIG", type }] }] },
		});
		const prepared = await test.prepare();
		expect(prepared).toEqual({
			ok: false,
			blocked: "This build has parameters Work can't show safely — rebuild it in Jenkins.",
		});
		expect(test.request.mock.calls.every(([{ method }]) => method === "GET")).toBe(true);
	});

	it("does not use an unsafe crumb header or accept path traversal", async () => {
		const test = setup({ crumb: ok({ crumbRequestField: "Authorization", crumb: "synthetic-crumb" }) });
		expect(await test.execute()).toMatchObject({ status: "failed" });
		expect(test.request.mock.calls.some(([{ method }]) => method === "POST")).toBe(false);
		test.request.mockClear();
		test.action.payload = { ...payload, jobPath: "acme/../sample" };
		expect(await test.execute()).toMatchObject({ status: "failed" });
		expect(test.request).not.toHaveBeenCalled();
	});

	it.each<[string, WorkHttpResult, string]>([
		["5xx", error(503), "unknown_outcome"],
		["timeout after send", { kind: "timeout" }, "unknown_outcome"],
		["timeout before send", { kind: "timeout", notSent: true }, "failed"],
		["invalid parameters", error(400), "failed"],
		["redirect to sign-in", error(302, { location: "https://ci.example.com/jenkins/login" }), "unknown_outcome"],
		[
			"foreign queue redirect",
			error(303, { location: "https://elsewhere.example.com/jenkins/queue/item/52/" }),
			"unknown_outcome",
		],
	])("classifies %s without replaying the write", async (_, post, status) => {
		const test = setup({ post });
		expect(await test.execute()).toMatchObject({ status });
		expect(test.request.mock.calls.filter(([{ method }]) => method === "POST")).toHaveLength(1);
	});
});
