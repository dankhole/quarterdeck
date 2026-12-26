// The inbox shell/header and thread keep their own presentation.
export const mobileInboxStylesCss = `
#activity, #inbox {
  flex:1; min-height:0; overflow-y:auto; overscroll-behavior:contain;
  padding:18px max(16px,env(safe-area-inset-right)) max(24px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left));
  background:var(--phone-canvas);
}
#activity-status { margin:0; color:var(--phone-muted); font-size:13px }
#activity-status:empty { display:none }
#activity-list .activity-section { padding:16px 3px 0; font-size:13px; text-transform:uppercase; font-weight:700 }
#activity-list .activity-section span { margin-left:8px; color:var(--phone-muted); font-size:12px }
#activity-empty:not(:empty) { margin:24px 0; padding:24px 16px; border:1px solid var(--phone-line); border-radius:12px; color:var(--phone-muted); text-align:center }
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
.conversation-row { --phone-task-icon-size:14px; width:100% }
.phone-task-title-row { display:block }
.phone-task-meta .phone-project-badge { flex:none; max-width:22ch; color:inherit }
.phone-task-meta .phone-project-badge svg { color:inherit }
.phone-task-meta:has(.phone-task-workspace) .phone-project-badge { max-width:min(22ch,50%) }
/* A short, bordered shelf hugs the visible glyphs at the lower right, like
   desktop's vertical shelf; the status stays centered when it stands alone. */
.phone-task-title-icons {
  position:absolute; right:-1px; bottom:-1px;
  display:flex; flex-direction:column; align-items:center; justify-content:center; gap:2px;
  box-sizing:border-box; width:var(--phone-task-shelf-width); padding:4px 5px;
  border:1px solid var(--phone-task-edge); border-radius:9px 0 4px 0;
  background:color-mix(in srgb,var(--phone-canvas) 82%,var(--phone-task-surface)); line-height:1;
}
.phone-task-title-icons:empty { display:none }
.phone-task-title-icons svg { display:block }
.phone-task-uncommitted { color:color-mix(in srgb, #f85149 34%, var(--phone-text)) }
/* Match the default desktop TaskStatusIcon colors without changing thread or action tones. */
.phone-task-status { color:#8b949e }
.phone-task-status[data-task-status=running] { color:#4c9aff }
.phone-task-status[data-task-status=needs_input] { color:#d29922 }
.phone-task-status[data-task-status=failed] { color:#f85149 }
.phone-task-status[data-task-status=review] { color:#3fb950 }
@media (prefers-reduced-motion:no-preference) {
  .phone-task-status[data-task-status=running] svg { animation:phone-task-status-spin 1s linear infinite }
}
@keyframes phone-task-status-spin { to { transform:rotate(360deg) } }
@media (forced-colors:active) {
  .phone-task-title-icons { background:Canvas; border-color:CanvasText }
}
#inbox-empty:not(:empty) {
  margin:24px 0; padding:38px 20px; border:1px solid var(--phone-line);
  border-radius:16px; background:var(--phone-chrome);
  color:var(--phone-muted); font-size:14px; line-height:1.55; text-align:center;
}
`;
