import { useRef, useState } from "react";

/** Serialize commands from the Settings page without storing their arguments or results. */
export function useWorkOperation() {
	const inFlight = useRef(false);
	const [busy, setBusy] = useState(false);
	async function run(operation: () => Promise<void>) {
		if (inFlight.current) return;
		inFlight.current = true;
		setBusy(true);
		try {
			await operation();
		} finally {
			inFlight.current = false;
			setBusy(false);
		}
	}
	return { busy, run };
}

export type RunWorkOperation = ReturnType<typeof useWorkOperation>["run"];
