import { mobileMessageRendererCss } from "./mobile-message-renderer.js";

// Relay-only presentation. Serve keeps its established board and control styling.
export const mobileStylesCss = `
body[data-companion-mode=relay] {
  --phone-canvas:#11171e; --phone-chrome:#19212a; --phone-surface:#232e39;
  --phone-user:#273c50; --phone-text:#eaf0f5; --phone-muted:#a8b5c2;
  --phone-line:#34414e; --phone-accent:#9bcdf7; --phone-good:#91d3ae;
  --phone-warn:#e8c57e; --phone-error:#efa7a1;
  margin:0; background:var(--phone-canvas); color:var(--phone-text);
  font:15px/1.48 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
}
body[data-companion-mode=relay] main {
  height:100vh; height:100dvh; max-width:720px; padding:0;
  display:flex; flex-direction:column; overflow:hidden; overflow-wrap:anywhere;
  background:var(--phone-canvas);
}
body[data-companion-mode=relay] button {
  min-height:44px; border-radius:10px; color:var(--phone-text); background:var(--phone-surface);
  border:1px solid var(--phone-line); font-size:14px; font-weight:600;
}
body[data-companion-mode=relay] button:disabled { opacity:.5 }
body[data-companion-mode=relay] :focus-visible { outline:2px solid var(--phone-accent); outline-offset:2px }
body[data-companion-mode=relay] .serve-shell { display:none!important }
body:not([data-companion-mode=relay]) .relay-shell { display:none!important }
.relay-shell { min-height:0; display:flex; flex-direction:column; flex:1 }
.relay-shell .sr-only {
  position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden;
  clip:rect(0,0,0,0); white-space:nowrap; border:0;
}
.relay-header {
  position:relative; flex:none; display:flex; align-items:center; gap:8px;
  min-height:70px; padding: max(8px,env(safe-area-inset-top)) max(14px,env(safe-area-inset-right)) 8px max(14px,env(safe-area-inset-left));
  background:var(--phone-chrome); border-bottom:1px solid var(--phone-line);
}
.relay-header .brand { margin:0 0 2px; font-size:11px; color:var(--phone-muted); letter-spacing:.08em; text-transform:uppercase }
.relay-header h1 { font-size:20px; line-height:1.22; margin:0; font-weight:680; letter-spacing:-.025em }
.relay-header .header-label { flex:1; min-width:0 }
.relay-header .header-label h1, #task-detail-state { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.relay-header .header-action { flex:none; padding:4px 12px }
.relay-header .icon-action { flex:none; width:44px; padding:0; display:grid; place-items:center; background:transparent; border-color:transparent; color:var(--phone-error); font-size:15px; line-height:1 }
.relay-header .icon-action:active, .relay-header #close-task:active { background:var(--phone-surface) }
.relay-header #close-task { flex:none; display:flex; align-items:center; gap:3px; padding:0 5px 0 0; background:transparent; border:0; color:var(--phone-accent); font-weight:550 }
.relay-header #close-task span { font-size:28px; font-weight:350; line-height:1; margin-top:-3px }
.relay-header #new-task { background:var(--phone-user); border-color:#52708a; padding:4px 12px }
#relay-connection-status { flex:none; padding:7px 16px; background:var(--phone-chrome); font-size:13px; color:var(--phone-muted) }
#relay-connection-status[data-state=connected] { display:none }
#relay-connection-status[data-state=reconnecting] { color:var(--phone-warn) }
#relay-connection-status[data-state=ended] { color:var(--phone-error) }
body[data-companion-mode=relay] #relay-retry { align-self:flex-start; min-height:44px; margin:0 16px 8px; padding:4px 12px; color:var(--phone-accent); background:var(--phone-chrome) }
body[data-companion-mode=relay] #relay-retry[hidden], body[data-companion-mode=relay] #thread-retry[hidden] { display:none }
#relay-operation-status:not(:empty) { flex:none; padding:8px 16px; background:var(--phone-surface); border-bottom:1px solid var(--phone-line); font-size:13px; color:var(--phone-muted) }
#relay-operation-status.operation-unknown { color:var(--phone-error)!important }
#check-status { margin-left:8px; min-height:44px; color:var(--phone-accent) }
#inbox { overflow-y:auto; overscroll-behavior:contain; flex:1; min-height:0; padding:0 max(16px,env(safe-area-inset-right)) env(safe-area-inset-bottom) max(16px,env(safe-area-inset-left)) }
#inbox .project-picker { display:flex; align-items:center; gap:12px; border:0; border-bottom:1px solid var(--phone-line); border-radius:0; background:transparent; padding:9px 0; color:var(--phone-muted); font-size:12px; letter-spacing:.03em; text-transform:none }
#inbox .project-picker select { flex:1; min-width:0; min-height:44px; padding:6px 10px; background:var(--phone-chrome); color:var(--phone-text); border-color:var(--phone-line); border-radius:9px; font-size:15px; font-weight:550 }
#inbox-title { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0,0,0,0); white-space:nowrap }
#inbox-filters { display:flex; gap:6px; padding:16px 0 10px; overflow-x:auto; scrollbar-width:none }
#inbox-filters::-webkit-scrollbar { display:none }
#inbox-filters button { white-space:nowrap; border-radius:100px; min-height:42px; font-size:13px; font-weight:550; padding:6px 13px; background:transparent }
#inbox-filters button[aria-pressed=true] { background:var(--phone-user); border-color:#52708a; color:var(--phone-accent) }
#conversation-list { display:block; padding:0; list-style:none }
#conversation-list li { padding:0; border:0; border-bottom:1px solid var(--phone-line); border-radius:0; background:transparent }
#conversation-list .conversation-row { display:block; width:100%; padding:14px 2px 15px; border:0; background:transparent; text-align:left; min-height:76px; border-radius:0 }
#conversation-list .conversation-row:active { background:var(--phone-chrome) }
.conversation-row-heading { display:flex; align-items:baseline; justify-content:space-between; gap:8px }
.conversation-title { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; font-size:15px; font-weight:640; line-height:1.4; min-width:0 }
.conversation-preview { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; color:var(--phone-muted); font-size:13px; line-height:1.45; margin-top:4px; white-space:pre-line }
.conversation-row .badge { flex:none; max-width:48%; margin:0; background:transparent; border-radius:0; padding:0; color:var(--phone-muted); font-size:12px; font-weight:550; text-align:right; line-height:1.4 }
.conversation-row .badge.running { color:var(--phone-accent) }
.conversation-row .badge.attention { color:var(--phone-warn) }
.conversation-row .badge.error { color:var(--phone-error) }
#inbox-empty { padding:36px 16px; font-size:14px; text-align:center; color:var(--phone-muted) }
#task-detail { flex:1; min-height:0; display:flex; flex-direction:column; margin:0; padding:0; border:0; border-radius:0; background:var(--phone-canvas) }
#task-detail[hidden], #inbox[hidden], .relay-header[hidden], #stop-confirm[hidden], #stop-task[hidden] { display:none!important }
#task-detail .relay-header { min-height:62px; padding-top:8px }
#task-detail .relay-header h1 { font-size:16px; letter-spacing:-.015em }
#task-detail-state { color:var(--phone-muted); font-size:11px; line-height:1.4; margin-top:3px }
#task-detail-state::before { content:""; display:inline-block; width:6px; height:6px; margin:0 6px 1px 0; border-radius:50%; background:var(--phone-muted) }
#task-detail-state[data-tone=running]::before { background:var(--phone-accent) }
#task-detail-state[data-tone=attention]::before { background:var(--phone-warn) }
#task-detail-state[data-tone=error]::before { background:var(--phone-error) }
#task-detail-state[data-tone=review]::before { background:var(--phone-good) }
#stop-confirm {
  position:absolute; z-index:4; top:calc(100% - 4px); right:max(12px,env(safe-area-inset-right));
  width:min(230px,calc(100vw - 24px)); padding:12px;
  background:var(--phone-surface); border:1px solid #526170; border-radius:12px;
  box-shadow:0 12px 30px #0009;
}
#stop-confirm p { font-size:14px; font-weight:600; margin:0 0 10px }
#stop-confirm > div { display:flex; gap:6px }
body[data-companion-mode=relay] #stop-confirm button { text-align:center; border:1px solid var(--phone-line); background:var(--phone-chrome); flex:1 }
body[data-companion-mode=relay] #stop-confirm #confirm-stop { color:var(--phone-error); border-color:var(--phone-error) }
#thread-scroller { flex:1; min-height:0; overflow-y:auto; overscroll-behavior:contain; overflow-anchor:none; padding:16px max(16px,env(safe-area-inset-right)) 22px max(16px,env(safe-area-inset-left)) }
#conversation-messages { list-style:none; padding:0; margin:0; display:flex; flex-direction:column; gap:0 }
#conversation-messages > li { border:0; background:none; padding:0; border-radius:0; display:block; min-width:0 }
#conversation-messages > li + li { margin-top:18px }
#conversation-messages > li:is(.message-user,.message-assistant) + li:is(.message-user,.message-assistant) { border-top:1px solid var(--phone-line); padding-top:12px; margin-top:12px }
#conversation-messages .mobile-message-list { display:block; list-style:revert; padding-left:1.35rem; margin-top:.65rem }
#conversation-messages .mobile-message-list > li { display:list-item; border:0; border-radius:0; background:none; padding:0; min-height:0 }
#conversation-messages li.message-user { width:100%; display:flex; justify-content:flex-end }
#conversation-messages li.message-user .message-content { max-width:88%; background:var(--phone-user); border:1px solid #3a536b; border-radius:16px 16px 5px 16px; padding:10px 13px }
#conversation-messages li.message-assistant { max-width:100% }
.message-author { font-size:11px; color:var(--phone-muted); font-weight:650; letter-spacing:.02em; margin-bottom:5px }
.message-content { font-size:14px; line-height:1.55; overflow-wrap:anywhere; min-width:0 }
#conversation-messages .message-boundary { align-self:center; text-align:center; color:var(--phone-muted); font-size:12px; padding:3px 12px!important; background:var(--phone-chrome); border-radius:100px }
#conversation-messages .message-fallback { padding:13px 14px; border:1px solid var(--phone-line); border-radius:12px; background:var(--phone-chrome) }
.message-fallback > p:first-child { color:var(--phone-muted); font-size:11px; font-weight:650; margin-bottom:6px }
.thread-note-wrap { display:flex; align-items:center; gap:8px; color:var(--phone-muted); font-size:12px }
#thread-note { margin:0 0 14px }
#thread-note:empty { display:none }
body[data-companion-mode=relay] #thread-retry { min-height:44px; padding:4px 10px; margin:-12px 0 2px; color:var(--phone-accent); background:var(--phone-chrome) }
#jump-latest { align-self:center; margin:-55px 0 10px; z-index:1; background:var(--phone-surface); box-shadow:0 2px 12px #0008; flex:none }
#working-indicator { flex:none; display:flex; align-items:center; gap:8px; min-height:34px; padding:4px max(16px,env(safe-area-inset-right)) 4px max(16px,env(safe-area-inset-left)); color:var(--phone-accent); background:var(--phone-chrome); font-size:12px; font-weight:600; border-top:1px solid var(--phone-line) }
#working-indicator[hidden] { display:none }
#working-indicator[data-attention=true] { color:var(--phone-warn) }
.working-dot { width:7px; height:7px; border-radius:50%; background:var(--phone-accent); box-shadow:0 0 0 3px #9bcdf726 }
#working-indicator[data-attention=true] .working-dot { background:var(--phone-warn); box-shadow:0 0 0 3px #e8c57e26 }
#thread-actions { display:flex; align-items:center; gap:8px; padding:8px max(16px,env(safe-area-inset-right)) 8px max(16px,env(safe-area-inset-left)); border-top:1px solid var(--phone-line); background:var(--phone-chrome); flex:none }
#thread-actions[hidden] { display:none }
#thread-actions #start-task { background:var(--phone-user); border-color:#52708a; color:var(--phone-text) }
#review-draft { color:var(--phone-accent); margin-right:auto }
#composer-help { flex:none; color:var(--phone-muted); background:var(--phone-chrome); font-size:12px; padding:10px max(16px,env(safe-area-inset-right)) 0 max(16px,env(safe-area-inset-left)); border-top:1px solid var(--phone-line) }
#composer-help:empty { display:none }
#task-input { display:flex; align-items:end; gap:8px; padding:9px max(16px,env(safe-area-inset-right)) max(10px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left)); border-top:1px solid var(--phone-line); background:var(--phone-chrome) }
#composer-help:not(:empty) + #task-input { border-top:0; padding-top:6px }
#working-indicator:not([hidden]) ~ #task-input { border-top:0 }
#task-input label { flex:1; min-width:0 }
#task-input-text { display:block; min-height:44px; max-height:120px; padding:10px 12px; resize:none; background:var(--phone-surface); color:var(--phone-text); border:1px solid var(--phone-line); border-radius:12px; width:100%; font-size:16px; line-height:1.4 }
#task-input-text::placeholder { color:var(--phone-muted) }
#task-input-text:disabled { opacity:.65 }
#send-input { flex:none; min-height:44px; background:var(--phone-user); border-color:#52708a; color:var(--phone-text) }
body[data-companion-mode=relay] dialog { background:var(--phone-chrome); color:var(--phone-text); border-color:var(--phone-line) }
body[data-companion-mode=relay] dialog label { font-size:14px; color:var(--phone-muted) }
body[data-companion-mode=relay] dialog input,body[data-companion-mode=relay] dialog textarea { font-size:16px; color:var(--phone-text); background:var(--phone-surface); border-color:var(--phone-line) }
@media (prefers-reduced-motion: reduce) { .relay-shell * { scroll-behavior:auto!important; transition:none!important } }
${mobileMessageRendererCss}`;
