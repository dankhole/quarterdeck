export const mobileNewTaskCss = `
#new-task-dialog {
  width:min(420px,calc(100% - 24px)); margin:auto; padding:0;
  max-height:calc(100dvh - max(12px,env(safe-area-inset-top)) - max(12px,env(safe-area-inset-bottom)));
  overflow-y:auto; overscroll-behavior:contain; scroll-padding-block:20px;
  border:1px solid var(--phone-line); border-radius:18px; background:var(--phone-chrome);
  color:var(--phone-field-text); box-shadow:0 16px 40px color-mix(in srgb,var(--phone-canvas) 60%,transparent);
}
#new-task-dialog::backdrop { background:color-mix(in srgb,var(--phone-canvas) 82%,transparent) }
#new-task-form {
  grid-template-columns:minmax(0,1fr); gap:12px; padding:12px 18px 18px; overflow-wrap:anywhere;
  font-family:inherit; font-size:var(--qd-field-size); font-weight:var(--qd-weight-ui);
}
#new-task-form header { display:flex; align-items:center; min-width:0 }
#new-task-title { flex:none; margin-inline-end:10px }
#new-task-form .kb-floating-field {
  --qd-field-fill:var(--phone-chrome); --raised-label-size:12px;
  --qd-label-top:6px;
}
#new-task-form .project-picker {
  --picker-icon-inset:var(--label-inset);
  min-width:80px; max-width:60%; margin-inline-start:auto;
}
#new-task-form .project-picker::before { inset:0 }
#new-task-form .project-picker svg { inset-block-start:calc(var(--qd-value-top) + 10px) }
#new-task-project { height:52px; padding-block:var(--qd-value-top) 8px; line-height:20px }
/* Keep scrolling instructions below the caption: a border, unlike padding, stays outside the scrollport. */
#new-task-form .kb-floating-field :is(input,textarea) {
  appearance:none; display:block; width:100%; min-width:0; padding:0 var(--label-inset) 10px;
  border:0; border-top:var(--qd-value-top) solid transparent; border-radius:var(--qd-field-radius);
  outline:1px solid var(--color-border-bright); outline-offset:-1px;
  background:var(--qd-field-fill); color:var(--phone-text); font:inherit; line-height:20px; resize:none;
}
#new-task-name { height:var(--qd-field-height) }
#new-task-prompt { height:120px }
#new-task-form :is(input,textarea):focus { outline:2px solid var(--phone-accent); outline-offset:-2px }
#create-status { color:var(--phone-warn); font-size:13px; overflow-wrap:anywhere }
#create-status:empty { display:none }
#new-task-form .dialog-actions { display:grid; grid-template-columns:minmax(0,2fr) minmax(0,3fr); gap:10px }
#new-task-form .dialog-actions button {
  display:flex; align-items:center; justify-content:center; gap:8px; min-width:0; min-height:var(--phone-control-target); padding:0 6px;
  border:0; border-radius:var(--qd-field-radius); font:inherit;
}
#new-task-form #create-task { grid-area:1 / 2; background:var(--phone-action); color:var(--phone-ink); font-weight:var(--qd-weight-emphasis) }
#new-task-form #save-task { grid-area:1 / 1; background:transparent; color:var(--phone-field-text) }
@media (max-width:360px) {
  #new-task-form { padding-inline:12px }
  #new-task-form .dialog-actions { gap:6px }
}
@media (max-height:480px) {
  #new-task-form { padding-block:12px; gap:10px }
  #new-task-prompt { height:96px }
}
`;
