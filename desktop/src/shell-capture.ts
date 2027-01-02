import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { Readable, type Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { stopRuntimeOwnedProcessTrees } from "../../src/server/owned-process-shutdown.js";

const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const CAPTURE_COMMAND = "exec /usr/bin/env -0 >&3";
// One startup-only budget for interactive login files and their private output. Never retry a prompt.
const CAPTURE_TIMEOUT_MS = 5_000;
const CLEANUP_TIMEOUT_MS = 4_000;
const MAX_CAPTURE_BYTES = 256 * 1024;
// installation-admission.c returns this before exec if it cannot admit bundled Node.
const ADMISSION_REFUSED = 73;

// The pinned Node starts a detached POSIX session/process group. The login shell gets the
// data fd, but not the supervisor's status or control streams. The supervisor stays in the
// group after the shell exits, so cleanup never has to signal a recycled PID or group ID.
const SUPERVISOR = `
const { spawn } = require('node:child_process');
const { closeSync } = require('node:fs');
function stop() {
  try { process.kill(-process.pid, 'SIGKILL'); }
  catch { process.exit(1); }
}
process.stdin.once('end', stop);
process.stdin.once('error', stop);
process.stdout.once('error', stop);
process.stdin.resume();
// The native launcher added these after the desktop sanitized its environment.
delete process.env.QUARTERDECK_INSTALLATION_LOCK_FD;
delete process.env.QUARTERDECK_INSTALLATION_LOCK_PATH;
const [shell, ...args] = process.argv.slice(1);
try {
  const child = spawn(shell, args, { stdio: ['ignore', 'ignore', 'ignore', 3] });
  child.once('error', () => process.stdout.write('1'));
  child.once('exit', code => process.stdout.write(code === 0 ? '0' : '1'));
} catch {
  process.stdout.write('1');
} finally {
  closeSync(3);
}
`;

export interface LoginShellCaptureOptions {
	nodePath: string;
	captureTimeoutMs?: number;
	maxCaptureBytes?: number;
	cleanupTimeoutMs?: number;
	/** Main-process test dependency. Spawns the supervisor; the fixed shell command follows `--`. */
	spawnCapture?: (executable: string, args: string[], options: SpawnOptions) => ChildProcess;
}

export type ShellCaptureFailureReason =
	| "capture_failed"
	| "capture_timeout"
	| "capture_output_limit"
	| "capture_invalid";

type CaptureFailure = {
	ok: false;
	reason: ShellCaptureFailureReason;
	shellExitedBeforeTimeout?: boolean;
};
type CaptureData = { ok: true; environment: NodeJS.ProcessEnv } | CaptureFailure;
type ProcessCleanup = "not_needed" | "stopped" | "unconfirmed";
type CaptureResult = Extract<CaptureData, { ok: true }> | (CaptureFailure & { processCleanup: ProcessCleanup });

function parseEnvironment(bytes: Buffer): NodeJS.ProcessEnv | null {
	if (bytes.length === 0 || bytes.at(-1) !== 0) return null;
	let records: string[];
	try {
		records = new TextDecoder("utf-8", { fatal: true }).decode(bytes).split("\0");
	} catch {
		return null;
	}
	records.pop();
	const entries: Array<[string, string]> = [];
	const names = new Set<string>();
	for (const record of records) {
		const separator = record.indexOf("=");
		if (separator < 1) return null;
		const name = record.slice(0, separator);
		if (!ENVIRONMENT_NAME.test(name) || names.has(name)) return null;
		names.add(name);
		entries.push([name, record.slice(separator + 1)]);
	}
	return Object.fromEntries(entries);
}

function ignoreLateError(): void {
	// Teardown can still produce an error after the capture has settled.
}

function exited(child: ChildProcess): boolean {
	return child.exitCode !== null || child.signalCode !== null;
}

function groupIsGone(pid: number): boolean {
	try {
		process.kill(-pid, 0); // Observation only; only the supervisor sends a destructive group signal.
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

async function stopCapture(
	child: ChildProcess,
	control: Writable | null,
	channel: Readable | null,
	timeoutMs: number,
	interrupted: boolean,
): Promise<ProcessCleanup> {
	const pid = child.pid;
	if (pid === undefined || child.exitCode === ADMISSION_REFUSED) return "not_needed";
	if (!control || !channel || exited(child)) return "unconfirmed";
	const deadline = performance.now() + timeoutMs;
	if (interrupted) {
		// Snapshot before ending control so a still-visible descendant which moved to
		// another group and closed fd 3 cannot disappear from the cleanup proof.
		// Only the anchored supervisor signals a group. Never signal an escaped PID.
		const verification = stopRuntimeOwnedProcessTrees({
			getRootPids: () => [pid],
			verifyRoot: () => !exited(child),
			stopSessions: () => control.end(),
			signal: () => {},
			graceMs: 0,
			timeoutMs,
		}).catch(() => ({ status: "unconfirmed" as const }));
		const timer = new AbortController();
		const timeout = delay(timeoutMs, { status: "unconfirmed" as const }, { signal: timer.signal });
		const outcome = await Promise.race([verification, timeout]);
		timer.abort();
		if (child.exitCode === ADMISSION_REFUSED) return "not_needed";
		if (outcome.status !== "stopped") return "unconfirmed";
	} else control.end();
	// EOF also verifies that no process outside the group is still holding the private fd.
	// Never count a locally destroyed stream, or the supervisor's exit alone, as confirmation.
	while (performance.now() < deadline) {
		if (child.exitCode === ADMISSION_REFUSED) return "not_needed";
		if (exited(child) && child.signalCode !== "SIGKILL") return "unconfirmed";
		if (child.signalCode === "SIGKILL" && channel.readableEnded && groupIsGone(pid)) return "stopped";
		await delay(Math.min(20, Math.max(0, deadline - performance.now())));
	}
	return "unconfirmed";
}

export async function captureLoginEnvironment(
	options: LoginShellCaptureOptions,
	shell: string,
	environment: NodeJS.ProcessEnv,
): Promise<CaptureResult> {
	let child: ChildProcess;
	try {
		child = (options.spawnCapture ?? spawn)(
			options.nodePath,
			["-e", SUPERVISOR, "--", shell, "-i", "-l", "-c", CAPTURE_COMMAND],
			{
				env: environment,
				stdio: ["pipe", "pipe", "ignore", "pipe"],
				shell: false,
				detached: true,
			},
		);
	} catch {
		return { ok: false, reason: "capture_failed", processCleanup: "not_needed" };
	}
	const control = child.stdin;
	const status = child.stdout;
	const channel = child.stdio[3] instanceof Readable ? child.stdio[3] : null;
	let settle: ((result: CaptureData) => void) | undefined;
	const capture = new Promise<CaptureData>((resolve) => {
		settle = resolve;
	});
	let size = 0;
	const chunks: Buffer[] = [];
	let shellStatus: number | undefined;
	const finish = (result: CaptureData): void => {
		const resolve = settle;
		if (!resolve) return;
		settle = undefined;
		clearTimeout(timer);
		chunks.length = 0;
		resolve(result);
	};
	const fail = (reason: ShellCaptureFailureReason): void => finish({ ok: false, reason });
	const finishIfReady = (): void => {
		if (!settle || shellStatus === undefined || !channel?.readableEnded) return;
		if (shellStatus !== 0x30) {
			fail("capture_failed");
			return;
		}
		const captured = parseEnvironment(Buffer.concat(chunks, size));
		if (captured) finish({ ok: true, environment: captured });
		else fail("capture_invalid");
	};
	const receiveStatus = (chunk: Buffer): void => {
		if (!settle) return;
		if (shellStatus !== undefined || chunk.length !== 1 || (chunk[0] !== 0x30 && chunk[0] !== 0x31)) {
			fail("capture_failed");
			return;
		}
		shellStatus = chunk[0];
		finishIfReady();
	};
	const receiveOutput = (chunk: Buffer): void => {
		if (!settle) return; // Keep draining for EOF without retaining more environment data.
		size += chunk.length;
		if (size > (options.maxCaptureBytes ?? MAX_CAPTURE_BYTES)) fail("capture_output_limit");
		else chunks.push(chunk);
	};
	const failCapture = (): void => fail("capture_failed");
	const timer = setTimeout(() => {
		finish({ ok: false, reason: "capture_timeout", shellExitedBeforeTimeout: shellStatus !== undefined });
	}, options.captureTimeoutMs ?? CAPTURE_TIMEOUT_MS);
	child.on("error", failCapture);
	child.once("exit", failCapture);
	control?.on("error", failCapture);
	status?.on("error", failCapture).on("data", receiveStatus).once("end", failCapture);
	channel?.on("error", failCapture).on("data", receiveOutput).once("end", finishIfReady);
	if (!control || !status || !channel) failCapture();
	try {
		const captured = await capture;
		const processCleanup = await stopCapture(
			child,
			control,
			channel,
			options.cleanupTimeoutMs ?? CLEANUP_TIMEOUT_MS,
			!captured.ok &&
				shellStatus === undefined &&
				(captured.reason === "capture_timeout" || captured.reason === "capture_output_limit"),
		);
		if (!captured.ok) return { ...captured, processCleanup };
		return processCleanup === "stopped" ? captured : { ok: false, reason: "capture_failed", processCleanup };
	} finally {
		child.off("exit", failCapture).off("error", failCapture).on("error", ignoreLateError);
		status?.off("data", receiveStatus).off("end", failCapture);
		channel?.off("data", receiveOutput).off("end", finishIfReady);
		// Drop our stream and process handles even if neither EOF nor group exit could be proved.
		for (const stream of [control, status, channel]) {
			stream?.off("error", failCapture).on("error", ignoreLateError).destroy();
		}
		child.unref();
	}
}
