import { type ComponentType, lazy, type ReactElement, Suspense, useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { recordBrowserLog } from "@/diagnostics";

/** Declare at module scope. Only import failures are handled here; render errors still reach AppErrorBoundary. */
export function deferSurface<Props extends object>(
	label: string,
	load: () => Promise<ComponentType<Props>>,
	{ recovery = "If this continues, use Reload Window after saving your work." } = {},
) {
	interface AttemptProps {
		surfaceProps: Props;
		retry: () => void;
	}
	function LoadFailed({ retry }: AttemptProps) {
		return (
			<div
				role="alert"
				className="flex min-w-0 flex-1 flex-col items-center justify-center gap-3 p-4 text-center text-sm text-readable-gray"
			>
				<p>
					Could not load {label}. {recovery}
				</p>
				<Button onClick={retry}>Try again</Button>
			</div>
		);
	}

	let ready: ComponentType<AttemptProps> | undefined;
	let speculation: Promise<void> | undefined;
	let demand: Promise<void> | undefined;
	let demandFailed = false;
	async function importView() {
		const View = await load();
		ready = ({ surfaceProps }) => <View {...surfaceProps} />;
	}
	function preload(): Promise<void> {
		if (demand) return demand;
		// Remember even a failed preload, but leave ordinary demand free to try again.
		speculation ??= importView().catch(() => {});
		return speculation;
	}
	async function request() {
		if (speculation) await speculation;
		if (ready) return;
		try {
			await importView();
		} catch {
			demandFailed = true;
			// Module errors can contain local paths. Record only the fixed surface name.
			recordBrowserLog("error", "deferred-surface", `Could not load ${label}`);
		}
	}
	function createAttempt() {
		return lazy(() => {
			demand = request();
			return demand.then(() => ({ default: ready ?? LoadFailed }));
		});
	}
	const loading = (
		<div
			role="status"
			className="flex min-w-0 flex-1 items-center justify-center gap-2 p-4 text-sm text-readable-gray"
		>
			<Spinner /> Loading {label}…
		</div>
	);
	// Pick the synchronous warm path only at mount. Switching a mounted lazy attempt
	// to its resolved component during an update would risk losing child state.
	let shared = createAttempt();
	function DeferredSurface(props: Props): ReactElement {
		const [Attempt, setAttempt] = useState(() => ready ?? shared);
		const retry = () => {
			// Staggered retries can come from older failed mounts. Join the latest
			// attempt only if it has not already failed too.
			if (demandFailed) {
				demandFailed = false;
				shared = createAttempt();
			}
			setAttempt(() => shared);
		};
		return (
			<Suspense fallback={loading}>
				<Attempt surfaceProps={props} retry={retry} />
			</Suspense>
		);
	}
	return Object.assign(DeferredSurface, { preload });
}
