// Thread presentation. The inbox and shared phone chrome are owned elsewhere.
export const mobileThreadStylesCss = `
#task-detail {
  flex:1; min-height:0; display:flex; flex-direction:column; margin:0; padding:0;
  border:0; border-radius:0; background:var(--phone-canvas);
}
#task-detail .relay-header {
  min-height:60px; gap:2px; padding-top:max(8px,env(safe-area-inset-top));
  padding-inline:max(2px,env(safe-area-inset-left)) max(6px,env(safe-area-inset-right));
  padding-bottom:8px; background:var(--phone-chrome); border-bottom:1px solid var(--phone-line);
}
#task-detail .relay-header h1 {
  display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2;
  overflow:hidden; overflow-wrap:anywhere; white-space:normal; font-size:16px; line-height:1.25;
  letter-spacing:-.02em; font-weight:680;
}
#task-detail .header-label { min-width:0 }
.task-meta { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:baseline; column-gap:5px; margin-top:3px; font-size:12px; line-height:1.3; white-space:nowrap }
#task-detail-project { min-width:0; overflow:hidden; color:var(--phone-muted) }
#task-detail-state { white-space:nowrap }
#task-detail-state { color:var(--phone-muted) }
#task-detail-state::before {
  content:""; display:inline-block; width:7px; height:7px; margin:0 7px 1px 0;
  border-radius:50%; background:#8b949e;
}
/* Use the same semantic colors as the task-list status icons, independently of card tint. */
#task-detail-state[data-tone=running]::before { background:#4c9aff }
#task-detail-state[data-tone=attention]::before { background:#d29922 }
#task-detail-state[data-tone=error]::before { background:#f85149 }
#task-detail-state[data-tone=review]::before { background:#3fb950 }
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
  padding:8px 16px 14px; max-height:88dvh; border:1px solid var(--phone-line); border-radius:20px;
  background:var(--phone-chrome); color:var(--phone-text); overscroll-behavior:contain;
}
#task-actions-dialog::backdrop { background:#05070bbf }
#task-actions-dialog header { display:flex; align-items:center; justify-content:space-between; margin-bottom:6px }
#task-actions-dialog header h2 { font-size:18px; letter-spacing:-.025em }
#task-actions-dialog header .phone-identity-heading { flex:1; min-width:0 }
#task-actions-dialog button { display:flex; align-items:center; gap:12px; width:100%; padding:0 4px; background:transparent; border:0; border-radius:0; border-top:1px solid var(--phone-line) }
#task-actions-dialog #close-task-actions { flex:none; width:44px; justify-content:center; color:var(--phone-muted); border:0; margin-right:-8px }
#task-actions-dialog #trash-task { color:var(--phone-error) }
#task-actions-dialog .task-reference { margin-bottom:12px }
#task-actions-dialog #mobile-launch-summary { color:var(--phone-text); font-size:14px; white-space:normal; overflow-wrap:anywhere; margin:0 0 8px }
#stop-confirm {
  width:min(420px,calc(100% - 24px)); max-height:90dvh; margin:auto;
  padding:0; overflow-y:auto; overscroll-behavior:contain;
  background:var(--phone-chrome); color:var(--phone-text);
  border:1px solid var(--phone-line); border-radius:20px; box-shadow:0 16px 40px #000a;
}
#stop-confirm::backdrop { background:#05070bd9 }
#stop-confirm .stop-confirm-content { display:grid; gap:12px; padding:16px; min-width:0 }
#stop-confirm h2 { font-size:20px; line-height:1.25 }
#stop-confirm .phone-identity-heading { max-width:100% }
#stop-confirm-project { max-width:100% }
#stop-confirm-task { min-width:0; margin:0 }
#stop-confirm-title { white-space:normal; overflow-wrap:anywhere }
#stop-confirm .stop-confirm-actions {
  position:sticky; bottom:0; display:grid; grid-template-columns:repeat(2,minmax(0,1fr));
  gap:8px; padding-block:4px 0; background:var(--phone-chrome);
}
#stop-confirm button { min-width:0; min-height:44px; background:transparent; border:1px solid var(--phone-line) }
#stop-confirm #confirm-stop { color:var(--phone-error); border-color:var(--phone-error) }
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
  border:1px solid #386460; border-radius:18px 18px 5px 18px; color:var(--phone-text);
}
#conversation-messages li.message-assistant { max-width:100% }
#conversation-messages li.message-assistant .message-content { padding:0 2px; color:var(--phone-text) }
.message-author { margin:0 0 5px; color:var(--phone-accent); font-size:12px; font-weight:650; letter-spacing:.015em }
.message-content { min-width:0; overflow-wrap:anywhere; font-size:15px; line-height:1.6 }
#conversation-messages .mobile-message-list { display:block; list-style:revert; padding-left:1.4rem; margin-top:.7rem }
#conversation-messages .mobile-message-list > li { display:list-item; min-height:0; padding:0; border:0; background:none }
#conversation-messages .message-boundary {
  align-self:center; max-width:100%; padding:6px 12px!important; border:1px solid var(--phone-line);
  border-radius:100px; background:#1a232e; color:var(--phone-muted); font-size:12px; text-align:center;
}
#conversation-messages .message-fallback {
  padding:14px 15px; border:1px solid var(--phone-line); border-radius:14px;
  background:#19232e;
}
.message-fallback > p:first-child { margin:0 0 7px; color:var(--phone-muted); font-size:12px; font-weight:650 }
.thread-note-wrap { display:flex; align-items:center; gap:8px; color:var(--phone-muted); font-size:12px }
.thread-note-wrap:has(#thread-note:not(:empty), #thread-retry:not([hidden])) { margin-block-end:16px }
#thread-note { min-width:0; line-height:1.5 }
#thread-note:empty { display:none }
#thread-retry { flex:none; padding:4px 12px; color:var(--phone-accent); background:var(--phone-chrome) }
#jump-latest {
  align-self:center; flex:none; z-index:1; margin:-56px 0 10px; padding:0 16px;
  color:var(--phone-accent); background:#263440; border:1px solid var(--phone-line);
  border-radius:100px; box-shadow:0 6px 20px #0009;
}
#working-indicator { grid-column:1 / -1; min-width:0; overflow:hidden; text-overflow:ellipsis; color:var(--phone-accent); font-weight:600 }
#working-indicator[data-attention=true] { color:var(--phone-warn) }
@media (min-width:520px) {
  .task-meta:has(#working-indicator:not([hidden])) { grid-template-columns:minmax(0,1fr) auto auto }
  #working-indicator:not([hidden]) { grid-column:3 }
}
#thread-actions {
  display:flex; align-items:center; gap:8px; flex:none;
  padding:8px max(16px,env(safe-area-inset-right)) 8px max(16px,env(safe-area-inset-left));
  border-top:1px solid var(--phone-line); background:var(--phone-chrome);
}
#thread-actions button { padding:0 14px }
#thread-actions #start-task { color:var(--phone-ink); background:var(--phone-accent); border-color:var(--phone-accent) }
#review-draft { margin-right:auto; color:var(--phone-accent) }
#composer-help {
  flex:none; margin:0; padding:9px max(16px,env(safe-area-inset-right)) 0 max(16px,env(safe-area-inset-left));
  color:var(--phone-muted); background:var(--phone-chrome); font-size:12px; line-height:1.45;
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
  field-sizing:content; resize:none; border:1px solid #40505d; border-radius:18px; background:var(--phone-surface);
  color:var(--phone-text); font-size:16px; line-height:1.4; font-family:inherit;
}
#task-input-text::placeholder { color:var(--phone-muted) }
#task-input-text:disabled { opacity:.65 }
#task-input-text:focus { border-color:var(--phone-accent) }
#send-input {
  display:grid; place-items:center; flex:none; width:var(--phone-control-target); height:var(--phone-control-target);
  padding:0; border-radius:14px; border:1px solid var(--phone-accent);
  color:var(--phone-ink); background:var(--phone-accent);
}
#send-input:disabled { opacity:.45 }
`;
