import { companionThemeCss } from "./theme.js";

export const mobileHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark"><title>Quarterdeck Companion</title><link rel="stylesheet" href="/mobile.css"><script defer src="/mobile.js"></script></head>
<body><main><header><div><p class="brand"><span aria-hidden="true" class="mark">Q</span> Quarterdeck Companion</p><h1 id="project">Project tasks</h1></div>
<button id="refresh" type="button" aria-label="Refresh tasks"><span aria-hidden="true">↻</span> Refresh</button></header>
<p id="status" role="status" aria-live="polite"></p>
<div id="board" hidden><div role="tablist" aria-label="Board columns">
<button id="in_progress" type="button" role="tab" aria-controls="panel"><span class="dot" aria-hidden="true"></span>In Progress <span class="count" id="in_progress-count"></span></button>
<button id="review" type="button" role="tab" aria-controls="panel"><span class="dot" aria-hidden="true"></span>Review <span class="count" id="review-count"></span></button></div>
<section id="panel" role="tabpanel" tabindex="0"><ul id="tasks" aria-label="Tasks"></ul><p id="empty"></p></section></div>
<noscript>Enable JavaScript to pair and view your tasks.</noscript></main></body></html>`;

export const mobileCss = `${companionThemeCss}
:root { color-scheme:only dark; font:100%/1.5 var(--font-sans); color:var(--color-text-primary); background:var(--color-surface-0) }
* { box-sizing:border-box } body,h1,h2,p,ul { margin:0 } main { margin:auto; max-width:42rem; padding:1rem; overflow-wrap:anywhere }
header { display:flex; justify-content:space-between; align-items:center; gap:.75rem; padding-block:.25rem 1.15rem }
h1 { font-size:1.5rem; line-height:1.22 } .brand { display:flex; align-items:center; gap:.4rem; margin-bottom:.5rem; color:var(--color-text-secondary); font-size:.83rem; font-weight:600 }
.mark { width:1.4rem; height:1.4rem; display:grid; place-items:center; border-radius:var(--radius-sm); background:var(--color-surface-3); color:var(--color-text-primary) }
button { font:inherit; font-size:.9rem; font-weight:600; color:inherit; cursor:pointer; min-height:44px; min-width:44px; padding:.4rem .75rem; background:var(--color-surface-2); border:1px solid var(--color-border-bright); border-radius:var(--radius-md) }
#refresh { white-space:nowrap } #refresh span { font-size:1.12em }
button[aria-disabled=true] { opacity:.7; cursor:wait } :focus-visible { outline:2px solid var(--color-status-blue); outline-offset:2px }
[role=tablist] { display:flex; gap:.25rem; border-bottom:1px solid var(--color-border-bright) } [role=tab] { --column:var(--color-accent); display:flex; align-items:center; justify-content:center; flex:1; gap:.45rem; padding:.45rem .25rem; background:transparent; color:var(--color-text-secondary); border:0; border-radius:0; border-bottom:3px solid transparent }
#review { --column:var(--color-status-green) } [role=tab][aria-selected=true] { background:var(--color-surface-1); color:var(--color-text-primary); border-bottom-color:var(--column) }
.dot { display:inline-block; flex:none; width:.9rem; height:.9rem; border:2px solid var(--column); border-radius:50%; background:linear-gradient(to right,var(--column) 50%,transparent 50%) } #review .dot { background:conic-gradient(transparent 25%,var(--column) 25%) } .count { font-size:.8rem; padding:0 .4rem; border-radius:var(--radius-sm); background:var(--color-surface-3); font-variant-numeric:tabular-nums }
ul { list-style:none; padding:0; display:grid; gap:.7rem } #panel { padding-top:1rem } li { display:grid; grid-template-columns:minmax(0,1fr); gap:.65rem; padding:1rem; background:var(--color-surface-2); border:1px solid var(--color-border-bright); border-radius:var(--radius-lg) }
h2 { font-size:1.05rem; line-height:1.35 } .badge { --tone:var(--color-text-secondary); color:var(--tone); background:color-mix(in srgb,var(--tone) 15%,transparent); border-radius:var(--radius-sm); padding:.1rem .45rem; font-size:.83rem; font-weight:600 }
.badge.neutral { background:var(--color-surface-3) } .badge.running { --tone:var(--color-accent) } .badge.review { --tone:var(--color-status-green) } .badge.attention { --tone:var(--color-status-orange) } .badge.error { --tone:var(--color-status-red) }
.preview { width:100%; color:var(--color-text-primary); background:var(--color-surface-1); border-radius:var(--radius-sm); padding:.65rem .75rem; font-size:.92rem; white-space:pre-wrap }
.card-footer { display:flex; flex-wrap:wrap; gap:.45rem; align-items:center; border-top:1px solid var(--color-border-bright); padding-top:.65rem } .card-footer .badge { margin-left:auto } .card-footer button { background:var(--color-surface-1) } .start { color:var(--color-status-green) } #status,#empty { color:var(--color-text-secondary); font-size:.88rem; padding-block:.75rem } #status { padding-top:0 } #empty:empty { display:none }`;
