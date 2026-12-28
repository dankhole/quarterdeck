import { setImmediate as nextTurn } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import type { Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { measureStartupNavigation, observeStartupBoard } from "../../../scripts/agent-lab/desktop-startup-probe";

const activityStatus = 'section[aria-label="Activity board"] [role="status"]';
const createTask = 'button[aria-label="Create task"]';
const createHint = 'section[aria-label="Task board"] [data-column-id="in_progress"] p strong';
const file = 'button[aria-current]:has(> span[title="example.ts"])';
const gitTab = '[role="tablist"][aria-label="Git review"] button[role="tab"][aria-selected="true"]';
const gitStatus = '[role="tabpanel"] h3';

// Execute Playwright's actual callback in a fresh realm with no loader closure, clock sharing,
// requestAnimationFrame or application. Only a deliberate mutation advances the fake renderer.
function fixture(initial: "activity" | "project" = "activity") {
	let now = 800;
	const navigation = { type: "navigate", domContentLoadedEventEnd: 47.25 };
	const resources: { name: string; startTime: number; requestStart: number; responseEnd: number }[] = [];
	const performance = {
		now: () => now,
		timeOrigin: 1_750_000_000_000,
		getEntriesByType: (kind: string) => (kind === "resource" ? resources : [navigation]),
	};
	const location = { href: "app://quarterdeck/project" };
	const observers = new Set<() => void>();
	const clicks: string[] = [];
	const nodes = new Map<string, ReturnType<typeof element>>();
	function element(textContent = "", click = () => {}) {
		const item = {
			textContent,
			click,
			disabled: false,
			covered: false,
			closest: (): unknown => (item.disabled ? item : null),
			getBoundingClientRect: () => ({ x: 0, y: 0, width: 20, height: 20 }),
			contains: () => !item.covered,
		};
		return item;
	}
	function node(selector: string) {
		const item = nodes.get(selector);
		if (!item) throw new Error(`Missing fixture element: ${selector}`);
		return item;
	}
	function notify() {
		for (const sample of [...observers]) sample();
	}
	function show(surface: "activity" | "project" | "Git" | "Files") {
		nodes.clear();
		const board = surface === "activity" || surface === "project";
		for (const label of ["Board", "Git", "Files", "Activity"] as const) {
			const pressed = label === "Board" ? board : label === "Activity" ? surface === "activity" : label === surface;
			nodes.set(
				`nav[aria-label="Views"] button[aria-label="${label}"][aria-pressed="${pressed}"]`,
				element(label, () => {
					clicks.push(label);
					if (label === "Activity") throw new Error("Unexpected Activity activation");
					now += 2; // synchronous work inside the click handler still counts
					if (label === "Board") {
						now += 400; // neither normalization nor returning to Board belongs to a measurement
						show("project");
					} else show(label);
				}),
			);
		}
		if (board) nodes.set(createTask, element());
		if (surface === "activity") {
			nodes.set('button[aria-label="Switch project: project"]', element());
			nodes.set(activityStatus, element("Tasks appear here after an agent starts."));
		} else if (surface === "project") {
			nodes.set('button[data-project-id="project"][aria-current="page"]', element());
			nodes.set(createHint, element("Create task"));
		} else if (surface === "Git") {
			nodes.set(gitTab, element("Uncommitted"));
			nodes.set(gitStatus, element("Loading…"));
		} else {
			nodes.set(file, element());
			node(file).disabled = true;
		}
	}
	show(initial);
	function openDialog(title: string) {
		nodes.set('[role="dialog"], [role="alertdialog"]', element(title));
		notify();
	}
	const requests: { url: () => string; timing: () => { startTime: number; responseEnd: number } }[] = [];
	const page = {
		requests: async () => requests,
		async waitForURL(match: (url: URL) => boolean, options: { waitUntil: string }) {
			expect(match(new URL("about:blank"))).toBe(false);
			expect(match(new URL("app://quarterdeck/__desktop/startup"))).toBe(false);
			expect(match(new URL("app://quarterdeck/"))).toBe(true);
			expect(options.waitUntil).toBe("domcontentloaded");
		},
		evaluate(callback: { toString(): string }, input: unknown) {
			return runInNewContext(`(${callback.toString()})(input)`, {
				input,
				performance,
				location,
				innerWidth: 1440,
				innerHeight: 900,
				setTimeout,
				clearTimeout,
				document: {
					visibilityState: "visible",
					querySelectorAll: (selector: string) => (nodes.has(selector) ? [node(selector)] : []),
					querySelector: (selector: string) => nodes.get(selector) ?? null,
					elementFromPoint: () => null,
				},
				MutationObserver: class {
					constructor(private readonly sample: () => void) {}
					observe() {
						observers.add(this.sample);
					}
					disconnect() {
						observers.delete(this.sample);
					}
				},
			});
		},
	} as unknown as Page;
	function load(destination: "Git" | "Files") {
		if (destination === "Git") {
			now += 10.5;
			node(gitStatus).textContent = "No uncommitted changes";
		} else {
			now += 20.25;
			node(file).disabled = false;
		}
		notify();
	}
	return {
		page,
		performance,
		navigation,
		resources,
		requests,
		location,
		nodes,
		node,
		element,
		clicks,
		observers,
		notify,
		openDialog,
		load,
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe("packaged startup Board observation", () => {
	it("waits for the selected fixture, loaded Activity and an unobstructed enabled Create task without navigating", async () => {
		const { page, location, node, clicks, observers, notify } = fixture();
		location.href = "app://quarterdeck/";
		const result = observeStartupBoard(page);
		await nextTurn();
		expect(observers.size).toBe(1);
		location.href = "app://quarterdeck/project";
		const status = node(activityStatus);
		status.textContent = "Loading tasks…";
		notify();
		expect(observers.size).toBe(1);
		status.textContent = "Tasks appear here after an agent starts.";
		const create = node(createTask);
		create.disabled = true;
		notify();
		expect(observers.size).toBe(1);
		create.disabled = false;
		create.covered = true;
		notify();
		expect(observers.size).toBe(1);
		create.covered = false;
		notify();
		await expect(result).resolves.toEqual({
			initialBoard: "activity",
			domContentLoadedMs: 47.25,
			width: 1440,
			height: 900,
		});
		expect(clicks).toEqual([]);
		expect(observers.size).toBe(0);
	});

	it("requires a writable project Board and refuses unexpected dialogs", async () => {
		const { page, nodes, node, clicks, openDialog, observers, notify } = fixture("project");
		const hint = node(createHint);
		nodes.delete(createHint);
		const result = observeStartupBoard(page);
		await nextTurn();
		expect(clicks).toEqual([]);
		expect(observers.size).toBe(1);
		nodes.set(createHint, hint);
		notify();
		await expect(result).resolves.toMatchObject({ initialBoard: "project" });
		openDialog("Unsaved files");
		await expect(measureStartupNavigation(page, "git")).rejects.toThrow("Unexpected dialog");
		expect(clicks).toEqual([]);
	});

	it("rejects late onboarding during a timed activation", async () => {
		const { page, clicks, openDialog, observers } = fixture("project");
		await observeStartupBoard(page);
		const result = measureStartupNavigation(page, "git");
		await nextTurn();
		expect(clicks).toEqual(["Git"]);
		openDialog("Get started");
		await expect(result).rejects.toThrow("Unexpected dialog");
		expect(observers.size).toBe(0);
	});

	it.each(["project-secondary", "project?task=test", "__desktop/error"])(
		"rejects the wrong surface /%s",
		async (path) => {
			const { page, location, clicks } = fixture();
			location.href = `app://quarterdeck/${path}`;
			await expect(observeStartupBoard(page)).rejects.toThrow("wrong project or desktop surface");
			expect(clicks).toEqual([]);
		},
	);

	it("does not turn a different starting view into a Board sample", async () => {
		const { page, nodes, node, clicks } = fixture();
		const board = 'nav[aria-label="Views"] button[aria-label="Board"][aria-pressed="true"]';
		nodes.set(board.replace("true", "false"), node(board));
		nodes.delete(board);
		await expect(observeStartupBoard(page)).rejects.toThrow("different view");
		expect(clicks).toEqual([]);
	});

	it("rejects missing navigation timing or a reload", async () => {
		const { page, navigation } = fixture();
		navigation.domContentLoadedEventEnd = 0;
		await expect(observeStartupBoard(page)).rejects.toThrow("DOMContentLoaded");
		navigation.type = "reload";
		await expect(observeStartupBoard(page)).rejects.toThrow("original renderer document");
	});

	it("bounds a stalled renderer and disconnects the observer", async () => {
		vi.useFakeTimers();
		const { page, nodes, observers } = fixture();
		nodes.delete(activityStatus);
		const result = expect(observeStartupBoard(page)).rejects.toThrow(
			"timed out waiting for the loaded synthetic Board",
		);
		await vi.advanceTimersByTimeAsync(21_000);
		await result;
		expect(observers.size).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("first repository navigation", () => {
	it.each([
		["activity", "git", "Git", "Files"],
		["project", "files", "Files", "Git"],
	] as const)("starts at %s, times %s first and excludes Board navigation", async (initial, order, first, second) => {
		const { page, clicks, observers, load } = fixture(initial);
		await observeStartupBoard(page);
		expect(clicks).toEqual([]);
		const result = measureStartupNavigation(page, order);
		await nextTurn();
		const setup = initial === "activity" ? ["Board"] : [];
		expect(clicks).toEqual([...setup, first]);
		load(first);
		await nextTurn();
		expect(clicks).toEqual([...setup, first, "Board", second]);
		load(second);
		await expect(result).resolves.toEqual({
			gitMs: 12.5,
			filesMs: 22.25,
			gitObservation: {
				visible: true,
				boardToGitMs: first === "Git" ? 402 : 424.25,
				resourceStartFromGitMs: null,
				responseEndFromGitMs: null,
			},
		});
		expect(observers.size).toBe(0);
	});

	it("requires the visible synthetic changed line and records prior Git fetch timing without URLs", async () => {
		const { page, resources, nodes, element, notify, load, clicks } = fixture("project");
		await observeStartupBoard(page);
		resources.push({
			name: "app://quarterdeck/assets/git-view-f8R_s1.js",
			startTime: 690,
			requestStart: 710,
			responseEnd: 770,
		});
		const result = measureStartupNavigation(page, "git", "proof");
		await nextTurn();
		load("Git");
		const row = element("unrelated");
		nodes.set('[data-diff-path="example.ts"] [data-diff-line]', row);
		notify();
		row.covered = true;
		row.textContent = "export const value = 'proof';";
		notify();
		await nextTurn();
		expect(clicks).toEqual(["Git"]);
		row.covered = false;
		notify();
		await nextTurn();
		load("Files");
		await expect(result).resolves.toEqual({
			gitMs: 12.5,
			filesMs: 22.25,
			gitObservation: {
				visible: true,
				boardToGitMs: 0,
				resourceStartFromGitMs: -110,
				responseEndFromGitMs: -30,
			},
		});
	});

	it("falls back to the Playwright request clock for private scripts without renderer resource timing", async () => {
		const { page, requests, performance, load } = fixture("project");
		await observeStartupBoard(page);
		requests.push({
			url: () => "app://quarterdeck/assets/git-view-abC_d.js",
			timing: () => ({ startTime: performance.timeOrigin + 700, responseEnd: 45 }),
		});
		const result = measureStartupNavigation(page, "git");
		await nextTurn();
		load("Git");
		await nextTurn();
		load("Files");
		expect((await result).gitObservation).toMatchObject({ resourceStartFromGitMs: -100, responseEndFromGitMs: -55 });
	});

	it("refuses a replacement product document between observation and navigation", async () => {
		const { page, performance, clicks } = fixture();
		await observeStartupBoard(page);
		performance.timeOrigin += 100;
		await expect(measureStartupNavigation(page, "files")).rejects.toThrow("original renderer document");
		expect(clicks).toEqual([]);
	});
});
