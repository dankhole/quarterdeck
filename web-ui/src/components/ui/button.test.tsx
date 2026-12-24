import { Trash2 } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Button } from "@/components/ui/button";

describe("Button icon sizing", () => {
	it.each(["sm", "md", "dialog"] as const)("does not squeeze a %s icon into label padding", (size) => {
		const host = document.createElement("div");
		const icon = <Trash2 size={14} aria-hidden="true" />;
		host.innerHTML = renderToStaticMarkup(
			<>
				<Button size={size} icon={icon} aria-label="Clear trash" className="size-6!" />
				<Button size={size} iconRight={icon} aria-label="Remove" />
				<Button size={size} icon={icon}>
					Clear trash
				</Button>
			</>,
		);
		const padding = Array.from(host.querySelectorAll("button"), (button) =>
			Array.from(button.classList).filter((name) => name.startsWith("px-")),
		);
		expect(padding).toEqual([["px-0"], ["px-0"], [{ sm: "px-2", md: "px-3", dialog: "px-2.5" }[size]]]);
	});
});
