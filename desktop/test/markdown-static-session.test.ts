import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OnBeforeRequestListenerDetails, Session, WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import {
	MARKDOWN_DOCUMENT_URL as documentUrl,
	MARKDOWN_DOCUMENT_ORIGIN as origin,
} from "../../src/shared/markdown-document-contract.js";
import { installMarkdownStaticSession } from "../src/markdown-static-session.js";

function fixture() {
	const protocol = { handle: vi.fn<Session["protocol"]["handle"]>(), unhandle: vi.fn() };
	const onBeforeRequest =
		vi.fn<
			(
				filter: { urls: string[] },
				listener: (
					details: OnBeforeRequestListenerDetails,
					callback: (response: { cancel?: boolean }) => void,
				) => void,
			) => void
		>();
	const permissions = {
		setPermissionCheckHandler: vi.fn<Session["setPermissionCheckHandler"]>(),
		setPermissionRequestHandler: vi.fn<Session["setPermissionRequestHandler"]>(),
		setDevicePermissionHandler: vi.fn(),
		setDisplayMediaRequestHandler: vi.fn(),
	};
	const session = { protocol, webRequest: { onBeforeRequest }, on: vi.fn(), ...permissions } as unknown as Session;
	return { session, protocol, onBeforeRequest, permissions };
}

describe("standalone Markdown session", () => {
	it("only permits a focused, registered, non-synthetic document to write sanitized text", () => {
		const contents = {
			id: 1,
			mainFrame: { url: documentUrl },
			isDestroyed: () => false,
			isFocused: vi.fn(() => true),
		};
		const sender = contents as unknown as WebContents;
		for (const allow of [true, false]) {
			const f = fixture();
			contents.isFocused.mockReturnValue(true);
			installMarkdownStaticSession(f.session, "unused", (id) => (id === 1 ? sender : undefined), allow);
			const check = f.permissions.setPermissionCheckHandler.mock.calls[0][0];
			if (!check) throw new Error("Expected permission check handler");
			const details = { isMainFrame: true, requestingUrl: documentUrl };
			expect(check(sender, "clipboard-sanitized-write", origin, details)).toBe(allow);
			expect(check(sender, "clipboard-read", origin, details)).toBe(false);
			expect(check(sender, "clipboard-sanitized-write", origin, { ...details, isMainFrame: false })).toBe(false);
			expect(check(sender, "clipboard-sanitized-write", "https://example.org", details)).toBe(false);
			expect(check(null, "clipboard-sanitized-write", origin, details)).toBe(false);
			contents.isFocused.mockReturnValue(false);
			expect(check(sender, "clipboard-sanitized-write", origin, details)).toBe(false);
		}
	});

	it("serves only the packaged entry and known JavaScript/styles and denies requests, permissions and downloads outside that surface", async () => {
		const path = await mkdtemp(join(tmpdir(), "markdown-static-"));
		const f = fixture();
		const contents = { mainFrame: { url: documentUrl }, isDestroyed: () => false } as unknown as WebContents;
		try {
			await mkdir(join(path, "assets/fonts"), { recursive: true });
			const font = "assets/fonts/inter-latin-wght-normal.woff2";
			await writeFile(join(path, font), "woff2");
			await writeFile(join(path, "assets/fonts/other.woff2"), "other");
			await writeFile(join(path, "index.html"), "<!doctype html>");
			await writeFile(join(path, "assets/entry-abc.js"), "export {};");
			await writeFile(join(path, "assets/entry-abc.css"), "body {}");
			await writeFile(join(path, "assets/notes.md"), "private");
			if (process.platform !== "win32")
				await symlink(join(path, "assets/entry-abc.js"), join(path, "assets/alias.js"));
			const remove = installMarkdownStaticSession(f.session, path, (id) => (id === 1 ? contents : undefined));
			const handler = f.protocol.handle.mock.calls[0][1];
			const listener = f.onBeforeRequest.mock.calls[0][1];
			const resource = `${origin}/assets/entry-abc.js`;
			const css = `${origin}/assets/entry-abc.css`;
			const entry = await handler(new Request(documentUrl));
			expect(entry.status).toBe(200);
			expect(entry.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
			expect(entry.headers.get("Content-Security-Policy")).toContain("connect-src 'none'");
			expect(await entry.text()).toBe("<!doctype html>");
			expect(entry.headers.get("Content-Security-Policy")).toContain("font-src 'self'");
			expect((await handler(new Request(`${origin}/${font}`))).headers.get("Content-Type")).toBe("font/woff2");
			for (const [url, type] of [
				[resource, "text/javascript"],
				[css, "text/css"],
			]) {
				const response = await handler(new Request(url));
				expect(response.status).toBe(200);
				expect(response.headers.get("Content-Type")).toBe(`${type}; charset=utf-8`);
			}
			for (const url of [
				`${resource}?fake=1`,
				`${resource}#other`,
				`${origin}/assets/alias.js`,
				`${origin}/assets/notes.md`,
				`${origin}/assets/fonts/other.woff2`,
				`${origin}/assets/%65ntry-abc.js`,
				"app://quarterdeck/index.html",
				`${origin}/api/trpc/projects.list`,
				"file:///tmp/notes.md",
				"https://example.com/image.png",
				"ws://127.0.0.1:9876/api/runtime/ws",
			]) {
				expect((await handler(new Request(url))).status).toBe(404);
			}
			expect((await handler(new Request(documentUrl, { method: "POST" }))).status).toBe(404);
			const intercept = (fields: Partial<OnBeforeRequestListenerDetails>): boolean => {
				const callback = vi.fn();
				listener(
					{
						url: resource,
						method: "GET",
						resourceType: "script",
						frame: contents.mainFrame,
						initiatorOrigin: origin,
						webContentsId: 1,
						...fields,
					} as OnBeforeRequestListenerDetails,
					callback,
				);
				return callback.mock.calls[0][0].cancel;
			};
			expect(intercept({})).toBe(false);
			expect(intercept({ url: `${origin}/${font}`, resourceType: "font" })).toBe(false);
			expect(intercept({ url: `${origin}/${font}` })).toBe(true);
			expect(
				intercept({ url: documentUrl, resourceType: "mainFrame", frame: null, initiatorOrigin: undefined }),
			).toBe(false);
			for (const fields of [
				{ resourceType: "xhr" },
				{ resourceType: "subFrame" },
				{ frame: null },
				{ initiatorOrigin: "https://example.com" },
				{ webContentsId: 2 },
				{ url: "https://example.com/image.png", resourceType: "image" },
				{ url: "file:///tmp/notes.md" },
				{ url: "ws://127.0.0.1:9876/api/runtime/ws", resourceType: "webSocket" },
			] satisfies Array<Partial<OnBeforeRequestListenerDetails>>)
				expect(intercept(fields)).toBe(true);
			const check = f.permissions.setPermissionCheckHandler.mock.calls[0][0];
			expect(check?.(contents, "clipboard-read", origin, { isMainFrame: true })).toBe(false);
			const request = f.permissions.setPermissionRequestHandler.mock.calls[0][0];
			const response = vi.fn();
			request?.(contents, "notifications", response, { isMainFrame: true, requestingUrl: documentUrl });
			expect(response).toHaveBeenCalledWith(false);
			remove();
			expect(f.protocol.unhandle).toHaveBeenCalledWith("app");
		} finally {
			await rm(path, { recursive: true, force: true });
		}
	});
});
