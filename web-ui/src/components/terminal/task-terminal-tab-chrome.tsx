import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { MoreHorizontal, Play, Square } from "lucide-react";
import { type ReactNode, useRef } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import type { WorkspaceTerminalPending } from "@/hooks/terminal/task-workspace-tabs";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { arePathIdentitiesEqual, normalizePathIdentity } from "@/utils/path-identity";

export const TASK_TERMINAL_COMPACT_BUTTON = "h-[26px] shrink-0 whitespace-nowrap text-[12.5px]";
export const TASK_TERMINAL_ICON_BUTTON = "size-6 shrink-0 px-0 text-text-secondary [&>svg]:shrink-0";

export function getWorkspaceTerminalStatus(
	summary: RuntimeTaskSessionSummary | null,
	pending: WorkspaceTerminalPending | null,
): WorkspaceTerminalStatus {
	if (pending === "starting") return { label: "Starting…", tone: "neutral" };
	if (pending === "stopping") return { label: "Stopping…", tone: "neutral" };
	if (summary?.pid != null) return { label: "Running", tone: "running" };
	if (!summary?.sessionInstanceId) return { label: "Not started", tone: "neutral" };
	// A signal can give an intentional Stop a nonzero process exit code.
	if (summary.reviewReason === "interrupted" || summary.exitCode == null) return { label: "Stopped", tone: "neutral" };
	return { label: `Exited ${summary.exitCode}`, tone: summary.exitCode === 0 ? "neutral" : "failed" };
}

export interface WorkspaceTerminalStatus {
	label: string;
	tone: "neutral" | "running" | "failed";
}

interface TerminalTabAction {
	label: string;
	disabled?: boolean;
	run: (trigger: HTMLButtonElement) => void;
}

export function TaskTerminalStatusRow({
	status,
	busy,
	command,
	workspacePath,
	projectRootPath,
	details,
	preview,
	onStart,
	onStop,
	stopLabel,
	actions,
}: {
	status: WorkspaceTerminalStatus;
	busy: boolean;
	command?: string | null;
	workspacePath?: string | null;
	projectRootPath?: string | null;
	details?: ReactNode;
	preview?: ReactNode;
	onStart?: () => void;
	onStop?: () => void;
	stopLabel?: string;
	actions?: TerminalTabAction[];
}): React.ReactElement {
	const optionsTrigger = useRef<HTMLButtonElement>(null);
	const path = normalizePathIdentity(workspacePath);
	// macOS may report a physical launch path for these built-in symlinks.
	const normalizeMacAlias = (value: string | null) =>
		value?.replace(/^\/private(?=\/(?:var|tmp|etc)(?:\/|$))/u, "") ?? null;
	const atProjectRoot = arePathIdentitiesEqual(
		normalizeMacAlias(path),
		normalizeMacAlias(normalizePathIdentity(projectRootPath)),
	);
	const label = atProjectRoot ? "project root" : path?.split("/").at(-1);
	return (
		<div className="flex min-h-[34px] shrink-0 items-center gap-x-2.5 gap-y-1 border-b border-border py-[3px] pr-1.5 pl-3.5 @max-[24rem]/workspace-terminals:flex-wrap">
			<div className="flex min-w-0 flex-1 items-center gap-2.5 @max-[24rem]/workspace-terminals:basis-full">
				<span
					role="status"
					className={cn(
						"shrink-0 whitespace-nowrap text-xs font-medium",
						status.tone === "failed"
							? "text-readable-status-red"
							: status.tone === "running"
								? "text-readable-status-green"
								: "kb-meta-text",
					)}
				>
					{status.label}
				</span>{" "}
				{command || label || details ? (
					<div className="flex min-w-0 items-center gap-2.5 font-mono text-[11.5px]/[1.5] kb-meta-text">
						{label && (
							<span className="flex min-w-0 items-center gap-1.5" title={workspacePath ?? undefined}>
								<span aria-hidden="true">·</span> <span className="min-w-0 truncate">{label}</span>
							</span>
						)}
						{command ? (
							<code className="min-w-0 truncate" title={command}>
								{command}
							</code>
						) : null}
						{details}
					</div>
				) : null}
			</div>
			<div className="ml-auto flex min-w-0 max-w-full items-center justify-end gap-x-2.5 gap-y-1 @max-[24rem]/workspace-terminals:flex-wrap">
				{preview}
				{onStop ? (
					<Button
						size="sm"
						className={TASK_TERMINAL_COMPACT_BUTTON}
						icon={<Square size={14} />}
						disabled={busy}
						onClick={onStop}
					>
						{stopLabel ?? "Stop"}
					</Button>
				) : onStart ? (
					<Button
						variant="primary"
						size="sm"
						className={cn(
							TASK_TERMINAL_COMPACT_BUTTON,
							"bg-readable-action font-medium hover:bg-readable-action-hover",
						)}
						icon={<Play size={14} />}
						disabled={busy}
						onClick={onStart}
					>
						Start
					</Button>
				) : null}
				{actions?.length ? (
					<DropdownMenu.Root>
						<Tooltip content="Shell tab options">
							<DropdownMenu.Trigger asChild>
								<Button
									ref={optionsTrigger}
									variant="ghost"
									size="sm"
									className={TASK_TERMINAL_ICON_BUTTON}
									icon={<MoreHorizontal size={14} />}
									aria-label="Shell tab options"
								/>
							</DropdownMenu.Trigger>
						</Tooltip>
						<DropdownMenu.Portal>
							<DropdownMenu.Content
								align="end"
								sideOffset={4}
								className="z-20 min-w-36 max-w-72 rounded-md border border-border-bright bg-surface-2 p-1 text-[13px] shadow-lg"
							>
								{actions.map(({ label, run, disabled }) => (
									<DropdownMenu.Item
										key={label}
										className="cursor-pointer truncate rounded-sm px-2 py-1.5 outline-none focus:bg-surface-3 data-disabled:cursor-default data-disabled:text-text-secondary"
										title={label}
										disabled={disabled}
										onSelect={() => optionsTrigger.current && run(optionsTrigger.current)}
									>
										{label}
									</DropdownMenu.Item>
								))}
							</DropdownMenu.Content>
						</DropdownMenu.Portal>
					</DropdownMenu.Root>
				) : null}
			</div>
		</div>
	);
}
