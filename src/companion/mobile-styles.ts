import { mobileInboxStylesCss } from "./mobile-inbox-styles.js";
import { mobileLaunchCss } from "./mobile-launch-view.js";
import { mobileMessageRendererCss } from "./mobile-message-renderer.js";
import { mobileThreadStylesCss } from "./mobile-thread-styles.js";

import { mobileTrashCss } from "./mobile-trash-view.js";

// Phone presentation for the hosted relay companion.
export const mobileStylesCss = `
:root { color-scheme:only dark }
body {
  --phone-canvas:#0e1118; --phone-chrome:#141b24; --phone-surface:#222d38; --phone-task-surface:#1d2733;
  --phone-user:#254a49; --phone-text:#f2f5fa; --phone-muted:#a7b4c6;
  --phone-line:#2a3544; --phone-accent:#78efd1; --phone-ink:#052720;
  --phone-good:#9dc3ff; --phone-warn:#ffca77; --phone-error:#ff9b9b;
  --phone-control-target:44px; --phone-toolbar-paint:36px;
  --phone-toolbar-inset:calc((var(--phone-control-target) - var(--phone-toolbar-paint)) / 2);
  margin:0; min-width:0; background:var(--phone-canvas); color:var(--phone-text);
  font:15px/1.48 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
}
main {
  height:100vh; height:100dvh; max-width:720px; margin-inline:auto; padding:0;
  display:flex; flex-direction:column; overflow:hidden; overflow-wrap:anywhere;
  background:var(--phone-canvas);
}
button {
  min-height:var(--phone-control-target); border-radius:12px; color:var(--phone-text); background:var(--phone-surface);
  border:1px solid var(--phone-line); font-size:14px; font-weight:600; touch-action:manipulation;
}
button:disabled { opacity:.5 }
button:enabled:active { filter:brightness(.85) }
:focus-visible { outline:2px solid var(--phone-accent); outline-offset:2px }
.relay-shell [hidden] { display:none!important }
.relay-shell { min-height:0; display:flex; flex-direction:column; flex:1 }
.sr-only {
  position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden;
  clip:rect(0,0,0,0); white-space:nowrap; border:0;
}
.relay-header {
  position:relative; flex:none; display:flex; align-items:center; gap:8px;
  padding:max(16px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) 0 max(16px,env(safe-area-inset-left));
}
.relay-header h1 { font-size:26px; line-height:1.2; font-weight:700; letter-spacing:-.04em }
.relay-header .header-label { flex:1; min-width:0 }
.relay-header .header-label h1, #task-detail-state { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
#new-task, #create-task {
  display:flex; align-items:center; justify-content:center; gap:4px; padding:0 12px;
  color:var(--phone-ink); background:var(--phone-accent); border:0; font-weight:650;
  border-block:var(--phone-toolbar-inset) solid transparent; background-clip:padding-box; border-radius:14px;
}
#pairing-guide { display:none }
.relay-shell:has(#relay-connection-status[data-state=ended]) { overflow:auto; padding:24px 20px max(24px,env(safe-area-inset-bottom)) }
.relay-shell:has(#relay-connection-status[data-state=ended]) #inbox-header { display:none }
.relay-shell:has(#relay-connection-status[data-state=ended]) #pairing-guide {
  display:block; margin:auto auto 18px; max-width:340px; text-align:center; color:var(--phone-muted);
}
#pairing-guide span { display:inline-grid; place-items:center; padding:16px; border-radius:20px; background:var(--phone-user); color:var(--phone-accent) }
#pairing-guide svg { width:36px; height:36px }
#pairing-guide h1 { margin:18px 0 12px; font-size:24px; letter-spacing:-.035em }
#pairing-guide h1, #pairing-guide strong { color:var(--phone-text) }
#relay-connection-status, #relay-operation-status:not(:empty) {
  flex:none; padding:9px max(16px,env(safe-area-inset-right)) 9px max(16px,env(safe-area-inset-left));
  background:var(--phone-chrome); font-size:13px; color:var(--phone-muted);
}
#relay-connection-status[data-state=connected] { display:none }
#relay-connection-status[data-state=reconnecting] { color:var(--phone-warn) }
#relay-connection-status[data-state=ended] { margin:0 auto auto; max-width:340px; border-radius:12px; text-align:center }
#relay-retry { align-self:flex-start; margin:4px 16px 8px; color:var(--phone-accent) }
#relay-operation-status.operation-confirmed:not(:empty) {
  position:absolute; clip-path:inset(50%); width:1px; height:1px; padding:0; overflow:hidden;
}
.phone-project-badge {
  display:inline-flex; align-items:center; gap:6px; min-width:0; margin:0; padding:4px 8px;
  border:1px solid color-mix(in srgb,var(--phone-line) 40%,transparent); border-radius:8px;
  background:color-mix(in srgb,var(--phone-chrome) 20%,transparent);
  color:#c7d3df; font-size:13px; font-weight:500; line-height:1.3;
}
.phone-project-badge svg { flex:none }
/* Long task metadata must shrink within its card, not widen the list's only track. */
.phone-task-list { display:grid; grid-template-columns:minmax(0,1fr); gap:8px; margin:0; padding:0; list-style:none }
.phone-task-list > li { min-width:0 }
/* Only tasks get this shared shaded surface. Navigation and actions keep their own treatment. */
.phone-task-card {
  --phone-task-tint:initial;
  --phone-task-padding-block:10px; --phone-task-padding-inline:12px;
  --phone-task-edge:color-mix(in srgb,var(--phone-task-tint,var(--phone-line)) 28%,var(--phone-line));
  --phone-task-face:linear-gradient(112deg,
    color-mix(in srgb,var(--phone-task-tint,var(--phone-task-surface)) 19%,var(--phone-task-rise,var(--phone-task-surface))),
    color-mix(in srgb,var(--phone-task-tint,var(--phone-task-surface)) 7%,var(--phone-task-surface)) 67%,var(--phone-task-surface));
  display:flex; align-items:center; gap:10px; min-width:0; min-height:64px;
  padding:var(--phone-task-padding-block) var(--phone-task-padding-inline);
  border:1px solid var(--phone-task-edge); border-radius:12px;
  background:var(--phone-task-face) var(--phone-task-surface); color:var(--phone-text); text-align:left;
}
.phone-task-content { display:block; flex:1; min-width:0 }
.phone-task-title { display:block; min-width:0; overflow-wrap:anywhere; font-size:15px; font-weight:400; line-height:1.4; letter-spacing:-.015em }
/* Keep list cards uniform without reserving space for absent title lines or metadata. */
.phone-task-card--list { height:87px }
.phone-task-card--list .phone-task-content {
  display:grid; grid-template-columns:minmax(0,1fr); row-gap:4px; font-size:15px;
}
.phone-task-card--list .phone-task-title {
  display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; font-weight:400;
}
.phone-task-meta { display:flex; flex-wrap:nowrap; align-items:center; gap:8px; min-width:0; overflow:hidden; white-space:nowrap }
.phone-task-meta .phone-task-workspace { color:#c7d3df }
.phone-task-meta:empty { display:none }
.phone-task-content > .phone-task-workspace { margin-top:3px }
.phone-task-workspace {
  display:flex; align-items:center; gap:8px; min-width:0; min-height:1.3em;
  color:var(--phone-muted); font-size:12px; font-weight:500; line-height:1.3;
}
.phone-task-workspace:empty { display:none }
.phone-task-branch { display:flex; align-items:center; gap:4px; min-width:0 }
.phone-task-branch svg, .phone-task-shared { flex:none }
.phone-task-branch-label { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-family:monospace }
.phone-task-shared { white-space:nowrap }
.phone-task-mark {
  flex:none; display:grid; place-items:center; width:26px; height:26px;
  color:var(--phone-muted); font-size:18px; line-height:1;
}
/* Dock is the default. Its decorative paint clips; the card itself retains its
   focus outline and hit area. Only rows with real status icons get a berth. */
html:not([data-phone-card-style="cast"]) .phone-task-card {
  --phone-task-cut:9px;
  --phone-task-dock-width:34px;
  position:relative; isolation:isolate; border-color:transparent; border-radius:4px;
  background:transparent;
}
html:not([data-phone-card-style="cast"]) .phone-task-card::before {
  content:""; position:absolute; z-index:-1; inset:-1px; pointer-events:none;
  border-radius:inherit;
  clip-path:polygon(0 0,calc(100% - var(--phone-task-cut)) 0,100% var(--phone-task-cut),100% 100%,0 100%);
  background:
    linear-gradient(-135deg,var(--phone-task-edge) calc(var(--phone-task-cut) * .7071 + 1px),transparent 0),
    var(--phone-task-recess,linear-gradient(transparent,transparent)),var(--phone-task-face);
  box-shadow:inset 0 0 0 1px var(--phone-task-edge);
}
html:not([data-phone-card-style="cast"]) .conversation-row {
  --phone-task-recess:linear-gradient(90deg,
    transparent calc(100% - var(--phone-task-dock-width)),
    color-mix(in srgb,var(--phone-task-edge) 60%,var(--phone-task-surface)) calc(100% - var(--phone-task-dock-width)),
    color-mix(in srgb,var(--phone-canvas) 78%,var(--phone-task-surface)) calc(100% - var(--phone-task-dock-width) + 1px));
  padding-inline-end:1px;
}
html:not([data-phone-card-style="cast"]) .conversation-row .phone-task-title-row {
  grid-template-columns:minmax(0,1fr) var(--phone-task-dock-width);
  column-gap:8px;
}
html:not([data-phone-card-style="cast"]) .conversation-row .phone-task-title-icons { justify-items:center }
html:not([data-phone-card-style="cast"]) .conversation-row .phone-task-meta,
html:not([data-phone-card-style="cast"]) .conversation-row .phone-task-title-row:has(.phone-task-uncommitted) + .phone-task-meta {
  padding-inline-end:calc(var(--phone-task-dock-width) + 8px);
}
/* Cast keeps the same color wash and lifts the face. Shade from the metadata's
   actual position so a short title still has exactly the shared 4px gap. */
html[data-phone-card-style="cast"] .phone-task-card {
  --phone-task-rise:color-mix(in srgb,var(--phone-task-surface) 87%,var(--phone-text));
  border-color:color-mix(in srgb,var(--phone-task-edge) 73%,var(--phone-text));
  background:linear-gradient(172deg,#e9f4ff15,transparent 57%),var(--phone-task-face) var(--phone-task-surface);
  box-shadow:inset 0 1px #e9f4ff19,0 3px 5px #03070b8c;
}
html[data-phone-card-style="cast"] .phone-task-card--list:has(.phone-task-meta:not(:empty)) {
  position:relative; isolation:isolate; overflow:clip;
}
html[data-phone-card-style="cast"] .phone-task-card--list .phone-task-meta {
  position:relative; overflow:visible;
}
html[data-phone-card-style="cast"] .phone-task-card--list .phone-task-meta:not(:empty)::before {
  content:""; position:absolute; z-index:-1; pointer-events:none;
  inset:-2px -100% -90px;
  background:linear-gradient(#8296af35,#8296af35) top / 100% 1px no-repeat,#090e1659;
}
/* Trash's glyph and Restore button flank the metadata column. Fade both the
   rule and fill inside that column, never painting underneath either control. */
html[data-phone-card-style="cast"] #trash-list .phone-task-meta:not(:empty)::before {
  inset:-2px -4px -90px;
  background:
    linear-gradient(90deg,transparent,#8296af35 14px,#8296af35 calc(100% - 14px),transparent) top / 100% 1px no-repeat,
    linear-gradient(90deg,transparent,#090e1659 14px,#090e1659 calc(100% - 14px),transparent);
}
/* FileDiff can overlap the footer boundary on a one-line title. Omit the
   divider for that row rather than drawing it across the glyph. */
html[data-phone-card-style="cast"] .conversation-row:has(.phone-task-uncommitted) .phone-task-meta::before {
  background:#090e1659;
}
@media (forced-colors:active) {
  html:not([data-phone-card-style="cast"]) .phone-task-card { border-color:CanvasText }
  html:not([data-phone-card-style="cast"]) .phone-task-card::before { display:none }
  html[data-phone-card-style="cast"] .phone-task-card { border-color:CanvasText; box-shadow:none }
}
.task-reference { min-height:0; padding-block:10px }
#relay-operation-status.operation-unknown { color:var(--phone-error)!important }
#check-status { margin-inline-start:8px; vertical-align:middle; color:var(--phone-accent) }
#new-task-dialog {
  width:min(calc(100% - 24px),32rem); max-height:92dvh; border-radius:22px; border-color:var(--phone-line); background:var(--phone-chrome);
  color:var(--phone-text); box-shadow:0 24px 64px #0008; overscroll-behavior:contain;
}
#new-task-dialog::backdrop { background:#05070bd9 }
#new-task-form { gap:12px; padding:16px; overflow-wrap:anywhere; grid-template-columns:minmax(0,1fr) }
#new-task-form header { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-block:-6px }
#new-task-title { flex:none; font-size:20px; letter-spacing:-.03em }
#new-task-project { min-width:var(--phone-control-target); min-height:var(--phone-control-target); background:transparent; color:var(--phone-accent); border:0; font-size:16px; font-weight:550; text-align:right; text-overflow:ellipsis }
#new-task-project option { color:var(--phone-text); background:var(--phone-chrome) }
#new-task-form label { display:grid; min-width:0; gap:7px; color:var(--phone-text); font-size:14px; font-weight:600 }
#new-task-form label[for=new-task-name] { grid-template-columns:auto minmax(0,1fr); align-items:center; gap:12px }
#new-task-form input, #new-task-form textarea {
  width:100%; min-width:0; padding:12px; border-radius:12px; border-color:var(--phone-line); background:var(--phone-canvas);
  color:var(--phone-text); font-size:16px; font-weight:400; resize:none;
}
#new-task-form :is(input, textarea) { min-height:var(--phone-control-target) }
#new-task-form #new-task-name { padding-block:8px }
#new-task-form ::placeholder { color:var(--phone-muted); opacity:1 }
#new-task-prompt { height:clamp(120px, 92dvh - 250px, 48dvh) }
#create-status { color:var(--phone-warn); font-size:13px }
#create-status:empty { display:none }
#new-task-form .dialog-actions { display:flex; flex-wrap:wrap; align-items:center; justify-content:flex-end; gap:6px }
#cancel-new-task, #save-task { background:transparent; border:0; padding:0 6px; color:var(--phone-text) }
#cancel-new-task { margin-right:auto; color:var(--phone-muted) }
#create-task { order:1 }
@media (max-width:360px) {
  #new-task-form { padding:12px }
  #new-task-form .dialog-actions button { font-size:13px; padding-inline:5px }
}
@media (max-height:480px) {
  #new-task-form { gap:8px; padding-block:10px }
  #new-task-form input, #new-task-form textarea { padding:8px }
  #new-task-prompt { height:clamp(96px, 92dvh - 212px, 180px) }
}
${mobileInboxStylesCss}
${mobileThreadStylesCss}
${mobileMessageRendererCss}
${mobileLaunchCss}
${mobileTrashCss}`;
