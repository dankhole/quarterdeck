import { type ReactElement, useId, useState, useSyncExternalStore } from "react";
import { getAppTheme, setAppTheme, subscribeAppTheme } from "@/theme/app-theme";
import { APP_THEMES } from "@/theme/theme-catalog";

export function AppearanceSection(): ReactElement {
	const id = useId();
	const theme = useSyncExternalStore(subscribeAppTheme, getAppTheme);
	const [saveFailed, setSaveFailed] = useState(false);
	const errorId = `${id}-theme-error`;

	return (
		<fieldset className="m-0 min-w-0 border-0 p-0" aria-describedby={saveFailed ? errorId : undefined}>
			<legend className="mb-2 p-0 text-base font-semibold text-text-primary">Theme</legend>
			{APP_THEMES.map(({ id: choice, label, description }) => {
				const labelId = `${id}-${choice}-label`;
				const descriptionId = `${id}-${choice}-description`;
				return (
					<label key={choice} className="flex w-fit cursor-pointer items-start gap-3 py-2 text-sm leading-5">
						<input
							type="radio"
							name={`${id}-theme`}
							value={choice}
							checked={theme === choice}
							onChange={() => setSaveFailed(!setAppTheme(choice))}
							aria-labelledby={labelId}
							aria-describedby={descriptionId}
							className="mt-0.5 size-4 shrink-0 scheme-dark accent-accent focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-border-focus"
						/>
						<span className="min-w-0">
							<span id={labelId} className="block font-medium text-text-primary">
								{label}
							</span>
							<span id={descriptionId} className="mt-1 block text-text-secondary">
								{description}
							</span>
						</span>
					</label>
				);
			})}
			{saveFailed ? (
				<p id={errorId} role="alert" className="mt-2 mb-0 text-sm leading-5 text-status-red">
					Could not save the theme. The previous theme is still in use. Choose a theme again to retry.
				</p>
			) : null}
		</fieldset>
	);
}
