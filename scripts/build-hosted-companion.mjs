import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { tsImport } from "tsx/esm/api";

const raw = process.env.QUARTERDECK_RELAY_ORIGIN;
const relay = raw && URL.canParse(raw) && new URL(raw);
if (!relay || relay.protocol !== "https:" || (raw !== relay.origin && raw !== `${relay.origin}/`)) {
	throw new Error("Set QUARTERDECK_RELAY_ORIGIN to a canonical HTTPS origin without a path, query, credentials or fragment.");
}
const { buildMobileJs, mobileCss, mobileHtml } = await tsImport("../src/companion/mobile.ts", import.meta.url);
const output = new URL("../hosted-companion/dist/", import.meta.url);
const { outputFiles } = await build({
	stdin: {
		contents: `import {createPhoneTransport} from './phone-transport.ts';\n${buildMobileJs()}`,
		resolveDir: fileURLToPath(new URL("../src/companion/", import.meta.url)),
	},
	define: { RELAY_ORIGIN: JSON.stringify(relay.origin) },
	bundle: true,
	platform: "browser",
	format: "iife",
	target: "es2022",
	write: false,
});
const headers = `/*
  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src wss://${relay.host}; base-uri 'none'; frame-ancestors 'none'; form-action 'none'
  Referrer-Policy: no-referrer
  Cache-Control: no-store
  X-Content-Type-Options: nosniff
  Strict-Transport-Security: max-age=31536000
`;
// The hosted release contract allows only flat files, unlike the desktop public tree.
const font = "inter-latin-wght-normal.woff2";
const hostedCss = mobileCss.replaceAll(`/assets/fonts/${font}`, `/${font}`);
await mkdir(output, { recursive: true });
for (const name of [font, "inter-OFL.txt"]) {
	await copyFile(new URL(`../web-ui/public/assets/fonts/${name}`, import.meta.url), new URL(name, output));
}
for (const [name, contents] of [["mobile.js", outputFiles[0].contents], ["mobile.css", hostedCss], ["index.html", mobileHtml], ["_headers", headers]]) {
	await writeFile(new URL(name, output), contents);
}
console.log("Built hosted-companion/dist.");
