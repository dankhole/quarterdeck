/** Additive desktop-only capability; the runtime does not own appearance. */
export interface DesktopAppearanceBridge {
	readonly getClassicStyle: () => boolean;
	readonly onClassicStyleChanged: (listener: (classicStyle: boolean) => void) => () => void;
	/** Only the workspace may change the profile preference. */
	readonly setClassicStyle?: (classicStyle: boolean) => Promise<boolean>;
}
