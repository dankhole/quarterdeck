import { getSearchQuery } from "@codemirror/search";
import { Decoration, type DecorationSet, type EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

const match = Decoration.mark({ class: "kb-search-preview-match" });
const currentMatch = Decoration.mark({ class: "kb-search-preview-match kb-search-preview-match-current" });

function highlight(view: EditorView): DecorationSet {
	const { state, viewport } = view;
	const query = getSearchQuery(state);
	if (!query.valid) return Decoration.none;
	const selection = state.selection.main;
	const cursor = query.getCursor(state, state.doc.lineAt(viewport.from).from, state.doc.lineAt(viewport.to).to);
	const marks = [];
	for (let result = cursor.next(); !result.done; result = cursor.next()) {
		const { from, to } = result.value;
		// The active range was verified against the runtime search result. Prefer it if the editor's regex engine differs.
		if (to > from && (selection.empty || from >= selection.to || to <= selection.from))
			marks.push(match.range(from, to));
	}
	if (!selection.empty && selection.from < viewport.to && selection.to > viewport.from) {
		marks.push(currentMatch.range(selection.from, selection.to));
	}
	return Decoration.set(marks, true);
}

/** Decorate visible matches without showing CodeMirror’s own Find panel. */
export const sourceSearchPreview = ViewPlugin.fromClass(
	class {
		decorations: DecorationSet;
		constructor(view: EditorView) {
			this.decorations = highlight(view);
		}
		update(update: ViewUpdate): void {
			if (
				update.docChanged ||
				update.viewportChanged ||
				update.selectionSet ||
				!getSearchQuery(update.startState).eq(getSearchQuery(update.state))
			)
				this.decorations = highlight(update.view);
		}
	},
	{ decorations: (plugin) => plugin.decorations },
);
