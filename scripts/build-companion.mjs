import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { tsImport } from "tsx/esm/api";

export async function buildCompanion() {
	const { mobileHtml, mobileCss, mobileJs } = await tsImport("../src/companion/mobile.ts", import.meta.url);
	const output = new URL("../dist/companion-assets/", import.meta.url);
	await mkdir(output, { recursive: true });
	for (const [name, contents] of [["mobile.css", mobileCss], ["mobile.js", mobileJs], ["index.html", mobileHtml]]) {
		const temporary = new URL(`${name}.${randomUUID()}.tmp`, output);
		try {
			await writeFile(temporary, contents);
			await rename(temporary, new URL(name, output));
		} finally {
			await rm(temporary, { force: true });
		}
	}
	console.log("Built dist/companion-assets");
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await buildCompanion();
