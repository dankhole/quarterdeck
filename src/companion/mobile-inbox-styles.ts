// The inbox shell/header and thread keep their own presentation.
export const mobileInboxStylesCss = `
#home-brand { flex:none; display:grid; place-items:center; margin:0 }
#home-brand svg { width:28px; height:28px }
#home-navigation { position:relative; isolation:isolate; display:flex; flex:none; gap:2px; padding-inline:3px }
#home-navigation::before {
  content:''; position:absolute; inset:4px 0; z-index:-1;
  border:1px solid var(--phone-line); border-radius:14px; background:var(--phone-chrome);
}
#home-navigation button {
  min-width:44px; padding-inline:9px; border:0; border-block:7px solid transparent;
  background:transparent; background-clip:padding-box; color:var(--phone-muted); font-size:13px;
}
#home-navigation button[aria-current=page] { background-color:var(--phone-user); color:var(--phone-accent) }
#inbox-header #new-task { flex:none; margin-inline-start:auto }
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
.conversation-row { width:100%; min-height:84px; column-gap:8px }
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
.conversation-meta { display:flex; flex-wrap:wrap; align-items:center; gap:4px 8px; margin-top:5px }
.conversation-identity { display:flex; align-items:center; gap:6px; min-width:0; max-width:100% }
.conversation-meta .phone-project-badge { flex:0 1 auto; gap:4px; max-width:22ch; padding:2px 6px; font-size:12px }
.conversation-meta .phone-project-badge svg { width:14px; height:14px }
.conversation-project-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
/* Fit short labels at their natural width; wrap before squeezing longer workspace labels. */
.conversation-meta .phone-task-workspace:has(.phone-task-branch) { flex:1 1 min(100%,14ch); max-width:max-content }
.conversation-meta .phone-task-workspace:has(.phone-task-branch):has(.phone-task-shared) { flex-basis:min(100%,19ch) }
#conversation-list .conversation-status-label, #activity-list .conversation-status-label {
  color:var(--phone-muted); font-size:12px; font-weight:600; line-height:1.25;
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
