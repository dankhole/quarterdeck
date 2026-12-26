import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import phoneInputs from "../../test/fixtures/hosted-companion-inputs.json" with { type: "json" };
import {
	checkOrigins,
	fixtureOrigins,
	hasLegacyWindowsCompanionChecks,
	phoneAsset,
	phoneBundle,
	policyPath,
	relayAsset,
	relayBundle,
	serialize,
	validatePolicy,
	verifyCompanionAssets,
} from "./companion-assets.mjs";
import { buildPhoneTwice } from "./companion-candidate.mjs";
import { releaseChecksums, verifyUploadedDigests } from "./desktop-publication.mjs";

const identity = { version: "1.2.3-beta.1", sourceSha: "a".repeat(40) };
const origins = { phoneOrigin: "https://phone.candidate.org", relayOrigin: "https://relay.candidate.org" };
const source = {
	...identity,
	policy: validatePolicy(JSON.parse(await readFile(policyPath))),
	read: (path) => Buffer.from(`synthetic:${path}`),
};

async function scratch(t, prefix = join(tmpdir(), "quarterdeck release ")) {
	const dir = await mkdtemp(prefix);
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

function assetsForTest({ relayOrigin }) {
	return {
		"index.html": Buffer.from('<link href="/mobile.css"><script src="/mobile.js"></script>'),
		"mobile.js": Buffer.from(JSON.stringify(relayOrigin)),
		"mobile.css": Buffer.from("body{}"),
		"inter-latin-wght-normal.woff2": Buffer.from("wOF2"),
		"inter-OFL.txt": Buffer.from("license"),
		_headers: Buffer.from(
			`/*\n  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src wss://${new URL(relayOrigin).host}; base-uri 'none'; frame-ancestors 'none'; form-action 'none'\n  Referrer-Policy: no-referrer\n  Cache-Control: no-store\n  X-Content-Type-Options: nosniff\n  Strict-Transport-Security: max-age=31536000\n`,
		),
	};
}

test("relay contract contains only the reviewed production file list and exact source bytes", () => {
	const data = relayBundle(source);
	assert.deepEqual(Object.keys(data), ["schema", "version", "sourceSha", "files"]);
	assert.equal(data.schema, 1);
	const schemaOneFiles = ["config.js", "install.js", "package-lock.json", "package.json", "relay.js", "start.js", "update.mjs"];
	assert.deepEqual(Object.keys(data.files), schemaOneFiles);
	for (const omitted of schemaOneFiles) {
		const incomplete = schemaOneFiles.filter(name => name !== omitted);
		for (const names of [incomplete, [...incomplete, "new-module.js"]]) {
			assert.throws(() => relayBundle({ ...source, policy: { ...source.policy, relayFiles: names } }), /allowlist/u);
		}
	}
	assert.ok(Object.keys(data.files).every((name) => !name.includes("test")));
	for (const [name, bytes] of Object.entries(data.files))
		assert.deepEqual(Buffer.from(bytes, "base64"), source.read(`relay/${name}`));
	for (const file of ["../config.js", "launch.test.js", "node_modules/ws/index.js", "package.json"]) {
		assert.throws(() => validatePolicy({ ...source.policy, relayFiles: [...source.policy.relayFiles, file] }));
	}
	assert.throws(() => validatePolicy({ ...source.policy, hostedPhone: "true" }));
});

test("only pre-policy tags declaring both legacy scripts select the Windows relay and hosted build checks", () => {
	const scripts = { "test:companion:relay": "npm --prefix relay test", "build:companion:hosted": "node build.mjs" };
	assert.equal(hasLegacyWindowsCompanionChecks(null, scripts), true);
	assert.equal(hasLegacyWindowsCompanionChecks(source.policy, scripts), false);
	for (const oldScripts of [undefined, {}, { ...scripts, "build:companion:hosted": undefined }, { ...scripts, "test:companion:relay": " " }]) {
		assert.equal(hasLegacyWindowsCompanionChecks(null, oldScripts), false);
	}
});

test("a release cannot use a validation origin, a wildcard, or the same phone and relay origin", () => {
	assert.deepEqual(checkOrigins(fixtureOrigins, true), fixtureOrigins);
	assert.throws(() => checkOrigins(origins, true));
	for (const value of [
		undefined,
		"",
		"http://phone.real.org",
		"https://*.real.org",
		"https://127.0.0.1",
		"https://localhost",
		"https://phone.example.org",
		"https://phone.invalid",
		"https://phone.test",
		"https://phone.real.org/",
		origins.relayOrigin,
	]) {
		assert.throws(() => checkOrigins({ ...origins, phoneOrigin: value }));
	}
	assert.deepEqual(checkOrigins(origins), origins);
});

test("a phone payload cannot add files, weaken headers, or substitute its configured origin", async (t) => {
	const dir = await scratch(t);
	const configured = { ...source, policy: { ...source.policy, hostedPhone: true } };
	const files = assetsForTest(origins);
	await writeFile(join(dir, relayAsset), serialize(relayBundle(configured)));
	await writeFile(join(dir, phoneAsset), serialize(phoneBundle(configured, files, origins)));
	assert.deepEqual(
		(await verifyCompanionAssets(dir, configured, origins)).map((path) => basename(path)),
		[relayAsset, phoneAsset],
	);
	await assert.rejects(
		verifyCompanionAssets(dir, configured, { ...origins, phoneOrigin: "https://other.candidate.org" }),
	);
	assert.throws(
		() =>
			phoneBundle(
				source,
				{ ...files, _headers: Buffer.from(files._headers.toString().replace("'none'", "*")) },
				origins,
			),
		/headers/u,
	);
	assert.throws(() => phoneBundle(source, { ...files, "sw.js": Buffer.from("unexpected") }, origins), /assets/u);
	const fixture = phoneBundle(configured, assetsForTest(fixtureOrigins), fixtureOrigins, true);
	await writeFile(join(dir, phoneAsset), serialize(fixture));
	await assert.rejects(verifyCompanionAssets(dir, configured), /placeholders/u);
	await writeFile(join(dir, relayAsset), serialize(relayBundle({ ...source, version: "9.9.9" })));
	await assert.rejects(verifyCompanionAssets(dir, configured), /immutable source/u);
});

test("GitHub must confirm the digest of each uploaded byte set before the draft can be promoted", async (t) => {
	const dir = await scratch(t);
	const payload = join(dir, relayAsset),
		sums = join(dir, "SHA256SUMS");
	await writeFile(payload, serialize(relayBundle(source)));
	await writeFile(sums, await releaseChecksums([payload]));
	const assets = await Promise.all(
		[payload, sums].map(async (path) => {
			const bytes = await readFile(path);
			return {
				name: basename(path),
				state: "uploaded",
				size: bytes.length,
				digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
			};
		}),
	);
	await verifyUploadedDigests({ assets }, dir);
	for (const broken of [
		[],
		[...assets, assets[0]],
		[assets[0], assets[0]],
		[{ ...assets[0], size: 0 }, assets[1]],
		[{ ...assets[0], digest: null }, assets[1]],
		[{ ...assets[0], state: "new" }, assets[1]],
	]) {
		await assert.rejects(verifyUploadedDigests({ assets: broken }, dir));
	}
});

test("real hosted build is deterministic and never overwrites an existing operator directory", async (t) => {
	// Use normal root dependency resolution for the browser build, but do not touch hosted-companion/dist.
	const root = await scratch(t, join(process.cwd(), ".companion-policy-test-"));
	for (const path of phoneInputs) await cp(path, join(root, path), { recursive: true });
	const data = JSON.parse(await buildPhoneTwice(root, identity, fixtureOrigins, true));
	assert.equal(data.relayOrigin, fixtureOrigins.relayOrigin);
	await mkdir(join(root, "hosted-companion", "dist"));
	await assert.rejects(buildPhoneTwice(root, identity, origins), { code: "EEXIST" });
});
