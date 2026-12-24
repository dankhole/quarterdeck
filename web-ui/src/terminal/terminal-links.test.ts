import { type ILink, type ILinkProvider, Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeAgentId } from "@/runtime/types";
import { configureTerminalLinks } from "@/terminal/terminal-links";

const platform = vi.hoisted(() => ({ isMac: true }));
vi.mock("@/utils/platform", () => ({
	get isMacPlatform() {
		return platform.isMac;
	},
}));

describe.each<RuntimeAgentId>(["codex", "pi"])("%s terminal link gestures", (sessionAgentId) => {
	let terminal: Terminal;
	let agentId: RuntimeAgentId | null;
	let taskId: string;
	let host: HTMLDivElement;
	let target: HTMLSpanElement;
	let disposeLinks: () => void;
	let provider: ILinkProvider;
	let link: Pick<ILink, "activate" | "hover" | "leave"> | undefined;
	const uri = "https://example.com/link";
	const open = vi.fn(() => null);
	const confirm = vi.fn(() => true);
	const downstreamDown = vi.fn();
	const downstreamUp = vi.fn();

	beforeEach(async () => {
		agentId = sessionAgentId;
		taskId = "task-1";
		link = undefined;
		platform.isMac = true;
		terminal = new Terminal({ allowProposedApi: true, macOptionClickForcesSelection: true });
		const registration = vi.spyOn(terminal, "registerLinkProvider");
		host = document.createElement("div");
		target = document.createElement("span");
		host.append(target);
		document.body.append(host);
		disposeLinks = configureTerminalLinks(terminal, host, {
			getSessionAgentId: () => agentId,
			getConnectedTaskId: () => taskId,
		});
		provider = registration.mock.calls[0]![0];
		vi.spyOn(window, "open").mockImplementation(open);
		vi.spyOn(window, "confirm").mockImplementation(confirm);
		target.addEventListener("mousedown", downstreamDown);
		target.addEventListener("mouseup", downstreamUp);
		target.addEventListener("mouseup", (event) => link?.activate(event, uri));
		await write(`\u001b[?1049h\u001b[?1002h${uri}`);
	});

	afterEach(() => {
		disposeLinks();
		terminal.dispose();
		host.remove();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		vi.clearAllMocks();
	});

	function write(text: string): Promise<void> {
		return new Promise((resolve) => terminal.write(text, resolve));
	}

	function pointer(type: string, init: MouseEventInit = {}): MouseEvent {
		const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 10, clientY: 10, ...init });
		target.dispatchEvent(event);
		return event;
	}

	async function hover(kind: "detected" | "osc", label = uri): Promise<void> {
		if (kind === "osc") {
			const handler = terminal.options.linkHandler!;
			const range = { start: { x: 1, y: 1 }, end: { x: label.length, y: 1 } };
			link = {
				activate: (event, text) => handler.activate(event, text, range),
				hover: (event, text) => handler.hover?.(event, text, range),
				leave: (event, text) => handler.leave?.(event, text, range),
			};
		} else {
			const links = await new Promise<ILink[] | undefined>((resolve) => provider.provideLinks(1, resolve));
			expect(links).toHaveLength(1);
			link = links![0]!;
		}
		link.hover?.(new MouseEvent("mousemove"), uri);
	}

	for (const kind of ["detected", "osc"] as const) {
		it(`${kind}: opens once without forwarding the same click to the provider`, async () => {
			await hover(kind);
			pointer("mousedown");
			pointer("mouseup");
			expect(open).toHaveBeenCalledExactlyOnceWith(uri, "_blank", "noopener,noreferrer");
			expect(downstreamDown).not.toHaveBeenCalled();
			expect(downstreamUp).not.toHaveBeenCalled();
		});

		it.each<RuntimeAgentId | null>(["claude", null])(`${kind}: preserves xterm handling for %s`, async (id) => {
			agentId = id;
			await hover(kind);
			pointer("mousedown");
			pointer("mouseup");
			expect(downstreamDown).toHaveBeenCalledOnce();
			expect(open).toHaveBeenCalledOnce();
		});

		it.each(["\u001b[?1002l", `\u001b[?1049l${uri}`])(
			`${kind}: leaves non-fullscreen input to xterm: %j`,
			async (sequence) => {
				await write(sequence);
				await hover(kind);
				pointer("mousedown");
				pointer("mouseup");
				expect(downstreamDown).toHaveBeenCalledOnce();
				expect(open).toHaveBeenCalledOnce();
			},
		);

		it.each([
			{ isMac: true, modifier: { altKey: true } },
			{ isMac: false, modifier: { shiftKey: true } },
		])(`${kind}: preserves ownership across modifier changes: %j`, async ({ isMac, modifier }) => {
			platform.isMac = isMac;
			await hover(kind);
			pointer("mousedown", modifier);
			pointer("mouseup");
			expect(downstreamDown).toHaveBeenCalledOnce();
			expect(open).toHaveBeenCalledOnce();
			vi.clearAllMocks();
			pointer("mousedown");
			pointer("mouseup", modifier);
			expect(downstreamDown).not.toHaveBeenCalled();
			expect(open).toHaveBeenCalledOnce();
		});

		it(`${kind}: replays down before a drag and suppresses browser activation on release`, async () => {
			await hover(kind);
			pointer("mousedown", { ctrlKey: true });
			expect(downstreamDown).not.toHaveBeenCalled();
			pointer("mousemove", { clientX: 20, buttons: 1 });
			expect(downstreamDown).toHaveBeenCalledOnce();
			expect(downstreamDown.mock.calls[0]![0]).toMatchObject({ clientX: 10, ctrlKey: true });
			pointer("mouseup");
			expect(open).not.toHaveBeenCalled();
			pointer("mousedown");
			pointer("mouseup");
			expect(open).toHaveBeenCalledOnce();
		});

		it(`${kind}: survives re-hover of the same link after a redraw`, async () => {
			await hover(kind);
			pointer("mousedown");
			link?.leave?.(new MouseEvent("mouseleave"), uri);
			await hover(kind);
			pointer("mouseup");
			expect(open).toHaveBeenCalledOnce();
		});

		it.each(["buttons", "blur"])(`${kind}: cancels a lost release on %s`, async (reason) => {
			await hover(kind);
			pointer("mousedown");
			if (reason === "blur") window.dispatchEvent(new Event("blur"));
			pointer("mousemove", { clientX: 20, buttons: 0 });
			expect(downstreamDown).not.toHaveBeenCalled();
			expect(open).not.toHaveBeenCalled();
		});

		it(`${kind}: does not open a link that vanished during the click`, async () => {
			await hover(kind);
			pointer("mousedown");
			link?.leave?.(new MouseEvent("mouseleave"), uri);
			pointer("mouseup");
			expect(open).not.toHaveBeenCalled();
		});

		it.each(["mouseup", "mousemove"])(
			`${kind}: cancels pending input when the pooled task changes before %s`,
			async (type) => {
				await hover(kind);
				pointer("mousedown");
				taskId = "task-2";
				pointer(type, type === "mousemove" ? { clientX: 20, buttons: 1 } : {});
				expect(open).not.toHaveBeenCalled();
				expect(downstreamDown).not.toHaveBeenCalled();
			},
		);
	}

	it("returns link gestures to xterm during a normal-buffer subprocess and recaptures them on fullscreen return", async () => {
		await write(`\u001b[?1049l${uri}`);
		await hover("detected");
		pointer("mousedown");
		pointer("mouseup");
		expect(downstreamDown).toHaveBeenCalledOnce();
		expect(downstreamUp).toHaveBeenCalledOnce();
		expect(open).toHaveBeenCalledOnce();

		vi.clearAllMocks();
		await write(`\u001b[?1049h${uri}`);
		await hover("detected");
		pointer("mousedown");
		pointer("mouseup");
		expect(downstreamDown).not.toHaveBeenCalled();
		expect(downstreamUp).not.toHaveBeenCalled();
		expect(open).toHaveBeenCalledExactlyOnceWith(uri, "_blank", "noopener,noreferrer");
	});

	it("preserves OSC hyperlink confirmation cancellation in fullscreen", async () => {
		await hover("osc");
		confirm.mockReturnValueOnce(false);
		pointer("mousedown");
		pointer("mouseup");
		expect(confirm).toHaveBeenCalledOnce();
		expect(open).not.toHaveBeenCalled();
		expect(downstreamDown).not.toHaveBeenCalled();
		expect(downstreamUp).not.toHaveBeenCalled();
	});

	async function renderLinkRow(text: string, { fullscreen = true, tracking = true } = {}) {
		// jsdom does not lay out fonts. Give xterm 10px cells and exercise its real OSC linkifier.
		vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
			return this.classList.contains("xterm-char-measure-element") ? 320 : 800;
		});
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(10);
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 240));
		vi.stubGlobal(
			"matchMedia",
			vi.fn(() => ({ matches: false, addListener: vi.fn(), removeListener: vi.fn() })),
		);
		terminal.open(host);
		const screen = host.querySelector(".xterm-screen")!;
		const send = vi.fn();
		terminal.onData(send);
		await write(`${fullscreen ? "" : "\x1b[?1049l"}${tracking ? "" : "\x1b[?1002l"}\x1b[?1006h\x1b[2J\x1b[H${text}`);
		function dispatch(type: string, clientX: number, buttons = 0): void {
			screen.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY: 5, buttons }));
		}
		return {
			send,
			move: (x: number) => dispatch("mousemove", x),
			click: () => {
				dispatch("mousedown", 5, 1);
				dispatch("mouseup", 5);
			},
			hasLinkCursor: () => screen.classList.contains("xterm-cursor-pointer"),
		};
	}

	function oscLink(destination: string, label: string): string {
		return `\x1b]8;;${destination}\x07${label}\x1b]8;;\x07`;
	}

	it.each([
		{ fullscreen: false, accepted: true },
		{ fullscreen: false, accepted: false },
		{ fullscreen: true, accepted: true },
		{ fullscreen: true, accepted: false },
	])("confirms the OSC 8 target, not the URL shown in its label: %j", async ({ fullscreen, accepted }) => {
		const row = await renderLinkRow(oscLink(uri, "http://example.org/label"), { fullscreen, tracking: fullscreen });
		row.move(5);
		expect(row.hasLinkCursor()).toBe(true);
		confirm.mockReturnValueOnce(accepted);
		row.click();
		expect(confirm).toHaveBeenCalledExactlyOnceWith(
			`Do you want to navigate to ${uri}?\n\nWARNING: This link could potentially be dangerous`,
		);
		if (accepted) {
			expect(open).toHaveBeenCalledExactlyOnceWith(uri, "_blank", "noopener,noreferrer");
		} else {
			expect(open).not.toHaveBeenCalled();
		}
		expect(row.send).not.toHaveBeenCalled();
	});

	it("opens a detected plain-text HTTP link once without sending a fullscreen mouse click", async () => {
		const url = "http://example.org/plain";
		const row = await renderLinkRow(url);
		row.move(5);
		expect(row.hasLinkCursor()).toBe(true);
		row.click();
		expect(confirm).not.toHaveBeenCalled();
		expect(open).toHaveBeenCalledExactlyOnceWith(url, "_blank", "noopener,noreferrer");
		expect(row.send).not.toHaveBeenCalled();
	});

	it.each([
		{ destination: "file:///tmp/mockup.html", fullscreen: true, tracking: true },
		{ destination: "file:///tmp/mockup.html", fullscreen: false, tracking: false },
		{ destination: "file:///tmp/mockup.html", fullscreen: true, tracking: false },
		{ destination: "mailto:example@example.org", fullscreen: true, tracking: true },
		{ destination: "javascript:void(0)", fullscreen: true, tracking: true },
		{ destination: "not a URL", fullscreen: true, tracking: true },
	])("never opens non-web OSC targets in Quarterdeck: %j", async ({ destination, fullscreen, tracking }) => {
		const row = await renderLinkRow(oscLink(destination, "Open this link"), { fullscreen, tracking });
		row.move(5);
		expect(row.hasLinkCursor()).toBe(sessionAgentId === "pi" && fullscreen && tracking);
		row.click();
		expect(row.send.mock.calls).toEqual(tracking ? [["\x1b[<0;1;1M"], ["\x1b[<0;1;1m"]] : []);
		expect(open).not.toHaveBeenCalled();
		expect(confirm).not.toHaveBeenCalled();
		row.move(305);
		expect(row.hasLinkCursor()).toBe(false);
	});

	it.runIf(sessionAgentId === "pi")("does not open a web-looking label on a Pi-owned file link", async () => {
		const row = await renderLinkRow(oscLink("file:///tmp/mockup.html", "https://example.org/label"));
		row.move(5);
		expect(row.hasLinkCursor()).toBe(true);
		row.click();
		expect(row.send.mock.calls).toEqual([["\x1b[<0;1;1M"], ["\x1b[<0;1;1m"]]);
		expect(confirm).not.toHaveBeenCalled();
		expect(open).not.toHaveBeenCalled();
	});

	it("leaves non-link input with fullscreen mouse tracking to xterm", () => {
		pointer("mousedown");
		pointer("mouseup");
		expect(downstreamDown).toHaveBeenCalledOnce();
		expect(downstreamUp).toHaveBeenCalledOnce();
		expect(confirm).not.toHaveBeenCalled();
		expect(open).not.toHaveBeenCalled();
	});

	it("removes document gesture listeners on disposal", async () => {
		await hover("detected");
		pointer("mousedown");
		disposeLinks();
		document.dispatchEvent(new MouseEvent("mouseup", { clientX: 10, clientY: 10 }));
		expect(open).not.toHaveBeenCalled();
	});
});
