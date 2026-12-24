import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";

/** xterm's fit addon clamps to at least one row, even when no full cell fits. */
export function fitTerminalToContainer(
	terminal: Terminal,
	fitAddon: FitAddon,
	container: HTMLElement | null,
): DOMRect | null {
	const screen = terminal.element?.querySelector(".xterm-screen");
	if (!container || !screen) return null;
	const bounds = container.getBoundingClientRect();
	const screenBounds = screen.getBoundingClientRect();
	// The rendered screen has xterm's grid dimensions, including line-height and
	// device-scale rounding. Unlike the container, it does not shrink with the pane.
	const cellWidth = screenBounds.width / terminal.cols;
	const cellHeight = screenBounds.height / terminal.rows;
	if (
		!Number.isFinite(cellWidth) ||
		cellWidth <= 0 ||
		!Number.isFinite(cellHeight) ||
		cellHeight <= 0 ||
		!Number.isFinite(bounds.width) ||
		!Number.isFinite(bounds.height) ||
		bounds.width < cellWidth ||
		bounds.height < cellHeight
	)
		return null;
	fitAddon.fit();
	return bounds;
}
