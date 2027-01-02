import { createContext, type ReactNode, useContext } from "react";
import { type UseDesktopEnvironmentResult, useDesktopEnvironment } from "@/hooks/settings/use-desktop-environment";

// One native snapshot per approved document. Guarded runtime refresh replaces the document.
const DesktopEnvironmentContext = createContext<UseDesktopEnvironmentResult | null>(null);

export function DesktopEnvironmentProvider({ children }: { children: ReactNode }) {
	const environment = useDesktopEnvironment();
	return <DesktopEnvironmentContext.Provider value={environment}>{children}</DesktopEnvironmentContext.Provider>;
}

export function useDesktopEnvironmentSnapshot() {
	return useContext(DesktopEnvironmentContext)?.snapshot ?? null;
}

export function useDesktopEnvironmentControls() {
	const environment = useContext(DesktopEnvironmentContext);
	if (!environment) throw new Error("Desktop environment controls require DesktopEnvironmentProvider");
	return environment;
}
