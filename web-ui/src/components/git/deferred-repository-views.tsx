import { deferSurface } from "@/components/app/deferred-surface";

export const GitView = deferSurface("Git", () => import("@/components/git/git-view").then((m) => m.GitView));
export const FilesView = deferSurface("Files", () => import("@/components/git/files-view").then((m) => m.FilesView));
export const GitHistoryView = deferSurface("Git history", () =>
	import("@/components/git/git-history-view").then((m) => m.GitHistoryView),
);
