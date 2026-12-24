import type { ReviewTaskWorktreeSnapshot } from "@/types";

export const CARD_TEXT_COLOR = {
	muted: "var(--color-text-tertiary)",
	secondary: "var(--color-text-secondary)",
} as const;

export function shortenBranchName(branch: string): string {
	return branch.replace(/^(?:feature|fix|chore|hotfix|bugfix|release|refactor|feat)\//i, "") || branch;
}

export function taskChangeCounts(snapshot: ReviewTaskWorktreeSnapshot | null | undefined) {
	if (!snapshot?.changedFiles) return null;
	return {
		files: `${snapshot.changedFiles} ${snapshot.changedFiles === 1 ? "file" : "files"}`,
		additions: snapshot.additions ? `+${snapshot.additions}` : null,
		deletions: snapshot.deletions ? `−${snapshot.deletions}` : null,
	};
}
