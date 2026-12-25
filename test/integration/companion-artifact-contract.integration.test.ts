import { execFile as execFileCallback } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execFile = promisify(execFileCallback);
const relayOrigin = "https://relay.contract.example";

it("builds only the hosted phone assets with a pinned relay and exact response headers", async () => {
	// Resolve installed dependencies from the checkout without replacing its deployable phone bundle.
	const root = await mkdtemp(join(process.cwd(), ".companion-contract-"));
	try {
		const script = "scripts/build-hosted-companion.mjs";
		await cp(script, join(root, script));
		await cp("src/companion", join(root, "src/companion"), { recursive: true });
		await execFile(process.execPath, [script], {
			cwd: root,
			env: { ...process.env, QUARTERDECK_RELAY_ORIGIN: relayOrigin },
		});
		const directory = join(root, "hosted-companion", "dist");
		const assets = ["index.html", "mobile.css", "mobile.js", "_headers"];
		expect((await readdir(directory)).sort()).toEqual([...assets].sort());
		const [html, css, bundle, headers] = await Promise.all(
			assets.map((name) => readFile(join(directory, name), "utf8")),
		);
		expect(html).toContain('<link rel="stylesheet" href="/mobile.css">');
		expect(html).toContain('<script defer src="/mobile.js"></script>');
		expect(css.length).toBeGreaterThan(1_000);
		expect(bundle).toContain(JSON.stringify(relayOrigin));
		expect(bundle).not.toContain("RELAY_ORIGIN");
		expect(headers).toBe(`/*
  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; connect-src wss://relay.contract.example; base-uri 'none'; frame-ancestors 'none'; form-action 'none'
  Referrer-Policy: no-referrer
  Cache-Control: no-store
  X-Content-Type-Options: nosniff
  Strict-Transport-Security: max-age=31536000
`);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
