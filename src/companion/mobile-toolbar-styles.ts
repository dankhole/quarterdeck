export const mobileToolbarStylesCss = `
/* One shared step eases horizontal room back into the controls from 320px to 384px. */
#inbox-header {
  --toolbar-space:clamp(0px,calc(6.25vw - 20px),4px);
  gap:calc(4px + var(--toolbar-space) / 2);
  padding-inline:max(calc(8px + var(--toolbar-space)),env(safe-area-inset-left))
    max(calc(8px + var(--toolbar-space)),env(safe-area-inset-right));
}
#home-navigation {
  position:relative; isolation:isolate; display:flex; flex:none; padding-inline:3px;
}
#home-navigation::before {
  content:''; position:absolute; inset:var(--phone-toolbar-inset) 0; z-index:-1; border:1px solid var(--phone-line);
  border-radius:12px; background:var(--phone-chrome); pointer-events:none;
}
#home-navigation button, #new-task {
  display:grid; place-items:center; min-width:var(--phone-control-target); height:var(--phone-control-target);
  padding:0 calc(4px + var(--toolbar-space) / 2); border:0; font-size:14px; font-weight:var(--qd-weight-emphasis); white-space:nowrap;
}
#home-navigation button { position:relative; background:transparent; color:var(--color-muted-label) }
#home-navigation button[aria-current=page] { color:var(--phone-accent) }
#home-navigation button[aria-current=page]::before {
  content:''; position:absolute; inset:calc(var(--phone-toolbar-inset) + 3px) 0; z-index:-1;
  border-radius:9px; background:var(--phone-user); pointer-events:none;
}
#new-task {
  flex:none; margin-inline-start:auto; padding-inline:calc(8px + var(--toolbar-space) / 2);
  color:var(--phone-ink); background:var(--phone-action); font-weight:var(--qd-weight-strong);
  border-block:var(--phone-toolbar-inset) solid transparent; background-clip:padding-box; border-radius:12px / 16px;
}

/* Follow the visible panel, including Project-only desktops with a hidden switcher. */
#inbox-header #refresh-activity, #inbox-header .project-picker { display:none }
#inbox-header:has(~ #activity:not([hidden])) #refresh-activity { display:grid }
#inbox-header:has(~ #inbox:not([hidden])):not(:has(~ #activity:not([hidden]))) .project-picker { display:block }
#refresh-activity {
  flex:none; place-items:center; width:var(--phone-control-target); height:var(--phone-control-target); padding:0;
  background:transparent; border:0; color:var(--phone-accent);
}
/* Only the toolbar insets the visible frame inside the native touch target. */
.project-picker {
  --phone-field-fill:var(--phone-chrome); --picker-icon-inset:5px;
  position:relative; isolation:isolate; flex:0 1 auto; min-width:var(--phone-control-target); color:var(--phone-muted);
}
.project-picker::before {
  content:''; position:absolute; inset:var(--phone-toolbar-inset) 0; z-index:-1; pointer-events:none;
  border:1px solid var(--color-border-bright); border-radius:12px; background:var(--phone-field-fill);
}
.project-picker:focus-within::before { outline:2px solid var(--phone-accent); outline-offset:-2px }
.project-picker select:focus { outline:none }
.project-picker svg {
  position:absolute; inset-block-start:50%; transform:translateY(-50%); width:14px; height:14px; pointer-events:none;
}
.project-picker svg:first-of-type { inset-inline-start:var(--picker-icon-inset); color:var(--phone-project-color, var(--phone-muted)) }
.project-picker .phone-chevron { inset-inline-end:6px; width:12px; height:12px }
#project-select { height:var(--phone-control-target); padding-block:0 }
.project-picker select {
  appearance:none; display:block; field-sizing:content; min-width:100%; max-width:100%;
  padding-inline:calc(var(--picker-icon-inset) + 14px + 5px) 24px;
  border:0; border-radius:12px; background:transparent; color:var(--color-text-context);
  font-size:var(--qd-field-size); font-weight:var(--qd-weight-ui); text-overflow:ellipsis;
}
.project-picker select:disabled { opacity:.6 }

#activity, #inbox { padding-block-start:10px }
.conversation-section:first-child { padding-block-start:2px }
`;
