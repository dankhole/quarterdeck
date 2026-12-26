import { type ReactElement, useId, useState, useSyncExternalStore } from "react";
import { SettingsSwitch } from "@/components/ui/settings-controls";
import { getAppTheme, setAppTheme, subscribeAppTheme } from "@/theme/app-theme";
import {
	normalizeSidebarCardStyle,
	normalizeTaskCardStyle,
	SIDEBAR_CARD_STYLES,
	type SidebarCardStyle,
	setCardListDisplay,
	TASK_CARD_STYLES,
	type TaskCardStyle,
	useCardListDisplay,
} from "@/theme/card-list-display";
import { useClassicStyle } from "@/theme/classic-style";
import { APP_THEMES } from "@/theme/theme-catalog";

const TASK_CARD_STYLE_LABELS: Record<TaskCardStyle, string> = {
	standard: "Standard",
	wash: "Color Wash",
	cast: "Cast",
	dock: "Dock",
};

const SIDEBAR_CARD_STYLE_LABELS: Record<SidebarCardStyle, string> = {
	"vertical-shelf": "Vertical shelf",
	"horizontal-shelf": "Horizontal shelf",
	"corner-cap": "Corner cap",
	"inset-pair": "Inset pair",
};

function CardStyleRow<Style extends string>({
	id,
	label,
	help,
	classic,
	value,
	styles,
	labels,
	normalize,
	onSelect,
}: {
	id: string;
	label: string;
	help: string;
	classic: boolean;
	value: Style;
	styles: readonly Style[];
	labels: Record<Style, string>;
	normalize: (value: unknown) => Style;
	onSelect: (style: Style) => void;
}): ReactElement {
	const helpId = `${id}-help`;
	return (
		<div className="settings-control-row flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border py-3">
			<div className="min-w-0 flex-1 basis-40">
				<label htmlFor={id} className="block text-[13.5px] leading-5 text-text-primary">
					{label}
				</label>
				<p id={helpId} className="m-0 text-xs leading-[18px] text-text-secondary">
					{classic ? "Classic style uses its own card layout. Turn off Classic style to use this setting." : help}
				</p>
			</div>
			<select
				id={id}
				aria-describedby={helpId}
				value={value}
				disabled={classic}
				onChange={(event) => onSelect(normalize(event.currentTarget.value))}
				className={SELECT_CLASS}
			>
				{styles.map((style) => (
					<option key={style} value={style}>
						{labels[style]}
					</option>
				))}
			</select>
		</div>
	);
}

const SELECT_CLASS =
	"h-7 max-w-full rounded-md border border-border-bright bg-surface-2 px-2 text-[13px] text-text-primary focus-visible:outline-2 focus-visible:outline-border-focus";

const CARD_LIST_OPTIONS = [
	{
		id: "showLineCounts",
		label: "Show lines changed",
		description: "Show changed files, additions, and deletions on the Board and in the Tasks sidebar.",
	},
	{
		id: "showAgent",
		label: "Show agent",
		description: "Show agent names on Board and Tasks cards, including Trash. Classic also shows them in Activity.",
	},
	{
		id: "showStatusIcons",
		label: "Show status icons",
		description: "Show status icons on task cards and activity counts in Projects.",
	},
	{
		id: "showNewResultNotifications",
		label: "Show new-result notifications",
		description:
			"Show an eye for unread results on task cards. In the default style, Projects shows the total ready for review in green if any are unread.",
	},
	{
		id: "keepSeenTaskReviewIcon",
		label: "Keep a grey eye on task cards",
		description: "After you view a result, keep a grey eye on its task card in Board, Tasks, and Activity.",
	},
	{
		id: "keepSeenProjectReviewIcon",
		label: "Keep a grey eye on project cards",
		description:
			"In the default style, show a grey review count on project cards and collapsed groups when there are no new results.",
	},
	{
		id: "twoLineTitles",
		label: "Two-line titles",
		description: "Let long titles wrap to a second line in Tasks and Activity. Short titles stay on one line.",
	},
	{
		id: "showProjectLocation",
		label: "Show project location",
		description: "Show the folder path under each name in the Projects sidebar.",
	},
	{
		id: "tintCardsByTask",
		label: "Tint cards by task",
		description: "Give task cards on the Board and in the sidebars their own tint.",
	},
	{
		id: "tintSidebarCards",
		label: "Tint sidebar cards",
		description: "Give task cards in the Tasks and Activity sidebars the same tint as their Board card.",
	},
	{
		id: "recessedCardText",
		label: "Recessed card text",
		description: "Put a darker background behind Board card previews.",
	},
] as const;

