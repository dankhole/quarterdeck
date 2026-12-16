/**
 * Flex basis for the resizable side panel (All tasks, Projects, Tasks, Commit).
 * Keep the panel readable independently of the main-window design targets.
 * Even at 1280px, the default 15% alone would leave only 192px.
 */
export const SIDE_PANEL_MIN_WIDTH = "14rem";
/** Aim for about 248px at the fully supported 1440px width, with a 14rem floor. */
const SIDE_PANEL_PREFERRED_WIDTH = "clamp(14rem, 17vw, 15.5rem)";

export function sidePanelFlexBasis(percent: string): string {
	return `0 0 max(${SIDE_PANEL_PREFERRED_WIDTH}, ${percent})`;
}
