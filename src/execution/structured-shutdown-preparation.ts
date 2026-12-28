export interface StructuredShutdownPreparationDependencies {
	/** Updates durable execution ownership while the runtime still admits writes. */
	finalizeProjects: () => Promise<void>;
	/** Stops only the owners still retained by the registry. */
	stopOwners: () => Promise<void>;
}

/**
 * Invoked only after the runtime has drained reconciliation and confirmed the process tree.
 * Project finalization is one-shot, including failure. Registry confirmation may be retried
 * after a settled failure, but may never re-enter project writes.
 */
export function createStructuredShutdownPreparation(dependencies: StructuredShutdownPreparationDependencies) {
	let finalization: Promise<void> | undefined;
	let confirmation: Promise<void> | undefined;
	return {
		stop: (persistenceAllowed: boolean): Promise<void> => {
			finalization ??= persistenceAllowed
				? Promise.resolve().then(dependencies.finalizeProjects)
				: Promise.resolve();
			// The persistence barrier below reports project failures independently.
			// They must not prevent disposal or masquerade as unconfirmed processes.
			confirmation ??= finalization
				.catch(() => undefined)
				.then(dependencies.stopOwners)
				.catch((error: unknown) => {
					confirmation = undefined;
					throw error;
				});
			return confirmation;
		},
		// If tree confirmation was deferred, a later process-only retry owns no project writes.
		sealPersistence: (): Promise<void> => (finalization ??= Promise.resolve()),
	};
}
