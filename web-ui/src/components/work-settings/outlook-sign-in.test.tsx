import { type WorkProfileResponse, workProfileSettingsSchema } from "@runtime-contract";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { OutlookSignIn } from "./outlook-sign-in";

const queries = vi.hoisted(() => ({
	startOutlookBrowserLogin: vi.fn(),
	startOutlookLogin: vi.fn(),
	pollOutlookLogin: vi.fn(),
	cancelOutlookLogin: vi.fn(),
	clearCredential: vi.fn(),
	profile: vi.fn(),
}));
vi.mock("@/hooks/work-settings/work-settings-queries", () => ({ workSettingsQueries: queries }));

const profile = workProfileSettingsSchema.parse({
	id: "acme",
	name: "ACME",
	createdAt: 1,
	updatedAt: 2,
	connections: { outlook: { tenantId: "example.com", clientId: "acme-outlook" } },
});
const signedOut: WorkProfileResponse = {
	profile,
	health: [],
	credentials: [{ slot: "outlook", status: "missing", message: null }],
};
const signedIn: WorkProfileResponse = {
	...signedOut,
	profile: {
		...profile,
		updatedAt: 3,
		connections: {
			...profile.connections,
			outlook: { tenantId: "example.com", clientId: "acme-outlook", account: "alice@example.com" },
		},
	},
	credentials: [{ slot: "outlook", status: "saved", message: null }],
};
const challenge = () => ({
	loginId: "login",
	userCode: "ABCD-EFGH",
	verificationUri: "https://auth.example.com/device",
	expiresAt: Date.now() + 30_000,
	intervalSeconds: 5,
	message: "Enter your code",
});

const authorizeUrl = "https://login.microsoftonline.com/example.com/oauth2/v2.0/authorize?client_id=acme-outlook";
const browserChallenge = () => ({
	loginId: "browser-login",
	authorizeUrl,
	expiresAt: Date.now() + 30_000,
	message: "Open Microsoft sign-in",
});

function Fixture({ waitingForSave = false }: { waitingForSave?: boolean }) {
	const [saved, setSaved] = useState(signedOut);
	return (
		<TooltipProvider>
			<OutlookSignIn
				saved={saved}
				waitingForSave={waitingForSave}
				run={async (operation) => {
					await operation();
				}}
				onUpdated={setSaved}
			/>
		</TooltipProvider>
	);
}

let root: Root;
let container: HTMLDivElement;

