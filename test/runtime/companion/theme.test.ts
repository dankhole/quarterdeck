import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("ships the desktop theme in the independently served mobile stylesheet", () => {
	const generator = fileURLToPath(new URL("../../../scripts/sync-companion-theme.mjs", import.meta.url));
	expect(() => execFileSync(process.execPath, [generator, "--check"])).not.toThrow();
});
