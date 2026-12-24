import { type RefObject, useLayoutEffect, useState } from "react";
import type { SidebarId } from "@/resize/use-card-detail-layout";

// Limit an explicitly chosen right dock; preserving existing terminal columns
// requires a bottom dock, not an estimate of how many columns may fit.
const WORKSPACE_WIDTH_RESERVE = 900;
const DIVIDER_WIDTH = 1;
const AGENT_VIEWPORT = '[role="region"][aria-label="Agent terminal"] .kb-terminal-container';
const AUXILIARY_PANE = 'section[aria-label="Task terminals"]';
const HOME_PANE = 'section[aria-label="Home terminal"]';
const TERMINAL_PANES = `${AGENT_VIEWPORT}, ${AUXILIARY_PANE}, ${HOME_PANE}`;
const LAYOUT_NODES = `${TERMINAL_PANES}, .kb-terminal-container, .kb-sidebar-rail, .kb-sidebar-header`;

interface DiagnosticsDockLayout {
	widthBudget: number;
	hasTerminal: boolean;
	hasSplitTerminal: boolean;
}

const INITIAL_LAYOUT: DiagnosticsDockLayout = { widthBudget: 0, hasTerminal: false, hasSplitTerminal: false };

function containsLayoutNode(node: Node): boolean {
	return node instanceof Element && (node.matches(LAYOUT_NODES) || node.querySelector(LAYOUT_NODES) !== null);
}

export function useDiagnosticsDockLayout(
	panelRef: RefObject<HTMLDivElement | null>,
	sidebar: SidebarId | null,
): DiagnosticsDockLayout {
	const [layout, setLayout] = useState(INITIAL_LAYOUT);
	useLayoutEffect(() => {
		const workspace = panelRef.current?.closest(".kb-workspace");
		if (!workspace) return;
		let observed = new Set<Element>();
		const measure = () => {
			const rail = workspace.querySelector(".kb-sidebar-rail");
			const sidebarHeader = sidebar ? workspace.querySelector(".kb-sidebar-header") : null;
			// Find workspace mounts, not xterm's reusable hosts in the body-level parking root.
			const panes = [...workspace.querySelectorAll(TERMINAL_PANES)];
			const targets = new Set([workspace, ...panes]);
			if (rail) targets.add(rail);
			if (sidebarHeader) targets.add(sidebarHeader);
			for (const target of observed) if (!targets.has(target)) resizeObserver.unobserve(target);
			for (const target of targets) if (!observed.has(target)) resizeObserver.observe(target);
			observed = targets;

			const visiblePanes = panes.filter(
				(pane) => !pane.closest("[hidden], [inert]") && pane.getClientRects().length,
			);
			const agentStack = visiblePanes
				.find((pane) => pane.matches(AGENT_VIEWPORT))
				?.closest(".kb-task-terminal-stack");
			const hasSplitTerminal = Boolean(
				agentStack && visiblePanes.some((pane) => pane.matches(AUXILIARY_PANE) && agentStack.contains(pane)),
			);
			const { left, right } = workspace.getBoundingClientRect();
			const workStart = Math.max(
				left,
				rail?.getBoundingClientRect().right ?? left,
				sidebarHeader?.getBoundingClientRect().right ?? left,
			);
			const widthBudget = Math.floor(right - workStart - WORKSPACE_WIDTH_RESERVE - DIVIDER_WIDTH);
			const hasTerminal = visiblePanes.length > 0;
			setLayout((current) =>
				current.widthBudget === widthBudget &&
				current.hasTerminal === hasTerminal &&
				current.hasSplitTerminal === hasSplitTerminal
					? current
					: { widthBudget, hasTerminal, hasSplitTerminal },
			);
		};
		const resizeObserver = new ResizeObserver(measure);
		const mutationObserver = new MutationObserver((records) => {
			if (
				records.some((record) =>
					record.type === "attributes"
						? containsLayoutNode(record.target)
						: [...record.addedNodes, ...record.removedNodes].some(containsLayoutNode),
				)
			) {
				measure();
			}
		});
		measure();
		mutationObserver.observe(workspace, {
			childList: true,
			subtree: true,
			attributes: true,
			attributeFilter: ["hidden", "inert"],
		});
		return () => {
			resizeObserver.disconnect();
			mutationObserver.disconnect();
		};
	}, [panelRef, sidebar]);
	return layout;
}
