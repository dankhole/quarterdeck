import { useCallback, useMemo, useState } from "react";
import { usePreferenceStorageEffect } from "@/hooks/settings/use-preference-storage-effect";

import { useLayoutResetEffect } from "@/resize/layout-customizations";
import { clampAtLeast, clampWidthToContainer, readOptionalPersistedResizeNumber } from "@/resize/resize-persistence";
import {
	getResizePreferenceDefaultValue,
	loadResizePreference,
	persistResizePreference,
	type ResizeNumberPreference,
} from "@/resize/resize-preferences";
import { LocalStorageKey } from "@/storage/local-storage-store";
import { useClassicStyle } from "@/theme/classic-style";

export const MIN_GIT_REFS_PANEL_WIDTH = 180;
export const MIN_GIT_COMMITS_PANEL_WIDTH = 260;
export const MIN_GIT_DIFF_PANEL_WIDTH = 340;
export const GIT_HISTORY_SEPARATOR_COUNT = 2;

const REFS_PANEL_WIDTH_PREFERENCE: ResizeNumberPreference = {
	key: LocalStorageKey.GitHistoryRefsPanelWidth,
	defaultValue: 220,
	normalize: (value) => clampAtLeast(value, MIN_GIT_REFS_PANEL_WIDTH, true),
};

const COMMITS_PANEL_WIDTH_PREFERENCE: ResizeNumberPreference = {
	key: LocalStorageKey.GitHistoryCommitsPanelWidth,
	defaultValue: 460,
	normalize: (value) => clampAtLeast(value, MIN_GIT_COMMITS_PANEL_WIDTH, true),
};

export function clampGitRefsPanelWidth(width: number, containerWidth: number, commitsPanelWidth: number): number {
	return clampWidthToContainer({
		width,
		minWidth: MIN_GIT_REFS_PANEL_WIDTH,
		containerWidth,
		reservedWidth: commitsPanelWidth + MIN_GIT_DIFF_PANEL_WIDTH + GIT_HISTORY_SEPARATOR_COUNT,
	});
}

export function clampGitCommitsPanelWidth(width: number, containerWidth: number, refsPanelWidth: number): number {
	return clampWidthToContainer({
		width,
		minWidth: MIN_GIT_COMMITS_PANEL_WIDTH,
		containerWidth,
		reservedWidth: refsPanelWidth + MIN_GIT_DIFF_PANEL_WIDTH + GIT_HISTORY_SEPARATOR_COUNT,
	});
}

export function useGitHistoryLayout({ containerWidth }: { containerWidth: number | null }): {
	commitsPanelWidth: number;
	displayCommitsPanelWidth: number;
	displayRefsPanelWidth: number;
	refsPanelWidth: number;
	setCommitsPanelWidth: (width: number) => void;
	setRefsPanelWidth: (width: number) => void;
} {
	const [refsPanelWidth, setRefsPanelWidthState] = useState(() => loadResizePreference(REFS_PANEL_WIDTH_PREFERENCE));
	usePreferenceStorageEffect(REFS_PANEL_WIDTH_PREFERENCE.key, () =>
		setRefsPanelWidthState(loadResizePreference(REFS_PANEL_WIDTH_PREFERENCE)),
	);
	const classic = useClassicStyle();
	const [storedCommitsWidth, setStoredCommitsWidth] = useState(() =>
		readOptionalPersistedResizeNumber(COMMITS_PANEL_WIDTH_PREFERENCE),
	);
	const commitsPanelWidth =
		storedCommitsWidth ?? (classic ? 360 : getResizePreferenceDefaultValue(COMMITS_PANEL_WIDTH_PREFERENCE));
	usePreferenceStorageEffect(COMMITS_PANEL_WIDTH_PREFERENCE.key, () =>
		setStoredCommitsWidth(readOptionalPersistedResizeNumber(COMMITS_PANEL_WIDTH_PREFERENCE)),
	);

	const setRefsPanelWidth = useCallback((width: number) => {
		setRefsPanelWidthState(persistResizePreference(REFS_PANEL_WIDTH_PREFERENCE, width));
	}, []);

	const setCommitsPanelWidth = useCallback((width: number) => {
		setStoredCommitsWidth(persistResizePreference(COMMITS_PANEL_WIDTH_PREFERENCE, width));
	}, []);

	useLayoutResetEffect(() => {
		setRefsPanelWidthState(getResizePreferenceDefaultValue(REFS_PANEL_WIDTH_PREFERENCE));
		setStoredCommitsWidth(undefined);
	});

	const { displayRefsPanelWidth, displayCommitsPanelWidth } = useMemo(() => {
		if (containerWidth === null || !Number.isFinite(containerWidth)) {
			return {
				displayRefsPanelWidth: refsPanelWidth,
				displayCommitsPanelWidth: commitsPanelWidth,
			};
		}

		const clampedCommitsPanelWidth = clampGitCommitsPanelWidth(commitsPanelWidth, containerWidth, refsPanelWidth);
		const clampedRefsPanelWidth = clampGitRefsPanelWidth(refsPanelWidth, containerWidth, clampedCommitsPanelWidth);

		return {
			displayRefsPanelWidth: clampedRefsPanelWidth,
			displayCommitsPanelWidth: clampedCommitsPanelWidth,
		};
	}, [commitsPanelWidth, containerWidth, refsPanelWidth]);

	return {
		refsPanelWidth,
		commitsPanelWidth,
		displayRefsPanelWidth,
		displayCommitsPanelWidth,
		setRefsPanelWidth,
		setCommitsPanelWidth,
	};
}
