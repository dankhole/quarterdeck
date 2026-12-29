# Web UI Conventions

> Read this before any frontend work in `web-ui/`.

Follow the [desktop width priorities](ui-layout.md#desktop-width-priorities) for layout decisions. Design at 1920px first, then check 1440px and 1280px. A narrow container inside a desktop window is not a narrow-window design target.

## Stack

- Quarterdeck web-ui uses Tailwind CSS v4 for styling, Radix UI for accessible headless primitives, and Lucide React for icons.
- Custom UI primitives live in `src/components/ui/` (button, dialog, tooltip, kbd, spinner, cn utility).
- Toast notifications use `sonner` through `showAppToast` or `notifyError` from `@/components/app-toaster`. Explicit runtime errors notify at message ingestion, not by observing the last error string (identical later failures must still notify). Uncaught UI failures receive a coalesced, content-safe toast with Diagnostics guidance in the desktop renderer; console logs remain diagnostic-only to avoid duplicate notices and background-warning spam.

## Styling mental model

- Use Tailwind utility classes as the primary styling system. Prefer `className` over inline `style={{}}`.
- Prefer Tailwind classes over custom CSS when possible. Conditional Tailwind classes via `cn()` are better than CSS overrides for state-driven styling (e.g. selected/active variants). Use the relevant file under `src/styles/` for things Tailwind can't express: complex selectors (sibling combinators, attribute selectors), app-level layout glue, or styles that genuinely need to cascade.
- Only use inline `style={{}}` for truly dynamic values (colors from props/variables, computed positions from drag-and-drop, runtime-dependent dimensions).
- The design system tokens are defined in `src/styles/theme.css` inside `@theme { ... }`; `globals.css` is the stylesheet import entry point. Use Tailwind utilities that reference them: `bg-surface-0`, `text-text-primary`, `border-border`, etc.

## Design tokens (default palette)

The values below are for the original Quarterdeck palette. Use the semantic names so each preset can supply its own values.

- Surface hierarchy: `surface-0` (#1F2428, app bg / columns), `surface-1` (#24292E, navbar / project col / raised), `surface-2` (#2D3339, cards/inputs), `surface-3` (#353C43, hover), `surface-4` (#3E464E, pressed/scrollbars)
- Borders: `border` (#30363D, default), `border-bright` (#444C56, more visible), `border-focus` (#0084FF, focus rings)
- Text: `text-primary` (#E6EDF3), `text-secondary` (#8B949E), `text-tertiary` (#6E7681)
- Accent: `accent` (#0084FF), `accent-hover` (#339DFF)
- Status: `status-blue` (#4C9AFF), `status-green` (#3FB950), `status-orange` (#D29922), `status-red` (#F85149), `status-purple` (#A371F7), `status-gold` (#D4A72C)
- Border radius: `rounded-sm` (4px), `rounded-md` (6px), `rounded-lg` (8px), `rounded-xl` (12px)

## UI primitives (src/components/ui/)

- `Button` from `@/components/ui/button`: `variant="default"|"primary"|"danger"|"ghost"`, `size="sm"|"md"`, `icon={<LucideIcon />}`, `fill`, children for text content.
- `Dialog`, `DialogHeader`, `DialogBody`, `DialogFooter` from `@/components/ui/dialog`: For modals. `DialogHeader` takes a `title` string.
- `AlertDialog`, `AlertDialogTitle`, `AlertDialogDescription`, `AlertDialogAction`, `AlertDialogCancel` from `@/components/ui/dialog`: For destructive confirmations.
- `Tooltip` from `@/components/ui/tooltip`: `<Tooltip content="text"><trigger/></Tooltip>`.
- `Spinner` from `@/components/ui/spinner`: `size` (number), `className`.
- `Kbd` from `@/components/ui/kbd`: Keyboard shortcut display.
- `cn` from `@/components/ui/cn`: Utility for conditional className joining.

## Icons

- Use `lucide-react` for all icons. Import individual icons: `import { Settings, Plus, Play } from "lucide-react"`.
- Standard icon sizes: 14px for small buttons, 16px for default contexts.
- Pass icons as JSX elements to button `icon` prop: `icon={<Settings size={16} />}`.

## Radix UI primitives

- Use Radix directly for headless behavior: `@radix-ui/react-popover`, `@radix-ui/react-dropdown-menu`, `@radix-ui/react-checkbox`, `@radix-ui/react-switch`, `@radix-ui/react-collapsible`, `@radix-ui/react-select`.
- Style Radix components with Tailwind classes. Use `data-[state=checked]:` for state-driven styling.
- **Radix AlertDialog `onOpenChange` gotcha**: When using a controlled AlertDialog (`open` + `onOpenChange`), Both confirm and cancel paths can invoke `onOpenChange(false)`; that callback alone does not distinguish the accepted action from cancellation. This means if `onOpenChange` routes to a cancel handler, it will also fire after confirm. The confirm handler updates state via `setState` (async), so the cancel handler's closure still sees the old state. Fix: use a `useRef` flag — set it synchronously in the confirm handler, check it in the cancel handler, skip the revert if set. This applies to any controlled AlertDialog where confirm and cancel have different side effects.
- **Radix `asChild` requires `forwardRef` + rest props**: Any component passed as a child of a Radix `asChild` trigger (Popover.Trigger, Dialog.Trigger, DropdownMenu.Trigger, etc.) **must** use `React.forwardRef` and spread `...rest` props onto its root DOM element. Radix's internal `Slot` uses `cloneElement` to inject `onClick`, `aria-expanded`, `data-state`, and a `ref` — if the component doesn't forward these, the trigger renders visually but never opens. No error or warning is emitted. See `BranchPillTrigger` in `branch-selector-popover.tsx` for the correct pattern.

## Confirmations

Task and home checkout confirmations, cherry-pick landing confirmations, and eligible trash worktree notices always appear. Do not add suppression preferences or “don’t show again” controls.

## Dark themes

- Workspace and Compare windows use the same semantic CSS tokens from `src/styles/theme.css`. The original Quarterdeck palette defines the defaults; the shared catalog in `src/core/app-themes.ts` supplies both renderer choices and the protocol allowlist. Shared styles for the alternate presets should read tokens, not name an individual preset. Add new palettes to the catalog and stylesheet, and check contrast in the actual controls, search results, and Git diffs.
- Surface hierarchy: `bg-surface-0` (app background) -> `bg-surface-1` (raised panels) -> `bg-surface-2` (cards/inputs) -> `bg-surface-3` (hover) -> `bg-surface-4` (pressed). Pair filled controls with their designated foreground: `bg-action-primary` with `text-accent-foreground`, `bg-selection` with `text-selection-foreground`, and `bg-status-red` with `text-status-red-foreground`.
- The renderer reads the desktop profile's theme preference before mounting. This is not a project setting or a runtime config field. The terminal renderer, native startup and recovery screens, and standalone Markdown editor do not follow it.
- For large regions, use layout roles instead of fixed shade steps: `chrome` for toolbars, `panel` for side panels, `editor` for source and diff content, and `tree` for file trees. Use `dialog`, `dialog-chrome`, `field`, `composer`, `card`, and `scrim` for dialog surfaces, task prompts and cards, and modal backdrops. Fixed surface steps still work for state changes and small controls. Slate uses its darkest grey-green surface for both chrome and code. Mobile borrows the phone palette for desktop roles, including navy chrome, darker fields and mint actions with dark text.
- Use `search-*` tokens in Search to preserve each theme’s search palette. Use `.kb-meta-text` for secondary text on raised or hover surfaces; `text-text-tertiary` is for icons, not readable labels.
- All presets are dark. Do not use Blueprint, Tailwind's light-mode defaults, or the `dark:` prefix.
- The hosted companion builds the shared preset declarations from `theme.css` into its own stylesheet. Keep desktop-only rules inside the desktop-only markers. The shared card finish belongs with the theme tokens. Only the preset ID is published to the runtime. Map phone roles in `src/companion/mobile-styles.ts`.
- Use `--color-text-primary` for main text, typed values and setting names. Use `--color-text-context` for project switchers, standalone badges and inline phone choices. Keep desktop selector values gray, distinct from typed text. Use regular-weight `--color-readable-gray` for dialog titles and desktop floating labels, and `--color-muted-label` for task group headings. On tinted cards, project, branch and Shared use the same higher-contrast `--color-card-details` gray. Keep fallback prompts quieter than live replies with `--color-card-prompt`.
- Shared `--qd-*` variables own card geometry, field sizes and font weights (400 ordinary, 350 task card titles, 500 preference headings, floating picker values and actions, 600 strong emphasis). Prefer native `system-ui` on each platform, with bundled Inter Variable as a fallback. Verify actual glyph faces, not just the computed family list or font availability.

### Floating labels

- Use `FloatingInput`, `FloatingTextarea` and `FloatingSelect` for standalone fields and `kb-floating-picker` for custom picker triggers. In preference rows, associate the visible setting name and description with the compact control rather than repeating the label.
- Both renderers use `floating-label.css`. Empty labels rest inside the field and rise on focus or when populated. Pickers keep the label raised. Phone controls keep the caption inset and the existing touch targets.
- On desktop the 16px caption straddles the top edge of a 40px control. Reserve the upper 8px even when the field is empty. Match `--qd-field-surround` to the containing surface so the entire raised caption sits on one opaque color and interrupts the outline. Brighten the caption on focus and keep error and forced-color outlines distinct. Dense toolbar and preference selectors keep their filled treatment.
- A multiline editor must scroll **below** its caption. Padding scrolls with text; reserve a fixed band outside the scrollport and include it when measuring auto-growing editors.

## Hooks architecture

Prefer existing `react-use` hooks through `@/utils/react-use` when applicable. Keep package interoperability in that shared adapter, which imports from the public `react-use` entry point; do not introduce deep CommonJS imports at call sites.

### Directory structure

Hooks live in `src/hooks/` organized by domain. Every hook belongs to a domain subdirectory — the `src/hooks/` root is not a dumping ground for flat files. Current domains:

- `hooks/app/` — app-wide wiring (hotkeys, side effects, action models, layout resize)
- `hooks/board/` — task lifecycle, board state, trash workflow
- `hooks/diagnostics/` — unified flight-recorder panel, filters, snapshots, and bounded capture controls
- `hooks/debug/` — explicitly enabled developer-only tooling; do not add a second logging or diagnostic buffer here
- `hooks/git/` — branch operations, diffs, conflict resolution, commit panel
- `hooks/notifications/` — desktop notification configuration and sound previews
- `hooks/project/` — project navigation, project switching, sync
- `hooks/search/` — file finder, text search
- `hooks/settings/` — settings form, shortcut actions
- `hooks/terminal/` — PTY panels, shell management, auto-restart

When adding a new hook, place it in the most specific domain that fits. If nothing fits, create a new domain subdirectory rather than leaving it flat.

### Domain modules vs hooks

Separate domain logic from React wiring:

- **Domain module** (`foo-bar.ts`): Pure TypeScript — no React imports, no hooks, no JSX. Exports functions, types, and constants. Testable with plain `describe`/`it` — no `renderHook` needed.
- **Hook** (`use-foo-bar.ts`): Thin React adapter that reads state from context or props, calls domain functions, and writes results back via dispatch or setState.

**When to extract**: if a hook has >50 lines of logic that doesn't reference React APIs (`useState`, `useEffect`, `useCallback`, `useContext`, `useRef`), that logic belongs in a domain module. Good extraction candidates include: validation rules, state machine guards, data transforms, error classification, loading-state derivation, and format/display helpers.

**When NOT to extract**: if the hook is mostly React wiring (event listeners, effect setup, ref management) with minimal domain logic, keep it in one file. Examples: `use-document-visibility`, `use-escape-handler`, `use-app-hotkeys`.

### Naming convention

For a hook at `hooks/{domain}/use-foo-bar.ts`:

```
hooks/board/use-task-lifecycle.ts       ← hook (React wiring)
hooks/board/task-lifecycle.ts           ← domain module (pure TS)
hooks/board/use-task-lifecycle.test.tsx  ← hook integration test (needs renderHook)
hooks/board/task-lifecycle.test.ts      ← domain unit test (no React)
```

The domain module drops the `use-` prefix since it's not a hook.

### Backward-compatible re-exports

When moving types or functions from a hook to a domain module, add re-exports in the hook file so external consumers don't break:

```typescript
// In use-trash-workflow.ts — re-export moved types
export type { HardDeleteDialogState, TrashWarningState } from "@/hooks/board/trash-workflow";
export { INITIAL_HARD_DELETE_DIALOG_STATE, INITIAL_TRASH_WARNING_STATE } from "@/hooks/board/trash-workflow";
```

### Finding existing extractions

For examples of the pattern in the codebase, `ls web-ui/src/hooks/*/` and look for any `*.ts` file that does **not** start with `use-` — those are domain modules paired with their `use-*.ts` hook. Pick the one nearest to the domain you're working in and read both files to see how inputs/outputs are drawn.

### Non-hook files

General-purpose utilities, unrelated constants, and React components do not belong in `hooks/`. Place them in `utils/`, `terminal/`, or `components/` as appropriate. Colocated pure domain modules described above remain beside the hooks that adapt them.

### Domain barrel files

Each domain subdirectory has an `index.ts` that re-exports its hooks and result types. Consumers import from the domain barrel (`@/hooks/board`) for hooks used across many call sites, and from the specific file (`@/hooks/board/use-task-editor`) when the consumer is tightly coupled to one hook (e.g. a provider that wraps it).

Rules for the barrel:
- Only re-export hooks and their named result/input interfaces. Do not re-export internal domain-module helpers — consumers that need those should import directly from the domain module file.
- Keep entries alphabetized and grouped as `export type { ... }` followed by `export { ... }` per hook.
- Do not add a top-level `src/hooks/index.ts` that re-exports across domains — cross-domain imports must name their domain.

## Background refreshes

- Keep usable results visible while refreshing the same project and resource. Do not insert a progress row, announce a live status, or toast a routine refresh. A failed refresh should preserve usable choices and explain what needs attention near the affected control.
- On a cold read, delay passive loading feedback until the wait is noticeable (about 300 ms). For an on-demand picker, put the hint inside the open menu. Do not report an empty result until the read finishes. Keep progress feedback for explicit actions such as Start, Save and manual refresh.
- Scope cached presentation to the exact destination, including its location when relevant. Ignore superseded reads, even after switching away and back. A cached preview cannot authorize a write or launch. Never let an old search result remain selectable after its project or query changes.

## Dialog dropdowns and remembered selections

Radix dropdowns inside the new-task dialog use a dialog-local portal container and non-modal dropdown behavior (`modal={false}`). The task harness selector is the reference implementation.

Remembered harness selection must not create a second React render-state source while the dialog is open. Keep the visible value in draft state, persist the last selection directly to storage, retain only a non-rendering in-session fallback for storage failures, and resolve storage or fallback defaults only when opening or resetting the draft.

## Shortcut terminology

Quarterdeck has two unrelated shortcut systems:

- **Project shortcuts** (`RuntimeProjectShortcut`, `useShortcutActions`) run terminal commands in the dev shell from the top bar. They are project-scoped and use `appendNewline: true`.
- **Prompt shortcuts** (`PromptShortcut`, `usePromptShortcuts`) paste saved text into the task agent’s terminal from the task toolbar. They are global and never submit the text; the user reviews it and presses Enter.

Keep their types, persistence, and execution paths distinct.

## Validation

Follow [`../testing.md`](../testing.md). Start with colocated tests for the changed domain module, hook, component, or runtime helper. Use the complete renderer unit suite for broad shared-state or application-shell changes, and the isolated packaged Electron Agent Lab when the claim crosses the live runtime, PTY, persistence, host-integration, or visual boundary. Standalone browser smoke and authenticated Vite development paths are retired. Screenshots are evidence for rendering claims, not a default requirement for semantic UI changes.
