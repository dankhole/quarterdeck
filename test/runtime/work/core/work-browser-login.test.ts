import { afterEach, expect, it, vi } from "vitest";
import { workProfileSettingsSchema } from "../../../../src/core/api/work.js";
import type { WorkHttpClient } from "../../../../src/work/types.js";
import { WorkDeviceLogins } from "../../../../src/work/work-device-login.js";
import { type WorkOAuthCallback, workOAuthCallback } from "../../../../src/work/work-oauth-loopback.js";
import { createReadOnlyWorkHttpClient } from "../../../../src/work/work-read-http.js";

const now = 1_800_000_000_000;
const profile = workProfileSettingsSchema.parse({
	id: "acme",
	name: "ACME",
	createdAt: now,
	updatedAt: now,
	connections: { outlook: { tenantId: "example.com", clientId: "example-client" } },
});
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const close of cleanups.splice(0)) close();
});

it("accepts only a matching loopback callback and ignores provider descriptions", () => {
	const request = { host: "127.0.0.1:38117", method: "GET", url: "/?state=expected-state&code=fixture-code" };
	expect(workOAuthCallback(request, 38117, "expected-state")).toEqual({ kind: "code", code: "fixture-code" });
	expect(workOAuthCallback({ ...request, host: "example.com:38117" }, 38117, "expected-state")).toBeNull();
	expect(workOAuthCallback({ ...request, method: "POST" }, 38117, "expected-state")).toBeNull();
	expect(
		workOAuthCallback({ ...request, url: "/?state=wrong&code=fixture-code" }, 38117, "expected-state"),
	).toBeNull();
	expect(
		workOAuthCallback({ ...request, url: `${request.url}&state=expected-state` }, 38117, "expected-state"),
	).toBeNull();
	expect(
		workOAuthCallback(
			{ ...request, url: "/?state=expected-state&error=access_denied&error_description=fixture-private" },
			38117,
			"expected-state",
		),
	).toEqual({ kind: "denied" });
});

it("keeps callback credentials private and makes cancellation wait for an already claimed native write", async () => {
	const request = vi
		.fn<WorkHttpClient["request"]>()
		.mockResolvedValueOnce({
			kind: "ok",
			status: 200,
			headers: {},
			body: { access_token: "fixture-private-access", refresh_token: "fixture-private-refresh" },
		})
		.mockResolvedValueOnce({
			kind: "ok",
			status: 200,
			headers: {},
			body: { id: "example-user-id", userPrincipalName: "alice@example.com" },
		});
	let accept: ((callback: WorkOAuthCallback) => void) | undefined;
	const close = vi.fn();
	const listener = vi.fn(async (_state: string, callback: (value: WorkOAuthCallback) => void) => {
		accept = callback;
		return { redirectUri: "http://127.0.0.1:38117", close };
	});
	const manager = new WorkDeviceLogins(
		createReadOnlyWorkHttpClient({ request }),
		() => now,
		new AbortController().signal,
		listener,
	);
	cleanups.push(() => manager.close());
	const start = await manager.startBrowser(profile, now);
	const url = new URL(start.authorizeUrl);
	expect(url.origin).toBe("https://login.microsoftonline.com");
	expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:38117");
	expect(url.searchParams.get("code_challenge_method")).toBe("S256");
	expect(url.searchParams.get("code_verifier")).toBeNull();
	expect(start.expiresAt).toBe(now + 600_000);
	await expect(manager.poll(profile, start.loginId, async () => {})).resolves.toMatchObject({ status: "pending" });
	accept?.({ kind: "code", code: "fixture-private-code" });
	let commit: (() => void) | undefined;
	const complete = vi.fn(
		() =>
			new Promise<void>((resolve) => {
				commit = resolve;
			}),
	);
	const poll = manager.poll(profile, start.loginId, complete);
	await vi.waitFor(() =>
		expect(complete).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ accountId: "example-user-id", refreshToken: "fixture-private-refresh" }),
			expect.any(Function),
		),
	);
	expect(request.mock.calls[0][0].form).toMatchObject({
		code: "fixture-private-code",
		code_verifier: expect.any(String),
	});
	const cancel = vi.fn();
	const cancelling = manager.cancel(profile.id, start.loginId).then(cancel);
	await Promise.resolve();
	expect(cancel).not.toHaveBeenCalled();
	commit?.();
	await cancelling;
	await expect(poll).resolves.toEqual({ status: "succeeded", account: "alice@example.com", message: null });
	expect(cancel).toHaveBeenCalledExactlyOnceWith({ status: "completed", account: "alice@example.com" });
	expect(close).toHaveBeenCalledTimes(1);
});

it("cancels before the browser exchange when it wins, closing the listener without exchanging credentials", async () => {
	const request = vi.fn<WorkHttpClient["request"]>();
	const close = vi.fn();
	let accept: ((callback: WorkOAuthCallback) => void) | undefined;
	const manager = new WorkDeviceLogins(
		{ request },
		() => now,
		new AbortController().signal,
		async (_state, callback) => {
			accept = callback;
			return { redirectUri: "http://127.0.0.1:38117", close };
		},
	);
	cleanups.push(() => manager.close());
	const start = await manager.startBrowser(profile, now);
	await expect(manager.cancel(profile.id, start.loginId)).resolves.toEqual({ status: "cancelled", account: null });
	accept?.({ kind: "code", code: "late-fixture" });
	await expect(manager.poll(profile, start.loginId, async () => {})).resolves.toMatchObject({ status: "expired" });
	expect(request).not.toHaveBeenCalled();
	expect(close).toHaveBeenCalledTimes(1);
});

it("accepts the additional Microsoft device verification hostname and identifies network failures distinctly", async () => {
	const request = vi
		.fn<WorkHttpClient["request"]>()
		.mockResolvedValueOnce({
			kind: "ok",
			status: 200,
			headers: {},
			body: {
				device_code: "fixture-private",
				user_code: "PUBLIC1",
				expires_in: 180,
				verification_uri: "https://login.microsoft.com/devicelogin",
			},
		})
		.mockResolvedValueOnce({ kind: "unreachable", message: "Fixture network error" });
	const manager = new WorkDeviceLogins({ request }, Date.now, new AbortController().signal);
	cleanups.push(() => manager.close());
	await expect(manager.start(profile, now)).resolves.toMatchObject({
		verificationUri: "https://login.microsoft.com/devicelogin",
	});
	await expect(manager.start(profile, now)).rejects.toMatchObject({
		message: "Couldn't reach Microsoft. Check your network connection.",
	});
});
