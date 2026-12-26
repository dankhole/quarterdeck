export const mobileToolbarStylesCss = `
/* One shared step eases horizontal room back into the controls from 320px to 384px. */
#inbox-header {
  --toolbar-space:clamp(0px,calc(6.25vw - 20px),4px);
  gap:calc(4px + var(--toolbar-space));
  padding-inline:max(calc(8px + var(--toolbar-space) + var(--toolbar-space)),env(safe-area-inset-left))
    max(calc(8px + var(--toolbar-space) + var(--toolbar-space)),env(safe-area-inset-right));
}
#home-navigation {
  position:relative; isolation:isolate; display:flex; flex:none;
  gap:clamp(0px,calc(var(--toolbar-space) - 2px),2px); padding-inline:1px;
}
#home-navigation::before {
  content:''; position:absolute; inset:var(--phone-toolbar-inset) 0; z-index:-1; border:1px solid var(--phone-line);
  border-radius:14px; background:var(--phone-chrome); pointer-events:none;
}
#home-navigation button {
  min-width:var(--phone-control-target); padding-inline:calc(3px + var(--toolbar-space)); border:0;
  border-block:calc(var(--phone-toolbar-inset) + 3px) solid transparent;
  background:transparent; background-clip:padding-box; color:var(--color-muted-label); font-size:13px; white-space:nowrap;
}
#home-navigation button[aria-current=page] { background-color:var(--phone-user); color:var(--phone-accent) }
#inbox-header #new-task {
  flex:none; margin-inline-start:auto; padding-inline:calc(5px + var(--toolbar-space));
  white-space:nowrap; font-size:13px;
}

/* Follow the visible panel, including Project-only desktops with a hidden switcher. */
#inbox-header #refresh-activity, #inbox-header .project-picker { display:none }
#inbox-header:has(~ #activity:not([hidden])) #refresh-activity { display:grid }
#inbox-header:has(~ #inbox:not([hidden])):not(:has(~ #activity:not([hidden]))) .project-picker { display:block }
#refresh-activity {
  flex:none; place-items:center; width:var(--phone-control-target); height:var(--phone-control-target); padding:0;
  background:transparent; border:0; color:var(--phone-accent);
}
#inbox-header .project-picker {
  position:relative; isolation:isolate; flex:1; min-width:var(--phone-control-target); color:var(--phone-muted);
}
/* Paint the field behind the full-height native select, without intercepting taps. */
#inbox-header .project-picker::before {
  content:''; position:absolute; inset:var(--phone-toolbar-inset) 0; z-index:-1; pointer-events:none;
  border:1px solid var(--phone-line); border-radius:12px; background:var(--phone-chrome);
}
#inbox-header .project-picker svg {
  position:absolute; inset-block-start:50%; transform:translateY(-50%); width:14px; height:14px; pointer-events:none;
}
#inbox-header .project-picker svg:first-of-type { inset-inline-start:5px; color:var(--phone-project-color, var(--phone-muted)) }
#inbox-header .project-picker .phone-chevron { inset-inline-end:4px; width:12px; height:12px }
#project-select {
  appearance:none; display:block; width:100%; min-width:0; height:var(--phone-control-target); padding:0 19px 0 23px;
  border:0; border-radius:12px; background:transparent; color:var(--phone-text);
  font-size:14px; font-weight:var(--qd-weight-ui); text-overflow:ellipsis;
}
#project-select:disabled { opacity:.6 }

#activity, #inbox { padding-block-start:10px }
.conversation-section:first-child { padding-block-start:2px }
`;
