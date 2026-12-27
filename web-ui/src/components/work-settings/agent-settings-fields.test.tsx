import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { installTestClassicStyle } from "@/test-utils/classic-style";
import { AgentSettingsFields } from "./agent-settings-fields";

it("names the Work agent from its visible label and switches all three pickers together", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const style = installTestClassicStyle(false);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		await act(async () =>
			root.render(
				<AgentSettingsFields
					context={{ agents: [], projectId: null }}
					value={{ agentId: "claude" }}
					onChange={vi.fn()}
				/>,
			),
		);
		const trigger = container.querySelector<HTMLButtonElement>(".kb-agent-picker button")!;
		const label = document.getElementById(trigger.getAttribute("aria-labelledby")!);
		expect(label?.textContent).toBe("Agent");
		expect(trigger.hasAttribute("aria-label")).toBe(false);
		expect(trigger.closest(".kb-floating-picker")?.querySelector(".kb-floating-label")).toBe(label);
		expect(container.querySelectorAll(".kb-floating-picker")).toHaveLength(3);
		act(() => style.set(true));
		expect(container.querySelector(".kb-floating-picker")).toBeNull();
		expect(document.getElementById(trigger.getAttribute("aria-labelledby")!)?.textContent).toBe("Agent");
		expect(container.querySelectorAll('button[aria-haspopup="menu"]')).toHaveLength(3);
	} finally {
		await act(async () => root.unmount());
		style.dispose();
		container.remove();
		vi.unstubAllGlobals();
	}
});
