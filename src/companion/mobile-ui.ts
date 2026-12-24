import type { RuntimeTaskIndicatorKind } from "../core/api/task-indicators.js";
import { buildMobileThreadViewJs } from "./mobile-thread-view.js";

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
} satisfies Record<RuntimeTaskIndicatorKind, [string, string, string]>;

/**
 * The phone view intentionally owns no durable task state. The protocol transport supplies
 * snapshots and exact-session commands; this string is bundled into the static phone asset.
 */
export function buildMobileUiJs(): string {
	return `
  const PHONE_BADGES = ${JSON.stringify(badges)};
  ${buildMobileThreadViewJs()}
  const ui = (() => {
    const byId = id => document.getElementById(id);
    const columns = ['in_progress', 'review'];
    const project = byId('inbox-title');
    const projectSelect = byId('project-select');
    const board = byId('inbox');
    const conversationList = byId('conversation-list');
    const inboxHeader = byId('inbox-header');
    const inboxEmpty = byId('inbox-empty');
    const refresh = byId('relay-refresh');
    const threadRefresh = byId('thread-refresh');
    const threadActions = byId('thread-actions');
    const startTask = byId('start-task');
    const reviewDraft = byId('review-draft');
    const threadNote = byId('thread-note');
    const threadScroller = byId('thread-scroller');
    const conversationMessages = byId('conversation-messages');
    const jumpLatest = byId('jump-latest');
    const composerHelp = byId('composer-help');
    const newTask = byId('new-task');
    const connectionStatus = byId('relay-connection-status');
    const operationStatus = byId('relay-operation-status');
    const detail = byId('task-detail');
    const detailTitle = byId('task-detail-title');
    const detailState = byId('task-detail-state');
    const inputForm = byId('task-input');
    const inputText = byId('task-input-text');
    const sendInput = byId('send-input');
    const stopTask = byId('stop-task');
    const closeTask = byId('close-task');
    const newTaskDialog = byId('new-task-dialog');
    const newTaskForm = byId('new-task-form');
    const cancelNewTask = byId('cancel-new-task');
    const connection = window.__quarterdeckPhoneConnection;
    let currentSnapshot = null;
    let availableProjects = [];
    let currentProject = null;
    let selectedTask = null;
    let epoch = 0;
    let refreshTimer;
    let conversationTimer;
    let reconnectTimer;
    let reconnectAttempt = 0;
    const maxReconnectAttempts = 4;
    const drafts = new Map();
    let replacedDraft = false;
    let previousDraft = '';
    let conversationGeneration = null;
    let conversationPoll = 0;
    let conversationInFlight = false;
    let manualConversationRefresh = false;
    let selectedFilter = 'all';
    let returnRow = null;
    let inboxScroll = 0;
    let mutationInFlight = false;
    let pageVisible = !document.hidden;
    let requestQueue = Promise.resolve();
    const aborters = new Set();
    const opStorageKey = 'quarterdeck-phone-pending-operations-v1';
    let pendingOperations = readPendingOperations();
    // Only this page's memory holds draft text; sessionStorage holds operation IDs alone.
    const pendingInputDrafts = new Map();

    function id() { return crypto.randomUUID(); }
    function text(value) { const node = document.createTextNode(String(value ?? '')); return node; }
    function node(tag, label) { const result = document.createElement(tag); if (label !== undefined) result.textContent = String(label); return result; }
    function active() { return connection && connection.state !== 'ended' && connection.state !== 'manual'; }
    function commandsAvailable() { return active() && connection.state === 'connected'; }
    function pairingEnded(error) { return error && error.code === 'PHONE_PAIRING_ENDED'; }
    function warnPending(message) {
      if (operationStatus.className === 'operation-unknown') return;
      if (pendingOperations.length) announceOperation('Action status unknown. Check status before retrying.', true);
      else announceOperation(message);
    }
    function endPairing() {
      connection.state = 'ended';
      disconnected('Not paired, or access has ended. Scan a fresh pairing code from Quarterdeck.', 'ended');
    }
    function announceConnection(message, state) { connectionStatus.textContent = message; connectionStatus.dataset.state = state; }
    function announceOperation(message, unknown) {
      operationStatus.textContent = message; operationStatus.className = unknown ? 'operation-unknown' : '';
      if (unknown) { const check = node('button', 'Check status'); check.id = 'check-status'; check.type = 'button'; check.onclick = () => { if (active() && currentSnapshot) void reconcileOperations(); }; operationStatus.append(check); }
      else if (message) setTimeout(() => { if (operationStatus.textContent === message && !pendingOperations.length) operationStatus.textContent = ''; }, 4000);
    }
    function sameScope(captured) { return captured === epoch && active(); }
    function clearTimer(name) {
      if (name === 'refresh') { clearTimeout(refreshTimer); refreshTimer = undefined; }
      else if (name === 'conversation') { clearTimeout(conversationTimer); conversationTimer = undefined; }
      else { clearTimeout(reconnectTimer); reconnectTimer = undefined; }
    }
    function abortOutstanding() { for (const controller of aborters) controller.abort(); aborters.clear(); }
    function scheduleReadRecovery() {
      clearTimer('reconnect');
      if (!pageVisible || !active()) return;
      if (reconnectAttempt >= maxReconnectAttempts) {
        connection.state = 'manual';
        disconnected('Could not reconnect after repeated attempts. Check the desktop and network, then tap Refresh to retry or scan a fresh QR. Check pending actions on the desktop.', 'manual');
        return;
      }
      const delay = Math.min(30000, 1000 * 2 ** reconnectAttempt);
      reconnectAttempt++;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        if (pageVisible && active()) void bootstrap();
      }, delay);
    }
    function recoverSafeReads(message = 'Connection interrupted. Reconnecting to Quarterdeck…') {
      if (!pageVisible || !active()) return;
      connection.state = 'reconnecting';
      announceConnection(message, 'reconnecting');
      syncSelectedTask(currentSnapshot);
      scheduleReadRecovery();
    }
    function readPendingOperations() {
      try {
        const value = JSON.parse(sessionStorage.getItem(opStorageKey) || '[]');
        return Array.isArray(value) ? value.filter(value => value && typeof value.id === 'string' && typeof value.projectId === 'string' && typeof value.label === 'string').slice(-12) : [];
      } catch { return []; }
    }
    function savePendingOperations() {
      try { sessionStorage.setItem(opStorageKey, JSON.stringify(pendingOperations)); } catch { /* Storage is only a convenience; no command body is retained. */ }
    }
    function rememberOperation(operation) { pendingOperations = [...pendingOperations.filter(item => item.id !== operation.id), operation].slice(-12); savePendingOperations(); }
    function forgetOperation(operationId) { pendingOperations = pendingOperations.filter(item => item.id !== operationId); savePendingOperations(); pendingInputDrafts.delete(operationId); }
    function responseJson(response) { return response && typeof response.json === 'function' ? response.json().catch(() => null) : Promise.resolve(null); }
    function record(value) { return !!value && typeof value === 'object'; }
    function unexpectedResponse() { const error = new Error('Quarterdeck returned an unexpected response.'); error.protocol = true; return error; }
    function matchesProjectResponse(body, kind, projectId, projectToken) {
      return record(body) && body.kind === kind && body.projectId === projectId && body.projectToken === projectToken;
    }
    function matchesOperationResponse(body, kind, projectId, projectToken, operationId) {
      return matchesProjectResponse(body, kind, projectId, projectToken) && record(body.operation) && body.operation.operationId === operationId;
    }
    async function request(path, payload, captured = epoch) {
      if (!sameScope(captured)) throw stale();
      let sent = false;
      const run = async () => {
        const controller = new AbortController();
        aborters.add(controller);
        try {
          if (!sameScope(captured)) throw stale();
          // The relay transport admits one exchange at a time. Queue every UI request,
          // then recheck its scope immediately before it can reach the transport.
          sent = true;
          const response = await connection.request(path, payload, controller.signal);
          if (!sameScope(captured)) throw stale();
          if (!response || !response.ok) {
            const error = new Error('Quarterdeck rejected the request.');
            error.status = response && response.status;
            error.body = await responseJson(response);
            throw error;
          }
          return { response, body: await responseJson(response) };
        } catch (error) {
          // The bundled transport and the UI may be evaluated in separate realms.
          const actual = error && typeof error === 'object' ? error : new Error('Quarterdeck request failed.');
          actual.notSent = !sent;
          throw actual;
        } finally { aborters.delete(controller); }
      };
      const queued = requestQueue.then(run, run);
      requestQueue = queued.catch(() => {});
      return await queued;
    }
    function stale() { const error = new Error('stale'); error.stale = true; return error; }
    function projectList(snapshot) {
      const candidates = snapshot && (snapshot.projects || snapshot.availableProjects || snapshot.projectList);
      return Array.isArray(candidates) ? candidates.map(value => ({ id: value && (value.id || value.projectId), token: value && value.projectToken, name: value && (value.name || value.displayName || value.projectName) })).filter(value => typeof value.id === 'string' && typeof value.token === 'string') : [];
    }
    function snapshotProjectId(snapshot) { return snapshot && (snapshot.projectId || snapshot.project && snapshot.project.id || snapshot.selectedProjectId); }
    function snapshotProjectToken(snapshot) { return snapshot && (snapshot.projectToken || snapshot.project && snapshot.project.projectToken) || currentProject && currentProject.token; }
    function snapshotProjectName(snapshot) { return snapshot && (snapshot.projectName || snapshot.project && (snapshot.project.name || snapshot.project.displayName)) || currentProject && currentProject.name; }
    function taskId(task) { return task && (task.taskId || task.id); }
    function taskCreatedAt(task) { return task && task.taskCreatedAt; }
    function taskSession(task) { return task && (task.sessionInstanceId || task.sessionId || null); }
    function taskLaunch(task) { return task && (task.launchId || null); }
    function taskColumn(task) { return task && (task.columnId || task.column || 'review'); }
    function canStart(task) { return !!(task && (task.canStart || task.actions && task.actions.start)); }
    function canStop(task) { return !!(task && (task.canStop || task.actions && task.actions.stop)); }
    function snapshotTasks(snapshot) { return Array.isArray(snapshot && snapshot.tasks) ? snapshot.tasks : []; }
    function renderProjectPicker(snapshot) {
      const projects = availableProjects.length ? [...availableProjects] : projectList(snapshot);
      const selectedId = snapshotProjectId(snapshot) || currentProject && currentProject.id;
      projectSelect.replaceChildren();
      if (!projects.length && selectedId && snapshotProjectToken(snapshot)) projects.push({ id: selectedId, token: snapshotProjectToken(snapshot), name: snapshotProjectName(snapshot) || 'Current project' });
      for (const entry of projects) {
        const option = node('option', entry.name || entry.id);
        option.value = entry.id;
        option.selected = entry.id === selectedId;
        projectSelect.append(option);
      }
      projectSelect.disabled = !projects.length;
    }
    function clearBoard() {
      currentSnapshot = null;
      board.hidden = true;
      project.textContent = 'Conversations';
      projectSelect.disabled = true;
      projectSelect.replaceChildren(node('option', 'Connecting…'));
      newTask.disabled = true;
      conversationList.replaceChildren(); inboxEmpty.textContent = '';
    }
    function filtered(task) {
      if (selectedFilter === 'running') return task.indicator === 'running';
      if (selectedFilter === 'attention') return ['approval_required', 'needs_input', 'interaction_unknown', 'error'].includes(task.indicator);
      return true;
    }
    function renderRows() {
      const tasks = snapshotTasks(currentSnapshot).filter(filtered);
      const fragment = document.createDocumentFragment();
      for (const task of tasks) fragment.append(taskRow(task));
      conversationList.replaceChildren(fragment);
      inboxEmpty.textContent = tasks.length ? '' : selectedFilter === 'all' ? 'No conversations yet. Create a saved task to begin.' : 'No conversations match this filter.';
    }
    function render(snapshot) {
      currentSnapshot = snapshot;
      project.textContent = 'Conversations';
      renderProjectPicker(snapshot);
      newTask.disabled = !snapshotProjectId(snapshot) || !snapshotProjectToken(snapshot);
      renderRows();
      board.hidden = !!selectedTask;
      if (selectedTask) syncSelectedTask(snapshot);
    }
    function taskRow(task) {
      const row = node('li');
      const title = node('button');
      title.type = 'button'; title.className = 'conversation-row';
      title.dataset.taskKey = JSON.stringify([snapshotProjectId(currentSnapshot), taskId(task), taskCreatedAt(task)]);
      title.onclick = () => selectTask(task, true);
      const presentation = task.indicator && PHONE_BADGES[task.indicator];
      if (presentation) { const [label, tone] = presentation; const badge = node('span', label); badge.className = 'badge ' + tone; title.append(badge); }
      const heading = node('span', task.title || 'Untitled task'); heading.className = 'conversation-title'; title.append(heading);
      const preview = node('span', task.preview || 'No response yet'); preview.className = 'conversation-preview'; title.append(preview);
      title.setAttribute('aria-label', (task.title || 'Untitled task') + (presentation ? ', ' + presentation[0] : ''));
      row.append(title); return row;
    }
    function setBusy(value) {
      refresh.disabled = value; threadRefresh.disabled = value;
      newTask.disabled = value || !snapshotProjectId(currentSnapshot) || !snapshotProjectToken(currentSnapshot);
      projectSelect.disabled = value || !availableProjects.length;
      if (!value) syncSelectedTask(currentSnapshot);
    }
    async function loadSnapshot(projectId, quiet = false) {
      const captured = epoch;
      setBusy(true);
      try {
        // Relay requests use the /mobile envelope. /tasks keeps existing Serve installations useful while they upgrade.
        let result;
        const target = projectId ? availableProjects.find(entry => entry.id === projectId) : currentProject;
        if (!target && connection.mode === 'relay') throw new Error('Choose a project first.');
        try {
          result = await request('/mobile', target ? { kind: 'snapshot', projectId: target.id, projectToken: target.token } : undefined, captured);
        } catch (error) {
          if (connection.mode === 'serve' && error && error.status === 404 && !projectId) result = await request('/tasks', undefined, captured);
          else throw error;
        }
        if (!target || !matchesProjectResponse(result.body, 'snapshot', target.id, target.token)) throw unexpectedResponse();
        if (target) currentProject = target;
        if (!sameScope(captured)) return false;
        render(result.body);
        reconnectAttempt = 0;
        connection.state = 'connected';
        announceConnection('Online', 'connected');
        if (!quiet) warnPending('');
        scheduleSnapshot();
        return true;
      } catch (error) {
        if (error && error.stale) return false;
        if (pairingEnded(error)) endPairing();
        else {
          if (!quiet) warnPending('Could not refresh tasks. Reconnecting to the desktop…');
          recoverSafeReads();
        }
        return false;
      } finally { if (sameScope(captured)) setBusy(false); }
    }
    function scheduleSnapshot() { clearTimer('refresh'); if (pageVisible && active()) refreshTimer = setTimeout(() => loadSnapshot(undefined, true), 10000); }
    function draftKey(task) { return JSON.stringify([snapshotProjectId(currentSnapshot), task.id || taskId(task), task.taskCreatedAt, task.sessionInstanceId, task.launchId]); }
    function saveDraft() { if (selectedTask) drafts.set(draftKey(selectedTask), inputText.value); }
    function unresolvedSend() { return pendingOperations.some(item => item.projectId === snapshotProjectId(currentSnapshot) && (item.label === 'Send message' || item.label === 'Send input')); }
    function selectTask(task, pushHistory = false) {
      saveDraft();
      const next = { id: taskId(task), taskCreatedAt: taskCreatedAt(task), sessionInstanceId: taskSession(task), launchId: taskLaunch(task), title: task.title || 'Untitled task' };
      if (pushHistory) { inboxScroll = board.scrollTop; returnRow = JSON.stringify([snapshotProjectId(currentSnapshot), next.id, next.taskCreatedAt]); history.pushState({ companionThread: true }, '', location.pathname + location.search); }
      selectedTask = next; replacedDraft = false;
      inputText.value = drafts.get(draftKey(next)) || '';
      conversationGeneration = null; manualConversationRefresh = false; conversationPoll++; clearTimer('conversation');
      conversationMessages.replaceChildren(); threadNote.textContent = 'Loading recent conversation…';
      board.hidden = true; inboxHeader.hidden = true; detail.hidden = false;
      syncSelectedTask(currentSnapshot); void pollConversation();
      detailTitle.focus?.({ preventScroll:true });
    }
    function syncSelectedTask(snapshot) {
      if (!selectedTask || !snapshot) return;
      const task = snapshotTasks(snapshot).find(candidate => taskId(candidate) === selectedTask.id && taskCreatedAt(candidate) === selectedTask.taskCreatedAt);
      if (!task) { closeSelectedTask(); announceOperation('This task is no longer available.'); return; }
      const sessionInstanceId = taskSession(task);
      detailTitle.textContent = task.title || 'Untitled task';
      const presentation = task.indicator && PHONE_BADGES[task.indicator];
      detailState.textContent = (snapshotProjectName(snapshot) || 'Project') + ' · ' + (presentation ? presentation[0] : 'Saved');
      if (sessionInstanceId !== selectedTask.sessionInstanceId || taskLaunch(task) !== selectedTask.launchId) {
        saveDraft(); previousDraft = inputText.value; replacedDraft = !!previousDraft;
        selectedTask = { id: taskId(task), taskCreatedAt: taskCreatedAt(task), sessionInstanceId, launchId: taskLaunch(task), title: task.title || 'Untitled task' };
        inputText.value = drafts.get(draftKey(selectedTask)) || '';
        conversationGeneration = null; manualConversationRefresh = false; conversationPoll++; clearTimer('conversation'); conversationMessages.replaceChildren();
        threadNote.textContent = replacedDraft ? 'Session changed. Review your draft.' : 'New session';
        void pollConversation();
      }
      const liveSession = !!sessionInstanceId && !!taskLaunch(task) && active() && connection.state === 'connected';
      const inputAvailable = liveSession && task.canInput === true && !mutationInFlight && !replacedDraft && !unresolvedSend();
      inputText.disabled = !inputAvailable; sendInput.disabled = !inputAvailable || !safeInput(inputText.value);
      reviewDraft.hidden = !replacedDraft;
      startTask.hidden = !canStart(task); startTask.disabled = !canStart(task) || !commandsAvailable() || mutationInFlight;
      stopTask.hidden = !canStop(task); stopTask.disabled = !(liveSession && canStop(task) && !mutationInFlight);
      threadActions.hidden = reviewDraft.hidden && startTask.hidden && stopTask.hidden;
      composerHelp.textContent = replacedDraft ? 'Session changed. Review your draft.' : unresolvedSend() ? 'Check send status.' : !commandsAvailable() ? '' : !liveSession ? canStart(task) ? '' : 'Resume on desktop.' : task.canInput !== true ? 'Input unavailable. Check desktop.' : inputText.value && !safeInput(inputText.value) ? 'Use one line of plain text.' : '';
    }
    function closeSelectedTask() {
      saveDraft(); selectedTask = null; manualConversationRefresh = false; conversationPoll++; clearTimer('conversation'); detail.hidden = true;
      inboxHeader.hidden = false; board.hidden = !currentSnapshot; inputText.value = '';
      board.scrollTop = inboxScroll;
      if (returnRow) { const row = Array.from(conversationList.querySelectorAll('button')).find(item => item.dataset.taskKey === returnRow); row?.focus?.({ preventScroll:true }); }
    }
    function conversationFallback(target, fallback = []) {
      conversationMessages.replaceChildren();
      const task = snapshotTasks(currentSnapshot).find(item => taskId(item) === target.id && taskCreatedAt(item) === target.taskCreatedAt);
      const items = fallback.length ? fallback : task && task.preview ? [{ label:'snapshot_preview', text:task.preview }] : [];
      for (const item of items) {
        if (!item || !['task_prompt', 'saved_reply', 'snapshot_preview'].includes(item.label) || typeof item.text !== 'string') continue;
        const row = node('li'); row.className = 'message-boundary';
        const label = node('p', item.label === 'task_prompt' ? 'Task prompt' : item.label === 'snapshot_preview' ? 'Saved preview' : 'Saved reply');
        const content = node('p', item.text); content.className = 'message-content'; row.append(label, content); conversationMessages.append(row);
      }
      threadNote.textContent = items.length ? 'History unavailable' : 'No conversation here';
    }
    async function pollConversation(manual = false) {
      if (manual) manualConversationRefresh = true;
      const target = selectedTask;
      const capturedEpoch = epoch;
      const capturedPoll = conversationPoll;
      if (!target || conversationInFlight || !sameScope(capturedEpoch) || !pageVisible || !currentSnapshot) return;
      const refresh = manualConversationRefresh;
      manualConversationRefresh = false;
      conversationInFlight = true;
      try {
        const projectId = snapshotProjectId(currentSnapshot), projectToken = snapshotProjectToken(currentSnapshot);
        const result = await request('/mobile', { kind:'conversation', projectId, projectToken, taskId:target.id, taskCreatedAt:target.taskCreatedAt, ...(refresh ? { refresh:true } : {}) }, capturedEpoch);
        if (!sameScope(capturedEpoch) || capturedPoll !== conversationPoll || selectedTask !== target) return;
        const body = result.body;
        if (!matchesProjectResponse(body, 'conversation', projectId, projectToken) || body.taskId !== target.id || body.taskCreatedAt !== target.taskCreatedAt || !Array.isArray(body.entries)) throw unexpectedResponse();
        const generation = conversationIdentity(body);
        if (conversationGeneration !== null && conversationGeneration !== generation) { conversationMessages.replaceChildren(); threadNote.textContent = 'New session'; }
        conversationGeneration = generation;
        if (body.availability === 'unavailable' || !body.entries.length) conversationFallback(target, body.fallback);
        else {
          renderConversation(conversationMessages, threadScroller, jumpLatest, body.entries.map(entry => entry.role === 'boundary' ? { ...entry, kind:entry.boundaryKind } : entry), generation);
          threadNote.textContent = body.partial ? 'Earlier messages unavailable' : '';
        }
      } catch (error) {
        if (pairingEnded(error)) endPairing();
        else if (!(error && error.stale) && selectedTask === target) {
          const unsupported = error && error.body && error.body.kind === 'error' && ['not_supported', 'unsupported_request'].includes(error.body.code);
          if (!conversationMessages.children.length) conversationFallback(target);
          threadNote.textContent = unsupported ? 'Update Quarterdeck to read conversations here.' : 'Could not refresh. Tap Refresh; update Quarterdeck if phone chat is unavailable.';
        }
      } finally {
        conversationInFlight = false;
        if (sameScope(capturedEpoch) && selectedTask && pageVisible) {
          const task = snapshotTasks(currentSnapshot).find(item => taskId(item) === selectedTask.id);
          conversationTimer = setTimeout(pollConversation, manualConversationRefresh || selectedTask !== target ? 0 : task && task.indicator === 'running' ? 15000 : 45000);
        }
      }
    }
    function operationLabel(kind) { return ({ create: 'Save task', start: 'Start', stop: 'Stop agent', input: 'Send message' })[kind] || 'Request'; }
    async function performAction(kind, task, extra) {
      if (!currentSnapshot || !snapshotProjectId(currentSnapshot) || !snapshotProjectToken(currentSnapshot) || !commandsAvailable() || mutationInFlight) return;
      if (kind === 'stop' && !window.confirm('Stop agent for ' + (task.title || 'this task') + '?')) return;
      const operationId = id();
      const entry = { id: operationId, projectId: snapshotProjectId(currentSnapshot), label: operationLabel(kind), at: Date.now() };
      rememberOperation(entry);
      if (kind === 'input') pendingInputDrafts.set(operationId, { projectId: entry.projectId, task, text: extra.text });
      const captured = epoch;
      mutationInFlight = true;
      setBusy(true); syncSelectedTask(currentSnapshot); announceOperation(entry.label + '…');
      try {
        const common = { kind, projectId: snapshotProjectId(currentSnapshot), projectToken: snapshotProjectToken(currentSnapshot), operationId };
        const exactTask = { taskId: taskId(task), taskCreatedAt: taskCreatedAt(task) };
        const payload = kind === 'create'
          ? { ...common, taskId: extra.taskId, taskCreatedAt: extra.taskCreatedAt, expectedRevision: currentSnapshot.revision, title: extra.title || null, prompt: extra.prompt }
          : kind === 'start'
            ? { ...common, ...exactTask, expectedRevision: currentSnapshot.revision }
            : kind === 'stop'
              ? { ...common, ...exactTask, sessionInstanceId: taskSession(task), launchId: taskLaunch(task) }
              : { ...common, ...exactTask, sessionInstanceId: taskSession(task), launchId: taskLaunch(task), text: extra.text, intent: 'submit' };
        const result = await request('/mobile', payload, captured);
        if (!sameScope(captured)) return;
        if (!matchesOperationResponse(result.body, 'mutation', common.projectId, common.projectToken, operationId)) throw unexpectedResponse();
        const operation = result.body.operation;
        const status = operation.status;
        if (status === 'unknown') { announceOperation(entry.label + ' status unknown. Check status before retrying.', true); return; }
        if (status === 'pending') { announceOperation(entry.label + ' is still pending (operation ' + operationId.slice(0, 8) + '). Its operation ID is retained for a status check.'); return; }
        if (status === 'failed' || status === 'superseded') { forgetOperation(operationId); announceOperation(entry.label + ' was not completed. Refresh before trying a new request.'); return; }
        if (status !== 'completed' && status !== 'completed_with_warning') throw unexpectedResponse();
        forgetOperation(operationId);
        announceOperation(entry.label + ' accepted.');
        // A confirmed receipt, not the later snapshot, permits clearing this exact draft.
        if (kind === 'input' && selectedTask && draftKey(selectedTask) === draftKey(task) && inputText.value === extra.text) { inputText.value = ''; saveDraft(); }
        await loadSnapshot(snapshotProjectId(currentSnapshot), true);
        return 'completed';
      } catch (error) {
        if (error && error.stale) {
          if (error.notSent) forgetOperation(operationId);
          return;
        }
        if (error && error.notSent) {
          forgetOperation(operationId);
          announceOperation(entry.label + ' was not sent. You can try again.', false);
          if (pairingEnded(error)) endPairing();
          return;
        }
        // Once the exchange begins, retain only its ID. A later safe status read may resolve
        // it, but no command body is retained or replayed.
        announceOperation(entry.label + ' status unknown. Check status before retrying.', true);
        if (pairingEnded(error)) endPairing();
      } finally {
        mutationInFlight = false;
        if (sameScope(captured)) { setBusy(false); syncSelectedTask(currentSnapshot); }
      }
    }
    function safeInput(value) {
      if (!value || !value.trim() || value.length > 4096 || /[\\p{Cc}\\p{Cf}]/u.test(value)) return null;
      return value;
    }
    async function sendSessionInput(event) {
      event.preventDefault();
      const target = selectedTask;
      const content = safeInput(inputText.value);
      if (!target || !target.sessionInstanceId || !content) { announceOperation('Enter one line of plain text to send. Newlines and control sequences are not supported.'); return; }
      if (unresolvedSend()) { announceOperation('Check the earlier send status.', true); return; }
      await performAction('input', target, { text: content });
      if (selectedTask === target) syncSelectedTask(currentSnapshot);
    }
    async function createTask(event) {
      event.preventDefault();
      const form = new FormData(newTaskForm);
      const title = String(form.get('title') || '').trim();
      const prompt = String(form.get('prompt') || '').trim();
      if (!title || !prompt || !currentSnapshot) return;
      const taskCreatedAt = Date.now();
      const operation = await performAction('create', { taskId: null, taskCreatedAt, title, sessionInstanceId: null }, { taskId: id(), taskCreatedAt, title, prompt });
      if (operation === 'completed') { newTaskDialog.close(); newTaskForm.reset(); }
    }
    async function reconcileOperations() {
      const projectId = snapshotProjectId(currentSnapshot);
      const projectToken = snapshotProjectToken(currentSnapshot);
      const candidates = pendingOperations.filter(item => item.projectId === projectId);
      for (const item of candidates) {
        const captured = epoch;
        try {
          const result = await request('/mobile', { kind: 'operation', projectId, projectToken, operationId: item.id }, captured);
          if (!sameScope(captured)) return;
          if (!matchesOperationResponse(result.body, 'operation', projectId, projectToken, item.id)) throw unexpectedResponse();
          const status = result.body.operation.status;
          const inputDraft = pendingInputDrafts.get(item.id);
          if ((status === 'completed' || status === 'completed_with_warning') && inputDraft &&
              inputDraft.projectId === projectId && selectedTask && selectedTask.id === inputDraft.task.id &&
              selectedTask.taskCreatedAt === inputDraft.task.taskCreatedAt &&
              selectedTask.sessionInstanceId === inputDraft.task.sessionInstanceId && selectedTask.launchId === inputDraft.task.launchId &&
              inputText.value === inputDraft.text) { inputText.value = ''; saveDraft(); }
          if (status === 'completed' || status === 'completed_with_warning' || status === 'failed' || status === 'superseded') forgetOperation(item.id);
          else announceOperation(item.label + ' status unknown. Check status before retrying.', true);
        } catch (error) {
          if (!(error && error.stale)) announceOperation(item.label + ' status unknown. Check status before retrying.', true);
          if (pairingEnded(error)) { endPairing(); return; }
        }
      }
      if (!pendingOperations.some(item => item.projectId === projectId) && operationStatus.className === 'operation-unknown') announceOperation('');
      syncSelectedTask(currentSnapshot);
    }
    async function switchProject() {
      if (!projectSelect.value || projectSelect.value === snapshotProjectId(currentSnapshot)) return;
      const target = availableProjects.find(entry => entry.id === projectSelect.value);
      if (!target) return;
      epoch++; abortOutstanding(); closeSelectedTask(); pendingInputDrafts.clear(); currentProject = target; clearBoard(); announceOperation('Switching projects…');
      if (await loadSnapshot(target.id)) await reconcileOperations();
    }
    function disconnected(message, state = 'ended') {
      epoch++; abortOutstanding(); clearTimer('refresh'); clearTimer('conversation'); clearTimer('reconnect');
      if (state === 'ended') { drafts.clear(); previousDraft = ''; inputText.value = ''; newTaskForm.reset(); if (newTaskDialog.open) newTaskDialog.close(); selectedTask = null; conversationMessages.replaceChildren(); detail.hidden = true; currentSnapshot = null; board.hidden = true; availableProjects = []; clearBoard(); }
      else { saveDraft(); announceConnection(message, state); if (state === 'reconnecting') scheduleReadRecovery(); syncSelectedTask(currentSnapshot); return; }
      announceConnection(message, state);
      warnPending(state === 'ended' ? 'Pairing ended. Scan a new code.' : state === 'manual' ? 'Desktop unavailable. Tap Refresh to retry.' : '');
      if (state === 'reconnecting') scheduleReadRecovery();
    }
    async function bootstrap() {
      if (!active() || !pageVisible) return;
      const captured = epoch;
      announceConnection('Connecting to Quarterdeck…', 'reconnecting');
      try {
        const result = await request('/mobile', { kind: 'projects' }, captured);
        if (!sameScope(captured)) return;
        if (!record(result.body) || result.body.kind !== 'projects' || !Array.isArray(result.body.projects)) throw unexpectedResponse();
        availableProjects = projectList(result.body);
        const prior = currentProject && availableProjects.find(project => project.id === currentProject.id);
        currentProject = prior || availableProjects[0] || null;
        if (!currentProject) { closeSelectedTask(); clearBoard(); board.hidden = false; inboxEmpty.textContent = 'No projects yet. Add one on desktop.'; connection.state = 'connected'; announceConnection('Online', 'connected'); reconnectAttempt = 0; return; }
        const loaded = await loadSnapshot(currentProject.id);
        if (!loaded) return;
        reconnectAttempt = 0;
        await reconcileOperations();
      } catch (error) {
        if (!(error && error.stale)) {
          if (pairingEnded(error)) endPairing();
          else recoverSafeReads('Could not reconnect to Quarterdeck. Retrying safely…');
        }
      }
    }
    function connected() { reconnectAttempt = 0; void bootstrap(); }
    refresh.onclick = () => {
      if (connection.state === 'manual') { reconnectAttempt = 0; connection.state = 'reconnecting'; void bootstrap(); }
      else if (active() && !currentProject) void bootstrap();
      else if (active()) void loadSnapshot(snapshotProjectId(currentSnapshot));
    };
    projectSelect.onchange = switchProject;
    newTask.onclick = () => newTaskDialog.showModal();
    cancelNewTask.onclick = () => newTaskDialog.close();
    newTaskForm.onsubmit = createTask;
    inputForm.onsubmit = sendSessionInput;
    inputText.oninput = () => { saveDraft(); syncSelectedTask(currentSnapshot); };
    inputText.onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); announceOperation('Messages must be one line. Tap Send to submit.'); } };
    threadScroller.onscroll = () => { if (atEnd(threadScroller)) jumpLatest.hidden = true; };
    jumpLatest.onclick = () => { threadScroller.scrollTop = threadScroller.scrollHeight; jumpLatest.hidden = true; };
    threadRefresh.onclick = () => { void loadSnapshot(snapshotProjectId(currentSnapshot), true); void pollConversation(true); };
    reviewDraft.onclick = () => { if (!replacedDraft) return; replacedDraft = false; inputText.value = previousDraft; saveDraft(); previousDraft = ''; syncSelectedTask(currentSnapshot); inputText.focus?.(); };
    startTask.onclick = () => { const task = selectedTask && snapshotTasks(currentSnapshot).find(item => taskId(item) === selectedTask.id); if (task) void performAction('start', task); };
    for (const filter of Array.from(byId('inbox-filters').querySelectorAll('button'))) filter.onclick = () => { selectedFilter = filter.dataset.filter; for (const button of byId('inbox-filters').querySelectorAll('button')) button.setAttribute('aria-pressed', String(button === filter)); renderRows(); };
    stopTask.onclick = () => { const task = selectedTask && snapshotTasks(currentSnapshot).find(item => taskId(item) === selectedTask.id); if (task) performAction('stop', task); };
    closeTask.onclick = () => { if (history.state && history.state.companionThread) history.back(); else closeSelectedTask(); };
    window.addEventListener('popstate', () => { if (selectedTask) closeSelectedTask(); });
    async function restoreSafeReads() {
      pageVisible = !document.hidden;
      if (!pageVisible || !active()) return;
      clearTimer('reconnect');
      await bootstrap();
      void pollConversation();
    }
    document.addEventListener('visibilitychange', () => {
      pageVisible = !document.hidden;
      if (!pageVisible) { clearTimer('refresh'); clearTimer('conversation'); clearTimer('reconnect'); }
      else void restoreSafeReads();
    });
    window.addEventListener('pagehide', () => { pageVisible = false; epoch++; abortOutstanding(); clearTimer('refresh'); clearTimer('conversation'); clearTimer('reconnect'); });
    // pageshow fires when a bfcache entry is restored after pagehide. Reconnect only through
    // safe reads; a mutation's retained operation ID is observed, never replayed.
    window.addEventListener('pageshow', () => { void restoreSafeReads(); });
    return { connected, disconnected, reconcileOperations, loadSnapshot, bootstrap };
  })();
`;
}
