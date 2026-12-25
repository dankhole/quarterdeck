// The inbox shell/header and thread keep their own presentation.
export const mobileInboxStylesCss = `
#home-navigation { display:flex; gap:8px; flex:none; padding:12px max(16px,env(safe-area-inset-right)) 0 max(16px,env(safe-area-inset-left)) }
#home-navigation button { flex:1; min-width:0; background:transparent; color:var(--phone-muted) }
#home-navigation button[aria-current=page] { background:var(--phone-surface); border-color:var(--phone-accent); color:var(--phone-text) }
#activity, #inbox {
  flex:1; min-height:0; overflow-y:auto; overscroll-behavior:contain;
  padding:18px max(16px,env(safe-area-inset-right)) max(24px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left));
  background:var(--phone-canvas);
}
#activity .activity-heading { display:flex; align-items:center; gap:8px; min-height:44px; color:var(--phone-muted); font-size:13px }
#activity .activity-heading p { flex:1; min-width:0 }
#refresh-activity { flex:none; min-height:44px; padding-inline:12px; background:transparent; color:var(--phone-accent) }
#activity-list .activity-section { padding:16px 3px 0; font-size:13px; text-transform:uppercase; font-weight:700 }
#activity-list .activity-section span { margin-left:8px; color:var(--phone-muted); font-size:12px }
#activity-list .activity-project { display:block; margin-bottom:3px; color:var(--phone-muted); font-size:12px; font-weight:600 }
#activity-empty:not(:empty) { margin:24px 0; padding:24px 16px; border:1px solid var(--phone-line); border-radius:12px; color:var(--phone-muted); text-align:center }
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
#conversation-list .conversation-section { padding-top:10px }
#conversation-list .conversation-section:first-child { padding-top:2px }
#conversation-list .conversation-section-heading {
  display:flex; align-items:center; gap:7px; margin:0; padding:0 3px;
  color:var(--phone-text); font-size:13px; font-weight:700; line-height:1.3;
  letter-spacing:.01em; text-transform:uppercase;
}
#conversation-list .conversation-section-count {
  color:var(--phone-muted); font-size:12px; font-variant-numeric:tabular-nums;
}
.conversation-row { width:100%; min-height:84px }
#conversation-list .conversation-content, #activity-list .conversation-content { display:block; flex:1; min-width:0 }
#conversation-list .conversation-title, #activity-list .conversation-title {
  display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2;
  overflow:hidden;
}
#conversation-list .conversation-preview, #activity-list .conversation-preview {
  display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2;
  overflow:hidden; margin-top:4px; color:var(--phone-muted);
  font-size:13px; font-weight:400; line-height:1.4; white-space:pre-line;
}
#conversation-list .conversation-status-label, #activity-list .conversation-status-label {
  display:block; margin-top:5px; color:var(--phone-muted);
  font-size:12px; font-weight:600; line-height:1.25;
}
#conversation-list .conversation-status-label.running, #activity-list .conversation-status-label.running { color:var(--phone-accent) }
#conversation-list .conversation-status-label.attention, #activity-list .conversation-status-label.attention { color:var(--phone-warn) }
#conversation-list .conversation-status-label.error, #activity-list .conversation-status-label.error { color:var(--phone-error) }
#conversation-list .conversation-chevron, #activity-list .conversation-chevron { flex:none; color:var(--phone-muted); opacity:.6; font-size:23px; font-weight:300; line-height:1 }
#inbox-empty:not(:empty) {
  margin:24px 0; padding:38px 20px; border:1px solid var(--phone-line);
  border-radius:16px; background:var(--phone-chrome);
  color:var(--phone-muted); font-size:14px; line-height:1.55; text-align:center;
}
`;