const TOOLBAR_AND_TAB_OPTIONS = [
	{
		id: "showNavigationLabels",
		label: "Show navigation labels",
		description: "Show names below the icons in the left rail. Panels and Views stay visible when off.",
	},
	{
		id: "showDiagnosticsButton",
		label: "Show Diagnostics in toolbar menu",
		description: "Add Diagnostics to More toolbar actions. Help → Diagnostics… always opens the panel.",
	},
	{
		id: "showUsageButton",
		label: "Show Usage in toolbar menu",
		description: "Add Usage to More toolbar actions when a task is selected.",
	},
	{
		id: "codeFontForNames",
		label: "Code font for file tabs",
		description: "Use a fixed-width font for open file tabs.",
	},
] as const;

export function AppearanceSection(): ReactElement {
	const id = useId();
	const theme = useSyncExternalStore(subscribeAppTheme, getAppTheme);
	const cardListDisplay = useCardListDisplay();
	const classicStyle = useClassicStyle();
	const setClassicStyle = window.quarterdeckDesktopAppearance?.setClassicStyle;
	const [classicSavePending, setClassicSavePending] = useState(false);
	const [classicSaveFailed, setClassicSaveFailed] = useState(false);
	const [saveFailed, setSaveFailed] = useState(false);
	const [displaySaveFailed, setDisplaySaveFailed] = useState(false);
	const errorId = `${id}-theme-error`;
	const displayErrorId = `${id}-card-list-error`;
	const taskCardStyleId = `${id}-task-card-style`;
	const sidebarCardStyleId = `${id}-sidebar-card-style`;
	const placementId = `${id}-project-activity-placement`;
	const placementHelpId = `${placementId}-help`;
	const renderSwitches = (options: typeof CARD_LIST_OPTIONS | typeof TOOLBAR_AND_TAB_OPTIONS) =>
		options.map(({ id: option, label, description }) => {
			const classicOverride = classicStyle && (option === "twoLineTitles" || option === "showNavigationLabels");
			return (
				<SettingsSwitch
					key={option}
					label={label}
					description={
						classicOverride
							? option === "twoLineTitles"
								? "Classic style uses one-line titles."
								: "Classic style uses an icon-only rail."
							: description
					}
					checked={!classicOverride && cardListDisplay[option]}
					onCheckedChange={(checked) => setDisplaySaveFailed(!setCardListDisplay(option, checked))}
					disabled={(option === "tintSidebarCards" && !cardListDisplay.tintCardsByTask) || classicOverride}
				/>
			);
		});

	return (
		<>
			<fieldset className="m-0 min-w-0 border-0 p-0" aria-describedby={saveFailed ? errorId : undefined}>
				<legend className="sr-only">Theme</legend>
				<div className="grid gap-2.5 [grid-template-columns:repeat(auto-fill,minmax(min(100%,190px),1fr))]">
					{APP_THEMES.map(({ id: choice, label, description }) => {
						const labelId = `${id}-${choice}-label`;
						const descriptionId = `${id}-${choice}-description`;
						return (
							<label
								key={choice}
								className="settings-theme-option flex min-w-0 cursor-pointer flex-col gap-2 rounded-[9px] border border-border bg-surface-2 p-2.5 leading-[18px] hover:border-border-bright has-checked:border-accent has-checked:shadow-[inset_0_0_0_1px_var(--color-accent)] has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-border-focus"
							>
								<span
									aria-hidden="true"
									data-theme-preview={choice}
									className="grid h-16 grid-cols-[29%_1fr] grid-rows-[13px_1fr] overflow-hidden rounded-[5px] border border-border-bright/70"
								>
									<span className="col-span-2 flex items-center justify-between border-b border-black/20 bg-(--layout-chrome) px-2">
										<span className="h-0.5 w-1/4 rounded-full bg-white/35" />
										<span className="h-1 w-4 rounded-sm bg-(--palette-action)" />
									</span>
									<span className="space-y-1.5 border-r border-black/20 bg-(--layout-panel) px-1 py-1.5">
										<span className="block h-2 rounded-[2px] border-l-2 border-(--palette-accent) bg-(--palette-accent)/20" />
										<span className="mx-1 block h-0.5 w-2/3 rounded-full bg-white/25" />
										<span className="mx-1 block h-0.5 w-1/2 rounded-full bg-white/25" />
									</span>
									<span className="grid grid-cols-2 gap-1.5 bg-(--palette-surface) p-1.5">
										{["bg-(--palette-green)", "bg-(--palette-orange)"].map((status) => (
											<span
												key={status}
												className="flex flex-col gap-1 rounded-[3px] bg-(--palette-raised) p-1.5"
											>
												<span className="h-[3px] w-4/5 rounded-full bg-white/65" />
												<span className="h-0.5 w-3/5 rounded-full bg-white/30" />
												<span className={`mt-auto size-1 self-end rounded-full ${status}`} />
											</span>
										))}
									</span>
								</span>
								<span className="flex items-center gap-1.5">
									<input
										type="radio"
										name={`${id}-theme`}
										value={choice}
										checked={theme === choice}
										onChange={() => setSaveFailed(!setAppTheme(choice))}
										aria-labelledby={labelId}
										aria-describedby={descriptionId}
										className="grid size-3.5 shrink-0 appearance-none place-items-center rounded-full border-[1.5px] border-border-bright checked:border-accent checked:after:size-1.5 checked:after:rounded-full checked:after:bg-accent checked:after:content-[''] focus-visible:outline-none!"
									/>
									<span id={labelId} className="min-w-0 text-[13px] font-medium text-text-primary">
										{label}
									</span>
								</span>
								<span id={descriptionId} className="kb-meta-text block text-xs">
									{description}
								</span>
							</label>
						);
					})}
				</div>
				{saveFailed ? (
					<p id={errorId} role="alert" className="mt-2 mb-0 text-sm leading-5 text-readable-status-red">
						Could not save the theme. The previous theme is still in use. Choose a theme again to retry.
					</p>
				) : null}
			</fieldset>
			{setClassicStyle && (
				<div className="mt-2" aria-busy={classicSavePending}>
					<SettingsSwitch
						label="Classic style"
						description={
							"Use the original Quarterdeck look with larger sidebar cards, boxed previews, and lighter dialogs. Restart Quarterdeck to apply the title bar change."
						}
						checked={classicStyle}
						disabled={false}
						onCheckedChange={async (checked) => {
							if (classicSavePending) return;
							setClassicSavePending(true);
							try {
								setClassicSaveFailed(!(await setClassicStyle(checked)));
							} catch {
								setClassicSaveFailed(true);
							} finally {
								setClassicSavePending(false);
							}
						}}
					/>
					{classicSaveFailed && (
						<p role="alert" className="kb-task-failure-text mt-2 mb-0 text-sm leading-5">
							Could not save Classic style. The previous style is still in use. Try changing it again.
						</p>
					)}
				</div>
			)}
			<fieldset
				className="mt-6 min-w-0 border-0 p-0"
				aria-describedby={displaySaveFailed ? displayErrorId : undefined}
			>
				<legend className="p-0 text-sm font-semibold text-text-primary">Cards and lists</legend>
				<CardStyleRow
					id={taskCardStyleId}
					label="Board card style"
					help={
						cardListDisplay.tintCardsByTask
							? "Board cards, including Board Trash, use this style. Task colors follow the tint settings below."
							: "Board cards, including Board Trash, use this style. Task colors are off. Turn on Tint cards by task to see them."
					}
					classic={classicStyle}
					value={cardListDisplay.taskCardStyle}
					styles={TASK_CARD_STYLES}
					labels={TASK_CARD_STYLE_LABELS}
					normalize={normalizeTaskCardStyle}
					onSelect={(style) => setDisplaySaveFailed(!setCardListDisplay("taskCardStyle", style))}
				/>
				<CardStyleRow
					id={sidebarCardStyleId}
					label="Sidebar card style"
					help="Choose a card style for Tasks and Activity. Hover or focus a card to show actions in a dark tray."
					classic={classicStyle}
					value={cardListDisplay.sidebarCardStyle}
					styles={SIDEBAR_CARD_STYLES}
					labels={SIDEBAR_CARD_STYLE_LABELS}
					normalize={normalizeSidebarCardStyle}
					onSelect={(style) => setDisplaySaveFailed(!setCardListDisplay("sidebarCardStyle", style))}
				/>
				{renderSwitches(CARD_LIST_OPTIONS)}
				<div className="settings-control-row flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border py-3">
					<div className="min-w-0 flex-1 basis-40">
						<label htmlFor={placementId} className="block text-[13.5px] leading-5 text-text-primary">
							Project activity placement
						</label>
						<p id={placementHelpId} className="m-0 text-xs leading-[18px] text-text-secondary">
							{classicStyle
								? "Classic style always puts badges below the name."
								: "Move activity counts below to give project names more room."}
						</p>
					</div>
					<select
						id={placementId}
						aria-describedby={placementHelpId}
						value={classicStyle ? "below" : cardListDisplay.projectActivityPlacement}
						disabled={classicStyle}
						onChange={(event) => {
							const placement = event.currentTarget.value === "below" ? "below" : "beside";
							setDisplaySaveFailed(!setCardListDisplay("projectActivityPlacement", placement));
						}}
						className={SELECT_CLASS}
					>
						<option value="beside">Beside the name</option>
						<option value="below">Below the name</option>
					</select>
				</div>
			</fieldset>
			<fieldset
				className="mt-6 min-w-0 border-0 p-0"
				aria-describedby={displaySaveFailed ? displayErrorId : undefined}
			>
				<legend className="p-0 text-sm font-semibold text-text-primary">Toolbar and file tabs</legend>
				{renderSwitches(TOOLBAR_AND_TAB_OPTIONS)}
			</fieldset>
			{displaySaveFailed && (
				<p id={displayErrorId} role="alert" className="kb-task-failure-text mt-2 mb-0 text-sm leading-5">
					Could not save the display setting. Try changing it again.
				</p>
			)}
		</>
	);
}