function button(label: string) {
	return [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === label);
}
async function click(label: string) {
	const control = button(label);
	expect(control, label).toBeDefined();
	await act(async () => control?.click());
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	vi.resetAllMocks();
	queries.startOutlookLogin.mockImplementation(async () => challenge());
	vi.spyOn(window, "open").mockReturnValue(null);
	queries.startOutlookBrowserLogin.mockImplementation(async () => browserChallenge());
	queries.cancelOutlookLogin.mockResolvedValue({ status: "cancelled", account: null });
	queries.profile.mockResolvedValue(signedIn);
	queries.clearCredential.mockResolvedValue(signedOut);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("Outlook sign-in", () => {
	it("opens the Microsoft authorization URL from the primary button and polls in the same dialog", async () => {
		queries.pollOutlookLogin.mockResolvedValue({ status: "succeeded", account: "alice@example.com", message: null });
		await act(async () => root.render(<Fixture />));
		await click("Sign in with Microsoft");
		expect(queries.startOutlookBrowserLogin).toHaveBeenCalledExactlyOnceWith("acme", 2);
		expect(queries.startOutlookLogin).not.toHaveBeenCalled();
		expect(window.open).toHaveBeenCalledExactlyOnceWith(authorizeUrl, "_blank", "noopener,noreferrer");
		expect(document.querySelector('[role="dialog"] a')?.getAttribute("href")).toBe(authorizeUrl);
		await act(async () => vi.advanceTimersByTimeAsync(1500));
		expect(queries.pollOutlookLogin).toHaveBeenCalledExactlyOnceWith("acme", "browser-login");
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Signed in as alice@example.com");
	});

	it("refreshes the visible account when completion wins a cancellation race", async () => {
		queries.cancelOutlookLogin.mockResolvedValue({ status: "completed", account: "alice@example.com" });
		await act(async () => root.render(<Fixture />));
		await click("Sign in with Microsoft");
		await click("Cancel sign-in");
		expect(queries.cancelOutlookLogin).toHaveBeenCalledExactlyOnceWith("acme", "browser-login");
		expect(queries.profile).toHaveBeenCalledExactlyOnceWith("acme");
		expect(container.textContent).toContain("Signed in as alice@example.com");
		expect(button("Sign out")).toBeDefined();
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(queries.pollOutlookLogin).not.toHaveBeenCalled();
	});

	it("rejects a browser authorization link outside Microsoft’s login origin", async () => {
		queries.startOutlookBrowserLogin.mockResolvedValue({
			...browserChallenge(),
			authorizeUrl: "https://auth.example.com/authorize",
		});
		await act(async () => root.render(<Fixture />));
		await click("Sign in with Microsoft");
		expect(window.open).not.toHaveBeenCalled();
		expect(document.querySelector('[role="dialog"] a')).toBeNull();
		expect(queries.cancelOutlookLogin).toHaveBeenCalledExactlyOnceWith("acme", "browser-login");
	});

	it("shows a specific network error without provider text", async () => {
		queries.startOutlookLogin.mockRejectedValue(new Error("Outlook could not be reached."));
		await act(async () => root.render(<Fixture />));
		await click("Use a code instead");
		expect(document.querySelector('[role="alert"]')?.textContent).toBe(
			"Couldn't reach Microsoft. Check your network connection.",
		);
	});

	it("stops polling at expiry and on unmount", async () => {
		queries.startOutlookBrowserLogin.mockResolvedValueOnce({ ...browserChallenge(), expiresAt: Date.now() + 1_000 });
		await act(async () => root.render(<Fixture />));
		await click("Sign in with Microsoft");
		await act(async () => vi.advanceTimersByTimeAsync(1_000));
		expect(document.querySelector('[role="alert"]')?.textContent).toContain("This sign-in expired.");
		expect(queries.pollOutlookLogin).not.toHaveBeenCalled();
		await click("Close");
		await click("Use a code instead");
		await act(async () => root.render(null));
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(queries.pollOutlookLogin).not.toHaveBeenCalled();
		expect(queries.cancelOutlookLogin.mock.calls).toEqual([
			["acme", "browser-login"],
			["acme", "login"],
		]);
	});

	it("shows the code, polls at the provided interval, shows the account, and clears the slot on sign-out", async () => {
		queries.pollOutlookLogin
			.mockResolvedValueOnce({ status: "pending", account: null, message: null })
			.mockResolvedValueOnce({ status: "succeeded", account: "alice@example.com", message: null });
		await act(async () => root.render(<Fixture />));
		expect(document.querySelector('input[type="password"]')).toBeNull();
		await click("Use a code instead");
		expect(queries.startOutlookLogin).toHaveBeenCalledExactlyOnceWith("acme", 2);
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.textContent).toContain("ABCD-EFGH");
		expect(dialog?.querySelector("a")?.getAttribute("href")).toBe("https://auth.example.com/device");
		await act(async () => vi.advanceTimersByTimeAsync(4_999));
		expect(queries.pollOutlookLogin).not.toHaveBeenCalled();
		await act(async () => vi.advanceTimersByTimeAsync(1));
		expect(queries.pollOutlookLogin).toHaveBeenCalledExactlyOnceWith("acme", "login");
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		expect(dialog?.textContent).toContain("Signed in as alice@example.com");
		await click("Done");
		expect(container.textContent).toContain("Signed in as alice@example.com");
		await click("Sign out");
		expect(queries.clearCredential).toHaveBeenCalledExactlyOnceWith("acme", "outlook");
		expect(container.textContent).toContain("Not signed in");
		expect(queries.cancelOutlookLogin).not.toHaveBeenCalled();
	});

	it("cancels the runtime login and stops polling when the dialog is dismissed", async () => {
		queries.pollOutlookLogin.mockResolvedValue({ status: "pending", account: null, message: null });
		await act(async () => root.render(<Fixture />));
		await click("Use a code instead");
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		await click("Cancel sign-in");
		await act(async () => vi.advanceTimersByTimeAsync(30_000));
		expect(queries.pollOutlookLogin).toHaveBeenCalledTimes(1);
		expect(queries.cancelOutlookLogin).toHaveBeenCalledExactlyOnceWith("acme", "login");
		expect(document.querySelector('[role="dialog"]')).toBeNull();
	});

	it("cancels a device code returned after dismissal", async () => {
		let resolveStart: (value: ReturnType<typeof challenge>) => void = () => {};
		queries.startOutlookLogin.mockReturnValue(
			new Promise((resolve) => {
				resolveStart = resolve;
			}),
		);
		await act(async () => root.render(<Fixture />));
		await click("Use a code instead");
		await click("Cancel sign-in");
		await act(async () => resolveStart(challenge()));
		expect(queries.cancelOutlookLogin).toHaveBeenCalledExactlyOnceWith("acme", "login");
		expect(queries.pollOutlookLogin).not.toHaveBeenCalled();
	});

	it("requires saved settings and rejects unsafe verification links", async () => {
		await act(async () => root.render(<Fixture waitingForSave />));
		expect(button("Sign in with Microsoft")?.disabled).toBe(true);
		expect(queries.startOutlookLogin).not.toHaveBeenCalled();
		queries.startOutlookLogin.mockResolvedValue({
			...challenge(),
			verificationUri: "http://auth.example.com/device",
		});
		await act(async () => root.render(<Fixture />));
		await click("Use a code instead");
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.textContent).toContain("did not return a secure verification link");
		expect(dialog?.querySelector("a")).toBeNull();
		expect(queries.cancelOutlookLogin).toHaveBeenCalledExactlyOnceWith("acme", "login");
	});
});
