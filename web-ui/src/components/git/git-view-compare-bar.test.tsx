// @vitest-environment node

import type { ComponentProps, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CompareBar } from "./git-view-compare-bar";

const branchPicker = vi.hoisted(() => vi.fn());
vi.mock("@/components/git/panels/branch-selector-popover", () => ({
	BranchPillTrigger: ({ label, ...props }: ComponentProps<"button"> & { label: string }) => (
		<button type="button" {...props}>
			{label}
		</button>
	),
	BranchSelectorPopover: (props: { trigger: ReactNode }) => {
		branchPicker(props);
		return props.trigger;
	},
}));

const compareProps: ComponentProps<typeof CompareBar> = {
	sourceRef: "feature/source",
	targetRef: "feature/target",
	isBrowsing: false,
	hasOverride: false,
	branches: [{ name: "feature/nested/example", type: "branch", hash: "abc123", isHead: false }],
	worktreeBranches: new Map([["feature/busy", "/tmp/worktree"]]),
	pinnedBranches: ["feature/pinned"],
	includeUncommitted: false,
	threeDotDiff: false,
	onSourceRefChange: vi.fn(),
	onTargetRefChange: vi.fn(),
	onResetToDefaults: vi.fn(),
	onIncludeUncommittedChange: vi.fn(),
	onThreeDotDiffChange: vi.fn(),
};

describe("CompareBar", () => {
	beforeEach(() => vi.clearAllMocks());

	it.each([undefined, false, true])(
		"passes grouping %s to both pickers without losing selection or pin capabilities",
		(groupBranchesByFolder) => {
			const onTogglePinBranch = vi.fn();
			const markup = renderToStaticMarkup(
				<CompareBar
					{...compareProps}
					groupBranchesByFolder={groupBranchesByFolder}
					onTogglePinBranch={onTogglePinBranch}
				/>,
			);
			expect(branchPicker).toHaveBeenCalledTimes(2);
			for (const [picker] of branchPicker.mock.calls) {
				expect(picker).toMatchObject({
					groupBranchesByFolder: groupBranchesByFolder ?? false,
					branches: compareProps.branches,
					worktreeBranches: compareProps.worktreeBranches,
					pinnedBranches: compareProps.pinnedBranches,
					onTogglePinBranch,
					disableContextMenu: true,
				});
			}
			const target = branchPicker.mock.calls[0]?.[0];
			const source = branchPicker.mock.calls[1]?.[0];
			expect(target.currentBranch).toBe("feature/target");
			expect(source.currentBranch).toBe("feature/source");
			target.onSelectBranchView("upstream/feature/nested/target");
			source.onSelectBranchView("origin/feature/nested/source");
			expect(compareProps.onTargetRefChange).toHaveBeenCalledWith("upstream/feature/nested/target");
			expect(compareProps.onSourceRefChange).toHaveBeenCalledWith("origin/feature/nested/source");
			expect(markup).toContain("Select target branch: feature/target");
			expect(markup).toContain("Select source branch: feature/source");
		},
	);

	it.each([
		[false, false, "feature/target", "feature/source"],
		[true, false, "the merge base of feature/target and feature/source", "feature/source"],
		[false, true, "feature/target", "the working copy"],
		[true, true, "the merge base of feature/target and HEAD", "the working copy"],
	])(
		"describes the actual range with branch changes %s and uncommitted work %s",
		(threeDotDiff, includeUncommitted, from, to) => {
			const markup = renderToStaticMarkup(
				<CompareBar {...compareProps} threeDotDiff={threeDotDiff} includeUncommitted={includeUncommitted} />,
			);
			expect(markup).toContain(`Changes from ${from} to ${to}.`);
			expect(markup.includes(">Merge base with<")).toBe(threeDotDiff);
			expect(markup.includes(">Working copy<")).toBe(includeUncommitted);
			expect(markup.indexOf('aria-label="Comparison controls"')).toBeLessThan(markup.indexOf("Only branch changes"));
			expect(markup.indexOf(">feature/target</button>")).toBeLessThan(markup.indexOf(">feature/source</button>"));
			if (includeUncommitted) {
				expect(markup.indexOf(">Working copy<")).toBeLessThan(markup.indexOf(">Source branch<"));
			}
		},
	);
});
