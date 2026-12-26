import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as storage from "../../../src/desktop-install/private-directory.js";
import { reapDesktopStages, removeDesktopStage, writeDesktopStageOwner } from "../../../src/desktop-install/staging.js";
import * as processIdentity from "../../../src/server/runtime-process-identity.js";
import { createInstallerDependencies } from "./fixture.js";

vi.mock("node:fs/promises", { spy: true });

it("keeps stage ownership through interrupted payload removal so admitted cleanup can resume", async () => {
	const root = await mkdtemp(join(tmpdir(), "quarterdeck-stage-"));
	try {
		const { dependencies } = await createInstallerDependencies(root);
		const { owner, stageIdentity } = dependencies;
		const appPath = join(root, "Quarterdeck");
		const id = randomUUID();
		const stage = join(root, `.Quarterdeck-install-${id}`);
		await mkdir(stage, { mode: 0o700 });
		await writeDesktopStageOwner(stage, id, appPath, owner, stageIdentity);
		const payload = join(stage, "z-last-payload");
		await writeFile(payload, "interrupted copy");
		const marker = join(stage, "stage-owner.json");
		const evidence = await readFile(marker);
		const directory = await lstat(stage, { bigint: true });
		vi.mocked(rm).mockRejectedValueOnce(new Error("cleanup interrupted"));
		await expect(removeDesktopStage(stage, directory)).rejects.toThrow("cleanup interrupted");
		expect(rm).toHaveBeenLastCalledWith(payload, { recursive: true });
		expect(await readFile(marker)).toEqual(evidence);
		vi.spyOn(storage, "assertDesktopPrivateDirectory").mockResolvedValue();
		vi.spyOn(processIdentity, "readRuntimeHostIdentity").mockResolvedValue(stageIdentity.host);
		vi.spyOn(processIdentity, "inspectRuntimeProcess").mockResolvedValue("dead");
		await reapDesktopStages(appPath, stage);
		expect(await readFile(payload, "utf8")).toBe("interrupted copy");
		await reapDesktopStages(appPath, null);
		await expect(lstat(stage)).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		vi.restoreAllMocks();
		await rm(root, { recursive: true, force: true });
	}
});
