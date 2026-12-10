import { PiModelDiscoveryError } from "./pi-model-discovery-error.js";
import { type PiModelDiscoveryCommand, PiModelDiscoveryWorker } from "./pi-model-discovery-worker.js";

// Fresh Windows installs have taken ~14s just to import the SDK. Do not give a hung lookup that budget.
const discoveryBudgets = { startupMs: 25_000, lookupMs: 5_000, idleMs: 60_000 };

interface RetainedWorker {
	key: string;
	worker: PiModelDiscoveryWorker;
	busy: boolean;
	idle?: NodeJS.Timeout;
}

/** Retain one idle worker as an optimization. Concurrent projects still get independent lookups. */
export class PiModelDiscoveryPool {
	private readonly workers = new Set<PiModelDiscoveryWorker>();
	private retained: RetainedWorker | undefined;
	private closing: Promise<void> | undefined;
	private unconfirmedShutdown = false;

	constructor(private readonly budgets = discoveryBudgets) {}

	async read<T>(command: PiModelDiscoveryCommand, cwd: string, decode: (line: string) => T): Promise<T> {
		if (this.closing) throw new PiModelDiscoveryError("launch", "startup");
		const key = JSON.stringify([cwd, command.binary, command.installationKey]);
		let slot = this.retained;
		if (slot?.busy) {
			// Don't terminate an overlapping lookup or retain an additional idle process.
			slot = undefined;
		} else if (!slot || slot.key !== key || !slot.worker.usable) {
			if (slot) this.retire(slot);
			slot = { key, worker: this.start(command, cwd), busy: false };
			this.retained = slot;
		}
		const worker = slot?.worker ?? this.start(command, cwd);
		if (slot) {
			clearTimeout(slot.idle);
			slot.busy = true;
		}
		try {
			return decode(await worker.lookup());
		} catch (error) {
			// Bad on-disk metadata can be fixed for the next lookup; a broken transport cannot.
			if (
				slot &&
				!(error instanceof PiModelDiscoveryError && (error.reason === "settings" || error.reason === "catalog"))
			) {
				this.retire(slot);
			}
			throw error;
		} finally {
			if (!slot) void worker.close();
			else if (this.retained === slot) {
				slot.busy = false;
				slot.idle = setTimeout(() => this.retire(slot), this.budgets.idleMs);
				slot.idle.unref();
			}
		}
	}

	close(): Promise<void> {
		this.closing ??= this.stopAll();
		return this.closing;
	}

	private async stopAll(): Promise<void> {
		if (this.retained) this.retire(this.retained);
		const outcome = await Promise.all([...this.workers].map((worker) => worker.close()));
		if (this.unconfirmedShutdown || outcome.includes(false))
			throw new Error("Pi model discovery shutdown unconfirmed.");
	}

	private start(command: PiModelDiscoveryCommand, cwd: string): PiModelDiscoveryWorker {
		const worker = new PiModelDiscoveryWorker(command, cwd, this.budgets);
		this.workers.add(worker);
		void worker.stopped.then((confirmed) => {
			if (this.retained?.worker === worker) {
				clearTimeout(this.retained.idle);
				this.retained = undefined;
			}
			this.workers.delete(worker);
			if (!confirmed) this.unconfirmedShutdown = true;
		});
		return worker;
	}

	private retire(slot: RetainedWorker): void {
		clearTimeout(slot.idle);
		if (this.retained === slot) this.retained = undefined;
		void slot.worker.close();
	}
}
