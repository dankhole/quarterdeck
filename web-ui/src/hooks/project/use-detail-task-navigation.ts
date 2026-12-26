import type { Dispatch, SetStateAction } from "react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { findCardSelection } from "@/state/board-state";
import type { BoardData, CardSelection } from "@/types";
import {
	buildProjectPathname,
	buildTaskSearchParam,
	parseProjectIdFromPathname,
	parseTaskIdFromSearch,
} from "@/utils/app-utils";
import { useWindowEvent } from "@/utils/react-use";

interface UseDetailTaskNavigationInput {
	board: BoardData;
	currentProjectId: string | null;
	navigationProjectId?: string | null;
	boardProjectId: string | null;
	hasReceivedSnapshot: boolean;
	isProjectMetadataPending: boolean;
	isTaskDestinationPending?: boolean;
}

export interface UseDetailTaskNavigationResult {
	selectedTaskId: string | null;
	selectedCard: CardSelection | null;
	setSelectedTaskId: Dispatch<SetStateAction<string | null>>;
}

type ScopedSelection = { projectId: string | null; taskId: string };

/** The task selection and URL belong to a project, not just a board-local task ID. */
export function useDetailTaskNavigation({
	board,
	currentProjectId,
	navigationProjectId = currentProjectId,
	boardProjectId,
	hasReceivedSnapshot,
	isProjectMetadataPending,
	isTaskDestinationPending,
}: UseDetailTaskNavigationInput): UseDetailTaskNavigationResult {
	const [selection, setSelection] = useState<ScopedSelection | null>(() => {
		if (typeof window === "undefined") return null;
		const taskId = parseTaskIdFromSearch(window.location.search);
		// At startup the project may still be resolving. Bind the deep link
		// once the initial project is known, then never move it to another one.
		return taskId ? { projectId: currentProjectId, taskId } : null;
	});
	const latestProjectId = useRef(currentProjectId);
	latestProjectId.current = currentProjectId;
	const popDestination = useRef<{ projectId: string | null; selection: ScopedSelection | null } | null>(null);
	const selectedTaskId =
		selection && (selection.projectId === null || selection.projectId === currentProjectId) ? selection.taskId : null;
	const selectedCard = useMemo(() => {
		if (!selectedTaskId || !currentProjectId || boardProjectId !== currentProjectId) return null;
		return findCardSelection(board, selectedTaskId);
	}, [board, boardProjectId, currentProjectId, selectedTaskId]);

	const setSelectedTaskId = useCallback<Dispatch<SetStateAction<string | null>>>(
		(next) => {
			// A lifecycle completion can still hold the setter from its old scope.
			if (latestProjectId.current !== currentProjectId) return;
			if (typeof next !== "function") popDestination.current = null;
			setSelection((prior) => {
				if (latestProjectId.current !== currentProjectId) return prior;
				if (typeof next === "function" && prior && prior.projectId !== currentProjectId) return prior;
				const previousId = prior?.projectId === currentProjectId ? prior.taskId : null;
				const taskId = typeof next === "function" ? next(previousId) : next;
				if (taskId === null) return null;
				return taskId === previousId ? prior : { projectId: currentProjectId, taskId };
			});
		},
		[currentProjectId],
	);

	useLayoutEffect(() => {
		if (!selection) return;
		if (selection.projectId === null && currentProjectId !== null) {
			setSelection({ ...selection, projectId: currentProjectId });
		} else if (
			!isTaskDestinationPending &&
			selection.projectId !== currentProjectId &&
			selection.projectId !== navigationProjectId &&
			selection !== popDestination.current?.selection
		) {
			setSelection(null);
		} else if (
			boardProjectId === currentProjectId &&
			!isProjectMetadataPending &&
			hasReceivedSnapshot &&
			selection.projectId === currentProjectId &&
			!selectedCard
		) {
			setSelection(null);
		}
	}, [
		selection,
		isTaskDestinationPending,
		currentProjectId,
		navigationProjectId,
		boardProjectId,
		isProjectMetadataPending,
		hasReceivedSnapshot,
		selectedCard,
	]);

	useLayoutEffect(() => {
		if (typeof window === "undefined" || isTaskDestinationPending || currentProjectId !== navigationProjectId) return;
		if (currentProjectId === null && !hasReceivedSnapshot) return;
		const pathname = currentProjectId ? buildProjectPathname(currentProjectId) : "/";
		const currentTaskId = parseTaskIdFromSearch(window.location.search);
		const popped = popDestination.current;
		if (popped) {
			// Popstate owns the address bar until both project and selection
			// have caught up. Their respective handlers can commit separately.
			if (currentProjectId !== popped.projectId || selection !== popped.selection) return;
			popDestination.current = null;
		}
		const sameProject = window.location.pathname === pathname;
		if (sameProject && currentTaskId === selectedTaskId) return;
		const search = buildTaskSearchParam(window.location.search, selectedTaskId);
		const nextUrl = `${pathname}${search}${window.location.hash}`;
		if (selectedTaskId && (!sameProject || !currentTaskId))
			window.history.pushState(window.history.state, "", nextUrl);
		else window.history.replaceState(window.history.state, "", nextUrl);
	}, [
		currentProjectId,
		hasReceivedSnapshot,
		isTaskDestinationPending,
		navigationProjectId,
		selectedTaskId,
		selection,
	]);

	const handlePopState = useCallback(() => {
		const taskId = parseTaskIdFromSearch(window.location.search);
		const projectId = parseProjectIdFromPathname(window.location.pathname) ?? currentProjectId;
		const next = taskId ? { projectId, taskId } : null;
		popDestination.current = { projectId, selection: next };
		setSelection(next);
	}, [currentProjectId]);
	useWindowEvent("popstate", handlePopState);

	return { selectedTaskId, selectedCard, setSelectedTaskId };
}
