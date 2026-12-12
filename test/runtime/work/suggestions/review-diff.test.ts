import { describe, expect, it, vi } from "vitest";
import { createWorkReviewContextProvider } from "../../../../src/work/suggestions/index.js";
import type { WorkHttpClient } from "../../../../src/work/types.js";
import { createItem, createProfile, HEAD, PATCH } from "./fixtures.js";

const signal = new AbortController().signal;
const ok = (body: unknown) => ({ kind: "ok" as const, status: 200, headers: {}, body });

function fixture() {
	const request = vi.fn<WorkHttpClient["request"]>();
	const credentials = { read: vi.fn().mockResolvedValue({ status: "found", secret: "example-secret" }) };
	const provider = createWorkReviewContextProvider({
		http: { request },
		credentialsFor: () => credentials,
		stateHome: "unused",
		resolveProjectPath: async () => null,
	});
	return { request, credentials, provider };
}

describe("Work review diffs", () => {
	it("requests plain Bitbucket diffs from the configured context path", async () => {
		const { provider, request, credentials } = fixture();
		request
			.mockResolvedValueOnce(ok({ fromRef: { latestCommit: HEAD } }))
			.mockResolvedValueOnce(ok(PATCH))
			.mockResolvedValueOnce(ok({ fromRef: { latestCommit: HEAD } }));
		const profile = createProfile("bitbucket_server");
		const item = createItem("bitbucket_server");
		expect(await provider.diffFor(profile, item, signal)).toEqual({ ok: true, diff: PATCH });
		expect(credentials.read).toHaveBeenCalledWith(
			"git_host:host-1",
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(request).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				method: "GET",
				url: "https://example.com/code/rest/api/latest/projects/ACME/repos/widgets/pull-requests/7.diff",
				headers: { Accept: "text/plain", Authorization: "Bearer example-secret", "Cache-Control": "no-cache" },
			}),
		);
	});

	it("negotiates a GitHub diff and rejects it when the head changes", async () => {
		const { provider, request } = fixture();
		request
			.mockResolvedValueOnce(ok({ head: { sha: HEAD } }))
			.mockResolvedValueOnce(ok(PATCH))
			.mockResolvedValueOnce(ok({ head: { sha: "b".repeat(40) } }));
		expect(await provider.diffFor(createProfile(), createItem(), signal)).toMatchObject({
			ok: false,
			error: expect.stringContaining("head changed"),
		});
		expect(request).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				method: "GET",
				url: "https://example.com/code/api/v3/repos/ACME/widgets/pulls/7",
				headers: {
					Accept: "application/vnd.github.v3.diff",
					Authorization: "Bearer example-secret",
					"Cache-Control": "no-cache",
				},
			}),
		);
	});

	it("rejects malformed, excessive, and already stale diffs", async () => {
		const { provider, request } = fixture();
		request.mockResolvedValueOnce(ok({ head: { sha: HEAD } })).mockResolvedValueOnce(ok(PATCH + "é".repeat(100_000)));
		expect(await provider.diffFor(createProfile(), createItem(), signal)).toMatchObject({
			ok: false,
			error: expect.stringContaining("too large"),
		});
		request
			.mockReset()
			.mockResolvedValueOnce(ok({ head: { sha: HEAD } }))
			.mockResolvedValueOnce(ok("<html>not a diff</html>"));
		expect(await provider.diffFor(createProfile(), createItem(), signal)).toMatchObject({
			ok: false,
			error: expect.stringContaining("unified diff"),
		});
		request.mockReset().mockResolvedValue(ok({ head: { sha: "b".repeat(40) } }));
		expect(await provider.diffFor(createProfile(), createItem(), signal)).toMatchObject({
			ok: false,
			error: expect.stringContaining("head changed"),
		});
		expect(request).toHaveBeenCalledTimes(1);
	});

	it("does not send credentials to an item URL or invalid endpoint", async () => {
		const { provider, request, credentials } = fixture();
		const profile = createProfile("github", "https://example.com@host.invalid");
		expect(await provider.diffFor(profile, createItem(), signal)).toMatchObject({ ok: false });
		expect(credentials.read).not.toHaveBeenCalled();
		expect(request).not.toHaveBeenCalled();
	});
});
