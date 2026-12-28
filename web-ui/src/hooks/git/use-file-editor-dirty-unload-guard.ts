import { useCallback } from "react";
import { useWindowEvent } from "@/utils/react-use";
import { hasDirtyCachedFileEditorTabs } from "./file-editor-cache";

/** Protect drafts even before Files opens or after its workspace unmounts. */
export function useFileEditorDirtyUnloadGuard(): void {
	const handleBeforeUnload = useCallback((event: BeforeUnloadEvent) => {
		if (!hasDirtyCachedFileEditorTabs()) {
			return;
		}
		event.preventDefault();
		event.returnValue = "";
	}, []);

	useWindowEvent("beforeunload", handleBeforeUnload);
}
