export declare const DESKTOP_RESOURCE_PATHS: readonly string[];
export declare const WINDOWS_ADMISSION_ISOLATION_PATH: "runtime/admission-isolation.node";
export declare const WINDOWS_CREDENTIAL_HELPER_PATH: "runtime/dist/credential-store-windows.ps1";
export declare function desktopResourcePathsForPlatform(
	platform: string,
	options?: { legacyWindows?: boolean; legacyAdmissionIsolation?: boolean },
): readonly string[];
