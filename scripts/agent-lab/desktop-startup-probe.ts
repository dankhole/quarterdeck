import type { Page } from "playwright-core";
import { withDesktopDeadline } from "./desktop-driver";
import type { StartupSample } from "./desktop-startup-comparison";

type InitialBoard = StartupSample["initialBoard"];
type Destination = StartupSample["first"];
type StartupBoard = Pick<StartupSample, "initialBoard" | "domContentLoadedMs" | "width" | "height">;
type StartupNavigation = Pick<StartupSample, "gitMs" | "filesMs" | "gitObservation">;
type BoardTiming = { origin: number; observedAt: number };

// The root harness is Node-only. Keep this renderer port local to the serialized probe.
interface ProbeElement {
	textContent: string;
	closest(selector: string): ProbeElement | null;
	getBoundingClientRect(): { x: number; y: number; width: number; height: number };
	contains(target: ProbeElement | null): boolean;
	click(): void;
}
interface ProbeWindow {
	innerWidth: number;
	innerHeight: number;
	location: { href: string };
	document: {
		visibilityState: string;
		querySelector(selector: string): ProbeElement | null;
		querySelectorAll(selector: string): Iterable<ProbeElement>;
		elementFromPoint(x: number, y: number): ProbeElement | null;
	};
	MutationObserver: new (
		sample: () => void,
	) => {
		observe(document: ProbeWindow["document"], options: Record<string, boolean>): void;
		disconnect(): void;
	};
	performance: {
		timeOrigin: number;
		now(): number;
		getEntriesByType(type: "navigation"): { type: string; domContentLoadedEventEnd: number }[];
		getEntriesByType(type: "resource"): { name: string; startTime: number; responseEnd: number }[];
	};
}

// Playwright serializes this function alone. Method syntax avoids TSX's module-local __name helper.
async function probeRenderer(input: {
	first: Destination | null;
	board: BoardTiming | null;
	dirtyMarker?: string;
	timeoutMs: number;
}): Promise<(StartupBoard & BoardTiming) | StartupNavigation> {
	const view = globalThis as unknown as ProbeWindow;
	const { document, performance } = view;
	const [navigation] = performance.getEntriesByType("navigation");
	if (navigation?.type !== "navigate" || (input.board !== null && input.board.origin !== performance.timeOrigin))
		throw new Error("Startup probe lost the original renderer document.");
	const deadline = performance.now() + input.timeoutMs;
	let gitStart = 0;
	let visibleAtGit = false;
	const ui = {
		visible(selector: string) {
			return ui.hitTarget(document.querySelector(selector));
		},
		hitTarget(node: ProbeElement | null) {
			if (!node || node.closest(':disabled, [aria-disabled="true"], [aria-hidden="true"], [inert]')) return null;
			const { x, y, width, height } = node.getBoundingClientRect();
			return width > 0 && height > 0 && node.contains(document.elementFromPoint(x + width / 2, y + height / 2))
				? node
				: null;
		},
		rail(label: string, pressed: boolean) {
			return ui.visible(`nav[aria-label="Views"] button[aria-label="${label}"][aria-pressed="${pressed}"]`);
		},
		projectReady() {
			// The empty Windows lab's one registered repo is named "project". The native startup
			// surface precedes the product document, which replaces / with /project in place.
			const url = view.location.href;
			if (url !== "app://quarterdeck/project" && !(input.first === null && url === "app://quarterdeck/"))
				throw new Error("Startup probe reached the wrong project or desktop surface.");
			if (document.querySelector('[role="dialog"], [role="alertdialog"]'))
				throw new Error("Unexpected dialog blocked the startup probe.");
			return url === "app://quarterdeck/project" && !document.querySelector('.kb-workspace[aria-busy="true"]');
		},
		board(): InitialBoard | null {
			if (!ui.rail("Board", true) || !ui.visible('button[aria-label="Create task"]')) return null;
			// Activity enables Create task only with a connected project snapshot. Neither the
			// rail nor the Activity shell distinguishes that state from "Loading tasks…".
			if (
				ui.rail("Activity", true) &&
				ui.visible('button[aria-label="Switch project: project"]') &&
				ui.visible('section[aria-label="Activity board"] [role="status"]')?.textContent.trim() ===
					"Tasks appear here after an agent starts."
			)
				return "activity";
			// QuarterdeckBoard withholds this empty-board hint until the live board is writable.
			if (
				ui.visible('button[data-project-id="project"][aria-current="page"]') &&
				ui
					.visible('section[aria-label="Task board"] [data-column-id="in_progress"] p strong')
					?.textContent.trim() === "Create task"
			)
				return "project";
			return null;
		},
		wait<T>(label: string, sample: () => T | null): Promise<T> {
			return new Promise((resolve, reject) => {
				const check = {
					stop() {
						observer.disconnect();
						clearTimeout(timer);
					},
					timeout() {
						check.stop();
						reject(new Error(`Startup probe timed out waiting for ${label}.`));
					},
					sample() {
						try {
							if (performance.now() >= deadline) return check.timeout();
							if (!ui.projectReady()) return;
							const value = sample();
							if (value === null) return;
							check.stop();
							resolve(value);
						} catch (error) {
							check.stop();
							reject(error);
						}
					},
				};
				const observer = new view.MutationObserver(check.sample);
				const timer = setTimeout(check.timeout, deadline - performance.now());
				observer.observe(document, { childList: true, attributes: true, characterData: true, subtree: true });
				check.sample();
			});
		},
		async selectProjectBoard() {
			const board = await ui.wait("the Board control", () => ui.rail("Board", true) ?? ui.rail("Board", false));
			board.click();
			await ui.wait("the writable project Board", () => (ui.board() === "project" ? true : null));
		},
		async measure(destination: Destination) {
			const label = destination === "git" ? "Git" : "Files";
			const button = await ui.wait(`${label} from the project Board`, () =>
				ui.board() === "project" ? ui.rail(label, false) : null,
			);
			// DOM activation avoids both pointer-hover preloading and hidden-window rAF waits.
			// Stop at the first usable DOM, not at paint or when Playwright receives the result.
			if (destination === "git") visibleAtGit = document.visibilityState === "visible";
			const started = performance.now();
			if (destination === "git") gitStart = started;
			button.click();
			return ui.wait(`loaded ${label} content`, () => {
				if (!ui.rail(label, true)) return null;
				if (destination === "files") {
					if (!ui.visible('button[aria-current]:has(> span[title="example.ts"])')) return null;
				} else {
					const tab = ui.visible(
						'[role="tablist"][aria-label="Git review"] button[role="tab"][aria-selected="true"]',
					);
					if (tab?.textContent.trim() !== "Uncommitted") return null;
					const marker = input.dirtyMarker;
					if (marker) {
						const rows = document.querySelectorAll('[data-diff-path="example.ts"] [data-diff-line]');
						if (![...rows].some((row) => row.textContent.includes(marker) && ui.hitTarget(row))) return null;
					} else if (ui.visible('[role="tabpanel"] h3')?.textContent.trim() !== "No uncommitted changes")
						return null;
				}
				return performance.now() - started;
			});
		},
	};

	const initialBoard = await ui.wait("the loaded synthetic Board", () => {
		if (ui.rail("Board", false)) throw new Error("Startup probe found a different view instead of Board.");
		return ui.board();
	});
	if (input.first === null || !input.board) {
		const domContentLoadedMs = navigation.domContentLoadedEventEnd;
		if (!Number.isFinite(domContentLoadedMs) || domContentLoadedMs <= 0 || domContentLoadedMs > performance.now())
			throw new Error("Missing renderer DOMContentLoaded navigation timing.");
		return {
			initialBoard,
			origin: performance.timeOrigin,
			observedAt: performance.now(),
			domContentLoadedMs,
			width: view.innerWidth,
			height: view.innerHeight,
		};
	}
	if (initialBoard === "activity") await ui.selectProjectBoard();
	const firstMs = await ui.measure(input.first);
	await ui.selectProjectBoard();
	const secondMs = await ui.measure(input.first === "git" ? "files" : "git");
	// Read after both measurements. Never persist URLs or make timing depend on Vite naming.
	const git = performance
		.getEntriesByType("resource")
		.find((entry) => /^app:\/\/quarterdeck\/assets\/git-view-[\w-]+\.js$/u.test(entry.name));
	return {
		gitMs: input.first === "git" ? firstMs : secondMs,
		filesMs: input.first === "files" ? firstMs : secondMs,
		gitObservation: {
			visible: visibleAtGit,
			boardToGitMs: gitStart - input.board.observedAt,
			resourceStartFromGitMs: git ? git.startTime - gitStart : null,
			responseEndFromGitMs: git ? git.responseEnd - gitStart : null,
		},
	};
}

