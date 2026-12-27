import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CredentialControls } from "./credential-controls";

it("aligns the Work credential actions with the password input below its label", () => {
	const container = document.createElement("div");
	container.innerHTML = renderToStaticMarkup(
		<CredentialControls
			profileId="test"
			profileUpdatedAt={1}
			slot="jira"
			label="Jira token"
			status={{ slot: "jira", status: "saved", message: null }}
			waitingForSave={false}
			run={vi.fn()}
			onUpdated={vi.fn()}
		/>,
	);
	const input = container.querySelector<HTMLInputElement>('input[type="password"]')!;
	expect(input.labels?.[0]?.textContent).toBe("Jira token");
	const row = input.closest(".kb-floating-field")!.parentElement!;
	expect(row.classList.contains("items-end")).toBe(true);
	expect([...row.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
		"Save token",
		"Test connection",
		"Remove token",
	]);
});
