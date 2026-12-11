import { forwardRef, useMemo } from "react";

import { useSourceLanguage } from "@/hooks/editor/use-source-language";
import { detectSourceEditorLineSeparator } from "./source-editor-context";
import { SourceEditorCore, type SourceEditorCoreProps, type SourceEditorHandle } from "./source-editor-core";

export type { SourceEditorAction, SourceEditorActionContext, SourceEditorRange } from "./source-editor-context";
export { detectSourceEditorLineSeparator } from "./source-editor-context";
export type { SourceEditorHandle } from "./source-editor-core";

export interface SourceEditorProps
	extends Omit<SourceEditorCoreProps, "allowFileDrop" | "languageExtension" | "lineSeparator"> {
	language: string;
}

/** Resolve project file types without coupling the shared editor to the language catalog. */
export const SourceEditor = forwardRef<SourceEditorHandle, SourceEditorProps>(function SourceEditor(
	{ language, ...props },
	ref,
) {
	const { path, value } = props;
	const languageExtension = useSourceLanguage(language, path);
	const lineSeparator = useMemo(() => detectSourceEditorLineSeparator(value), [value]);
	return <SourceEditorCore {...props} languageExtension={languageExtension} lineSeparator={lineSeparator} ref={ref} />;
});
