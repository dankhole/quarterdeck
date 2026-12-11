import * as ContextMenu from "@radix-ui/react-context-menu";
import { ChevronDown, ChevronRight, FileText, Folder, FolderOpen } from "lucide-react";
import { useMemo, useState } from "react";
import { FileContextMenuItems } from "@/components/git/panels/context-menu-utils";
import type { FileNavigation } from "@/hooks/git/use-git-navigation";
import type { RuntimeWorkdirFileChange, RuntimeWorkdirFileStatus } from "@/runtime/types";
import { buildFileTree, type FileTreeNode } from "@/utils/file-tree";

const STATUS_BADGE: Record<RuntimeWorkdirFileStatus, { letter: string; className: string }> = {
	modified: { letter: "M", className: "text-status-blue" },
	added: { letter: "A", className: "text-status-green" },
	deleted: { letter: "D", className: "text-status-red" },
	renamed: { letter: "R", className: "text-status-orange" },
	copied: { letter: "C", className: "text-status-blue" },
	untracked: { letter: "U", className: "text-text-secondary" },
	conflicted: { letter: "!", className: "text-status-orange" },
	unknown: { letter: "?", className: "text-text-tertiary" },
};

interface FileDiffStats {
	added: number;
	removed: number;
	status: RuntimeWorkdirFileStatus;
}

function FileTreeRow({
	node,
	depth,
	selectedPath,
	onSelectPath,
	diffStatsByPath,
	navigateToFile,
	collapsedDirs,
	onToggleDirectory,
}: {
	node: FileTreeNode;
	depth: number;
	selectedPath: string | null;
	onSelectPath: (path: string) => void;
	diffStatsByPath: Record<string, FileDiffStats>;
	navigateToFile?: (nav: FileNavigation) => void;
	collapsedDirs: ReadonlySet<string>;
	onToggleDirectory: (path: string) => void;
}): React.ReactElement {
	const isDirectory = node.type === "directory";
	const isExpanded = isDirectory && !collapsedDirs.has(node.path);
	const isSelected = !isDirectory && node.path === selectedPath;
	const fileStats = !isDirectory ? diffStatsByPath[node.path] : undefined;
	const rowClassName = `kb-file-tree-row${isDirectory ? " kb-file-tree-row-directory" : ""}${isSelected ? " kb-file-tree-row-selected" : ""}`;
	const addedStatClassName = isSelected ? "text-selection-foreground" : "text-status-green";
	const removedStatClassName = isSelected ? "text-selection-foreground" : "text-status-red";

	const rowButton = (
		<button
			type="button"
			className={rowClassName}
			style={{ paddingLeft: depth * 12 + 8 }}
			aria-expanded={isDirectory ? isExpanded : undefined}
			onClick={() => {
				if (isDirectory) {
					onToggleDirectory(node.path);
				} else {
					onSelectPath(node.path);
				}
			}}
		>
			{isDirectory ? (
				<>
					{isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
					{isExpanded ? <FolderOpen size={14} /> : <Folder size={14} />}
				</>
			) : (
				<FileText size={14} />
			)}
			<span className="truncate">{node.name}</span>
			{fileStats ? (
				<span
					className="font-mono"
					style={{ marginLeft: "auto", fontSize: 10, display: "flex", gap: 4, alignItems: "center" }}
				>
					<span className={isSelected ? "text-selection-foreground" : STATUS_BADGE[fileStats.status].className}>
						{STATUS_BADGE[fileStats.status].letter}
					</span>
					{fileStats.added > 0 ? <span className={addedStatClassName}>+{fileStats.added}</span> : null}
					{fileStats.removed > 0 ? <span className={removedStatClassName}>-{fileStats.removed}</span> : null}
				</span>
			) : null}
		</button>
	);

	return (
		<div>
			{isDirectory ? (
				rowButton
			) : (
				<ContextMenu.Root>
					<ContextMenu.Trigger asChild>{rowButton}</ContextMenu.Trigger>
					<ContextMenu.Portal>
						<FileContextMenuItems fileName={node.name} filePath={node.path} navigateToFile={navigateToFile} />
					</ContextMenu.Portal>
				</ContextMenu.Root>
			)}
			{isExpanded && node.children.length > 0 ? (
				<div>
					{node.children.map((child) => (
						<FileTreeRow
							key={child.path}
							node={child}
							depth={depth + 1}
							collapsedDirs={collapsedDirs}
							onToggleDirectory={onToggleDirectory}
							selectedPath={selectedPath}
							onSelectPath={onSelectPath}
							diffStatsByPath={diffStatsByPath}
							navigateToFile={navigateToFile}
						/>
					))}
				</div>
			) : null}
		</div>
	);
}

export function FileTreePanel({
	projectFiles,
	selectedPath,
	onSelectPath,
	panelFlex,
	navigateToFile,
	collapsedDirectories,
	onCollapsedDirectoriesChange,
}: {
	projectFiles: RuntimeWorkdirFileChange[] | null;
	selectedPath: string | null;
	onSelectPath: (path: string) => void;
	panelFlex?: string;
	navigateToFile?: (nav: FileNavigation) => void;
	collapsedDirectories?: ReadonlySet<string>;
	onCollapsedDirectoriesChange?: (directories: ReadonlySet<string>) => void;
}): React.ReactElement {
	const [localCollapsedDirs, setLocalCollapsedDirs] = useState<ReadonlySet<string>>(() => new Set());
	const collapsedDirs = collapsedDirectories ?? localCollapsedDirs;
	const toggleDirectory = (path: string) => {
		const next = new Set(collapsedDirs);
		if (next.has(path)) next.delete(path);
		else next.add(path);
		if (onCollapsedDirectoriesChange) onCollapsedDirectoriesChange(next);
		else setLocalCollapsedDirs(next);
	};
	const referencedPaths = useMemo(() => {
		return projectFiles?.map((file) => file.path) ?? [];
	}, [projectFiles]);
	const tree = useMemo(() => buildFileTree(referencedPaths), [referencedPaths]);
	const diffStatsByPath = useMemo(() => {
		const stats: Record<string, FileDiffStats> = {};
		for (const file of projectFiles ?? []) {
			stats[file.path] = {
				added: file.additions,
				removed: file.deletions,
				status: file.status,
			};
		}
		return stats;
	}, [projectFiles]);

	return (
		<div
			style={{
				display: "flex",
				flex: panelFlex ?? "0.6 1 0",
				flexDirection: "column",
				minWidth: 0,
				minHeight: 0,
				background: "var(--color-surface-0)",
			}}
		>
			<div style={{ flex: "1 1 0", minHeight: 0, overflowY: "auto", overscrollBehavior: "contain", padding: 8 }}>
				{tree.length === 0 ? (
					<div className="kb-empty-state-center">
						<div className="flex flex-col items-center justify-center gap-3 py-12 text-text-tertiary">
							<FolderOpen size={40} />
						</div>
					</div>
				) : (
					<div>
						{tree.map((node) => (
							<FileTreeRow
								key={node.path}
								node={node}
								depth={0}
								collapsedDirs={collapsedDirs}
								onToggleDirectory={toggleDirectory}
								selectedPath={selectedPath}
								onSelectPath={onSelectPath}
								diffStatsByPath={diffStatsByPath}
								navigateToFile={navigateToFile}
							/>
						))}
					</div>
				)}
			</div>
		</div>
	);
}
