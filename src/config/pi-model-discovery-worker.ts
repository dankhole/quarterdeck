import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import { armChildProcessTimeout, type ChildProcessTimeoutGuard } from "../core/process-termination.js";
import { assertRuntimeProcessLaunchAdmission } from "../core/runtime-process-launch-admission.js";
import { resolveWindowsCompatibleCommand } from "../core/windows-cmd-launch.js";
import { PiModelDiscoveryError } from "./pi-model-discovery-error.js";

export interface PiModelDiscoveryCommand {
	binary: string;
	args: string[];
	installationKey: string;
}

interface PendingLookup {
	resolve(line: string): void;
	reject(error: PiModelDiscoveryError): void;
}

const MAX_RESPONSE_BYTES = 1024 * 1024;
const CLOSE_GRACE_MS = 250;

/** One private, single-flight transport. It retains SDK modules, not lookup results. */
export class PiModelDiscoveryWorker {
	private readonly child: ChildProcessByStdio<Writable, Readable, null>;
	private buffer = "";
	private ready = false;
	private pending: PendingLookup | undefined;
	private deadline: NodeJS.Timeout | undefined;
	private closeGuard: ChildProcessTimeoutGuard | undefined;
	private closed = false;
	private resolveStopped!: (confirmed: boolean) => void;
	readonly stopped = new Promise<boolean>((resolve) => {
		this.resolveStopped = resolve;
	});

	constructor(
		command: PiModelDiscoveryCommand,
		cwd: string,
		private readonly budgets: { startupMs: number; lookupMs: number },
	) {
		try {
			assertRuntimeProcessLaunchAdmission();
			const launch = resolveWindowsCompatibleCommand(command.binary, command.args);
			this.child = spawn(launch.binary, launch.args, {
				cwd,
				stdio: ["pipe", "pipe", "ignore"],
				windowsHide: true,
				env: { ...process.env, PI_OFFLINE: "1", NO_COLOR: "1", FORCE_COLOR: "0" },
			});
		} catch {
			throw new PiModelDiscoveryError("launch", "startup");
		}
		this.child.stdout.setEncoding("utf8");
		this.child.stdout.on("data", (chunk: string) => this.onData(chunk));
		const fail = () => this.fail("launch");
		this.child.on("error", fail);
		this.child.stdin.on("error", fail);
		this.child.stdout.on("error", fail);
		this.child.once("close", () => {
			this.closed = true;
			this.finish(new PiModelDiscoveryError("launch", this.stage));
			this.closeGuard?.settle();
			this.resolveStopped(true);
		});
	}

	get usable(): boolean {
		return !this.closed && this.child.exitCode === null && this.child.signalCode === null;
	}

	private get stage(): "startup" | "lookup" {
		return this.ready ? "lookup" : "startup";
	}

	lookup(): Promise<string> {
		if (!this.usable || this.pending) return Promise.reject(new PiModelDiscoveryError("launch", this.stage));
		return new Promise((resolve, reject) => {
			this.pending = { resolve, reject };
			if (this.ready) this.request();
			else this.armDeadline(this.budgets.startupMs);
		});
	}

	close(): Promise<boolean> {
		if (!this.closed) {
			this.closed = true;
			this.finish(new PiModelDiscoveryError("launch", this.stage));
			this.buffer = "";
			this.child.stdin.end();
			this.closeGuard = armChildProcessTimeout(this.child, CLOSE_GRACE_MS, {
				onAbandoned: () => this.resolveStopped(false),
			});
		}
		return this.stopped;
	}

	private fail(reason: "format" | "launch" | "timeout"): void {
		this.finish(new PiModelDiscoveryError(reason, this.stage));
		void this.close();
	}

	private finish(result: string | PiModelDiscoveryError): void {
		clearTimeout(this.deadline);
		this.deadline = undefined;
		const pending = this.pending;
		this.pending = undefined;
		if (typeof result === "string") pending?.resolve(result);
		else pending?.reject(result);
	}

	private armDeadline(ms: number): void {
		clearTimeout(this.deadline);
		const deadline = setTimeout(() => {
			// Give pending pipe data/close from this poll a chance before timing out.
			setImmediate(() => {
				if (this.deadline === deadline) this.fail("timeout");
			});
		}, ms);
		this.deadline = deadline;
	}

	private request(): void {
		this.armDeadline(this.budgets.lookupMs);
		this.child.stdin.write("refresh\n");
	}

	private onData(chunk: string): void {
		if (this.closed) return;
		this.buffer += chunk;
		let newline = this.buffer.indexOf("\n");
		while (newline !== -1 && !this.closed) {
			const line = this.buffer.slice(0, newline);
			this.buffer = this.buffer.slice(newline + 1);
			if (Buffer.byteLength(line) > MAX_RESPONSE_BYTES || !this.pending) {
				this.fail("format");
				return;
			}
			if (!this.ready) {
				if (line !== '{"ready":true}') {
					this.fail("format");
					return;
				}
				this.ready = true;
				this.request();
			} else if (line === '{"error":"settings"}') {
				this.finish(new PiModelDiscoveryError("settings", "lookup"));
			} else if (line === '{"error":"catalog"}') {
				this.finish(new PiModelDiscoveryError("catalog", "lookup"));
			} else if (line === '{"error":"timeout"}') {
				this.fail("timeout");
			} else {
				this.finish(line);
			}
			newline = this.buffer.indexOf("\n");
		}
		if (Buffer.byteLength(this.buffer) > MAX_RESPONSE_BYTES) this.fail("format");
	}
}
