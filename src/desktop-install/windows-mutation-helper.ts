import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, open, readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
	inspectRuntimeProcess,
	probeRuntimeProcess,
	readRuntimeHostIdentity,
	readRuntimeProcessIdentity,
} from "../server/runtime-process-identity.js";
import { DesktopInstallationError } from "./errors.js";
import { desktopFileSha256 } from "./files.js";

const attemptLimit = 4;
const maximumHelperBytes = 8 * 1024 * 1024;
const attemptId = z.uuidv4();
const ownedName = /^\.mutation-([a-f0-9-]{36})\.([1-9]\d{0,9})\.([1-9]\d{0,18})\.([a-f0-9]{64})\.([a-f0-9]{64})\.exe$/u;

function refuse(): never {
	throw new DesktopInstallationError(
		"incomplete_installation",
		"Windows admission helper storage could not be verified. Keep the installation metadata intact for inspection.",
	);
}

async function inspectFile(path: string, expected?: BigIntStats): Promise<BigIntStats> {
	const info = await lstat(path, { bigint: true });
	if (
		!info.isFile() ||
		info.isSymbolicLink() ||
		info.nlink !== 1n ||
		info.size > maximumHelperBytes ||
		(expected && (expected.dev !== info.dev || expected.ino !== info.ino))
	)
		refuse();
	return info;
}

// Only the installer process's own birth is immutable for this module's lifetime.
let installerBirth: string | undefined;
async function readInstallerBirth(): Promise<string> {
	if (installerBirth) return installerBirth;
	const owner = await readRuntimeProcessIdentity(process.pid);
	const birth = /^windows:([1-9]\d{0,18})$/u.exec(owner?.creationIdentity ?? "")?.[1];
	if (!birth) refuse();
	installerBirth = birth;
	return birth;
}

async function retireHelper(path: string, digest: string, identity?: BigIntStats): Promise<void> {
	const info = await inspectFile(path, identity);
	// Never infer ownership of partial or unrelated bytes from a filename.
	// Only an empty reservation or the exact original image is removable.
	if (info.size && (await desktopFileSha256(path)) !== digest) return;
	const checked = await inspectFile(path, info);
	if (checked.size === info.size && checked.ctimeNs === info.ctimeNs) await unlink(path);
}

async function checkReservations(metadata: string, host: string, ours: string): Promise<void> {
	const pending = [];
	// Legacy directories have no owner proof. Even exclusive admission cannot
	// rule out a preparing installer. Never enter, count, execute or remove them.
	for (const name of await readdir(metadata)) {
		const match = ownedName.exec(name);
		if (!match?.[5] || name === ours || match[4] !== host || !attemptId.safeParse(match[1]).success) continue;
		const pid = Number(match[2]);
		if (pid > 0x7fffffff) continue;
		const path = join(metadata, name);
		const digest = match[5];
		if (probeRuntimeProcess(pid) === "dead") {
			// Concurrent cleanup, changed contents and unsafe objects are inert.
			await retireHelper(path, digest).catch(() => {});
		} else {
			pending.push({ path, digest, owner: { pid, creationIdentity: `windows:${match[3]}` } });
		}
	}
	// Only pay for process birth queries when PID reuse might exhaust the cap.
	let retained = pending.length;
	for (const { owner, path, digest } of pending) {
		if (retained < attemptLimit) return;
		if ((await inspectRuntimeProcess(owner)) === "dead") {
			await retireHelper(path, digest).catch(() => {});
			retained--;
		}
	}
	if (retained >= attemptLimit)
		throw new DesktopInstallationError(
			"installation_in_use",
			"Four Windows installers may still need their admission helpers. Wait for them to exit and retry.",
		);
}

/** The copy must survive a move or removal of the source app under admission. */
export async function prepareWindowsMutationHelper(metadata: string, bootstrap: string) {
	const before = await inspectFile(bootstrap);
	const source = await readFile(bootstrap);
	const after = await inspectFile(bootstrap, before);
	if (!source.length || after.size !== BigInt(source.length) || before.ctimeNs !== after.ctimeNs) refuse();
	const digest = createHash("sha256").update(source).digest("hex");
	const [identity, birth] = await Promise.all([readRuntimeHostIdentity(), readInstallerBirth()]);
	const host = /^win32:sha256:([a-f0-9]{64})$/u.exec(identity)?.[1];
	if (!host) refuse();

	// Exclusive creation publishes ownership before the first byte and inherits
	// the private metadata DACL. Reserve before scanning so contenders see us.
	const name = `.mutation-${randomUUID()}.${process.pid}.${birth}.${host}.${digest}.exe`;
	const path = join(metadata, name);
	const file = await open(path, "wx", 0o600);
	let info: BigIntStats | undefined;
	try {
		info = await file.stat({ bigint: true });
		await checkReservations(metadata, host, name);
		await file.writeFile(source);
		await file.sync();
	} catch (error) {
		if (info) await retireHelper(path, digest, info).catch(() => {});
		throw error;
	} finally {
		await file.close();
	}
	async function verify(): Promise<void> {
		await inspectFile(path, info);
		if ((await desktopFileSha256(path)) !== digest) refuse();
	}
	await verify();
	return {
		path,
		verify,
		async remove() {
			await verify();
			await unlink(path);
		},
	};
}
