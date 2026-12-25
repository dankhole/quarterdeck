import { mobileLaunchFormHtml, mobileLaunchSummaryHtml } from "./mobile-launch-view.js";
import { mobileStylesCss } from "./mobile-styles.js";
import { mobileTrashActionHtml, mobileTrashButtonHtml, mobileTrashDialogHtml } from "./mobile-trash-view.js";
import { companionThemeCss } from "./theme.js";

function section(id: string, title: string): string {
	return `<section id="${id}" class="task-section" aria-labelledby="${id}-title"><div class="section-heading"><span class="dot" aria-hidden="true"></span><h2 id="${id}-title">${title}</h2><span class="count" id="${id}-count"></span></div><ul id="${id}-tasks" aria-labelledby="${id}-title"></ul><p class="empty" id="${id}-empty"></p></section>`;
}

function icon(paths: string): string {
	return `<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
}

const mark = icon('<circle cx="11" cy="11" r="8"/><path d="m14 14 7 7M7 11l4-4 4 4"/>');
const add = icon('<path d="M12 5v14M5 12h14"/>');
const folder = icon('<path d="M3 7V5a1 1 0 0 1 1-1h5l3 3h8a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>');
const expand = icon('<path d="m6 9 6 6 6-6"/>');
const back = icon('<path d="m15 5-7 7 7 7"/>');
const stop = icon('<rect x="5" y="5" width="14" height="14" rx="3" fill="currentColor"/>');
const send = icon('<path d="M12 20V4m-7 7 7-7 7 7"/>');

export const mobileHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<meta name="color-scheme" content="dark"><title>Quarterdeck Companion</title><link rel="stylesheet" href="/mobile.css"><script defer src="/mobile.js"></script></head>
<body><main><div class="serve-shell"><header class="app-header"><div><p class="brand"><span aria-hidden="true" class="mark">Q</span> Quarterdeck Companion</p><h1 id="project">Project tasks</h1></div><button id="refresh" type="button"><span aria-hidden="true">↻</span> Refresh</button></header>
<p id="connection-status" class="connection-status" role="status" aria-live="polite">Not paired</p>
<div id="board" hidden>${section("in_progress", "In Progress")}${section("review", "Review")}</div></div>
<div class="relay-shell">
<header id="inbox-header" class="relay-header">
  <div class="header-label"><h1>Tasks</h1></div>
  <button id="new-task" type="button" disabled>${add} New task</button>
</header>
<div id="pairing-guide"><span aria-hidden="true">${mark}</span><h1>Pair with Quarterdeck</h1>
  <p>On your desktop, open <strong>Settings → Remote companion</strong> and choose <strong>Pair phone</strong>. Scan the QR code with your phone’s camera.</p>
</div>
<p id="relay-connection-status" role="status" aria-live="polite">Connecting to desktop…</p><button id="relay-retry" type="button" hidden>Retry connection</button><div id="relay-operation-status" role="status" aria-live="polite"></div>
<div id="inbox" hidden>
  <label class="project-picker" for="project-select">
    <span class="sr-only">Project</span>${folder}
    <select id="project-select" disabled><option>Connecting…</option></select>${expand}
  </label>
  <h2 id="inbox-title" class="sr-only">Project tasks</h2>
  <ul id="conversation-list" aria-labelledby="inbox-title"></ul><p id="inbox-empty" role="status"></p>
  ${mobileTrashButtonHtml}
</div>
<section id="task-detail" hidden aria-labelledby="task-detail-title"><header class="relay-header"><button id="close-task" type="button" aria-label="Back to tasks">${back}</button>
  <div class="header-label">
    <h1 id="task-detail-title" tabindex="-1"></h1>
    <div class="task-meta">
      <p id="task-detail-state"></p>
      <p id="working-indicator" hidden role="status" aria-live="polite"><span id="working-label"></span></p>
    </div>
  </div>
  <button id="task-actions" type="button" aria-label="Task actions" aria-haspopup="dialog" aria-controls="task-actions-dialog">${icon('<path d="M5 12h.01M12 12h.01M19 12h.01" stroke-width="4"/>')}</button>
  <dialog id="task-actions-dialog" aria-labelledby="actions-title">
    <header><h2 id="actions-title">Task actions</h2><button type="button" id="close-task-actions" aria-label="Close task actions">${icon('<path d="M6 6l12 12M6 18 18 6"/>')}</button></header>
    <p class="task-reference" id="actions-task-name"></p>
    ${mobileLaunchSummaryHtml}
    <p id="task-model-help">To change the model or thinking level for this session, use the agent’s controls on desktop.</p>
    <button id="stop-task" type="button" aria-expanded="false" aria-controls="stop-confirm" disabled hidden>${stop} Stop agent</button>
    ${mobileTrashActionHtml}
  </dialog>
  <div id="stop-confirm" hidden role="group" aria-label="Confirm stop agent"><p>Stop this agent?</p><div><button id="cancel-stop" type="button">Cancel</button><button id="confirm-stop" type="button">Stop</button></div></div></header><div id="thread-scroller" tabindex="0" role="region" aria-label="Conversation messages"><div class="thread-note-wrap"><p id="thread-note"></p><button id="thread-retry" type="button" hidden>Retry</button></div><ol id="conversation-messages" aria-label="Messages"></ol></div><button id="jump-latest" type="button" hidden>New messages · Jump to latest</button><div id="thread-actions"><button id="review-draft" type="button" hidden>Review previous draft</button><button id="start-task" type="button" hidden>Start agent</button></div><p id="composer-help" role="status" aria-live="polite"></p><form id="task-input"><label for="task-input-text"><span class="sr-only">Message agent</span><textarea id="task-input-text" rows="1" maxlength="4096" placeholder="Message agent…" disabled></textarea></label><button id="send-input" type="submit" aria-label="Send message" disabled>${send}</button></form></section></div>
${mobileTrashDialogHtml}
<dialog id="new-task-dialog" aria-labelledby="new-task-title">
  <form id="new-task-form" method="dialog">
    <header><h2 id="new-task-title">New task</h2><select id="new-task-project" aria-label="Project"></select></header>
    <label for="new-task-name">Title<input id="new-task-name" name="title" placeholder="Give your task a name" maxlength="200" required></label>
    ${mobileLaunchFormHtml}
    <label for="new-task-prompt">Instructions<textarea id="new-task-prompt" name="prompt" placeholder="What should the agent do?" rows="10" maxlength="4096" required></textarea></label>
    <p id="create-status" role="status"></p>
    <div class="dialog-actions">
      <button id="cancel-new-task" type="button">Cancel</button>
      <button id="create-task" type="submit">Create &amp; start</button>
      <button id="save-task" type="submit">Save only</button>
    </div>
  </form>
</dialog>
<noscript>Enable JavaScript to pair and view your tasks.</noscript></main></body></html>`;

export const mobileCss = `${companionThemeCss}
:root { color-scheme:only dark; font:100%/1.45 var(--font-sans); color:var(--color-text-primary); background:var(--color-surface-0) }
* { box-sizing:border-box } body,h1,h2,h3,p,pre,ul { margin:0 } body { min-width:20rem } main { margin:auto; max-width:42rem; padding:max(.875rem, env(safe-area-inset-top)) max(.875rem, env(safe-area-inset-right)) max(.875rem, env(safe-area-inset-bottom)) max(.875rem, env(safe-area-inset-left)); overflow-wrap:anywhere }
button,input,textarea,select { font:inherit } button { min-height:44px; padding:.35rem .7rem; color:inherit; cursor:pointer; background:var(--color-surface-2); border:1px solid var(--color-border-bright); border-radius:var(--radius-md); font-size:.88rem; font-weight:650 } button:disabled, button[aria-disabled=true] { opacity:.58; cursor:not-allowed } :focus-visible { outline:2px solid var(--color-status-blue); outline-offset:2px }
.app-header { display:flex; justify-content:space-between; align-items:center; gap:.75rem; padding-block:.25rem .6rem } h1 { font-size:1.4rem; line-height:1.22 } .brand { display:flex; align-items:center; gap:.4rem; margin-bottom:.35rem; color:var(--color-text-secondary); font-size:.83rem; font-weight:600 }.mark { width:1.4rem; height:1.4rem; display:grid; place-items:center; border-radius:var(--radius-sm); background:var(--color-surface-3); color:var(--color-text-primary) }
.connection-status,#operation-status,.empty { color:var(--color-text-secondary); font-size:.83rem }.connection-status { min-height:1.35rem; padding-bottom:.35rem }.connection-status[data-state=connected] { color:var(--color-status-green) }.connection-status[data-state=reconnecting] { color:var(--color-status-orange) }.connection-status[data-state=ended],.operation-unknown { color:var(--color-status-red)!important }
.project-picker { display:grid; gap:.2rem; padding:.55rem .65rem; background:var(--color-surface-1); border:1px solid var(--color-border-bright); border-radius:var(--radius-md); color:var(--color-text-secondary); font-size:.76rem; font-weight:650; text-transform:uppercase; letter-spacing:.04em }.project-picker select { width:100%; min-height:44px; padding:.35rem .45rem; color:var(--color-text-primary); background:var(--color-surface-2); border:1px solid var(--color-border-bright); border-radius:var(--radius-sm); text-transform:none; letter-spacing:normal }
.toolbar { display:flex; gap:.65rem; align-items:center; min-height:3.6rem }.toolbar #new-task { border-color:var(--color-status-green); color:var(--color-status-green) }.toolbar #operation-status { flex:1; text-align:right }
#board:not([hidden]) { display:grid; gap:.75rem }.task-section { --column:var(--color-accent); min-width:0; padding:0 .5rem .5rem; background:var(--color-surface-1); border-radius:var(--radius-lg) } #review { --column:var(--color-status-green) }.section-heading { display:flex; align-items:center; gap:.5rem; min-height:2.5rem; padding:0 .25rem } h2 { font-size:1rem; line-height:1.3 }.count { font-size:.78rem; color:var(--color-text-secondary); font-variant-numeric:tabular-nums }.dot { flex:none; width:.85rem; height:.85rem; border:2px solid var(--column); border-radius:50%; background:linear-gradient(to right,var(--column) 50%,transparent 50%) }#review .dot { background:conic-gradient(transparent 25%,var(--column) 25%) }
ul { list-style:none; padding:0; display:grid; gap:.5rem }li { display:grid; gap:.4rem; padding:.65rem .7rem; background:var(--color-surface-2); border:1px solid var(--color-border-bright); border-radius:var(--radius-md) }li h3 { font-size:.98rem; line-height:1.35 }.task-card { width:100%; min-height:0; padding:0; border:0; border-radius:0; background:transparent; text-align:left }.task-card:disabled { opacity:1 }.preview { color:var(--color-text-secondary); font-size:.875rem; white-space:pre-wrap }.card-footer { display:flex; flex-wrap:wrap; gap:.45rem; align-items:center }.card-footer button { background:var(--color-surface-1) }.start { color:var(--color-status-green) }.danger { color:var(--color-status-red) }.badge { --tone:var(--color-text-secondary); color:var(--tone); background:color-mix(in srgb,var(--tone) 15%,transparent); border-radius:var(--radius-sm); padding:.1rem .4rem; font-size:.78rem; font-weight:650 }.badge.neutral { background:var(--color-surface-3) }.badge.running { --tone:var(--color-accent) }.badge.review { --tone:var(--color-status-green) }.badge.attention { --tone:var(--color-status-orange) }.badge.error { --tone:var(--color-status-red) }.card-footer .badge { margin-left:auto }.empty { text-align:center; padding:.5rem }.empty:empty { display:none }
.task-detail { display:grid; gap:.65rem; margin-top:.75rem; padding:.7rem; background:var(--color-surface-1); border:1px solid var(--color-border-bright); border-radius:var(--radius-lg) }.detail-heading { display:flex; justify-content:space-between; align-items:start; gap:.5rem }.detail-state { color:var(--color-text-secondary); font-size:.8rem }#session-output { min-height:9rem; max-height:45vh; overflow:auto; padding:.65rem; color:var(--color-text-primary); background:#11161a; border:1px solid var(--color-border-bright); border-radius:var(--radius-sm); font: .78rem/1.45 ui-monospace, SFMono-Regular, Consolas, monospace; white-space:pre-wrap }.task-input { display:grid; gap:.35rem }.task-input label { color:var(--color-text-secondary); font-size:.82rem }.task-input textarea, dialog input, dialog textarea { width:100%; padding:.55rem; resize:vertical; color:var(--color-text-primary); background:var(--color-surface-2); border:1px solid var(--color-border-bright); border-radius:var(--radius-sm) }.task-input>div { display:flex; gap:.5rem; flex-wrap:wrap }
body:not([data-companion-mode=relay]) .relay-only { display:none!important }
dialog { width:min(calc(100% - 1.5rem),32rem); padding:0; color:var(--color-text-primary); background:var(--color-surface-1); border:1px solid var(--color-border-bright); border-radius:var(--radius-lg) }dialog::backdrop { background:rgb(0 0 0 / .65) }dialog form { display:grid; gap:.75rem; padding:1rem }dialog label { display:grid; gap:.35rem; color:var(--color-text-secondary); font-size:.84rem }.dialog-help { color:var(--color-text-secondary); font-size:.82rem }.dialog-actions { display:flex; justify-content:flex-end; gap:.5rem; flex-wrap:wrap }.dialog-actions button:last-child { color:var(--color-status-green); border-color:var(--color-status-green) }
@media (max-width:25rem) { .app-header { align-items:start; flex-direction:column }.app-header #refresh { align-self:flex-end }.toolbar { align-items:start; flex-direction:column }.toolbar #operation-status { text-align:left } }
${mobileStylesCss}`;
