import { readFileSync } from "node:fs";

export const mobileNewTaskCss = `
${readFileSync(new URL("../../web-ui/src/styles/floating-label.css", import.meta.url), "utf8")}
#new-task-dialog {
  width:min(420px,calc(100% - 24px)); margin:auto; padding:0;
  max-height:calc(100dvh - max(12px,env(safe-area-inset-top)) - max(12px,env(safe-area-inset-bottom)));
  overflow-y:auto; overscroll-behavior:contain; scroll-padding-block:20px;
  border:1px solid var(--phone-field-rim); border-radius:18px; background:var(--phone-chrome);
  color:var(--phone-text); box-shadow:0 16px 40px color-mix(in srgb,var(--phone-canvas) 60%,transparent);
}
#new-task-dialog::backdrop { background:color-mix(in srgb,var(--phone-canvas) 82%,transparent) }
#new-task-form {
  grid-template-columns:minmax(0,1fr); gap:14px; padding:18px; overflow-wrap:anywhere;
  font-family:inherit; font-size:var(--qd-field-size); font-weight:var(--qd-weight-ui);
}
#new-task-form header { display:flex; align-items:center; min-width:0 }
#new-task-title { flex:none; margin-inline-end:10px }
/* A compact visible frame with a full-height native tap target, as in the inbox. */
#new-task-form .new-task-project-picker {
  --raised-label-size:12px; --label-inset:7px;
  flex:0 1 auto; min-width:80px; max-width:56%; margin-inline-start:auto;
}
.new-task-project-picker::before {
  content:''; position:absolute; inset:var(--phone-toolbar-inset) 0; pointer-events:none;
  border:1px solid var(--phone-field-rim); border-radius:9px;
}
.new-task-project-picker:focus-within::before { border-color:var(--phone-accent) }
#new-task-form .new-task-project-picker .kb-floating-label { top:var(--phone-toolbar-inset) }
.new-task-project-picker svg:first-of-type { position:absolute; top:50%; transform:translateY(-50%); left:8px; width:14px; height:14px; color:var(--phone-accent); pointer-events:none }
.new-task-project-picker .phone-chevron { inset-inline-end:6px }
#new-task-project {
  field-sizing:content; width:auto; min-width:100%; max-width:100%; min-height:var(--phone-control-target);
  border:0; padding:0 22px 0 26px; background:transparent; font-size:var(--qd-setting-label-size);
}
#new-task-form .kb-floating-field :is(input,textarea) {
  display:block; width:100%; min-width:0; padding:11px 13px; border:1px solid var(--phone-field-rim); border-radius:var(--qd-field-radius);
  background:transparent; color:var(--phone-text); font:inherit; font-weight:var(--qd-weight-dialog-display); line-height:20px; resize:none;
}
#new-task-name { height:var(--qd-field-height) }
#new-task-prompt { height:120px }
#new-task-form .kb-floating-field :is(input,textarea):focus { border-color:var(--phone-accent) }
#create-status { color:var(--phone-warn); font-size:13px; overflow-wrap:anywhere }
#create-status:empty { display:none }
#new-task-form .dialog-actions { display:grid; grid-template-columns:minmax(0,2fr) minmax(0,3fr); gap:10px }
#new-task-form .dialog-actions button {
  display:flex; align-items:center; justify-content:center; gap:8px; min-width:0; min-height:var(--phone-control-target); padding:0 6px;
  border:0; border-radius:var(--qd-field-radius); font:inherit;
}
#new-task-form #create-task { grid-area:1 / 2; background:var(--phone-action); color:var(--phone-ink) }
#new-task-form #save-task { grid-area:1 / 1; background:transparent; color:var(--phone-text) }
@media (max-width:360px) {
  #new-task-form { padding-inline:12px }
  #new-task-form .dialog-actions { gap:6px }
}
@media (max-height:480px) {
  #new-task-form { padding-block:12px; gap:10px }
  #new-task-prompt { height:96px }
}
`;
