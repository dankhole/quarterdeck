import * as Popover from "@radix-ui/react-popover";
import { Gauge, X } from "lucide-react";
import { useEffect, useId, useReducer, useState } from "react";
import { topBarIconClass } from "@/components/app/top-bar-control-styles";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import { type TaskUsageTarget, useTaskUsage } from "@/hooks/terminal/use-task-usage";
import type { MainViewId } from "@/resize/use-card-detail-layout";
import type { RuntimeAgentId } from "@/runtime/types";

interface TaskUsageControlProps extends TaskUsageTarget {
	taskCreatedAt: number;
	agent: RuntimeAgentId | null;
	mainView: MainViewId;
}

const numberFormat = new Intl.NumberFormat();
const percentFormat = new Intl.NumberFormat(undefined, { style: "percent", maximumSignificantDigits: 3 });
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

function UsageTimestamp({
	timestamp,
	label,
	className,
}: {
	timestamp?: number | null;
	label: string;
	className: string;
}) {
	if (timestamp == null) return null;
	const date = new Date(timestamp);
	if (!Number.isFinite(date.getTime())) return null;
	return (
		<p className={className}>
			{label} <time dateTime={date.toISOString()}>{dateFormat.format(date)}</time>
		</p>
	);
}

function PiUsage({ target }: { target: TaskUsageTarget }) {
	const result = useTaskUsage(target, "pi");
	const usage = result?.agent === "pi" ? result : null;
	const context = usage?.context;
	const tokens = usage?.tokens;
	const emptyLabel = result === null ? "Unavailable" : "Unknown";

	return (
		<>
			<div>
				<h3 className="text-sm font-semibold">Pi context</h3>
				{context ? (
					<p className="mt-1 text-sm">
						{numberFormat.format(context.tokens)} / {numberFormat.format(context.window)} tokens
					</p>
				) : (
					<p className="mt-1 text-sm text-text-secondary">{emptyLabel}</p>
				)}
			</div>
			<div className="mt-4 border-t border-border pt-3">
				<h3 className="flex items-baseline gap-2 text-sm font-semibold">
					Pi session tokens <span className="text-xs font-normal text-text-secondary">Partial</span>
				</h3>
				{tokens ? (
					<dl className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm">
						<div className="flex items-baseline gap-1.5">
							<dt className="text-text-secondary">Input</dt>
							<dd>{numberFormat.format(tokens.input)}</dd>
						</div>
						<div className="flex items-baseline gap-1.5">
							<dt className="text-text-secondary">Output</dt>
							<dd>{numberFormat.format(tokens.output)}</dd>
						</div>
					</dl>
				) : (
					<p className="mt-1 text-sm text-text-secondary">{emptyLabel}</p>
				)}
				<p className="mt-2 text-xs leading-relaxed text-text-secondary">
					Foreground assistant only. Excludes workers, cache tokens, and summary or compaction tokens.
				</p>
			</div>
			<UsageTimestamp
				label="Last refreshed"
				timestamp={usage?.observedAt}
				className="mt-3 text-xs text-text-secondary"
			/>
		</>
	);
}

function quotaWindowLabel(minutes: number | undefined): string {
	if (minutes === undefined) return "Quota window";
	const [value, unit] =
		minutes % 1440 === 0
			? [minutes / 1440, "day"]
			: minutes % 60 === 0
				? [minutes / 60, "hour"]
				: [minutes, "minute"];
	return `${numberFormat.format(value)} ${unit}${value === 1 ? "" : "s"}`;
}

