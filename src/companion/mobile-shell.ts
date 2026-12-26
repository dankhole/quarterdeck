import { mobileIconNotices } from "./mobile-icon-notices.js";
import { mobileLaunchFormHtml, mobileLaunchSummaryHtml } from "./mobile-launch-view.js";
import { mobileLiveSettingsActionHtml, mobileLiveSettingsDialogHtml } from "./mobile-live-settings-view.js";
import { mobileProjectBadgeHtml, mobileProjectIcon } from "./mobile-project-icon.js";
import { mobileRefreshIcon } from "./mobile-refresh-icon.js";
import { mobileStylesCss } from "./mobile-styles.js";
import { mobileTaskIcon } from "./mobile-task-icon.js";
import { mobileToolbarStylesCss } from "./mobile-toolbar-styles.js";
import { mobileTrashActionHtml, mobileTrashButtonHtml, mobileTrashDialogHtml } from "./mobile-trash-view.js";

function icon(paths: string): string {
	return `<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
}

const mark = icon('<circle cx="11" cy="11" r="8"/><path d="m14 14 7 7M7 11l4-4 4 4"/>');
const expand = icon('<path d="m6 9 6 6 6-6"/>');
const back = icon('<path d="m15 5-7 7 7 7"/>');
const stop = icon('<rect x="5" y="5" width="14" height="14" rx="3" fill="currentColor"/>');
const send = icon('<path d="M12 20V4m-7 7 7-7 7 7"/>');

export const mobileHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<meta name="color-scheme" content="dark"><title>Quarterdeck Companion</title><link rel="stylesheet" href="/mobile.css"><script defer src="/mobile.js"></script></head>
<!--
${mobileIconNotices}
-->
<body><main><div class="relay-shell">
<header id="inbox-header" class="relay-header">
  <nav id="home-navigation" aria-label="Task views" hidden><button id="show-activity" type="button" aria-current="page">Activity</button><button id="show-project" type="button">Project</button></nav>
  <button id="refresh-activity" type="button" aria-label="Refresh activity">${mobileRefreshIcon}</button>
  <label class="project-picker" for="project-select">
    <span class="sr-only">Project</span>${mobileProjectIcon}
    <select id="project-select" disabled><option>Connecting…</option></select>${expand}
  </label>
  <button id="new-task" type="button" disabled>New task</button>
</header>
<div id="pairing-guide"><span aria-hidden="true">${mark}</span><h1>Pair with Quarterdeck</h1>
  <p>On your desktop, open <strong>Settings → Remote companion</strong> and choose <strong>Pair phone</strong>. Scan the QR code with your phone’s camera.</p>
</div>
<p id="relay-connection-status" role="status" aria-live="polite">Connecting to desktop…</p><button id="relay-retry" type="button" hidden>Retry connection</button><div id="relay-operation-status" role="status" aria-live="polite"></div>
<div id="activity" hidden aria-labelledby="activity-title">
  <h2 id="activity-title" class="sr-only">Activity across projects</h2>
  <p id="activity-status" role="status" aria-live="polite">Loading activity…</p>
  <ul id="activity-list" class="phone-task-list" aria-labelledby="activity-title"></ul>
  <p id="activity-empty" role="status"></p>
</div>
<div id="inbox" hidden>
  <h2 id="inbox-title" class="sr-only">Project tasks</h2>
  <ul id="conversation-list" class="phone-task-list" aria-labelledby="inbox-title"></ul><p id="inbox-empty" role="status"></p>
  ${mobileTrashButtonHtml}
</div>
<section id="task-detail" hidden aria-labelledby="task-detail-title"><header class="relay-header"><button id="close-task" type="button" aria-label="Back to tasks">${back}</button>
  <div class="header-label">
    <h1 id="task-detail-title" tabindex="-1"></h1>
    ${mobileProjectBadgeHtml("task-detail-project", { compact: true })}
  </div>
  <button id="task-actions" type="button" aria-label="Task actions" aria-haspopup="dialog" aria-controls="task-actions-dialog">${icon('<path d="M5 12h.01M12 12h.01M19 12h.01" stroke-width="4"/>')}</button>
  <dialog id="task-actions-dialog" aria-labelledby="actions-title">
    <header><h2 id="actions-title" tabindex="-1" autofocus>Task actions</h2><div class="phone-identity-end">${mobileProjectBadgeHtml("actions-project")}<button type="button" id="close-task-actions" aria-label="Close task actions">${icon('<path d="M6 6l12 12M6 18 18 6"/>')}</button></div></header>
    <p id="actions-task-reference" class="phone-task-card task-reference"><span class="phone-task-mark phone-task-mark--neutral" aria-hidden="true">${mobileTaskIcon}</span><span class="phone-task-content"><span id="actions-task-name" class="phone-task-title"></span><span id="actions-task-workspace" class="phone-task-workspace"></span></span></p>
    <div class="task-action-group">
      <div class="task-action-details">
        <p id="task-detail-state" role="status" aria-live="polite"></p>
        ${mobileLaunchSummaryHtml}
      </div>
      ${mobileLiveSettingsActionHtml}
    </div>
    <div class="task-action-group task-action-danger">
      <button id="stop-task" type="button" aria-expanded="false" aria-controls="stop-confirm" disabled hidden>${stop} Stop agent</button>
      ${mobileTrashActionHtml}
    </div>
  </dialog>
</header>${mobileLiveSettingsDialogHtml}<dialog id="stop-confirm" aria-labelledby="stop-confirm-heading" aria-describedby="stop-confirm-project stop-confirm-title" role="alertdialog"><div class="stop-confirm-content"><div class="phone-identity-heading"><h2 id="stop-confirm-heading">Stop agent?</h2>${mobileProjectBadgeHtml("stop-confirm-project")}</div><p id="stop-confirm-task" class="phone-task-card task-reference"><span class="phone-task-mark phone-task-mark--neutral" aria-hidden="true">${mobileTaskIcon}</span><span class="phone-task-content"><span id="stop-confirm-title" class="phone-task-title"></span></span></p><div class="stop-confirm-actions"><button id="cancel-stop" type="button">Cancel</button><button id="confirm-stop" type="button">Stop agent</button></div></div></dialog><div id="thread-scroller" tabindex="0" role="region" aria-label="Conversation messages"><div class="thread-note-wrap"><p id="thread-note"></p><button id="thread-retry" type="button" hidden>Retry</button></div><ol id="conversation-messages" aria-label="Messages"></ol></div><button id="jump-latest" type="button" hidden>New messages · Jump to latest</button><div id="thread-actions"><button id="review-draft" type="button" hidden>Review previous draft</button><button id="start-task" type="button" hidden>Start agent</button></div><p id="working-indicator" hidden role="status" aria-live="polite"><span id="working-label"></span></p><p id="composer-help" role="status" aria-live="polite"></p><form id="task-input"><label for="task-input-text"><span class="sr-only">Message agent</span><textarea id="task-input-text" rows="1" maxlength="4096" placeholder="Message agent…" disabled></textarea></label><button id="send-input" type="submit" aria-label="Send message" disabled>${send}</button></form></section></div>
${mobileTrashDialogHtml}
<dialog id="new-task-dialog" aria-labelledby="new-task-title">
  <form id="new-task-form" method="dialog">
    <header><h2 id="new-task-title" tabindex="-1" autofocus>New task</h2><select id="new-task-project" aria-label="Project"></select></header>
    <label for="new-task-name">Title<input id="new-task-name" name="title" placeholder="Give your task a name" maxlength="200" required></label>
    ${mobileLaunchFormHtml}
    <label for="new-task-prompt">Instructions<textarea id="new-task-prompt" name="prompt" placeholder="What should the agent do?" rows="10" maxlength="4096" required></textarea></label>
    <p id="create-status" role="status"></p>
    <div class="dialog-actions">
      <button id="create-task" type="submit">Create &amp; start</button>
      <button id="cancel-new-task" type="button">Cancel</button>
      <button id="save-task" type="submit">Save only</button>
    </div>
  </form>
</dialog>
<noscript>Enable JavaScript to pair and view your tasks.</noscript></main></body></html>`;

export const mobileCss = `* { box-sizing:border-box }
body,h1,h2,h3,p,pre,ul { margin:0 }
button,input,textarea,select { font:inherit }
button { cursor:pointer }
button:disabled, button[aria-disabled=true] { cursor:not-allowed }
dialog { padding:0 }
dialog::backdrop { background:#05070bd9 }
dialog form { display:grid }
${mobileStylesCss}
${mobileToolbarStylesCss}`;
