import * as Popover from "@radix-ui/react-popover";
import { ExternalLink, Lightbulb } from "lucide-react";
import { Kbd } from "@/components/ui/kbd";
import { LocalStorageKey } from "@/storage/local-storage-store";
import { isMacPlatform, modifierKeyLabel } from "@/utils/platform";
import { useBooleanLocalStorageValue } from "@/utils/react-use";

const ONBOARDING_TIPS = [
	{ label: "Create tasks", hint: "Save prompts in Review, then start them to spawn isolated agents" },
	{ label: "Run in parallel", hint: "Each task gets its own git worktree — agents work simultaneously" },
	{ label: "Review changes", hint: "When an agent finishes, review its diff and commit or iterate" },
] as const;

const MOD = isMacPlatform ? "⌘" : modifierKeyLabel;

const SIDEBAR_SHORTCUTS = [
	{ keys: ["Alt", "C"], label: "New task" },
	{ keys: [MOD, "Shift", "S"], label: "Settings" },
	{ keys: [MOD, "J"], label: "Toggle terminal" },
	{ keys: [MOD, "P"], label: "Find file" },
	{ keys: [MOD, "Shift", "F"], label: "Search in files" },
	{ keys: [MOD, "Shift", "J"], label: "Next waiting agent" },
] as const;

const GITHUB_ISSUES_URL = "https://github.com/dankhole/quarterdeck/issues";
const footerLinkClass =
	"flex w-full items-center gap-2 rounded-md px-2 py-[5px] text-left text-[12.5px] text-text-secondary hover:bg-surface-3 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-border-focus";

function OnboardingTips(): React.ReactElement {
	const [isDismissed, setIsDismissed] = useBooleanLocalStorageValue(LocalStorageKey.OnboardingTipsDismissed, false);

	return (
		<section>
			<div className="flex items-center justify-between gap-2">
				<h3 className="text-xs font-semibold text-text-primary">Getting started</h3>
				<button
					type="button"
					onClick={() => setIsDismissed(!isDismissed)}
					className="cursor-pointer rounded-sm text-xs text-text-secondary hover:underline focus-visible:outline-2 focus-visible:outline-border-focus"
				>
					{isDismissed ? "Show tips" : "Dismiss tips"}
				</button>
			</div>
			{!isDismissed ? (
				<ul className="mt-2 space-y-1 text-xs text-text-secondary">
					{ONBOARDING_TIPS.map(({ label, hint }) => (
						<li key={label}>
							<span className="font-medium text-text-primary">{label}</span> — {hint}
						</li>
					))}
				</ul>
			) : null}
		</section>
	);
}

export function ProjectNavigationSidebarSections(): React.ReactElement {
	return (
		<footer className="flex shrink-0 flex-col gap-px border-t border-border px-2 pt-1.5 pb-2">
			<Popover.Root>
				<Popover.Trigger type="button" className={`${footerLinkClass} group/tips cursor-pointer`}>
					<Lightbulb
						size={14}
						aria-hidden="true"
						className="text-text-tertiary group-hover/tips:text-text-secondary group-focus-visible/tips:text-text-secondary"
					/>
					Tips &amp; shortcuts
				</Popover.Trigger>
				<Popover.Portal>
					<Popover.Content
						aria-label="Tips and shortcuts"
						side="top"
						align="start"
						sideOffset={6}
						collisionPadding={8}
						className="z-50 max-h-(--radix-popover-content-available-height) w-72 max-w-(--radix-popover-content-available-width) overflow-y-auto rounded-md border border-border-bright bg-surface-1 p-3 shadow-lg"
					>
						<OnboardingTips />
						<section className="mt-3 border-t border-border pt-3">
							<h3 className="mb-2 text-xs font-semibold text-text-primary">Keyboard shortcuts</h3>
							<dl className="space-y-1">
								{SIDEBAR_SHORTCUTS.map(({ keys, label }) => (
									<div key={label} className="flex flex-wrap items-center justify-between gap-1.5">
										<dt className="text-xs text-text-secondary">{label}</dt>
										<dd className="inline-flex gap-0.5">
											{keys.map((key) => (
												<Kbd key={key}>{key}</Kbd>
											))}
										</dd>
									</div>
								))}
							</dl>
						</section>
					</Popover.Content>
				</Popover.Portal>
			</Popover.Root>
			<a
				href={GITHUB_ISSUES_URL}
				target="_blank"
				rel="noopener noreferrer"
				className={`${footerLinkClass} text-readable-status-orange!`}
			>
				<ExternalLink size={14} aria-hidden="true" />
				Beta · Report issue
			</a>
		</footer>
	);
}
