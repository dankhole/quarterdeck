// The inbox shell/header and thread keep their own presentation.
export const mobileInboxStylesCss = `
#activity, #inbox {
  flex:1; min-height:0; overflow-y:auto; overscroll-behavior:contain;
  padding:18px max(16px,env(safe-area-inset-right)) max(24px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left));
  background:var(--phone-canvas);
}
#activity-status { margin:0; color:var(--color-readable-gray); font-size:13px }
#task-pages:not([hidden]) { display:flex; align-items:center; justify-content:space-between; gap:6px; color:var(--color-readable-gray); font-size:13px; text-align:center }
#task-pages button { min-width:44px; min-height:44px; border:0; background:transparent; color:var(--phone-accent) }
#task-pages button:disabled { color:var(--phone-muted) }
#activity-status:empty { display:none }
#activity-empty:not(:empty), #inbox-empty:not(:empty) { padding:8px 3px; color:var(--color-readable-gray); font-size:14px }
#inbox #open-trash {
  display:flex; align-items:center; gap:9px; width:100%; margin-top:12px; padding:12px 4px;
  border:0; border-top:1px solid var(--phone-line); border-radius:0; background:transparent;
  font-size:13px; font-weight:var(--qd-weight-ui); color:var(--color-muted-label);
}
#inbox #open-trash::after { content:'›'; margin-left:auto; font-size:20px; line-height:1 }
.conversation-section:not(:first-child) { padding-top:10px }
.conversation-section-heading {
  display:flex; align-items:center; gap:7px; margin:0; padding:0 3px;
  color:var(--color-muted-label); font-size:14px; font-weight:var(--qd-weight-ui); line-height:1.3;
}
.conversation-section-heading::before { content:''; width:7px; height:7px; border-radius:50%; background:var(--color-status-blue) }
.conversation-section-heading[data-column=review]::before { background:var(--color-status-green) }
.conversation-section-count { color:var(--phone-muted); font-size:var(--qd-card-detail-size); font-weight:var(--qd-weight-ui); font-variant-numeric:tabular-nums }
.conversation-row {
  --phone-task-icon-edge-bordered:calc(var(--qd-signal-inset) - 1px);
  --phone-task-cap-height:calc(var(--qd-signal-size) + 2 * var(--qd-signal-inset));
  --phone-task-cap-width:calc(var(--phone-task-cap-height) + var(--extra-signals,0) * (var(--qd-signal-size) + var(--qd-signal-gap)));
  width:100%; touch-action:pan-y pinch-zoom; user-select:none; -webkit-user-select:none; -webkit-touch-callout:none;
}
.conversation-row[data-holding]::after {
  content:''; position:absolute; bottom:5px; left:6px; right:6px; height:2px; background:var(--phone-accent);
  transform-origin:left; animation:card-hold .5s linear;
}
@keyframes card-hold { from { transform:scaleX(0) } to { transform:scaleX(1) } }
@media (prefers-reduced-motion:reduce) { .conversation-row[data-holding]::after { animation:none } }
.conversation-row:has([data-task-status=needs_input]) { --signal:var(--color-status-orange) }
.conversation-row:has([data-task-status=failed]) { --signal:var(--color-status-red) }
.conversation-row:has([data-task-status=needs_input],[data-task-status=failed]) .phone-task-content::before {
  content:''; position:absolute; left:0; top:9px; bottom:9px; width:2px; background:var(--signal);
}
/* Reserve only the title's lane; metadata uses the full card width. */
.conversation-row:has(.phone-task-title-icons > :nth-child(2)) { --extra-signals:1 }
.conversation-row:has(.phone-task-title-icons > :nth-child(3)) { --extra-signals:2 }
.phone-task-pin { color:var(--color-card-icon) }
.conversation-row:has(.phone-task-title-icons:not(:empty)) .phone-task-title {
  padding-inline-end:calc(var(--phone-task-cap-width) - var(--qd-card-padding) + var(--qd-signal-inset));
}
.phone-task-title-row { display:block }
/* Inset the cap one pixel inside the clipped frame. Clip its own top-right
   corner and draw the diagonal border in the background gradient, too. */
.phone-task-title-icons {
  position:absolute; right:0; top:0;
  display:flex; flex-direction:row; align-items:center; justify-content:center; gap:var(--qd-signal-gap);
  min-width:var(--phone-task-cap-width); height:var(--phone-task-cap-height);
  padding:var(--qd-signal-inset) var(--qd-signal-inset) var(--phone-task-icon-edge-bordered) var(--phone-task-icon-edge-bordered);
  border:solid color-mix(in srgb,var(--color-card-icon) 58%,var(--phone-line)); border-width:0 0 1px 1px; border-radius:0 0 0 7.5px;
  clip-path:var(--qd-compact-cap-clip);
  background:linear-gradient(225deg,var(--phone-task-edge) var(--qd-compact-cap-line),transparent 0),
    color-mix(in srgb,var(--phone-canvas) 82%,var(--phone-task-surface)); line-height:1;
}
.phone-task-title-icons:empty { display:none }
.phone-task-title-icons svg { display:block; width:var(--qd-signal-size); height:var(--qd-signal-size) }
.phone-task-uncommitted { color:var(--color-readable-status-red) }
/* Match the default desktop TaskStatusIcon colors without changing thread or action tones. */
.phone-task-status { color:var(--color-text-secondary) }
.phone-task-status[data-task-status=running] { color:var(--color-status-blue) }
.phone-task-status[data-task-status=needs_input] { color:var(--color-status-orange) }
.phone-task-status[data-task-status=failed] { color:var(--color-status-red) }
.phone-task-status[data-task-status=review] { color:var(--color-status-green) }
@media (prefers-reduced-motion:no-preference) {
  .phone-task-status[data-task-status=running] svg { animation:phone-task-status-spin 1s linear infinite }
}
@keyframes phone-task-status-spin { to { transform:rotate(360deg) } }
@media (forced-colors:active) {
  .phone-task-title-icons { background:Canvas; border-color:CanvasText }
}
`;
