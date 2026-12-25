import { execFile as execFileCallback } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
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
		await mkdir(join(root, "src/core"), { recursive: true });
		await cp("src/core/task-card-colors.ts", join(root, "src/core/task-card-colors.ts"));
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
		const [, iconNotices] = html.match(/<!--\n(Lucide icons:[\s\S]*?)\n-->/) ?? [];
		expect(iconNotices).toContain("ISC License\n\nCopyright (c) 2026 Lucide Icons and Contributors");
		expect(iconNotices).toContain("Permission to use, copy, modify, and/or distribute this software");
		expect(iconNotices).toContain('THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES');
		expect(iconNotices).toContain("The MIT License (MIT) (for icons derived from the Feather project)");
		expect(iconNotices).toContain("Copyright (c) 2013-present Cole Bemis");
		expect(iconNotices).toContain("Permission is hereby granted, free of charge");
		expect(iconNotices).toContain('THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND');
		expect(iconNotices).not.toContain("--");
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
