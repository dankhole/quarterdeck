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
.conversation-row {
  --phone-task-icon-size:10.5px; --phone-task-icon-gap:3.5px;
  --phone-task-icon-edge:5px; --phone-task-icon-edge-bordered:calc(var(--phone-task-icon-edge) - 1px);
  --phone-task-cap-height:calc(var(--phone-task-icon-size) + 2 * var(--phone-task-icon-edge));
  --phone-task-cap-width:var(--phone-task-cap-height);
  width:100%;
}
/* Reserve only the title's lane; metadata uses the full card width. */
.conversation-row:has(.phone-task-uncommitted) {
  --phone-task-cap-width:calc(var(--phone-task-cap-height) + var(--phone-task-icon-size) + var(--phone-task-icon-gap));
}
.conversation-row:has(.phone-task-title-icons:not(:empty)) .phone-task-title {
  padding-inline-end:calc(var(--phone-task-cap-width) - var(--phone-task-padding-inline) + 6px);
}
.phone-task-title-row { display:block }
.phone-task-meta .phone-project-badge { flex:0 1 auto; color:inherit }
.phone-task-meta .phone-project-badge svg { color:inherit }
/* Inset the cap one pixel inside the clipped frame. Clip its own top-right
   corner and draw the diagonal border in the background gradient, too. */
.phone-task-title-icons {
  position:absolute; right:0; top:0;
  display:flex; flex-direction:row; align-items:center; justify-content:center; gap:var(--phone-task-icon-gap);
  min-width:var(--phone-task-cap-width); height:var(--phone-task-cap-height);
  padding:var(--phone-task-icon-edge) var(--phone-task-icon-edge) var(--phone-task-icon-edge-bordered) var(--phone-task-icon-edge-bordered);
  border:solid var(--phone-task-edge); border-width:0 0 1px 1px; border-radius:0 0 0 7.5px;
  --phone-cap-cut:calc(var(--phone-task-cut) - 2px);
  clip-path:polygon(0 0,calc(100% - var(--phone-cap-cut)) 0,100% var(--phone-cap-cut),100% 100%,0 100%);
  background:linear-gradient(225deg,var(--phone-task-edge) calc(var(--phone-task-cut-line) - 1.414px),transparent 0),
    color-mix(in srgb,var(--phone-canvas) 82%,var(--phone-task-surface)); line-height:1;
}
.phone-task-title-icons:empty { display:none }
.phone-task-title-icons svg { display:block; width:var(--phone-task-icon-size); height:var(--phone-task-icon-size) }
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