const observedDocuments = new WeakMap<Page, BoardTiming>();

export async function observeStartupBoard(page: Page): Promise<StartupBoard> {
	observedDocuments.delete(page);
	await page.waitForURL((url) => url.href !== "about:blank" && url.href !== "app://quarterdeck/__desktop/startup", {
		waitUntil: "domcontentloaded",
		timeout: 45_000,
	});
	const sample = await withDesktopDeadline(
		page.evaluate(probeRenderer, { first: null, board: null, timeoutMs: 20_000 }),
		"Startup Board renderer",
		22_000,
	);
	if (!("origin" in sample)) throw new Error("Missing startup Board observation.");
	const { origin, observedAt, ...board } = sample;
	observedDocuments.set(page, { origin, observedAt });
	return board;
}

export async function measureStartupNavigation(
	page: Page,
	first: Destination,
	dirtyMarker?: string,
): Promise<StartupNavigation> {
	const board = observedDocuments.get(page);
	if (board === undefined) throw new Error("Navigation requires a fresh startup Board observation.");
	observedDocuments.delete(page);
	const sample = await withDesktopDeadline(
		page.evaluate(probeRenderer, { first, board, dirtyMarker, timeoutMs: 30_000 }),
		"Startup navigation renderer",
		32_000,
	);
	if ("origin" in sample) throw new Error("Missing startup navigation measurements.");
	// Chromium may omit private app:// scripts from the renderer's Resource Timing
	// buffer. Only compare timestamps in this fallback; keep both UI metrics entirely
	// on the renderer's monotonic clock. Do not retain request URLs in reports.
	const observation = sample.gitObservation;
	if (observation.resourceStartFromGitMs === null) {
		const request = (await page.requests()).find((entry) =>
			/^app:\/\/quarterdeck\/assets\/git-view-[\w-]+\.js$/u.test(entry.url()),
		);
		const timing = request?.timing();
		if (timing && timing.startTime > 0) {
			const offset = timing.startTime - (board.origin + board.observedAt + observation.boardToGitMs);
			observation.resourceStartFromGitMs = offset;
			observation.responseEndFromGitMs = timing.responseEnd >= 0 ? offset + timing.responseEnd : null;
		}
	}
	return sample;
}
