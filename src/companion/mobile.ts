import type { RuntimeTaskIndicatorKind } from "../core/api/task-indicators.js";

export { mobileCss, mobileHtml } from "./mobile-shell.js";

// Presentation only: the runtime owns classification and action eligibility.
const badges = {
	idle: ["Idle", "neutral", "○"],
	running: ["Running", "running", "▶"],
	unconfirmed: ["Review", "review", "◉"],
	approval_required: ["Waiting for approval", "attention", "!"],
	response_pending: ["Response sent", "review", "↗"],
	interaction_unknown: ["Response outcome unknown", "error", "?"],
	review_ready: ["Review", "review", "◉"],
	needs_input: ["Waiting for input", "review", "…"],
	completed: ["Completed", "review", "✓"],
	error: ["Error", "error", "!"],
	stalled: ["Stalled", "review", "Ⅱ"],
	interrupted: ["Interrupted", "neutral", "■"],
	unstarted: ["Unstarted", "neutral", "○"],
} satisfies Record<RuntimeTaskIndicatorKind | "unstarted", [string, string, string]>;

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
  const status = document.getElementById('status');
  const refresh = document.getElementById('refresh');
  let busy = false;

  const columns = ['in_progress', 'review'];
  const byId = id => document.getElementById(id);
  const badges = ${JSON.stringify(badges)};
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
    if (document.activeElement?.dataset?.action) refresh.focus({ preventScroll:true });
    byId('board').hidden = true;
    for (const id of columns) {
      byId(id + '-count').textContent = '';
      byId(id + '-empty').textContent = '';
      byId(id + '-tasks').replaceChildren();
    }
    byId('review-unstarted').hidden = true;
    byId('review-unstarted-count').textContent = '';
    byId('review-unstarted-tasks').replaceChildren();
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
    project.textContent = board.projectName;
    render(board);
    snapshot = next;
    announce(message);
  }
  function render(board) {
    const focusKey = document.activeElement?.dataset?.action;
    let restore;
    function renderList(id, tasks, titleTag) {
      const rows = document.createDocumentFragment();
      for (const task of tasks) {
        const row = taskRow(task, titleTag);
        if (focusKey) restore ??= Array.from(row.querySelectorAll('button')).find(button => button.dataset.action === focusKey);
        rows.append(row);
      }
      byId(id + '-tasks').replaceChildren(rows);
    }
    for (const id of columns) {
      const tasks = board.tasks.filter(task => task.columnId === id);
      byId(id + '-count').textContent = String(tasks.length);
      byId(id + '-empty').textContent = tasks.length ? '' : id === 'review' ? 'No tasks in Review.' : 'No tasks in progress.';
      if (id === 'review') {
        const unstarted = tasks.filter(task => task.state === 'unstarted');
        renderList(id, tasks.filter(task => task.state !== 'unstarted'), 'h3');
        renderList('review-unstarted', unstarted, 'h4');
        byId('review-unstarted').hidden = !unstarted.length;
        byId('review-unstarted-count').textContent = String(unstarted.length);
      } else renderList(id, tasks, 'h3');
    }
    byId('board').hidden = false;
    if (focusKey) (restore || refresh).focus({ preventScroll:true });
  }
  function taskRow(task, titleTag) {
    const row = document.createElement('li');
    row.append(element(titleTag, task.title));
    const footer = document.createElement('div');
    footer.className = 'card-footer';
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
      button.type = 'button';
      button.className = kind;
      button.setAttribute('aria-disabled', String(busy));
      button.dataset.action = kind + ':' + task.id;
      button.onclick = () => act(task, kind);
      footer.append(button);
    }
    const presentation = badges[task.indicator ?? (task.state === 'unstarted' ? 'unstarted' : '')];
    if (presentation) {
      const [label, tone, symbol] = presentation;
      const badge = document.createElement('p');
      const icon = element('span', symbol + ' ');
      icon.setAttribute('aria-hidden', 'true');
      badge.append(icon, element('span', label));
      badge.className = 'badge ' + tone;
      footer.append(badge);
    }
    if (footer.children.length) row.append(footer);
    return row;
  }
  function markBusy(value) {
    const actions = [...columns, 'review-unstarted'].flatMap(id => Array.from(byId(id + '-tasks').querySelectorAll('button')));
    for (const button of [refresh, ...actions]) button.setAttribute('aria-disabled', String(value));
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
      if (!paused) announce(kind === 'start' ? 'Start request accepted. Tasks updated.' : 'Stop request accepted. Tasks updated.');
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
