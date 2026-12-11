import * as Collapsible from "@radix-ui/react-collapsible";
import { ChevronRight, ExternalLink, Lightbulb, X } from "lucide-react";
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
	{ keys: ["C"], label: "New task" },
	{ keys: [MOD, "Shift", "S"], label: "Settings" },
	{ keys: [MOD, "J"], label: "Toggle terminal" },
	{ keys: [MOD, "P"], label: "Find file" },
	{ keys: [MOD, "Shift", "F"], label: "Search in files" },
	{ keys: [MOD, "Shift", "J"], label: "Next waiting agent" },
] as const;

const GITHUB_ISSUES_URL = "https://github.com/dankhole/quarterdeck/issues";

function ShortcutHint({ keys, label }: { keys: readonly string[]; label: string }): React.ReactElement {
	return (
		<div className="flex flex-wrap justify-between items-center gap-x-2 gap-y-1 py-px">
			<span className="min-w-0 break-words text-text-tertiary text-xs">{label}</span>
			<span className="ml-auto inline-flex max-w-full shrink-0 flex-wrap justify-end items-center gap-0.5">
				{keys.map((key, index) => (
					<Kbd key={`${key}-${index}`} className="shrink-0 whitespace-nowrap">
						{key}
					</Kbd>
				))}
			</span>
		</div>
	);
}

function OnboardingTips(): React.ReactElement | null {
	const [isDismissed, setIsDismissed] = useBooleanLocalStorageValue(LocalStorageKey.OnboardingTipsDismissed, false);

	if (isDismissed) {
		return (
			<div style={{ padding: "0 20px 4px" }}>
				<button
					type="button"
					onClick={() => setIsDismissed(false)}
					className="flex cursor-pointer items-center gap-1 border-none bg-transparent p-0 text-[11px] text-text-tertiary hover:text-text-secondary"
				>
					<Lightbulb size={11} />
					Show tips
				</button>
			</div>
		);
	}

	return (
		<div style={{ padding: "4px 12px" }}>
			<div className="rounded-md border border-border-bright/50 bg-surface-0/60 px-3 py-2">
				<div className="flex items-center justify-between mb-1.5">
					<span className="text-[11px] font-medium text-text-secondary flex items-center gap-1">
						<Lightbulb size={11} className="text-status-gold" />
						Getting started
					</span>
					<button
						type="button"
						onClick={() => setIsDismissed(true)}
						className="cursor-pointer border-none bg-transparent p-0 text-text-tertiary hover:text-text-secondary"
						aria-label="Dismiss tips"
					>
						<X size={12} />
					</button>
				</div>
				<ul className="m-0 p-0 list-none space-y-1">
					{ONBOARDING_TIPS.map((tip) => (
						<li key={tip.label} className="text-[11px] text-text-tertiary">
							<span className="text-text-primary font-medium">{tip.label}</span> — {tip.hint}
						</li>
					))}
				</ul>
			</div>
		</div>
	);
}

function ShortcutsCard(): React.ReactElement {
	return (
		<div style={{ padding: "8px 12px" }}>
			<div style={{ padding: "0 8px" }}>
				<div className="flex flex-col gap-0.5">
					{SIDEBAR_SHORTCUTS.map((shortcut) => (
						<ShortcutHint key={shortcut.label} keys={shortcut.keys} label={shortcut.label} />
					))}
				</div>
			</div>
		</div>
	);
}

function BetaNotice(): React.ReactElement {
	return (
		<div style={{ padding: "4px 12px 12px" }}>
			<div className="flex items-start gap-2 rounded-md border border-status-orange/25 bg-status-orange/5 px-3 py-2.5">
				<div className="flex flex-col gap-1.5">
					<p className="m-0 text-xs text-status-orange/80">
						Quarterdeck is in beta. Help me improve by sharing your experience.
					</p>
					<a
						href={GITHUB_ISSUES_URL}
						target="_blank"
						rel="noopener noreferrer"
						className="flex items-center gap-1 self-start text-xs font-semibold text-status-orange hover:text-status-orange/80 active:text-status-orange/60 no-underline"
					>
						Report issue <ExternalLink size={11} />
					</a>
				</div>
			</div>
		</div>
	);
}

export function ProjectNavigationSidebarSections(): React.ReactElement {
	const [isExpanded, setIsExpanded] = useBooleanLocalStorageValue(LocalStorageKey.SidebarHelpExpanded, true);

	return (
		<Collapsible.Root
			open={isExpanded}
			onOpenChange={setIsExpanded}
			className="flex max-h-[45%] min-h-0 shrink-0 flex-col"
		>
			<Collapsible.Trigger className="group flex w-full shrink-0 cursor-pointer items-center gap-1.5 border-none bg-transparent px-5 py-2 text-xs text-text-tertiary hover:text-text-secondary focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-focus">
				<ChevronRight size={12} aria-hidden="true" className="group-data-[state=open]:rotate-90" />
				Tips &amp; shortcuts
			</Collapsible.Trigger>
			<Collapsible.Content
				role="region"
				aria-label="Tips and shortcuts"
				tabIndex={0}
				className="min-h-0 overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-focus"
			>
				<OnboardingTips />
				<ShortcutsCard />
				<BetaNotice />
			</Collapsible.Content>
		</Collapsible.Root>
	);
}
