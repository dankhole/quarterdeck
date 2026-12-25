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
.conversation-row { --phone-task-icon-size:14px; --phone-task-icon-gap:4px; width:100% }
.phone-task-title-row {
  display:grid; grid-template-columns:minmax(0,1fr) var(--phone-task-icon-size); column-gap:var(--phone-task-icon-gap);
}
.phone-task-meta .phone-project-badge {
  flex:0 0 auto; gap:4px; max-width:22ch; padding:2px 0; border:0; background:transparent; font-size:12px;
}
.phone-task-meta:has(.phone-task-workspace) .phone-project-badge { max-width:min(22ch,46%) }
.phone-task-meta .phone-project-badge svg {
  width:14px; height:14px; color:color-mix(in srgb,var(--phone-task-tint,var(--phone-muted)) 68%,#e0e8ef);
}
.conversation-project-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
/* Keep the status centered on the first title line. The second icon must not grow the title group. */
.phone-task-title-icons {
  align-self:start; display:grid; grid-auto-rows:var(--phone-task-icon-size); row-gap:4px;
  line-height:1.4; height:1lh; padding-block-start:calc((1lh - var(--phone-task-icon-size)) / 2);
}
/* Only a stacked FileDiff can reach the metadata row when the title occupies one line. */
.phone-task-title-row:has(.phone-task-uncommitted) + .phone-task-meta {
  padding-inline-end:calc(var(--phone-task-icon-size) + var(--phone-task-icon-gap));
}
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
#inbox-empty:not(:empty) {
  margin:24px 0; padding:38px 20px; border:1px solid var(--phone-line);
  border-radius:16px; background:var(--phone-chrome);
  color:var(--phone-muted); font-size:14px; line-height:1.55; text-align:center;
}
`;
