// Relay inbox only; the shell/header and thread keep their own presentation.
export const mobileInboxStylesCss = `
body[data-companion-mode=relay] #inbox {
  flex:1; min-height:0; overflow-y:auto; overscroll-behavior:contain;
  padding:18px max(16px,env(safe-area-inset-right)) max(24px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left));
  background:var(--phone-canvas);
}
#inbox .project-picker {
  position:relative; display:block; min-width:0; margin:0 0 12px; padding:0;
  background:transparent; border:0; color:var(--phone-muted);
}
#inbox .project-picker svg { position:absolute; top:50%; transform:translateY(-50%); width:19px; pointer-events:none }
#inbox .project-picker svg:first-of-type { left:14px }
#inbox .project-picker svg:last-of-type { right:14px }
#inbox .project-picker select {
  appearance:none; display:block; width:100%; min-width:0; min-height:48px; padding:0 42px; text-overflow:ellipsis;
  border:1px solid var(--phone-line); border-radius:12px;
  background:var(--phone-chrome); color:var(--phone-text);
  font-family:inherit; font-size:16px; font-weight:600; line-height:1.3;
  letter-spacing:normal; text-transform:none;
}
#inbox .project-picker select:disabled { opacity:.6 }
#inbox #open-trash {
  display:flex; align-items:center; gap:9px; width:100%; margin-top:12px; padding:12px 4px;
  border:0; border-top:1px solid var(--phone-line); border-radius:0; background:transparent;
  font-size:13px; font-weight:650; text-transform:uppercase; color:var(--phone-muted);
}
#inbox #open-trash::after { content:'›'; margin-left:auto; font-size:20px; line-height:1 }
#conversation-list { display:block; list-style:none; padding:0; margin:0 }
#conversation-list li { display:block; margin:0; padding:0; border:0; border-radius:0; background:transparent }
#conversation-list .conversation-section { padding-top:16px }
#conversation-list .conversation-section:first-child { padding-top:2px }
#conversation-list .conversation-section-heading {
  display:flex; align-items:center; gap:7px; margin:0; padding:0 3px 7px;
  color:var(--phone-text); font-size:13px; font-weight:700; line-height:1.3;
  letter-spacing:.01em; text-transform:uppercase;
}
#conversation-list .conversation-section-count {
  color:var(--phone-muted); font-size:12px; font-variant-numeric:tabular-nums;
}
#conversation-list .conversation-section + li { border-top:1px solid var(--phone-line) }
#conversation-list li:not(.conversation-section) + li:not(.conversation-section) { border-top:1px solid var(--phone-line) }
body[data-companion-mode=relay] #conversation-list .conversation-row {
  box-sizing:border-box; display:flex; align-items:center; gap:12px;
  width:100%; min-height:92px; padding:15px 3px; border:0; border-radius:0;
  background:transparent; text-align:left; color:var(--phone-text);
}
body[data-companion-mode=relay] #conversation-list .conversation-row:active { background:var(--phone-chrome) }
#conversation-list .conversation-status {
  box-sizing:border-box; flex:none; display:grid; place-items:center;
  width:38px; height:38px; border:1px solid var(--phone-line); border-radius:12px;
  background:var(--phone-chrome); color:var(--phone-muted); font-size:19px; line-height:1;
}
#conversation-list .conversation-status.running { color:var(--phone-accent); background:var(--phone-user); border-color:transparent; font-size:16px }
#conversation-list .conversation-status.attention { color:var(--phone-warn) }
#conversation-list .conversation-status.error { color:var(--phone-error) }
#conversation-list .conversation-status.review { color:var(--phone-good) }
#conversation-list .conversation-content { display:block; flex:1; min-width:0 }
#conversation-list .conversation-title {
  display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2;
  overflow:hidden; font-size:15px; line-height:1.35; font-weight:650; letter-spacing:-.015em;
}
#conversation-list .conversation-preview {
  display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2;
  overflow:hidden; margin-top:4px; color:var(--phone-muted);
  font-size:13px; font-weight:400; line-height:1.4; white-space:pre-line;
}
#conversation-list .conversation-status-label {
  display:block; margin-top:5px; color:var(--phone-muted);
  font-size:12px; font-weight:600; line-height:1.25;
}
#conversation-list .conversation-status-label.running { color:var(--phone-accent) }
#conversation-list .conversation-status-label.attention { color:var(--phone-warn) }
#conversation-list .conversation-status-label.error { color:var(--phone-error) }
#conversation-list .conversation-chevron { flex:none; color:var(--phone-muted); opacity:.6; font-size:23px; font-weight:300; line-height:1 }
#inbox-empty:not(:empty) {
  margin:24px 0; padding:38px 20px; border:1px solid var(--phone-line);
  border-radius:16px; background:var(--phone-chrome);
  color:var(--phone-muted); font-size:14px; line-height:1.55; text-align:center;
}
`;