function CodexQuotaReading({ target }: { target: TaskUsageTarget }) {
	const result = useTaskUsage(target, "codex");
	const quota = result?.agent === "codex" ? result.quota : null;
	const now = Date.now();
	const windows = (quota?.state !== "unavailable" ? quota?.windows : undefined)?.filter(
		(window) => window.resetsAt === undefined || window.resetsAt > now,
	);
	const nextReset = Math.min(...(windows ?? []).map((window) => window.resetsAt ?? Infinity));
	const [resetRevision, update] = useReducer((revision: number) => revision + 1, 0);

	useEffect(() => {
		if (!Number.isFinite(nextReset)) return;
		// Remove expired windows at reset, not when the next quota refresh happens to finish.
		const timer = setTimeout(update, Math.max(1, Math.min(nextReset - Date.now(), 2_147_483_647)));
		return () => clearTimeout(timer);
	}, [nextReset, resetRevision]);

	if (result === undefined) return <p className="mt-3 text-sm text-text-secondary">Checking quota…</p>;
	if (!quota || quota.state === "unavailable") return <p className="mt-3 text-sm text-text-secondary">Unavailable</p>;

	return (
		<>
			{quota.state === "stale" ? <p className="mt-3 text-xs text-status-orange">Stale</p> : null}
			{windows?.length ? (
				<ul className="mt-2 divide-y divide-border">
					{windows.map((window, index) => (
						<li key={`${window.durationMinutes}:${index}`} className="py-1.5 text-sm">
							<div className="flex flex-wrap justify-between gap-x-3">
								<span className="font-medium">{quotaWindowLabel(window.durationMinutes)}</span>
								<span>{percentFormat.format((100 - window.usedPercent) / 100)} left</span>
							</div>
							<UsageTimestamp
								label="Resets"
								timestamp={window.resetsAt}
								className="mt-0.5 text-xs text-text-secondary"
							/>
						</li>
					))}
				</ul>
			) : (
				<p className="mt-2 text-sm text-text-secondary">No current quota windows</p>
			)}
			<UsageTimestamp
				label="Last refreshed"
				timestamp={quota.observedAt}
				className="mt-3 text-xs text-text-secondary"
			/>
		</>
	);
}

function CodexQuota({ target }: { target: TaskUsageTarget }) {
	const [enabled, setEnabled] = useState(false);

	return (
		<>
			<h3 className="text-sm font-semibold">Codex CLI account quota</h3>
			<p className="mt-1 text-xs text-text-secondary">Account-wide, not specific to this task.</p>
			{target.sessionInstanceId ? (
				<label className="mt-3 flex w-fit items-center gap-2 text-sm">
					<input
						type="checkbox"
						className="size-4 shrink-0 cursor-pointer accent-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
						checked={enabled}
						onChange={(event) => setEnabled(event.currentTarget.checked)}
					/>
					Show and refresh account quota
				</label>
			) : (
				<p className="mt-3 text-sm text-text-secondary">Unavailable without a task session</p>
			)}
			{enabled && target.sessionInstanceId ? <CodexQuotaReading target={target} /> : null}
		</>
	);
}

export function TaskUsageControl(props: TaskUsageControlProps) {
	const { projectId, taskId, taskCreatedAt, sessionInstanceId, agent, mainView } = props;
	const headingId = useId();
	// Replacing the scope closes the panel and drops both the reader and per-open consent.
	const scopeKey = JSON.stringify([projectId, taskId, taskCreatedAt, sessionInstanceId, agent, mainView]);

	return (
		<Popover.Root key={scopeKey}>
			<Tooltip side="bottom" content="Usage">
				<Popover.Trigger asChild>
					<Button
						variant="ghost"
						size="sm"
						icon={<Gauge size={16} aria-hidden="true" />}
						aria-label="Usage"
						className={cn(topBarIconClass, "aria-expanded:bg-surface-3 aria-expanded:text-text-primary")}
					/>
				</Popover.Trigger>
			</Tooltip>
			<Popover.Portal>
				<Popover.Content
					aria-labelledby={headingId}
					align="end"
					side="bottom"
					sideOffset={5}
					collisionPadding={8}
					sticky="always"
					className="z-50 max-h-(--radix-popover-content-available-height) w-80 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-lg border border-border bg-surface-2 p-3 text-text-primary tabular-nums shadow-lg"
				>
					<div className="mb-2 flex items-center justify-between gap-2">
						<h2 id={headingId} className="text-sm font-semibold">
							Usage
						</h2>
						<Popover.Close asChild>
							<Button
								variant="ghost"
								size="sm"
								icon={<X size={14} aria-hidden="true" />}
								aria-label="Close usage"
							/>
						</Popover.Close>
					</div>
					{agent === "pi" ? (
						<PiUsage target={props} />
					) : agent === "codex" ? (
						<CodexQuota target={props} />
					) : (
						<p className="text-sm text-text-secondary">
							{agent === "claude" ? "Unavailable for Claude" : "Unavailable"}
						</p>
					)}
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
