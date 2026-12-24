import type { KeyboardEvent } from "react";

// A key held while opening a picker must not also launch the newly focused command.
export function preventRepeatedActivation(event: KeyboardEvent<HTMLElement>): void {
	if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
}
