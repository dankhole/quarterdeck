import { companionThemeCss } from "./theme.js";

function section(id: string, title: string): string {
	const subgroup =
		id === "review"
			? `<div id="review-unstarted" hidden><div class="subheading"><h3 id="review-unstarted-title">Unstarted</h3><span class="count" id="review-unstarted-count"></span></div><ul id="review-unstarted-tasks" aria-labelledby="review-unstarted-title"></ul></div>`
			: "";
	return `<section id="${id}" aria-labelledby="${id}-title"><div class="section-heading"><span class="dot" aria-hidden="true"></span><h2 id="${id}-title">${title}</h2><span class="count" id="${id}-count"></span></div>
<ul id="${id}-tasks" aria-labelledby="${id}-title"></ul>${subgroup}<p class="empty" id="${id}-empty"></p></section>`;
}

export const mobileHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark"><title>Quarterdeck Companion</title><link rel="stylesheet" href="/mobile.css"><script defer src="/mobile.js"></script></head>
<body><main><header><div><p class="brand"><span aria-hidden="true" class="mark">Q</span> Quarterdeck Companion</p><h1 id="project">Project tasks</h1></div>
<button id="refresh" type="button" aria-label="Refresh tasks"><span aria-hidden="true">↻</span> Refresh</button></header>
<p id="status" role="status" aria-live="polite"></p>
<div id="board" hidden>${section("in_progress", "In Progress")}${section("review", "Review")}</div>
<noscript>Enable JavaScript to pair and view your tasks.</noscript></main></body></html>`;

export const mobileCss = `${companionThemeCss}
:root { color-scheme:only dark; font:100%/1.45 var(--font-sans); color:var(--color-text-primary); background:var(--color-surface-0) }
* { box-sizing:border-box } body,h1,h2,h3,h4,p,ul { margin:0 } main { margin:auto; max-width:42rem; padding:.875rem; overflow-wrap:anywhere }
header { display:flex; justify-content:space-between; align-items:center; gap:.75rem; padding-block:.25rem .6rem }
h1 { font-size:1.4rem; line-height:1.22 } .brand { display:flex; align-items:center; gap:.4rem; margin-bottom:.35rem; color:var(--color-text-secondary); font-size:.83rem; font-weight:600 }
.mark { width:1.4rem; height:1.4rem; display:grid; place-items:center; border-radius:var(--radius-sm); background:var(--color-surface-3); color:var(--color-text-primary) }
button { font:inherit; font-size:.88rem; font-weight:600; color:inherit; cursor:pointer; min-height:44px; min-width:44px; padding:.35rem .7rem; background:var(--color-surface-2); border:1px solid var(--color-border-bright); border-radius:var(--radius-md) }
#refresh { white-space:nowrap } #refresh span { font-size:1.12em }
button[aria-disabled=true] { opacity:.7; cursor:wait } :focus-visible { outline:2px solid var(--color-status-blue); outline-offset:2px }
#board:not([hidden]) { display:grid; gap:.75rem } section { --column:var(--color-accent); min-width:0; padding:0 .5rem .5rem; background:var(--color-surface-1); border-radius:var(--radius-lg) } #review { --column:var(--color-status-green) }
.section-heading { display:flex; align-items:center; gap:.5rem; min-height:2.5rem; padding:0 .25rem } h2 { font-size:.9rem } .count { font-size:.78rem; color:var(--color-text-secondary); font-variant-numeric:tabular-nums }
.dot { flex:none; width:.85rem; height:.85rem; border:2px solid var(--column); border-radius:50%; background:linear-gradient(to right,var(--column) 50%,transparent 50%) } #review .dot { background:conic-gradient(transparent 25%,var(--column) 25%) }
ul { list-style:none; padding:0; display:grid; gap:.5rem } li { display:grid; gap:.35rem; padding:.6rem .7rem; background:var(--color-surface-2); border:1px solid var(--color-border-bright); border-radius:var(--radius-md) }
.subheading { display:flex; align-items:center; gap:.5rem; color:var(--color-text-secondary); padding:.6rem .25rem .4rem } .subheading h3 { font-size:.8rem } .subheading::after { content:''; flex:1; border-top:1px solid var(--color-border-bright) }
li h3,li h4 { font-size:.95rem; line-height:1.35 } .badge { --tone:var(--color-text-secondary); color:var(--tone); background:color-mix(in srgb,var(--tone) 15%,transparent); border-radius:var(--radius-sm); padding:.1rem .4rem; font-size:.78rem; font-weight:600 }
.badge.neutral { background:var(--color-surface-3) } .badge.running { --tone:var(--color-accent) } .badge.review { --tone:var(--color-status-green) } .badge.attention { --tone:var(--color-status-orange) } .badge.error { --tone:var(--color-status-red) }
.preview { color:var(--color-text-secondary); font-size:.875rem; white-space:pre-wrap }
.card-footer { display:flex; flex-wrap:wrap; gap:.45rem; align-items:center } .card-footer button { background:var(--color-surface-1) } .start { color:var(--color-status-green) } .card-footer .badge { margin-left:auto }
#status,.empty { color:var(--color-text-secondary); font-size:.83rem } #status { padding-bottom:.7rem } .empty { text-align:center; padding:.5rem } .empty:empty { display:none }`;
