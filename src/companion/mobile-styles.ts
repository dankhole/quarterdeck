import { readFileSync } from "node:fs";
import { mobileInboxStylesCss } from "./mobile-inbox-styles.js";
import { mobileLaunchCss } from "./mobile-launch-view.js";
import { mobileMessageRendererCss } from "./mobile-message-renderer.js";
import { mobileThemeStyles } from "./mobile-theme-styles.js";
import { mobileThreadStylesCss } from "./mobile-thread-styles.js";
import { mobileTrashCss } from "./mobile-trash-view.js";

export const mobileStylesCss = `
${mobileThemeStyles(readFileSync(new URL("../../web-ui/src/styles/theme.css", import.meta.url), "utf8"))}
:root { color-scheme:only dark }
body {
  --phone-canvas:var(--color-surface-0); --phone-chrome:var(--color-chrome);
  --phone-surface:var(--color-surface-2); --phone-task-surface:var(--color-sidebar-card);
  --phone-user:var(--color-selection); --phone-text:var(--color-text-primary);
  --phone-muted:var(--color-readable-gray); --phone-line:var(--color-border);
  --phone-field-rim:color-mix(in srgb,var(--phone-muted) 24%,var(--phone-line));
  --phone-accent:var(--color-accent); --phone-action:var(--color-readable-action); --phone-ink:var(--color-accent-foreground);
  --phone-good:var(--color-readable-status-blue); --phone-warn:var(--color-readable-status-orange); --phone-error:var(--color-readable-danger);
  --phone-project-color:initial;
  --phone-control-target:44px; --phone-toolbar-paint:36px;
  --phone-toolbar-inset:calc((var(--phone-control-target) - var(--phone-toolbar-paint)) / 2);
  margin:0; min-width:0; background:var(--phone-canvas); color:var(--phone-text);
  --phone-sans:var(--font-sans);
  --phone-title-weight:250;
  font:var(--qd-weight-ui) 15px/1.48 var(--phone-sans);
}
:root:is([data-theme="quarterdeck"], [data-theme="slate"]) body {
  --phone-accent:var(--color-readable-status-blue);
}
main {
  height:100vh; height:100dvh; max-width:720px; margin-inline:auto; padding:0;
  display:flex; flex-direction:column; overflow:hidden; overflow-wrap:anywhere;
  background:var(--phone-canvas);
}
button {
  min-height:var(--phone-control-target); border-radius:12px; color:var(--phone-text); background:var(--phone-surface);
  border:1px solid var(--phone-line); font-size:14px; touch-action:manipulation;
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
.relay-header h1 { font-size:26px; line-height:1.2; font-weight:var(--qd-weight-ui); letter-spacing:-.04em }
.relay-header .header-label { flex:1; min-width:0 }
.relay-header .header-label h1 { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
#new-task, #create-task {
  display:flex; align-items:center; justify-content:center; gap:4px; padding:0 12px;
  color:var(--phone-ink); background:var(--phone-action); border:0;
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
#pairing-guide h1, #pairing-guide strong { color:var(--phone-text); font-weight:var(--qd-weight-ui) }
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
  border:1px solid color-mix(in srgb,var(--phone-project-color,var(--phone-line)) 16%,var(--phone-line)); border-radius:6px;
  background:color-mix(in srgb,var(--phone-project-color,var(--phone-surface)) 9%,var(--phone-surface));
  color:var(--phone-text); font-size:13px; font-weight:var(--qd-weight-ui); line-height:1.3;
}
.phone-project-badge svg { flex:none; color:var(--phone-project-color,var(--phone-muted)) }
.phone-project-badge .phone-project-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.phone-identity-heading { display:flex; align-items:center; gap:8px; min-width:0; width:100% }
.phone-identity-heading h2 { flex:none }
.phone-identity-heading .phone-project-badge { flex:0 1 auto; margin-inline-start:auto; overflow:hidden }
.phone-identity-end { display:flex; align-items:center; gap:8px; min-width:0; margin-inline-start:auto }
.phone-identity-end .phone-project-badge { flex:0 1 auto; overflow:hidden }
.phone-project-badge--compact {
  gap:4px; padding:2px 0; border:0; background:transparent; font-size:12px;
}
.phone-project-badge--compact svg { width:14px; height:14px }
/* Long task metadata must shrink within its card, not widen the list's only track. */
.phone-task-list { display:grid; grid-template-columns:minmax(0,1fr); gap:var(--qd-card-gap); margin:0; padding:0; list-style:none }
.phone-task-list > li { min-width:0 }
/* Only tasks get this shared shaded surface. Navigation and actions keep their own treatment. */
.phone-task-card {
  --phone-task-tint:initial;
  --task-card-tint:var(--phone-task-tint); --task-card-base:var(--phone-task-surface);
  --task-card-fill:var(--task-card-base); --phone-task-edge:var(--task-card-compact-edge);
  position:relative; isolation:isolate; display:flex; align-items:center; gap:10px; min-width:0; min-height:64px;
  padding:10px var(--qd-card-padding);
  border:1px solid transparent; border-radius:var(--qd-card-radius);
  background:transparent; color:var(--phone-text); text-align:left;
  font-family:inherit; font-weight:var(--qd-weight-ui);
}
.phone-task-content { display:block; flex:1; min-width:0 }
.phone-task-title { display:block; min-width:0; overflow-wrap:anywhere; font-size:var(--qd-card-title-size); line-height:18px }
/* Keep list cards uniform without reserving space for absent title lines or metadata. */
.phone-task-card--list { height:var(--qd-card-height) }
.phone-task-card--list .phone-task-content {
  display:grid; grid-template-columns:minmax(0,1fr); row-gap:4px;
}
.phone-task-card--list .phone-task-title {
  display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden;
}
.phone-task-card :is(.phone-task-meta, .phone-task-workspace, .phone-project-badge--compact) {
  font-size:var(--qd-card-detail-size); font-weight:var(--qd-weight-ui); color:var(--color-card-details);
}
.phone-task-meta { display:flex; flex-wrap:nowrap; align-items:center; gap:var(--qd-card-gap); min-width:0; overflow:hidden; white-space:nowrap }
.phone-task-meta .phone-project-badge { flex:0 1 auto }
.phone-task-meta .phone-project-badge svg { color:inherit }
.phone-task-meta .phone-task-workspace { flex:1 1 0 }
/* In Activity, size the project and Shared first. Only the branch takes the remaining space. */
.phone-task-meta:has(.phone-project-badge) .phone-task-workspace { display:contents }
.phone-task-meta:has(.phone-project-badge) .phone-task-branch { flex:1 1 0; min-width:4em; justify-content:flex-end }
.phone-task-meta .phone-task-shared { margin-inline-start:auto }
.phone-task-meta:empty { display:none }
.phone-task-content > .phone-task-workspace { margin-top:3px }
.phone-task-workspace {
  display:flex; align-items:center; gap:var(--qd-card-gap); min-width:0; min-height:1.3em; line-height:1.3;
}
.phone-task-workspace:empty { display:none }
.phone-task-branch { display:flex; align-items:center; gap:4px; min-width:0 }
.phone-task-branch svg, .phone-task-shared { flex:none }
.phone-task-branch-label { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.phone-task-shared { padding:0 4px; border:1px solid color-mix(in srgb,currentColor 20%,transparent); border-radius:3px; line-height:16px; white-space:nowrap }
.phone-task-mark {
  flex:none; display:grid; place-items:center; width:26px; height:26px;
  color:var(--phone-muted); font-size:18px; line-height:1;
}
/* Keep the diagonally clipped frame behind the full-size hit area and focus outline. */
.phone-task-card::before {
  content:""; position:absolute; z-index:-1; inset:-1px; pointer-events:none;
  border-radius:inherit;
  clip-path:var(--qd-compact-clip);
  background:
    linear-gradient(225deg,var(--phone-task-edge) var(--qd-compact-cut-line),transparent 0),
    var(--task-card-face);
  box-shadow:inset 0 0 0 var(--qd-compact-edge-width) var(--phone-task-edge);
}
@media (forced-colors:active) {
  .phone-task-card { border-color:CanvasText }
  .phone-task-card::before { display:none }
}
.task-reference { min-height:0; padding-block:10px }
.phone-setting-rows { display:grid; grid-template-columns:minmax(0,1fr); min-width:0; gap:14px }
/* Keep the notch flush with the sheet, even when native pickers are disabled. */
dialog .kb-floating-field {
  --field-surround:var(--phone-chrome);
  --raised-label-size:var(--qd-setting-label-size);
  color:var(--color-muted-label);
}
.kb-floating-picker .phone-chevron {
  position:absolute; inset-inline-end:9px; top:50%; transform:translateY(-50%); pointer-events:none;
}
.kb-floating-picker select {
  display:block; width:100%; min-width:0; min-height:var(--qd-field-height); padding:0 25px 0 13px; appearance:none;
  border:1px solid var(--phone-field-rim); border-radius:var(--qd-field-radius); background:var(--field-surround);
  text-overflow:ellipsis; color:var(--phone-text); font-size:var(--qd-field-size); font-weight:var(--qd-weight-dialog-display);
}
.kb-floating-picker select:disabled { opacity:1; color:var(--phone-muted); -webkit-text-fill-color:currentColor }
.kb-floating-picker select:focus { border-color:var(--phone-accent) }
.kb-floating-picker option { background:var(--phone-surface) }
#relay-operation-status.operation-unknown { color:var(--phone-error)!important }
#check-status { margin-inline-start:8px; vertical-align:middle; color:var(--phone-accent) }
${mobileInboxStylesCss}
${mobileThreadStylesCss}
${mobileMessageRendererCss}
${mobileLaunchCss}
${mobileTrashCss}
:is(#task-actions-dialog,#stop-confirm,#live-settings-dialog,#trash-dialog) button { font-weight:var(--qd-weight-ui) }
dialog :is(#new-task-title,#live-settings-title,#actions-title,#stop-confirm-heading,#trash-title) {
  font-size:18px; font-weight:var(--phone-title-weight); letter-spacing:-.015em; line-height:1.25;
}
dialog :is(#cancel-new-task,#close-live-settings,#close-task-actions) {
  display:grid; place-items:center; flex:none; width:var(--phone-control-target); height:var(--phone-control-target);
  margin-inline-end:-12px; padding:0; border:0; background:transparent; color:var(--phone-muted);
}
`;
