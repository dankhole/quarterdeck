import { describe, expect, it, vi } from "vitest";
import { workProfileSettingsSchema } from "../../../../../src/core/api/work.js";
import type { JenkinsReader } from "../../../../../src/work/sources/jenkins/api.js";
import { consoleTail, redactJenkinsSecrets } from "../../../../../src/work/sources/jenkins/console.js";
import { jenkinsCommit } from "../../../../../src/work/sources/jenkins/revision.js";

const own = "b".repeat(40);
const library = "c".repeat(40);
const other = "d".repeat(40);
const profile = workProfileSettingsSchema.parse({
	id: "profile",
	name: "Example",
	createdAt: 1,
	updatedAt: 1,
	connections: {
		gitHosts: [
			{ id: "git", provider: "bitbucket_server", baseUrl: "https://code.example.com/context", username: "alice" },
		],
	},
});
const repository = { hostId: "git", namespace: "ACME", repo: "Example" };
const data = (url: string, SHA1: string) => ({
	_class: "hudson.plugins.git.util.BuildData",
	remoteUrls: [url],
	lastBuiltRevision: { SHA1 },
});
const ssh = "ssh://git@code.example.com:7999/acme/example.git";
const https = "https://code.example.com/context/scm/ACME/Example.git";
const shared = "https://code.example.com/context/scm/ACME/Library.git";

describe("Jenkins build commit", () => {
	it("prefers the multibranch revision over checkout actions, including a PR's recorded head", () => {
		expect(
			jenkinsCommit(
				[
					data(shared, library),
					data(https, other),
					{ _class: "jenkins.scm.api.SCMRevisionAction", revision: { hash: other, pullHash: own } },
				],
				repository,
				profile,
			),
		).toBe(own);
	});
	it("matches both SSH and HTTPS remote forms, and never copies a shared library SHA", () => {
		expect(jenkinsCommit([data(shared, library), data(ssh, own), data(https, own)], repository, profile)).toBe(own);
		expect(
			jenkinsCommit(
				[data(shared, library), data("https://unrelated.example.com/context/scm/ACME/Example.git", other)],
				repository,
				profile,
			),
		).toBeNull();
		expect(jenkinsCommit([data(https, own)], null, profile)).toBeNull();
	});
	it("leaves conflicting or mixed checkout revisions unknown", () => {
		expect(jenkinsCommit([data(ssh, own), data(https, other)], repository, profile)).toBeNull();
		expect(jenkinsCommit([{ ...data(https, own), remoteUrls: [https, shared] }], repository, profile)).toBeNull();
		expect(
			jenkinsCommit(
				[{ revision: { hash: own } }, { revision: { hash: other } }, data(https, own)],
				repository,
				profile,
			),
		).toBeNull();
	});
});

describe("Jenkins console", () => {
	it("redacts token families, assignments, PEM blocks and a leading clipped PEM block", () => {
		const secrets = [
			"AKIAEXAMPLE000000000",
			"ghp_exampleonly0123456789",
			"gho_exampleonly0123456789",
			"github_pat_exampleonly0123456789",
			"xoxb-example-only-123",
			"synthetic.bearer.value",
			"with spaces",
			"synthetic-token",
			"synthetic-secret",
			"synthetic key body",
			"clipped synthetic key body",
		];
		const log = [
			secrets[10],
			"-----END RSA PRIVATE KEY-----",
			...secrets.slice(0, 5),
			`Authorization: Bearer ${secrets[5]}`,
			`password="${secrets[6]}"`,
			`token=${secrets[7]}`,
			`"secret": "${secrets[8]}"`,
			"-----BEGIN PRIVATE KEY-----",
			secrets[9],
			"-----END PRIVATE KEY-----",
			"failure details",
		].join("\n");
		const redacted = redactJenkinsSecrets(log);
		for (const value of secrets) expect(redacted).not.toContain(value);
		expect(redacted).toContain("Authorization: Bearer [redacted]");
		expect(redacted).toContain("failure details");
	});

	it("uses Jenkins' offsets and follows a changing log at most once", async () => {
		const get = vi
			.fn<JenkinsReader["get"]>()
			.mockResolvedValueOnce({ status: 200, headers: { "x-text-size": "80000", "x-more-data": "true" }, body: null })
			.mockResolvedValueOnce({
				status: 200,
				headers: { "X-Text-Size": "82000", "X-More-Data": "true" },
				body: "earlier",
			})
			.mockResolvedValueOnce({
				status: 200,
				headers: { "x-text-size": "83000", "x-more-data": "true" },
				body: "partial line\nhello\ntoken=synthetic-secret\n",
			});
		expect(await consoleTail({ get, base: "https://ci.example.com" }, "/job/sample/7")).toBe(
			"hello\ntoken=[redacted]",
		);
		expect(get.mock.calls.map(([path]) => path)).toEqual([
			"/job/sample/7/logText/progressiveText?start=0",
			"/job/sample/7/logText/progressiveText?start=14464",
			"/job/sample/7/logText/progressiveText?start=16464",
		]);
	});
});
