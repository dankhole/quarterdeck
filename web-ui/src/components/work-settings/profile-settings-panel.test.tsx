import { workProfileSettingsSchema, workStateResponseSchema } from "@runtime-contract";
import type { RuntimeAppRouter } from "@runtime-trpc";
import { TRPCClientError } from "@trpc/client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ProfileSettingsPanel } from "./profile-settings-panel";

const api = vi.hoisted(() => ({
	getProfile: { query: vi.fn() },
	saveProfile: { mutate: vi.fn() },
}));
vi.mock("@/runtime/trpc-client", () => ({ getRuntimeTrpcClient: () => ({ work: api }) }));

it("preserves a deleted profile's draft but never restores the cached controls after discard", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		const profile = workProfileSettingsSchema.parse({
			id: "selected",
			name: "Selected profile",
			paused: true,
			createdAt: 1,
			updatedAt: 2,
		});
		const active = { id: "active", name: "Other profile", paused: false, needsYouCount: 0 };
		const state = workStateResponseSchema.parse({
			enabled: true,
			activeProfileId: active.id,
			profiles: [active, { id: profile.id, name: profile.name, paused: true, needsYouCount: 0 }],
		});
		api.getProfile.query.mockResolvedValue({ profile, credentials: [], health: [] });
		api.saveProfile.mutate.mockRejectedValue(
			TRPCClientError.from<RuntimeAppRouter>({
				error: { code: -32004, message: "Not found", data: { code: "NOT_FOUND", httpStatus: 404 } },
			}),
		);
		const render = async (profiles = state.profiles) =>
			act(async () => {
				root.render(
					<ProfileSettingsPanel
						state={{ ...state, profiles }}
						setState={vi.fn()}
						initialProfileId={profile.id}
						projects={[]}
						agentContext={{ agents: [], projectId: null }}
						disabled={false}
						onDirtyChange={vi.fn()}
					/>,
				);
			});
		const button = (label: string) =>
			[...container.querySelectorAll("button")].find((element) => element.textContent?.trim() === label);

		await render();
		expect(button("Resume profile")).toBeDefined();
		const name = container.querySelector<HTMLInputElement>('input[maxlength="80"]')!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(name, "Unsaved name");
			name.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await render([active]);
		await act(async () => button("Save profile")?.click());
		expect(api.saveProfile.mutate).toHaveBeenCalledExactlyOnceWith({
			profile: expect.objectContaining({ id: profile.id, name: "Unsaved name" }),
			expectedUpdatedAt: 2,
		});
		expect(name.value).toBe("Unsaved name");
		expect(button("Save profile")?.disabled).toBe(true);
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("Your edits weren’t saved.");
		await act(async () => button("Discard profile edits")?.click());
		expect(container.querySelector('[role="alert"]')?.textContent).toBe("This Work profile no longer exists.");
		expect(container.querySelector('input[maxlength="80"]')).toBeNull();
		for (const label of ["Resume profile", "Export template", "Delete profile…"])
			expect(button(label)).toBeUndefined();
		expect(container.querySelector("select")?.disabled).toBe(false);
		expect(api.getProfile.query).toHaveBeenCalledExactlyOnceWith({ profileId: profile.id });
	} finally {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});
