import { contextBridge, type IpcRendererEvent, ipcRenderer } from "electron";
import {
	MARKDOWN_DOCUMENT_CHANNELS as channels,
	MARKDOWN_DOCUMENT_URL,
	type MarkdownDocumentBridge,
	type MarkdownDocumentCommand,
} from "../../src/shared/markdown-document-contract.js";

if (window === window.top && window.location.href === MARKDOWN_DOCUMENT_URL) {
	const bridge: MarkdownDocumentBridge = {
		load: () => ipcRenderer.invoke(channels.load),
		save: (content, saveAs) => ipcRenderer.invoke(channels.save, content, saveAs),
		reload: () => ipcRenderer.invoke(channels.reload),
		setDirty: (dirty) => ipcRenderer.sendSync(channels.dirty, dirty) === true,
		onCommand(listener) {
			const receive = (_event: IpcRendererEvent, command: MarkdownDocumentCommand): void => listener(command);
			ipcRenderer.on(channels.command, receive);
			return () => ipcRenderer.removeListener(channels.command, receive);
		},
	};
	contextBridge.exposeInMainWorld("quarterdeckMarkdownDocument", bridge);
}
