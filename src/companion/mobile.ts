export const mobileHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Quarterdeck Companion</title><link rel="stylesheet" href="/mobile.css"><script defer src="/mobile.js"></script></head>
<body><main><header><p class="brand">Quarterdeck Companion</p><h1 id="project">Project tasks</h1></header>
<button id="refresh" type="button">Refresh tasks</button><p id="status" role="status" aria-live="polite"></p>
<ul id="tasks" aria-label="Tasks"></ul><noscript>Enable JavaScript to pair and view your tasks.</noscript></main></body></html>`;

export const mobileCss = `:root { color-scheme: light dark; font: 100%/1.5 system-ui,sans-serif; }
* { box-sizing:border-box } body { margin:0; } main { margin:auto; max-width:42rem; padding:1.25rem; overflow-wrap:anywhere; }
h1,h2,p { margin:.35rem 0 .75rem } h1 { font-size:1.75rem } h2 { font-size:1.2rem } .brand { font-weight:600 }
ul { list-style:none; padding:0 } li { border:1px solid GrayText; border-radius:.75rem; margin-block:1rem; padding:1rem }
button { min-height:44px; min-width:44px; font:inherit; padding:.45rem 1rem; margin:.25rem .5rem .25rem 0; cursor:pointer }
li { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:start; gap:.35rem .65rem; border-inline-start:4px solid #728ba5 }
li h2 { margin:0 } li .badge { margin:0; border:1px solid currentColor; padding:.1em .6em; border-radius:1em; font-size:.875rem }
li .preview, li button { grid-column:1/-1 } li button { justify-self:start } #status { min-height:1.5em }
button[aria-disabled=true] { opacity:.6; cursor:wait } button:focus-visible { outline:3px solid Highlight; outline-offset:3px } .preview { white-space:pre-wrap }`;

export const mobileJs = `(() => {
  'use strict';
  function consumeFragment() {
    const fragment = location.hash.slice(1);
    if (fragment) history.replaceState(null, '', location.pathname + location.search);
    return new URLSearchParams(fragment).get('pair');
  }
  const initialToken = consumeFragment();
  const pendingPairs = [];
  const project = document.getElementById('project');
  const list = document.getElementById('tasks');
  const status = document.getElementById('status');
  const refresh = document.getElementById('refresh');
  let busy = false;

  let snapshot = null;
  let paused = false;
  let timer;
  let pollingRead;
  function schedule() {
    clearTimeout(timer);
    if (!paused && !busy && !document.hidden) timer = setTimeout(automatic, 10000);
  }
  function automatic() {
    if (!document.hidden && !paused) return reload(true);
  }
  function announce(message) {
    if (status.textContent !== message) status.textContent = message;
  }
  function clear() {
    snapshot = null;
    list.replaceChildren();
    project.textContent = 'Project tasks';
  }
  function element(tag, label) {
    const node = document.createElement(tag);
    node.textContent = label;
    return node;
  }
  function request(path, payload, signal = AbortSignal.timeout(15000)) {
    return fetch(path, { method: payload ? 'POST' : 'GET', credentials:'same-origin',
      redirect:'manual', cache:'no-store', signal,
      ...(payload ? { headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload) } : {}) });
  }
  function revoked(response) {
    if (response.type === 'opaqueredirect' || ((response.ok || response.status === 401 || response.status === 403) && response.headers?.get('content-type')?.includes('text/html'))) {
      paused = true;
      clear();
      announce('Your Access login may have expired. Reload this page to sign in again.');
      return true;
    }
    if (response.status !== 401 && response.status !== 403) return false;
    paused = true;
    clear();
    status.textContent = 'Not paired, or access has ended. Scan a new pairing code from Quarterdeck.';
    return true;
  }
  async function load(signal) {
    const response = await request('/tasks', undefined, signal);
    if (revoked(response)) return;
    if (!response.ok) throw new Error();
    const board = await response.json();
    paused = false;
    const next = JSON.stringify(board);
    const message = board.tasks.length ? 'Tasks updated.' : 'No tasks in this project yet.';
    if (snapshot === next) { announce(message); return; }
    const focusKey = document.activeElement?.dataset?.action;
    let restore;
    const rows = document.createDocumentFragment();
    for (const task of board.tasks) {
      const row = document.createElement('li');
      const badge = element('p', task.state);
      badge.className = 'badge';
      row.append(element('h2', task.title), badge);
      if (task.preview) {
        const preview = element('p', task.preview);
        preview.className = 'preview';
        row.append(preview);
      }
      for (const kind of ['start', 'stop']) {
        if (!(kind === 'start' ? task.canStart : task.canStop)) continue;
        const label = kind === 'start' ? 'Start' : 'Stop';
        const button = element('button', label);
        button.setAttribute('aria-label', label + ' ' + task.title);
        button.dataset.action = kind + ':' + task.id;
        if (button.dataset.action === focusKey) restore = button;
        button.onclick = () => act(task, kind);
        row.append(button);
      }
      rows.append(row);
    }
    project.textContent = board.projectName;
    list.replaceChildren(rows);
    snapshot = next;
    if (focusKey) (restore || refresh).focus({ preventScroll:true });
    announce(message);
  }
  function markBusy(value) {
    for (const button of [refresh, ...list.querySelectorAll('button')]) button.setAttribute('aria-disabled', String(value));
  }
  async function run(work, failure) {
    if (busy) return;
    busy = true;
    markBusy(true);
    clearTimeout(timer);
    try { await work(); }
    catch { if (!pollingRead?.signal.aborted) announce(failure); }
    finally {
      pollingRead = undefined;
      busy = false;
      markBusy(false);
      if (pendingPairs.length) pair(pendingPairs.shift()); else schedule();
    }
  }
  function reload(automaticRead = false) {
    return run(() => {
      if (!automaticRead) return load();
      pollingRead = new AbortController();
      return load(AbortSignal.any([pollingRead.signal, AbortSignal.timeout(15000)]));
    }, 'Cannot reach Quarterdeck. Tasks may be out of date. Check your connection and refresh.');
  }
  function act(task, kind) {
    if (busy) { announce('A request is in progress. Wait for it to finish, then try again.'); return; }
    if (kind === 'stop' && !window.confirm('Stop ' + task.title + '?')) return;
    return run(async () => {
      clear();
      status.textContent = 'Sending request…';
      const response = await request('/action', { taskId:task.id, kind, operationId:crypto.randomUUID(), sessionInstanceId:task.sessionInstanceId });
      if (revoked(response)) return;
      if (!response.ok) throw new Error();
      await load();
    }, 'Could not verify the result. Refresh tasks before deciding whether to try again.');
  }
  refresh.onclick = () => busy ? announce('A request is already in progress.') : reload();
  window.addEventListener('focus', automatic);
  document.addEventListener('visibilitychange', () => { if (document.hidden) { clearTimeout(timer); pollingRead?.abort(); } else automatic(); });
  window.addEventListener('pageshow', event => { if (event.persisted) automatic(); });
  function pair(token) {
    if (busy) { pendingPairs.push(token); pollingRead?.abort(); return; }
    return run(async () => {
      clear();
      status.textContent = 'Pairing with Quarterdeck…';
      const response = await request('/pair', { token });
      if (revoked(response)) return;
      if (!response.ok) throw new Error();
      await load();
    }, 'Could not verify pairing. Refresh tasks to check, or scan a new pairing code.');
  }
  window.addEventListener('hashchange', () => {
    const token = consumeFragment();
    if (token !== null) pair(token);
  });
  if (initialToken !== null) pair(initialToken); else automatic();
})();`;
