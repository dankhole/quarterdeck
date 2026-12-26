import { type SetStateAction, useCallback, useState } from "react";

interface SearchSelection {
	selectedIndex: number;
	isHoverSelection: boolean;
	setSelectedIndex: (value: SetStateAction<number>) => void;
	hoverIndex: (index: number) => void;
}

/** Highlights synchronously for both inputs, while allowing a hover-only preview delay. */
export function useSearchSelection(initialIndex: number): SearchSelection {
	const [selection, setSelection] = useState({ selectedIndex: initialIndex, isHoverSelection: false });
	const setSelectedIndex = useCallback((value: SetStateAction<number>) => {
		setSelection((previous) => {
			const selectedIndex = typeof value === "function" ? value(previous.selectedIndex) : value;
			if (selectedIndex === previous.selectedIndex && !previous.isHoverSelection) return previous;
			return { selectedIndex, isHoverSelection: false };
		});
	}, []);
	const hoverIndex = useCallback((selectedIndex: number) => {
		setSelection((previous) =>
			selectedIndex === previous.selectedIndex ? previous : { selectedIndex, isHoverSelection: true },
		);
	}, []);
	return { ...selection, setSelectedIndex, hoverIndex };
}
