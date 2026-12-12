/**
 * Flex basis for the resizable side panel (All tasks, Projects, Tasks, Commit).
 * The saved ratio scales with the window, but never below a readable floor: at
 * 880 px the default 15% would leave about 130 px, which truncates task titles,
 * project names and the commit form to a few characters.
 */
export const SIDE_PANEL_MIN_WIDTH = "14rem";
/** The mockup's width at a 1440 px window: 248 px. Narrow windows use the 14rem floor. */
const SIDE_PANEL_PREFERRED_WIDTH = "clamp(14rem, 17vw, 15.5rem)";

export function sidePanelFlexBasis(percent: string): string {
	return `0 0 max(${SIDE_PANEL_PREFERRED_WIDTH}, ${percent})`;
}
