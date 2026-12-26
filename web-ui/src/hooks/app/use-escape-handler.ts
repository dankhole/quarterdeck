import { useCallback } from "react";
import type { CardSelection } from "@/types";
import { useWindowEvent } from "@/utils/react-use";

interface UseEscapeHandlerInput {
	isGitHistoryOpen: boolean;
	closeGitHistory: () => void;
	selectedCard: CardSelection | null;
	cancelTaskDestination?: () => boolean;
	setSelectedTaskId: (id: string | null) => void;
	onNavigate?: () => void;
}

/**
 * Unified Escape key handler:
 * 1. If git history is open → close it
 * 2. If a task is selected (and not typing) → deselect it
 */
export function useEscapeHandler({
	isGitHistoryOpen,
	closeGitHistory,
	selectedCard,
	cancelTaskDestination,
	setSelectedTaskId,
	onNavigate,
}: UseEscapeHandlerInput): void {
	const handleEscapeKeydown = useCallback(
		(event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			// Skip if inside a dialog
			if (event.target instanceof Element && event.target.closest("[role='dialog']")) return;

			// 1. Git history open → close it (home or task context)
			if (isGitHistoryOpen) {
				event.preventDefault();
				onNavigate?.();
				closeGitHistory();
				return;
			}

			const isTyping =
				event.target instanceof HTMLElement &&
				(event.target.tagName === "INPUT" || event.target.tagName === "TEXTAREA" || event.target.isContentEditable);
			if (isTyping) return;

			if (cancelTaskDestination?.()) {
				event.preventDefault();
				return;
			}

			// 2. Task selected → deselect
			if (selectedCard) {
				event.preventDefault();
				onNavigate?.();
				setSelectedTaskId(null);
				return;
			}
		},
		[cancelTaskDestination, closeGitHistory, isGitHistoryOpen, onNavigate, selectedCard, setSelectedTaskId],
	);
	useWindowEvent("keydown", handleEscapeKeydown);
}
