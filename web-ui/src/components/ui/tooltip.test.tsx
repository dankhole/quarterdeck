import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { TooltipProvider, TruncateTooltip } from "./tooltip";

it.each(["horizontal", "vertical", "none"] as const)("checks %s overflow on keyboard focus", async (overflow) => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<TruncateTooltip content="Full text">
						<button type="button">Text</button>
					</TruncateTooltip>
				</TooltipProvider>,
			),
		);
		const trigger = host.querySelector("button")!;
		Object.defineProperties(trigger, {
			clientWidth: { value: 100 },
			clientHeight: { value: 20 },
			scrollWidth: { value: overflow === "horizontal" ? 110 : 100 },
			scrollHeight: { value: overflow === "vertical" ? 30 : 20 },
		});
		await act(async () => trigger.focus());
		expect(document.querySelector('[role="tooltip"]')?.textContent ?? null).toBe(
			overflow === "none" ? null : "Full text",
		);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});
