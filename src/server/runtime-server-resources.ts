type Cleanup = () => void | Promise<void>;
type Producer = (persistenceAllowed: boolean) => void | Promise<void>;
type ClosePhase = "observers" | "access" | "transport" | "rollbackOnly";

/**
 * Register server-local resources at acquisition, including during partial
 * startup. The shutdown coordinator, not this registry, still owns admission,
 * process custody, final persistence, hub closure and diagnostics lifetime.
 */
export class RuntimeServerResources {
	private readonly producers: Producer[] = [];
	private readonly startupPreparation: Cleanup[] = [];
	private readonly cleanups: { phase: ClosePhase; dispose: Cleanup }[] = [];

	onStartupFailure(prepare: Cleanup): void {
		this.startupPreparation.push(prepare);
	}

	async prepareRollback(): Promise<unknown[]> {
		return this.stopProducers(() => false, this.startupPreparation);
	}

	producer(stop: Producer): void {
		this.producers.push(stop);
	}

	onClose(phase: ClosePhase, dispose: Cleanup): void {
		this.cleanups.push({ phase, dispose });
	}

	/** Invoke all producers before waiting; one synchronous throw cannot skip siblings. */
	async stopProducers(persistenceAllowed: () => boolean, extra: readonly Cleanup[] = []): Promise<unknown[]> {
		const results = await Promise.allSettled(
			[...extra, ...this.producers].map(async (stop) => {
				await stop(persistenceAllowed());
			}),
		);
		return results.filter((result) => result.status === "rejected").map((result) => result.reason);
	}

	/** Normal shutdown has explicit barriers. Rollback unwinds all acquired resources in reverse. */
	async dispose(phase: Exclude<ClosePhase, "rollbackOnly"> | "rollback", failures: unknown[]): Promise<void> {
		for (const entry of [...this.cleanups].reverse()) {
			if (phase !== "rollback" && phase !== entry.phase) continue;
			try {
				await entry.dispose();
			} catch (error) {
				failures.push(error);
			}
		}
	}
}
