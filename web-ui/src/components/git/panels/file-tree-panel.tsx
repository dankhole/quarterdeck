import * as ContextMenu from "@radix-ui/react-context-menu";
import { ChevronDown, ChevronRight, FileText, Folder, FolderOpen } from "lucide-react";
import { type CSSProperties, useMemo, useState } from "react";
import { FileRowName } from "@/components/git/file-row-name";
import { FileContextMenuItems } from "@/components/git/panels/context-menu-utils";
import { FILE_CHANGE_MARKERS } from "@/components/git/panels/file-change-marker";
import { REPOSITORY_FILE_LETTER_CLASS, REPOSITORY_TREE_ROW_CLASS } from "@/components/git/repository-toolbar-styles";
import { cn } from "@/components/ui/cn";
import type { FileNavigation } from "@/hooks/git/use-git-navigation";
import type { RuntimeWorkdirFileChange, RuntimeWorkdirFileStatus } from "@/runtime/types";
import { buildFileTree, type FileTreeNode } from "@/utils/file-tree";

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
	const badge = fileStats ? FILE_CHANGE_MARKERS[fileStats.status] : undefined;

	const rowButton = (
		<button
			type="button"
			className={cn(
				REPOSITORY_TREE_ROW_CLASS,
				"relative [&>svg]:shrink-0 [&>svg]:text-file-row-icon",
				isSelected && "kb-file-tree-row-selected kb-selection-marker",
			)}
			style={
				{
					"--nav-row-indent": `${depth * 14}px`,
					paddingInlineStart: "calc(var(--nav-row-indent) + 8px)",
				} as CSSProperties
			}
			aria-current={isSelected || undefined}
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
					{isExpanded ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
					{isExpanded ? <FolderOpen size={14} /> : <Folder size={14} />}
				</>
			) : (
				<>
					<span className="w-3.5 shrink-0" aria-hidden />
					{badge ? (
						<span className={cn(REPOSITORY_FILE_LETTER_CLASS, badge.className)}>{badge.letter}</span>
					) : (
						<FileText size={14} aria-hidden />
					)}
				</>
			)}
			<span className="min-w-0 flex-1 truncate" title={node.path}>
				{isDirectory ? node.name : <FileRowName name={node.name} path={node.path} />}
			</span>
			{fileStats ? (
				<span className="flex shrink-0 items-center gap-1 font-mono text-[11px]">
					{fileStats.added > 0 ? <span className="text-readable-status-green">+{fileStats.added}</span> : null}
					{fileStats.removed > 0 ? <span className="text-readable-status-red">−{fileStats.removed}</span> : null}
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
		<div className="flex min-h-0 min-w-0 flex-col bg-tree" style={{ flex: panelFlex ?? "0.6 1 0" }}>
			<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 py-2">
				{tree.length === 0 ? (
					<div className="kb-empty-state-center">
						<div className="flex flex-col items-center justify-center gap-3 py-12 text-text-secondary">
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
