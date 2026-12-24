import { useEffect, useId, useReducer, useState } from "react";
import { SettingsCheckbox } from "@/components/ui/settings-controls";
import { type TaskUsageTarget, useTaskUsage } from "@/hooks/terminal/use-task-usage";
import type { MainViewId } from "@/resize/use-card-detail-layout";
import type { RuntimeAgentId } from "@/runtime/types";

export interface TaskUsageControlProps extends TaskUsageTarget {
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
	const quotaId = useId();

	return (
		<>
			<h3 className="text-sm font-semibold">Codex CLI account quota</h3>
			<p className="mt-1 text-xs text-text-secondary">Account-wide, not specific to this task.</p>
			{target.sessionInstanceId ? (
				<div className="mt-3 flex items-center gap-2 text-sm">
					<SettingsCheckbox
						id={quotaId}
						checked={enabled}
						onCheckedChange={setEnabled}
						disabled={false}
						className="data-[state=unchecked]:border-card-icon"
					/>
					<label htmlFor={quotaId} className="cursor-pointer">
						Show and refresh account quota
					</label>
				</div>
			) : (
				<p className="mt-3 text-sm text-text-secondary">Unavailable without a task session</p>
			)}
			{enabled && target.sessionInstanceId ? <CodexQuotaReading target={target} /> : null}
		</>
	);
}

export function TaskUsageControl(props: TaskUsageControlProps) {
	if (props.agent === "pi") return <PiUsage target={props} />;
	if (props.agent === "codex") return <CodexQuota target={props} />;
	return (
		<p className="text-sm text-text-secondary">
			{props.agent === "claude" ? "Unavailable for Claude" : "Unavailable"}
		</p>
	);
}
