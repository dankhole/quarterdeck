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
  --phone-project-color:initial;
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
dialog h2[autofocus] { outline:none }
#new-task-dialog, #task-actions-dialog, #live-settings-dialog, #stop-confirm { max-width:100% }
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
.relay-header .header-label h1 { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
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
  border:1px solid color-mix(in srgb,var(--phone-project-color,var(--phone-line)) 16%,var(--phone-line)); border-radius:8px;
  background:color-mix(in srgb,var(--phone-project-color,var(--phone-surface)) 9%,var(--phone-surface));
  color:#c7d3df; font-size:13px; font-weight:500; line-height:1.3;
}
.phone-project-badge svg { flex:none; color:var(--phone-project-color,var(--phone-muted)) }
.phone-project-badge .phone-project-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.phone-identity-heading { display:flex; align-items:center; gap:8px; min-width:0; width:100% }
.phone-identity-heading h2 { flex:none }
.phone-identity-heading .phone-project-badge { flex:0 1 auto; margin-inline-start:auto; overflow:hidden }
.phone-identity-end { display:flex; align-items:center; gap:8px; min-width:0; margin-inline-start:auto }
.phone-identity-end .phone-project-badge { flex:0 1 auto; overflow:hidden }
/* Only metadata inside cards and Chat uses the transparent compact treatment. */
.phone-project-badge--compact {
  gap:4px; padding:2px 0; border:0; background:transparent; font-size:12px;
}
.phone-project-badge--compact svg { width:14px; height:14px }
/* Long task metadata must shrink within its card, not widen the list's only track. */
.phone-task-list { display:grid; grid-template-columns:minmax(0,1fr); gap:8px; margin:0; padding:0; list-style:none }
.phone-task-list > li { min-width:0 }
/* Only tasks get this shared shaded surface. Navigation and actions keep their own treatment. */
.phone-task-card {
  --phone-task-tint:initial;
  --phone-task-padding-block:10px; --phone-task-padding-inline:12px;
  --phone-task-cut:10px; --phone-task-cut-line:calc(var(--phone-task-cut) * .7071 + 1px);
  --phone-task-cap-width:30px;
  --phone-task-edge:color-mix(in srgb,var(--phone-task-tint,var(--phone-line)) 28%,var(--phone-line));
  --phone-task-face:linear-gradient(112deg,
    color-mix(in srgb,var(--phone-task-tint,var(--phone-task-surface)) 19%,var(--phone-task-surface)),
    color-mix(in srgb,var(--phone-task-tint,var(--phone-task-surface)) 7%,var(--phone-task-surface)) 67%,var(--phone-task-surface));
  position:relative; isolation:isolate; display:flex; align-items:center; gap:10px; min-width:0; min-height:64px;
  padding:var(--phone-task-padding-block) var(--phone-task-padding-inline);
  border:1px solid transparent; border-radius:4px;
  background:transparent; color:var(--phone-text); text-align:left;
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
.phone-task-meta { display:flex; flex-wrap:nowrap; align-items:center; gap:6px; min-width:0; overflow:hidden; white-space:nowrap; color:#b9c4cf }
.phone-task-meta .phone-task-workspace { flex:1 1 0; color:inherit }
.phone-task-meta:has(.phone-project-badge) .phone-task-workspace { justify-content:flex-end; margin-inline-start:auto }
.phone-task-meta .phone-task-workspace .phone-task-branch { flex:0 1 auto }
.phone-task-meta:not(:has(.phone-project-badge)) .phone-task-shared { margin-inline-start:auto }
.phone-task-meta:empty { display:none }
.phone-task-content > .phone-task-workspace { margin-top:3px }
.phone-task-workspace {
  display:flex; align-items:center; gap:6px; min-width:0; min-height:1.3em;
  color:var(--phone-muted); font-size:12px; font-weight:500; line-height:1.3;
}
.phone-task-workspace:empty { display:none }
.phone-task-branch { display:flex; align-items:center; gap:4px; min-width:0 }
.phone-task-branch svg, .phone-task-shared { flex:none }
.phone-task-branch-label { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-family:monospace }
.phone-task-shared { padding:0 4px; border:1px solid color-mix(in srgb,currentColor 20%,transparent); border-radius:3px; line-height:1.2; white-space:nowrap }
.phone-task-mark {
  flex:none; display:grid; place-items:center; width:26px; height:26px;
  color:var(--phone-muted); font-size:18px; line-height:1;
}
/* Keep the diagonally clipped frame behind the full-size hit area and focus outline. */
.phone-task-card::before {
  content:""; position:absolute; z-index:-1; inset:-1px; pointer-events:none;
  border-radius:inherit;
  clip-path:polygon(0 0,calc(100% - var(--phone-task-cut)) 0,100% var(--phone-task-cut),100% 100%,0 100%);
  background:
    linear-gradient(225deg,var(--phone-task-edge) var(--phone-task-cut-line),transparent 0),
    var(--phone-task-face);
  box-shadow:inset 0 0 0 1px var(--phone-task-edge);
}
/* Only the title can reach the top cap; metadata uses the full card width.
   Reserve the actual horizontal icon span, not a fixed two-icon tray. */
.conversation-row:has(.phone-task-uncommitted) { --phone-task-cap-width:49px }
.conversation-row:has(.phone-task-title-icons:not(:empty)) .phone-task-title {
  padding-inline-end:calc(var(--phone-task-cap-width) - var(--phone-task-padding-inline) + 6px);
}
@media (forced-colors:active) {
  .phone-task-card { border-color:CanvasText }
  .phone-task-card::before { display:none }
}
.task-reference { min-height:0; padding-block:10px }
.phone-setting-rows { min-width:0; padding-inline:14px; border-radius:13px; background:var(--phone-surface) }
.phone-setting-rows label { position:relative; display:flex; align-items:center; gap:12px; color:var(--phone-muted); font-size:14px }
.phone-setting-rows label + label { border-top:1px solid var(--phone-line) }
.phone-setting-rows label::after {
  content:""; position:absolute; right:2px; top:calc(50% - 5px); width:6px; height:6px;
  border:solid currentColor; border-width:0 1.5px 1.5px 0; transform:rotate(45deg); pointer-events:none;
}
.phone-setting-rows select {
  flex:1; min-width:0; height:52px; padding:0 20px 0 0; appearance:none; border:0; background:transparent;
  text-align:right; text-align-last:right; text-overflow:ellipsis; color:var(--phone-text); font-size:16px;
}
.phone-setting-rows option { background:var(--phone-surface) }
#relay-operation-status.operation-unknown { color:var(--phone-error)!important }
#check-status { margin-inline-start:8px; vertical-align:middle; color:var(--phone-accent) }
#new-task-dialog {
  width:min(420px,calc(100% - 24px)); max-height:88dvh; max-height:88svh;
  margin:auto auto max(12px,env(safe-area-inset-bottom)); overflow-y:auto; overscroll-behavior:contain;
  border:1px solid var(--phone-line); border-radius:20px; background:var(--phone-chrome);
  color:var(--phone-text); box-shadow:0 24px 64px #0008;
}
#new-task-dialog::backdrop { background:#05070bd9 }
#new-task-form { gap:14px; padding:8px 16px 16px; overflow-wrap:anywhere; grid-template-columns:minmax(0,1fr) }
#new-task-form header { display:flex; align-items:center; gap:8px; min-width:0; min-height:44px }
#new-task-title { flex:none; font-size:18px; letter-spacing:-.025em }
#new-task-project {
  flex:1; min-width:0; max-width:65%; min-height:var(--phone-control-target); margin-left:auto;
  background:transparent; color:var(--phone-accent); border:0; font-size:16px; font-weight:550;
  text-align:right; text-align-last:right; text-overflow:ellipsis;
}
#new-task-project option { color:var(--phone-text); background:var(--phone-chrome) }
#new-task-form label { display:grid; min-width:0; gap:7px; color:var(--phone-text); font-size:14px; font-weight:600 }
#new-task-form label[for=new-task-name] { grid-template-columns:auto minmax(0,1fr); align-items:center; gap:12px }
#new-task-form input, #new-task-form textarea {
  width:100%; min-width:0; padding:12px; border:1px solid var(--phone-line); border-radius:12px; background:var(--phone-canvas);
  color:var(--phone-text); font-size:16px; font-weight:400; resize:none;
}
#new-task-form :is(input, textarea) { min-height:var(--phone-control-target) }
#new-task-form #new-task-name { padding-block:8px }
#new-task-form ::placeholder { color:var(--phone-muted); opacity:1 }
#new-task-prompt { height:clamp(90px,12dvh,120px) }
#create-status { color:var(--phone-warn); font-size:13px; overflow-wrap:anywhere }
#create-status:empty { display:none }
#new-task-form .dialog-actions { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px }
#new-task-form .dialog-actions button { min-width:0; min-height:46px; padding:0 8px; font-size:14px }
#new-task-form #create-task {
  grid-column:1 / -1; grid-row:1; width:100%; border:0; border-radius:12px;
  background:var(--phone-accent); color:var(--phone-ink); font-size:15px; font-weight:650;
}
#new-task-form #cancel-new-task, #new-task-form #save-task {
  grid-row:2; border:1px solid var(--phone-line); background:transparent; color:var(--phone-text);
}
#new-task-form #cancel-new-task { grid-column:1; color:var(--phone-muted) }
#new-task-form #save-task { grid-column:2; background:var(--phone-surface) }
@media (max-width:360px) { #new-task-form { padding-inline:12px } }
@media (max-height:480px) {
  #new-task-form { gap:8px; padding-block:8px 12px }
  #new-task-prompt { height:96px }
}
${mobileInboxStylesCss}
${mobileThreadStylesCss}
${mobileMessageRendererCss}
${mobileLaunchCss}
${mobileTrashCss}`;
