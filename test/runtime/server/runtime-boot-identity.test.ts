import { describe, expect, it, vi } from "vitest";
import { readRuntimeBootIdentity } from "../../../src/server/runtime-boot-identity";

const UUID = "A1234567-1234-1234-1234-123456789ABC";
describe("runtime boot identity", () => {
	it("uses Linux kernel boot UUID and Darwin boot-session UUID", async () => {
		expect(await readRuntimeBootIdentity({ platform: "linux", readLinuxBootId: async () => `${UUID}\n` })).toBe(
			`linux:${UUID.toLowerCase()}`,
		);
		const query = vi.fn(async () => UUID);
		expect(await readRuntimeBootIdentity({ platform: "darwin", query })).toBe(`darwin:${UUID.toLowerCase()}`);
		expect(query).toHaveBeenCalledWith("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"]);
	});

	it("pairs the Windows loader GUID with the kernel System process birth in a bounded native query", async () => {
		const value = `${UUID}:01dd000000000001`;
		const query = vi.fn(async (_binary: string, _args: readonly string[]) => value);
		expect(await readRuntimeBootIdentity({ platform: "win32", query })).toBe(`windows:${value.toLowerCase()}`);
		const args = query.mock.calls[0]?.[1] as readonly string[] | undefined;
		expect(args).toContain("-EncodedCommand");
		const script = Buffer.from(args?.[6] ?? "", "base64").toString("utf16le");
		const moduleImport =
			"Import-Module ([IO.Path]::Combine($PSHOME,'Modules','Microsoft.PowerShell.Utility','Microsoft.PowerShell.Utility.psd1')) -ErrorAction Stop";
		expect(script).toContain(moduleImport);
		expect(script.indexOf(moduleImport)).toBeLessThan(script.indexOf("Add-Type -TypeDefinition"));
	});

	it.each([
		UUID,
		`${UUID}:0000000000000000`,
		`${UUID}:ffffffffffffffff`,
		`${UUID}:01dd000000000001:extra`,
		`00000000-0000-0000-0000-000000000000:01dd000000000001`,
	])("rejects partial or malformed Windows observations: %s", async (value) => {
		expect(await readRuntimeBootIdentity({ platform: "win32", query: async () => value })).toBeNull();
	});

	it("keeps unavailable or malformed OS identity unknown", async () => {
		expect(
			await readRuntimeBootIdentity({
				platform: "darwin",
				query: async () => {
					throw new Error("unavailable");
				},
			}),
		).toBeNull();
		expect(await readRuntimeBootIdentity({ platform: "linux", readLinuxBootId: async () => "garbage" })).toBeNull();
		expect(await readRuntimeBootIdentity({ platform: "win32", query: async () => "no timestamp" })).toBeNull();
		expect(
			await readRuntimeBootIdentity({
				platform: "win32",
				query: async () => "00000000-0000-0000-0000-000000000000",
			}),
		).toBeNull();
		expect(await readRuntimeBootIdentity({ platform: "freebsd" })).toBeNull();
	});
});
