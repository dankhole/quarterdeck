import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { browserHostIntegrations } from "@/runtime/browser-host-integrations";
import type { MarkdownDocumentBridge } from "../../../src/shared/markdown-document-contract";
import { MarkdownDocumentWindow } from "./markdown-document-window";
import "./styles.css";

declare global {
	interface Window {
		readonly quarterdeckMarkdownDocument?: MarkdownDocumentBridge;
	}
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing Markdown document renderer root");
const bridge = window.quarterdeckMarkdownDocument;
// No runtime bootstrap in standalone windows. The dedicated session admits only focused clipboard writes.
if (bridge) browserHostIntegrations.configureCapabilities({ nativeUiAvailable: true, hostIntegrationMode: "native" });
createRoot(root).render(
	<StrictMode>
		{bridge ? (
			<MarkdownDocumentWindow bridge={bridge} />
		) : (
			<p role="alert" className="p-4 text-sm">
				The Markdown editor is only available in the Quarterdeck desktop app.
			</p>
		)}
	</StrictMode>,
);
