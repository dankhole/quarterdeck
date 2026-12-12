import type { WorkLimits, WorkSchedule } from "@runtime-contract";
import { CheckField, fieldGrid, helpText, NumberField, TextField, WorkGroup } from "./fields";

const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const intervals = [
	["slackMinutes", "Slack check interval (minutes)", 1440],
	["jiraMinutes", "Jira check interval (minutes)", 1440],
	["pullRequestMinutes", "Pull request check interval (minutes)", 1440],
	["jenkinsMinutes", "Jenkins check interval (minutes)", 1440],
	["pagerdutyMinutes", "PagerDuty check interval (minutes)", 1440],
	["datadogMinutes", "Datadog check interval (minutes)", 1440],
	["outlookMinutes", "Outlook check interval (minutes)", 1440],
	["backgroundSlowdown", "Background interval multiplier", 12],
	["initialLookbackHours", "First check lookback (hours)", 720],
] as const;
const limitsFields = [
	["dailyAutomaticRuns", "Automatic runs per day", 0, 10000],
	["maxConcurrentRuns", "Concurrent AI runs", 1, 8],
	["reviewWorktreeCap", "Temporary review worktree limit", 0, 50],
	["reviewWorktreeIdleDays", "Remove idle review worktrees after (days)", 1, 90],
] as const;

export function ScheduleEditor({
	schedule,
	limits,
	practiceMode,
	onScheduleChange,
	onLimitsChange,
	onPracticeChange,
}: {
	schedule: WorkSchedule;
	limits: WorkLimits;
	practiceMode: boolean;
	onScheduleChange: (value: WorkSchedule) => void;
	onLimitsChange: (value: WorkLimits) => void;
	onPracticeChange: (value: boolean) => void;
}) {
	const quiet = schedule.quietHours;
	return (
		<>
			<WorkGroup title="Background checks">
				<p className={helpText}>
					When no window shows Work, check intervals are multiplied by the background multiplier.
				</p>
				<div className={fieldGrid}>
					{intervals.map(([key, label, max]) => (
						<NumberField
							key={key}
							label={label}
							value={schedule[key]}
							min={1}
							max={max}
							onChange={(value) => onScheduleChange({ ...schedule, [key]: value ?? Number.NaN })}
						/>
					))}
				</div>
			</WorkGroup>
			<WorkGroup title="Quiet hours">
				<CheckField
					label="Pause background checks and automatic AI during quiet hours"
					checked={!!quiet}
					onChange={(enabled) =>
						onScheduleChange({
							...schedule,
							quietHours: enabled ? { start: "18:00", end: "09:00", days: [1, 2, 3, 4, 5] } : null,
						})
					}
				/>
				{quiet ? (
					<>
						<div className={fieldGrid}>
							<TextField
								type="time"
								label="From (local time)"
								value={quiet.start}
								onChange={(start) => onScheduleChange({ ...schedule, quietHours: { ...quiet, start } })}
							/>
							<TextField
								type="time"
								label="Until (local time)"
								value={quiet.end}
								onChange={(end) => onScheduleChange({ ...schedule, quietHours: { ...quiet, end } })}
							/>
						</div>
						<div className="flex flex-wrap gap-x-4 gap-y-2">
							{days.map((day, index) => (
								<CheckField
									key={day}
									label={day}
									checked={quiet.days.includes(index)}
									onChange={(checked) =>
										onScheduleChange({
											...schedule,
											quietHours: {
												...quiet,
												days: checked
													? [...quiet.days, index].sort()
													: quiet.days.filter((entry) => entry !== index),
											},
										})
									}
								/>
							))}
						</div>
					</>
				) : null}
			</WorkGroup>
			<WorkGroup title="AI and review limits">
				<p className={helpText}>Daily limits stop automatic runs. You can still request a suggestion yourself.</p>
				<div className={fieldGrid}>
					{limitsFields.map(([key, label, min, max]) => (
						<NumberField
							key={key}
							label={label}
							value={limits[key]}
							min={min}
							max={max}
							onChange={(value) => onLimitsChange({ ...limits, [key]: value ?? Number.NaN })}
						/>
					))}
					<NumberField
						label="Daily automatic cost cap (USD)"
						value={limits.dailyCostCapUsd}
						min={0}
						max={10000}
						step={0.01}
						placeholder="No cap"
						onChange={(dailyCostCapUsd) => onLimitsChange({ ...limits, dailyCostCapUsd })}
					/>
				</div>
			</WorkGroup>
			<CheckField
				label="Practice mode"
				checked={practiceMode}
				description="Approved actions become drafts where supported. Other actions are blocked."
				onChange={onPracticeChange}
			/>
		</>
	);
}
