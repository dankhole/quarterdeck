import { mobileMessageRendererCss } from "./mobile-message-renderer.js";

// Relay-only presentation. Serve keeps its established board and control styling.
export const mobileStylesCss = `
body[data-companion-mode=relay] { --phone-canvas:#11161c; --phone-chrome:#171e26; --phone-surface:#202a35; --phone-user:#263b50; --phone-text:#f1f5f9; --phone-muted:#b2becc; --phone-line:#334150; --phone-accent:#8cc8ff; --phone-good:#8ed6ae; --phone-warn:#f1c779; --phone-error:#ffaaa3; margin:0; background:var(--phone-canvas); color:var(--phone-text); font:16px/1.55 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif }
body[data-companion-mode=relay] main { height:100vh; height:100dvh; max-width:720px; padding:0; display:flex; flex-direction:column; overflow:hidden; overflow-wrap:anywhere }
body[data-companion-mode=relay] button { font-size:1rem; min-height:44px; border-radius:10px; color:var(--phone-text); background:var(--phone-surface); border:1px solid var(--phone-line) }
body[data-companion-mode=relay] :focus-visible { outline:2px solid var(--phone-accent); outline-offset:2px }
body[data-companion-mode=relay] .serve-shell { display:none!important }
body:not([data-companion-mode=relay]) .relay-shell { display:none!important }
.relay-shell { min-height:0; display:flex; flex-direction:column; flex:1 }
.relay-shell .sr-only { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0,0,0,0); white-space:nowrap; border:0 }
.relay-header { flex:none; background:var(--phone-chrome); border-bottom:1px solid var(--phone-line); padding: max(12px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) 12px max(16px,env(safe-area-inset-left)); display:flex; align-items:center; gap:12px }
.relay-header .brand { margin:0; font-size:13px; color:var(--phone-muted); letter-spacing:.04em; text-transform:uppercase }
.relay-header h1 { font-size:22px; line-height:1.24; margin-top:3px; font-weight:680 }
.relay-header .header-label { flex:1; min-width:0 }
.relay-header .header-label h1 { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.relay-header .header-action { flex:none; padding:4px 12px }
.relay-header #close-task { background:transparent; border:0; color:var(--phone-accent); padding:0 8px }
.relay-header #refresh { background:transparent; padding:4px 8px }
.relay-header #new-task { background:var(--phone-user); border-color:var(--phone-accent); padding:4px 14px }
#relay-connection-status { flex:none; padding:5px 16px; min-height:0; background:var(--phone-chrome); font-size:13px; color:var(--phone-muted) }
#relay-connection-status[data-state=connected] { display:none }
#relay-connection-status[data-state=reconnecting] { color:var(--phone-warn) }
#relay-connection-status[data-state=ended],#relay-connection-status[data-state=manual] { color:var(--phone-error) }
#relay-operation-status:not(:empty) { flex:none; padding:8px 16px; background:var(--phone-surface); border-bottom:1px solid var(--phone-line); font-size:13px; color:var(--phone-muted) }
#relay-operation-status.operation-unknown { color:var(--phone-error)!important }
#check-status { margin-left:8px; min-height:44px; color:var(--phone-accent) }
#inbox { overflow-y:auto; overscroll-behavior:contain; flex:1; min-height:0; padding:0 max(16px,env(safe-area-inset-right)) env(safe-area-inset-bottom) max(16px,env(safe-area-inset-left)) }
#inbox .project-picker { display:flex; align-items:center; gap:12px; border:0; border-bottom:1px solid var(--phone-line); background:transparent; padding:12px 0; color:var(--phone-muted); font-size:13px; letter-spacing:0; text-transform:none }
#inbox .project-picker select { flex:1; min-width:0; min-height:44px; padding:6px; background:var(--phone-chrome); color:var(--phone-text); border-color:var(--phone-line); font-size:16px }
#inbox-title { margin:22px 0 12px; font-size:18px }
#inbox-filters { display:flex; gap:8px; padding-bottom:12px; overflow-x:auto }
#inbox-filters button { white-space:nowrap; border-radius:24px; min-height:44px; font-size:14px; padding:6px 14px }
#inbox-filters button[aria-pressed=true] { background:var(--phone-user); border-color:var(--phone-accent); color:var(--phone-accent) }
#conversation-list { display:block; padding:0; list-style:none }
#conversation-list li { padding:0; border:0; border-bottom:1px solid var(--phone-line); border-radius:0; background:transparent }
#conversation-list .conversation-row { display:block; width:100%; padding:16px 4px; border:0; background:transparent; text-align:left; min-height:76px }
.conversation-title { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; font-size:16px; font-weight:650; line-height:1.4 }
.conversation-preview { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; color:var(--phone-muted); font-size:14px; line-height:1.45; margin-top:4px; white-space:pre-line }
.conversation-row .badge { float:right; margin:2px 0 4px 8px; background:transparent; font-size:13px; padding:0; color:var(--phone-muted) }
.conversation-row .badge.running { color:var(--phone-accent) }.conversation-row .badge.attention { color:var(--phone-warn) }.conversation-row .badge.error { color:var(--phone-error) }
#inbox-empty { padding:32px 12px; font-size:15px; text-align:center; color:var(--phone-muted) }
#task-detail { flex:1; min-height:0; display:flex; flex-direction:column; margin:0; padding:0; border:0; border-radius:0; background:var(--phone-canvas) }
#task-detail[hidden], #inbox[hidden], .relay-header[hidden] { display:none!important }
#task-detail .relay-header { padding-top:12px }
#task-detail-state { color:var(--phone-muted); font-size:13px; line-height:1.4 }
#thread-scroller { flex:1; min-height:0; overflow-y:auto; overscroll-behavior:contain; overflow-anchor:none; padding:20px max(16px,env(safe-area-inset-right)) 24px max(16px,env(safe-area-inset-left)) }
#conversation-messages { list-style:none; padding:0; margin:0; display:flex; flex-direction:column; gap:24px }
#conversation-messages > li { border:0; background:none; padding:0; border-radius:0; display:block; min-width:0 }
#conversation-messages .mobile-message-list { display:block; list-style:revert; padding-left:1.35rem; margin-top:.65rem }
#conversation-messages .mobile-message-list > li { display:list-item; border:0; border-radius:0; background:none; padding:0; min-height:0 }
#conversation-messages li.message-user { align-self:flex-end; max-width:88%; background:var(--phone-user); border-radius:16px; padding:12px 16px }
.message-author { font-size:13px; color:var(--phone-muted); font-weight:650; margin-bottom:4px }
.message-content { font-size:16px; line-height:1.55; overflow-wrap:anywhere; min-width:0 }
.message-boundary { text-align:center; color:var(--phone-muted); font-size:13px; padding:8px!important }
#thread-note { color:var(--phone-muted); font-size:14px; margin-bottom:18px }
#jump-latest { align-self:center; margin:-55px 0 10px; z-index:1; background:var(--phone-surface); box-shadow:0 2px 12px #0008; flex:none }
#thread-actions { display:flex; align-items:center; gap:8px; padding:8px max(16px,env(safe-area-inset-right)) 8px max(16px,env(safe-area-inset-left)); border-top:1px solid var(--phone-line); background:var(--phone-chrome); flex:none }
#thread-actions[hidden] { display:none }
#thread-actions #start-task { background:var(--phone-user); border-color:var(--phone-accent); color:var(--phone-text) }
#review-draft { color:var(--phone-accent); margin-right:auto }
#thread-actions #stop-task { margin-left:auto; background:transparent; border-color:var(--phone-error); color:var(--phone-error) }
#task-input { display:flex; align-items:end; gap:8px; padding:8px max(16px,env(safe-area-inset-right)) max(8px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left)); border-top:1px solid var(--phone-line); background:var(--phone-chrome) }
#task-input label { flex:1; min-width:0 }
#task-input-text { display:block; min-height:44px; max-height:120px; padding:10px 12px; resize:none; background:var(--phone-surface); color:var(--phone-text); border:1px solid var(--phone-line); border-radius:12px; width:100%; font-size:16px; line-height:1.4 }
#send-input { flex:none; min-height:44px; background:var(--phone-user); border-color:var(--phone-accent) }
#composer-help { flex:none; color:var(--phone-muted); background:var(--phone-chrome); font-size:13px; padding:8px 16px 0 }
#composer-help:empty { display:none }
body[data-companion-mode=relay] dialog { background:var(--phone-chrome); color:var(--phone-text); border-color:var(--phone-line) }
body[data-companion-mode=relay] dialog label { font-size:14px; color:var(--phone-muted) }
body[data-companion-mode=relay] dialog input,body[data-companion-mode=relay] dialog textarea { font-size:16px; color:var(--phone-text); background:var(--phone-surface); border-color:var(--phone-line) }
@media (prefers-reduced-motion: reduce) { .relay-shell * { scroll-behavior:auto!important; transition:none!important } }
${mobileMessageRendererCss}`;
