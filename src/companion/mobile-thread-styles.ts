import { mobileLiveSettingsCss } from "./mobile-live-settings-view.js";

// Thread presentation. The inbox and shared phone chrome are owned elsewhere.
export const mobileThreadStylesCss = `
${mobileLiveSettingsCss}
#task-detail {
  flex:1; min-height:0; display:flex; flex-direction:column; margin:0; padding:0;
  border:0; border-radius:0; background:var(--phone-canvas); font-weight:var(--qd-weight-ui);
}
#task-detail .relay-header {
  min-height:52px; gap:2px; padding-top:max(4px,env(safe-area-inset-top));
  padding-inline:max(2px,env(safe-area-inset-left)) max(6px,env(safe-area-inset-right));
  padding-bottom:4px; background:var(--phone-chrome); border-bottom:1px solid var(--phone-line);
}
#task-detail .relay-header h1 {
  min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:16px; line-height:1.25;
  letter-spacing:-.02em; font-weight:var(--qd-weight-ui);
}
#task-detail .header-label { display:flex; align-items:center; gap:10px; min-width:0 }
#task-detail-project, #task-detail-state, #thread-retry, #jump-latest, #thread-actions button { font-family:inherit; font-weight:var(--qd-weight-ui) }
#task-detail-project { min-width:0; overflow:hidden; margin-inline-start:auto; flex:none; max-width:36%; color:var(--color-readable-gray) }
#task-detail-state { color:var(--phone-text); font-size:14px }
#task-detail-state::before {
  content:""; display:inline-block; width:7px; height:7px; margin:0 7px 1px 0;
  border-radius:50%; background:var(--color-text-secondary);
}
/* Use the same semantic colors as the task-list status icons, independently of card tint. */
#task-detail-state[data-tone=running]::before { background:var(--color-status-blue) }
#task-detail-state[data-tone=attention]::before { background:var(--color-status-orange) }
#task-detail-state[data-tone=error]::before { background:var(--color-status-red) }
#task-detail-state[data-tone=review]::before { background:var(--color-status-green) }
#task-detail #close-task, #task-detail #task-actions {
  flex:none; width:44px; min-width:44px; height:44px; min-height:44px; padding:0;
  display:grid; place-items:center; border:1px solid transparent; border-radius:12px;
  background:transparent;
}
#task-detail #close-task { color:var(--phone-accent) }
#task-detail #close-task:active, #task-detail #task-actions:active { background:var(--phone-surface) }
#task-detail #close-task svg, #task-detail #stop-task svg, #send-input svg { width:20px; height:20px; display:block }
#task-actions-dialog {
  width:min(420px, calc(100% - 24px)); margin:auto auto max(12px,env(safe-area-inset-bottom));
  padding:8px 16px 16px; max-height:88dvh; border:1px solid var(--phone-line); border-radius:20px;
  background:var(--phone-chrome); color:var(--phone-text); overscroll-behavior:contain;
}
#task-actions-dialog::backdrop { background:#05070bbf }
#task-actions-dialog header { display:flex; align-items:center; justify-content:space-between; margin-bottom:6px }
#task-actions-dialog button { display:flex; align-items:center; gap:10px; width:100%; padding:0; background:transparent; border:0; border-radius:0; font-size:15px; font-weight:var(--qd-weight-ui) }
.task-action-group { margin-top:12px; padding-inline:14px; background:var(--phone-surface); border-radius:13px }
.task-action-details { display:grid; gap:4px; padding-block:12px }
#task-actions-dialog #mobile-launch-summary { color:var(--color-readable-gray); font-size:13px; white-space:normal; overflow-wrap:anywhere }
#task-actions-dialog .task-action-group button { min-height:50px; text-align:left }
#task-actions-dialog .task-action-group :not([hidden]) + button { border-top:1px solid var(--phone-line) }
#open-live-settings .phone-chevron { margin-inline-start:auto; color:var(--phone-muted); transform:rotate(-90deg) }
.task-action-danger:not(:has(button:not([hidden]))) { display:none }
#task-actions-dialog .task-action-danger button { color:var(--phone-error) }
/* Stop and Trash/Restore use the same two-choice bottom sheet; Trash's list stays full-screen. */
:is(#stop-confirm,#trash-dialog:has(#trash-list-panel[hidden])) {
  inset:auto 0 0; width:min(420px,calc(100% - 24px)); height:fit-content;
  max-height:calc(100dvh - max(24px,env(safe-area-inset-bottom))); margin:0 auto max(12px,env(safe-area-inset-bottom));
  padding:0; overflow-y:auto; overscroll-behavior:contain;
  background:var(--phone-chrome); color:var(--phone-text);
  border:1px solid var(--phone-line); border-radius:20px;
  box-shadow:0 16px 40px #000a;
}
:is(#stop-confirm,#trash-dialog:has(#trash-list-panel[hidden]))::backdrop { background:#05070bd9 }
#stop-confirm .stop-confirm-content, #trash-dialog #trash-confirm-panel {
  display:grid; gap:12px; min-width:0; padding:0 16px 16px;
}
#stop-confirm .stop-confirm-content { padding-top:16px }
:is(#stop-confirm-task,#trash-confirm-task) { min-width:0; margin:0 }
:is(#stop-confirm-title,#trash-confirm-title) { white-space:normal; overflow-wrap:anywhere }
:is(#stop-confirm .stop-confirm-actions,#trash-dialog .trash-dialog-actions) {
  display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px;
}
:is(#stop-confirm .stop-confirm-actions button,#trash-dialog .trash-dialog-actions button) {
  min-width:0; min-height:var(--phone-control-target); padding-inline:8px; background:transparent; border:1px solid var(--phone-line);
}
:is(#stop-confirm #confirm-stop,#trash-dialog #confirm-trash-action) {
  color:var(--phone-error); border-color:var(--phone-error);
}
#trash-dialog #confirm-trash-action[data-kind=restore] {
  color:var(--phone-ink); background:var(--phone-action); border-color:transparent;
}
#thread-scroller {
  flex:1; min-height:0; overflow-y:auto; overscroll-behavior:contain; overflow-anchor:none;
  padding:20px max(16px,env(safe-area-inset-right)) 28px max(16px,env(safe-area-inset-left));
  scrollbar-color:var(--phone-line) transparent;
}
#conversation-messages { display:flex; flex-direction:column; gap:0; list-style:none; padding:0; margin:0 }
#conversation-messages > li { display:block; min-width:0; padding:0; border:0; border-radius:0; background:none }
#conversation-messages > li + li { margin-top:20px }
#conversation-messages > li.message-assistant + li.message-assistant {
  border-top:1px solid var(--phone-line); padding-top:16px; margin-top:16px;
}
#conversation-messages > li.message-assistant + li.message-assistant .message-author { display:none }
#conversation-messages li.message-user { display:flex; flex-direction:column; align-items:flex-end; width:100% }
#conversation-messages li.message-user .message-content {
  max-width:min(88%,540px); padding:12px 15px; background:var(--phone-user);
  border:1px solid var(--color-border-bright); border-radius:18px 18px 5px 18px; color:var(--phone-text);
}
#conversation-messages li.message-assistant { max-width:100% }
#conversation-messages li.message-assistant .message-content { padding:0 2px; color:var(--phone-text) }
.message-author { margin:0 0 5px; color:var(--phone-accent); font-size:12px; font-weight:var(--qd-weight-ui); letter-spacing:.015em }
.message-content { min-width:0; overflow-wrap:anywhere; font-size:15px; line-height:1.6 }
#conversation-messages .mobile-message-list { display:block; list-style:revert; padding-left:1.4rem; margin-top:.7rem }
#conversation-messages .mobile-message-list > li { display:list-item; min-height:0; padding:0; border:0; background:none }
#conversation-messages .message-boundary {
  align-self:center; max-width:100%; padding:6px 12px!important; border:1px solid var(--phone-line);
  border-radius:100px; background:var(--phone-chrome); color:var(--color-readable-gray); font-size:12px; text-align:center;
}
#conversation-messages .message-fallback {
  padding:14px 15px; border:1px solid var(--phone-line); border-radius:14px;
  background:var(--phone-chrome);
}
.message-fallback > p:first-child { margin:0 0 7px; color:var(--color-muted-label); font-size:12px; font-weight:var(--qd-weight-ui) }
.thread-note-wrap { display:flex; align-items:center; gap:8px; color:var(--color-readable-gray); font-size:12px }
.thread-note-wrap:has(#thread-note:not(:empty), #thread-retry:not([hidden])) { margin-block-end:16px }
#thread-note { min-width:0; line-height:1.5 }
#thread-note:empty { display:none }
#thread-retry { flex:none; padding:4px 12px; color:var(--phone-accent); background:var(--phone-chrome) }
#jump-latest {
  align-self:center; flex:none; z-index:1; margin:-56px 0 10px; padding:0 16px;
  color:var(--phone-accent); background:var(--phone-surface); border:1px solid var(--phone-line);
  border-radius:100px; box-shadow:0 6px 20px #0009;
}
#working-indicator { flex:none; padding:4px 16px; color:var(--phone-accent); font-size:12px; font-weight:var(--qd-weight-ui) }
#working-indicator[data-attention=true] { color:var(--phone-warn) }
#thread-actions {
  display:flex; align-items:center; gap:8px; flex:none;
  padding:8px max(16px,env(safe-area-inset-right)) 8px max(16px,env(safe-area-inset-left));
  border-top:1px solid var(--phone-line); background:var(--phone-chrome);
}
#thread-actions button { padding:0 14px }
#thread-actions #start-task { color:var(--phone-ink); background:var(--phone-action); border-color:var(--phone-action) }
#review-draft { margin-right:auto; color:var(--phone-accent) }
#composer-help {
  flex:none; margin:0; padding:9px max(16px,env(safe-area-inset-right)) 0 max(16px,env(safe-area-inset-left));
  color:var(--color-readable-gray); background:var(--phone-chrome); font-size:12px; line-height:1.45;
  border-top:1px solid var(--phone-line);
}
#composer-help:empty { display:none }
#task-input {
  display:flex; align-items:end; gap:10px; flex:none;
  padding:10px max(16px,env(safe-area-inset-right)) max(10px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left));
  border-top:1px solid var(--phone-line); background:var(--phone-chrome);
}
#composer-help:not(:empty) + #task-input { border-top:0; padding-top:7px }
#task-input label { flex:1; min-width:0 }
#task-input-text {
  display:block; width:100%; min-height:var(--phone-control-target); max-height:120px; padding:9px 14px;
  field-sizing:content; resize:none; border:1px solid var(--color-border-bright); border-radius:18px; background:var(--phone-surface);
  color:var(--phone-text); font-size:16px; line-height:1.4; font-family:inherit; font-weight:var(--qd-weight-ui);
}
#task-input-text::placeholder { color:var(--color-readable-gray) }
#task-input-text:disabled { opacity:.65 }
#task-input-text:focus { border-color:var(--phone-accent) }
#send-input {
  display:grid; place-items:center; flex:none; width:var(--phone-control-target); height:var(--phone-control-target);
  padding:0; border-radius:14px; border:1px solid var(--phone-accent);
  color:var(--phone-ink); background:var(--phone-action);
}
#send-input:disabled { opacity:.45 }
`;
