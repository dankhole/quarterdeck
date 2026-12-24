import type { ReactElement } from "react";

import { DebugDialog } from "@/components/debug/debug-dialog";
import { DiagnosticsPanel } from "@/components/diagnostics/diagnostics-panel";
import { useDialogContext } from "@/providers/dialog-provider";
import { useSurfaceNavigationContext } from "@/providers/surface-navigation-provider";

export function DiagnosticsShelf({ hidePanel = false }: { hidePanel?: boolean }): ReactElement {
	const { diagnostics, isDebugDialogOpen, handleShowStartupOnboardingDialog, handleDebugDialogOpenChange } =
		useDialogContext();
	const { sidebar } = useSurfaceNavigationContext();
	return (
		<>
			{diagnostics.isPanelOpen && !hidePanel ? (
				<DiagnosticsPanel diagnostics={diagnostics} sidebar={sidebar} />
			) : null}
			<DebugDialog
				open={isDebugDialogOpen}
				onOpenChange={handleDebugDialogOpenChange}
				onShowStartupOnboardingDialog={handleShowStartupOnboardingDialog}
			/>
		</>
	);
}
