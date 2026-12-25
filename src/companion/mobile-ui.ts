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
    const retryConnection = byId('relay-retry');
    const retryThread = byId('thread-retry');
    const threadActions = byId('thread-actions');
    const startTask = byId('start-task');
    const reviewDraft = byId('review-draft');
    const threadNote = byId('thread-note');
    const threadScroller = byId('thread-scroller');
    const conversationMessages = byId('conversation-messages');
    const jumpLatest = byId('jump-latest');
    const workingIndicator = byId('working-indicator');
    const workingLabel = byId('working-label');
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
    const stopConfirm = byId('stop-confirm');
    const cancelStop = byId('cancel-stop');
    const confirmStop = byId('confirm-stop');
    const closeTask = byId('close-task');
    const newTaskDialog = byId('new-task-dialog');
    const newTaskForm = byId('new-task-form');
    const cancelNewTask = byId('cancel-new-task');
    const connection = window.__quarterdeckPhoneConnection;
    let currentSnapshot = null;
    let availableProjects = [];
    let currentProject = null;
    let currentProjectAvailable = false;
    let selectedTask = null;
    let stopTarget = null;
    let epoch = 0;
    let refreshTimer;
    let conversationTimer;
    let reconnectTimer;
    let hintTimer;
    let lateHintTimer;
    let hintThreadTimer;
    let lastHintThreadReadAt = -Infinity;
    let hintCycle = null;
    let pushEnabled = false;
    let conversationForcePending = false;
    let reconcileOnResume = false;
    let reconnectAttempt = 0;
    let bootstrapInFlight = null;
    let bootstrapNegotiating = false;
    let resubscribePending = false;
    const drafts = new Map();
    let replacedDraft = false;
    let previousDraft = '';
    let conversationGeneration = null;
    let conversationPoll = 0;
    let conversationInFlight = null;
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
    function active() { return connection && connection.state !== 'ended'; }
    function commandsAvailable() { return active() && connection.state === 'connected'; }
    function projectCommandsAvailable() { return commandsAvailable() && currentProjectAvailable; }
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
    function announceConnection(message, state) {
      connectionStatus.textContent = message; connectionStatus.dataset.state = state;
      retryConnection.hidden = state !== 'reconnecting' || connection.state !== 'reconnecting';
    }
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
    function clearHintCycle() {
      clearTimeout(hintTimer); clearTimeout(lateHintTimer);
      hintTimer = lateHintTimer = undefined; hintCycle = null;
    }
    function clearHintThread() {
      clearTimeout(hintThreadTimer); hintThreadTimer = undefined; lastHintThreadReadAt = -Infinity;
    }
    function abortOutstanding() { for (const controller of aborters) controller.abort(); aborters.clear(); }
    function scheduleReadRecovery() {
      clearTimer('reconnect');
      if (!pageVisible || !active()) return;
      const delay = Math.min(15000, 1000 * 2 ** reconnectAttempt);
      reconnectAttempt = Math.min(reconnectAttempt + 1, 4);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        if (pageVisible && active()) void bootstrap();
      }, delay);
    }
    function recoverSafeReads(message = 'Connection interrupted. Reconnecting…') {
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
    function positiveCount(value) { return Number.isSafeInteger(value) && value > 0 ? value : 0; }
    function snapshotTasks(snapshot) { return Array.isArray(snapshot && snapshot.tasks) ? snapshot.tasks : []; }
    function renderProjectPicker(snapshot) {
      const projects = availableProjects.length ? [...availableProjects] : projectList(snapshot);
      const selectedId = snapshotProjectId(snapshot) || currentProject && currentProject.id;
      projectSelect.replaceChildren();
      if (selectedId && !projects.some(entry => entry.id === selectedId) && currentProject) projects.unshift(currentProject);
      for (const entry of projects) {
        const option = node('option', entry.name || entry.id);
        option.value = entry.id;
        option.selected = entry.id === selectedId;
        projectSelect.append(option);
      }
      projectSelect.disabled = !availableProjects.length;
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
      newTask.disabled = !projectCommandsAvailable() || !snapshotProjectId(snapshot) || !snapshotProjectToken(snapshot);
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
      const headingRow = node('span'); headingRow.className = 'conversation-row-heading';
      const heading = node('span', task.title || 'Untitled task'); heading.className = 'conversation-title'; headingRow.append(heading);
      if (presentation) { const [label, tone] = presentation; const badge = node('span', label); badge.className = 'badge ' + tone; headingRow.append(badge); }
      const preview = node('span', task.preview || 'No response yet'); preview.className = 'conversation-preview';
      title.append(headingRow, preview);
      title.setAttribute('aria-label', (task.title || 'Untitled task') + (presentation ? ', ' + presentation[0] : ''));
      row.append(title); return row;
    }
    function closeStopConfirmation(restoreFocus = false) {
      stopTarget = null;
      if (stopConfirm.hidden) return;
      stopConfirm.hidden = true;
      stopTask.setAttribute('aria-expanded', 'false');
      if (stopConfirm.contains(document.activeElement)) {
        if (restoreFocus && !stopTask.hidden) stopTask.focus();
        else detailTitle.focus();
      }
    }
    function currentStopTarget() {
      if (!selectedTask || !currentSnapshot || !projectCommandsAvailable() || mutationInFlight) return null;
      const task = snapshotTasks(currentSnapshot).find(item => taskId(item) === selectedTask.id && taskCreatedAt(item) === selectedTask.taskCreatedAt);
      if (!task || !canStop(task) || !taskSession(task) || !taskLaunch(task) ||
          taskSession(task) !== selectedTask.sessionInstanceId || taskLaunch(task) !== selectedTask.launchId) return null;
      return { task, projectId:snapshotProjectId(currentSnapshot), projectToken:snapshotProjectToken(currentSnapshot),
        id:taskId(task), createdAt:taskCreatedAt(task), sessionId:taskSession(task), launchId:taskLaunch(task) };
    }
    function setBusy(value) {
      const blocked = value || mutationInFlight;
      newTask.disabled = blocked || !projectCommandsAvailable() || !snapshotProjectId(currentSnapshot) || !snapshotProjectToken(currentSnapshot);
      projectSelect.disabled = blocked || !availableProjects.length;
      if (!value) syncSelectedTask(currentSnapshot);
    }
    async function loadSnapshot(projectId, quiet = false) {
      const captured = epoch;
      setBusy(true);
      try {
        // Relay requests use the /mobile envelope. /tasks keeps existing Serve installations useful while they upgrade.
        let result;
        const target = projectId ? availableProjects.find(entry => entry.id === projectId) || (currentProject?.id === projectId ? currentProject : null) : currentProject;
        if (!target && connection.mode === 'relay') throw new Error('Choose a project first.');
        try {
          result = await request('/mobile', target ? { kind: 'snapshot', projectId: target.id, projectToken: target.token } : undefined, captured);
        } catch (error) {
          if (connection.mode === 'serve' && error && error.status === 404 && !projectId) result = await request('/tasks', undefined, captured);
          else throw error;
        }
        if (!target || !matchesProjectResponse(result.body, 'snapshot', target.id, target.token)) throw unexpectedResponse();
        if (target) { currentProject = target; currentProjectAvailable = true; }
        if (!sameScope(captured)) return false;
        const priorTask = selectedTask && snapshotTasks(currentSnapshot).find(item => taskId(item) === selectedTask.id && taskCreatedAt(item) === selectedTask.taskCreatedAt);
        const nextTask = selectedTask && snapshotTasks(result.body).find(item => taskId(item) === selectedTask.id && taskCreatedAt(item) === selectedTask.taskCreatedAt);
        const taskChanged = priorTask && nextTask && JSON.stringify([priorTask.indicator, priorTask.preview, priorTask.canInput, taskSession(priorTask), taskLaunch(priorTask)]) !==
          JSON.stringify([nextTask.indicator, nextTask.preview, nextTask.canInput, taskSession(nextTask), taskLaunch(nextTask)]);
        const reconnected = connection.state !== 'connected';
        render(result.body);
        reconnectAttempt = 0;
        clearTimer('reconnect');
        connection.state = 'connected';
        announceConnection('Online', 'connected');
        if (selectedTask && (reconnected || taskChanged)) scheduleConversation(0);
        if (!quiet) warnPending('');
        scheduleSnapshot();
        return true;
      } catch (error) {
        if (error && error.stale) return false;
        if (pairingEnded(error)) endPairing();
        else {
          if (!quiet && pendingOperations.length) warnPending('');
          recoverSafeReads();
        }
        return false;
      } finally { if (sameScope(captured)) setBusy(false); }
    }
    function scheduleSnapshot() {
      // Hints refresh only the selected project; they must not postpone the independent
      // all-project discovery watchdog while other projects remain active.
      if (pushEnabled && refreshTimer !== undefined) return;
      clearTimer('refresh');
      if (pageVisible && commandsAvailable()) refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        if (pushEnabled) void reconcileProjects(); // Also discovers project-list changes if a hint was missed.
        else if (currentProject) void loadSnapshot(undefined, true);
        else void bootstrap(false); // Legacy empty inboxes still discover newly added projects.
      }, pushEnabled ? 30000 : 5000);
    }
    function scheduleConversation(delay = pushEnabled ? 30000 : 4000) {
      clearTimer('conversation');
      if (pageVisible && commandsAvailable() && selectedTask) conversationTimer = setTimeout(() => void pollConversation(), delay);
    }
    function draftKey(task) { return JSON.stringify([snapshotProjectId(currentSnapshot), task.id || taskId(task), task.taskCreatedAt, task.sessionInstanceId, task.launchId]); }
    function saveDraft() { if (selectedTask) drafts.set(draftKey(selectedTask), inputText.value); }
    function unresolvedSend() { return pendingOperations.some(item => item.projectId === snapshotProjectId(currentSnapshot) && (item.label === 'Send message' || item.label === 'Send input')); }
    function selectTask(task, pushHistory = false) {
      saveDraft(); closeStopConfirmation(); clearHintThread();
      const next = { id: taskId(task), taskCreatedAt: taskCreatedAt(task), sessionInstanceId: taskSession(task), launchId: taskLaunch(task), title: task.title || 'Untitled task' };
      if (pushHistory) { inboxScroll = board.scrollTop; returnRow = JSON.stringify([snapshotProjectId(currentSnapshot), next.id, next.taskCreatedAt]); history.pushState({ companionThread: true }, '', location.pathname + location.search); }
      selectedTask = next; replacedDraft = false;
      inputText.value = drafts.get(draftKey(next)) || '';
      conversationGeneration = null; conversationPoll++; conversationInFlight = null; conversationForcePending = false; clearTimer('conversation');
      conversationMessages.replaceChildren(); threadNote.textContent = 'Loading conversation…'; retryThread.hidden = true;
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
      const working = task.indicator === 'running' && projectCommandsAvailable();
      const waitingCount = positiveCount(task.delegation && task.delegation.waitingForUserCount);
      const activeCount = positiveCount(task.delegation && task.delegation.activeBackgroundCount);
      const delegationText = waitingCount ? waitingCount + ' subagent' + (waitingCount === 1 ? ' needs' : 's need') + ' input' :
        working && activeCount ? activeCount + ' subagent' + (activeCount === 1 ? '' : 's') : '';
      const statusText = (snapshotProjectName(snapshot) || 'Project') + (working || (waitingCount && projectCommandsAvailable()) ? '' : ' · ' + (presentation ? presentation[0] : 'Saved'));
      if (detailState.textContent !== statusText) detailState.textContent = statusText;
      workingIndicator.hidden = !projectCommandsAvailable() || (!working && !waitingCount);
      workingIndicator.dataset.attention = String(waitingCount > 0);
      const workingText = (working ? 'Working' : '') + (delegationText ? (working ? ' · ' : '') + delegationText : '');
      if (workingLabel.textContent !== workingText) workingLabel.textContent = workingText;
      detailState.dataset.tone = presentation ? presentation[1] : 'neutral';
      if (sessionInstanceId !== selectedTask.sessionInstanceId || taskLaunch(task) !== selectedTask.launchId) {
        saveDraft(); previousDraft = inputText.value; replacedDraft = !!previousDraft;
        selectedTask = { id: taskId(task), taskCreatedAt: taskCreatedAt(task), sessionInstanceId, launchId: taskLaunch(task), title: task.title || 'Untitled task' };
        inputText.value = drafts.get(draftKey(selectedTask)) || '';
        conversationGeneration = null; conversationPoll++; conversationInFlight = null; conversationForcePending = false; clearTimer('conversation'); conversationMessages.replaceChildren();
        threadNote.textContent = replacedDraft ? '' : 'New session'; retryThread.hidden = true;
        scheduleConversation(0);
      }
      const liveSession = !!sessionInstanceId && !!taskLaunch(task) && projectCommandsAvailable();
      const inputAvailable = liveSession && task.canInput === true && !mutationInFlight && !replacedDraft && !unresolvedSend();
      inputText.disabled = !inputAvailable; sendInput.disabled = !inputAvailable || !safeInput(inputText.value);
      reviewDraft.hidden = !replacedDraft;
      startTask.hidden = !canStart(task); startTask.disabled = !canStart(task) || !projectCommandsAvailable() || mutationInFlight;
      stopTask.hidden = !canStop(task); stopTask.disabled = !(liveSession && canStop(task) && !mutationInFlight);
      threadActions.hidden = reviewDraft.hidden && startTask.hidden;
      if (stopTarget && !sameStopTarget(stopTarget, currentStopTarget())) closeStopConfirmation();
      else if (stopTask.hidden) closeStopConfirmation();
      const help = replacedDraft ? 'Session changed. Review your draft.' : unresolvedSend() ? 'Check send status.' : !currentProjectAvailable ? 'Project temporarily unavailable. Retrying…' : !commandsAvailable() ? '' : !liveSession ? canStart(task) ? '' : 'Open this task on desktop to reply.' : task.canInput !== true ? 'Open this task on desktop to reply.' : inputText.value && !safeInput(inputText.value) ? 'Use one line of plain text.' : '';
      if (composerHelp.textContent !== help) composerHelp.textContent = help;
    }
    function closeSelectedTask() {
      saveDraft(); closeStopConfirmation(); clearHintThread(); selectedTask = null; conversationPoll++; conversationInFlight = null; conversationForcePending = false; clearTimer('conversation'); detail.hidden = true;
      inboxHeader.hidden = false; board.hidden = !currentSnapshot; inputText.value = '';
      board.scrollTop = inboxScroll;
      if (returnRow) { const row = Array.from(conversationList.querySelectorAll('button')).find(item => item.dataset.taskKey === returnRow); row?.focus?.({ preventScroll:true }); }
    }
    function sameStopTarget(left, right) {
      return !!right && left.projectId === right.projectId && left.projectToken === right.projectToken &&
        left.id === right.id && left.createdAt === right.createdAt &&
        left.sessionId === right.sessionId && left.launchId === right.launchId;
    }
    function conversationFallback(target, fallback = [], unavailable = true) {
      const scrollTop = threadScroller.scrollTop;
      conversationMessages.replaceChildren();
      const task = snapshotTasks(currentSnapshot).find(item => taskId(item) === target.id && taskCreatedAt(item) === target.taskCreatedAt);
      const items = fallback.length ? fallback : task && task.preview ? [{ label:'snapshot_preview', text:task.preview }] : [];
      for (const item of items) {
        if (!item || !['task_prompt', 'saved_reply', 'snapshot_preview'].includes(item.label) || typeof item.text !== 'string') continue;
        const row = node('li'); row.className = 'message-fallback';
        const label = node('p', item.label === 'task_prompt' ? 'Task prompt' : item.label === 'snapshot_preview' ? 'Saved preview' : 'Saved reply');
        const content = node('p', item.text); content.className = 'message-content'; row.append(label, content); conversationMessages.append(row);
      }
      threadScroller.scrollTop = scrollTop; jumpLatest.hidden = true;
      threadNote.textContent = unavailable ? 'History unavailable' : items.length ? '' : 'No messages yet';
      retryThread.hidden = true;
    }
    async function pollConversation(force = false) {
      const target = selectedTask;
      const capturedEpoch = epoch;
      const capturedPoll = conversationPoll;
      if (!target || !sameScope(capturedEpoch) || !pageVisible || !commandsAvailable() || !currentSnapshot) return;
      if (force) conversationForcePending = true;
      if (conversationInFlight) return;
      const refresh = conversationForcePending;
      conversationForcePending = false;
      const flight = { target, capturedPoll };
      conversationInFlight = flight;
      clearTimer('conversation');
      try {
        const projectId = snapshotProjectId(currentSnapshot), projectToken = snapshotProjectToken(currentSnapshot);
        const result = await request('/mobile', { kind:'conversation', projectId, projectToken, taskId:target.id, taskCreatedAt:target.taskCreatedAt, ...(refresh ? { refresh:true } : {}) }, capturedEpoch);
        if (!sameScope(capturedEpoch) || capturedPoll !== conversationPoll || selectedTask !== target) return;
        const body = result.body;
        if (!matchesProjectResponse(body, 'conversation', projectId, projectToken) || body.taskId !== target.id || body.taskCreatedAt !== target.taskCreatedAt || !Array.isArray(body.entries)) throw unexpectedResponse();
        const generation = conversationIdentity(body);
        if (conversationGeneration !== null && conversationGeneration !== generation) { conversationMessages.replaceChildren(); threadNote.textContent = 'New session'; }
        conversationGeneration = generation;
        retryThread.hidden = true;
        if (body.availability === 'unavailable' || !body.entries.length) conversationFallback(target, body.fallback, body.availability === 'unavailable');
        else {
          renderConversation(conversationMessages, threadScroller, jumpLatest, body.entries.map(entry => entry.role === 'boundary' ? { ...entry, kind:entry.boundaryKind } : entry), generation);
          threadNote.textContent = body.partial ? 'Earlier messages unavailable' : '';
        }
      } catch (error) {
        if (pairingEnded(error)) endPairing();
        else if (!(error && error.stale) && selectedTask === target && capturedPoll === conversationPoll) {
          const unsupported = error && error.body && error.body.kind === 'error' && ['not_supported', 'unsupported_request'].includes(error.body.code);
          if (!conversationMessages.children.length) conversationFallback(target);
          threadNote.textContent = unsupported ? 'Update Quarterdeck to read conversations here.' : 'Could not load messages.';
          retryThread.hidden = !!unsupported;
        }
      } finally {
        if (conversationInFlight === flight) {
          conversationInFlight = null;
          if (sameScope(capturedEpoch) && selectedTask && pageVisible && commandsAvailable()) scheduleConversation(conversationForcePending || selectedTask !== target || capturedPoll !== conversationPoll ? 0 : undefined);
        }
      }
    }
    function operationLabel(kind) { return ({ create: 'Save task', start: 'Start', stop: 'Stop agent', input: 'Send message' })[kind] || 'Request'; }
    async function performAction(kind, task, extra) {
      if (!currentSnapshot || !snapshotProjectId(currentSnapshot) || !snapshotProjectToken(currentSnapshot) || !projectCommandsAvailable() || mutationInFlight) return;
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
        if (status === 'failed' || status === 'superseded') { forgetOperation(operationId); announceOperation(entry.label + ' was not completed. Check the task before trying again.'); return; }
        if (status !== 'completed' && status !== 'completed_with_warning') throw unexpectedResponse();
        forgetOperation(operationId);
        announceOperation(entry.label + ' accepted.');
        // A confirmed receipt, not the later snapshot, permits clearing this exact draft.
        if (kind === 'input' && selectedTask && draftKey(selectedTask) === draftKey(task) && inputText.value === extra.text) { inputText.value = ''; saveDraft(); }
        await loadSnapshot(snapshotProjectId(currentSnapshot), true);
        if (selectedTask) scheduleConversation(0);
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
      epoch++; abortOutstanding(); clearHintCycle(); closeSelectedTask(); pendingInputDrafts.clear(); currentProject = target; currentProjectAvailable = false; clearBoard(); announceOperation('Switching projects…');
      if (await loadSnapshot(target.id)) await reconcileOperations();
    }
    function disconnected(message, state = 'ended') {
      epoch++; abortOutstanding(); bootstrapInFlight = null; bootstrapNegotiating = false; resubscribePending = false;
      conversationInFlight = null; conversationForcePending = false; conversationPoll++; reconcileOnResume = false;
      pushEnabled = false; clearHintCycle(); clearHintThread();
      clearTimer('refresh'); clearTimer('conversation'); clearTimer('reconnect'); closeStopConfirmation();
      if (state === 'ended') { currentProjectAvailable = false; drafts.clear(); previousDraft = ''; inputText.value = ''; newTaskForm.reset(); if (newTaskDialog.open) newTaskDialog.close(); selectedTask = null; conversationMessages.replaceChildren(); detail.hidden = true; currentSnapshot = null; board.hidden = true; availableProjects = []; clearBoard(); }
      else { saveDraft(); announceConnection(message, state); if (state === 'reconnecting') scheduleReadRecovery(); syncSelectedTask(currentSnapshot); return; }
      announceConnection(message, state);
      warnPending('Pairing ended. Scan a new code.');
    }
    async function readProjects(captured, negotiate = false) {
      let result;
      if (negotiate) {
        try {
          result = await request('/mobile', { kind:'projects', push:true }, captured);
          pushEnabled = true; // A successful extended read is the capability acknowledgement.
        } catch (error) {
          if (pairingEnded(error) || ![400, 403].includes(error && error.status) || !sameScope(captured)) throw error;
          result = await request('/mobile', { kind:'projects' }, captured); // Legacy read-only fallback, once.
          pushEnabled = false;
        }
      } else result = await request('/mobile', { kind:'projects' }, captured);
      if (!record(result.body) || result.body.kind !== 'projects' || !Array.isArray(result.body.projects)) throw unexpectedResponse();
      return result.body;
    }
    function adoptProjects(body) {
      const projects = projectList(body);
      const prior = currentProject && projects.find(entry => entry.id === currentProject.id);
      availableProjects = projects;
      // A project can vanish from this read because its state is temporarily unavailable.
      // Keep the selected scope and draft; only a fresh snapshot can re-enable its controls.
      if (currentProject) {
        currentProject = prior || currentProject;
        currentProjectAvailable = !!prior && currentProjectAvailable;
        renderProjectPicker(currentSnapshot);
        syncSelectedTask(currentSnapshot);
        setBusy(false);
        return true;
      }
      currentProject = projects[0] || null;
      currentProjectAvailable = false;
      if (currentProject) return true;
      closeSelectedTask(); clearBoard(); board.hidden = false;
      inboxEmpty.textContent = 'No projects yet. Add one on desktop.';
      return false;
    }
    async function reconcileProjects() {
      if (!pageVisible || !commandsAvailable() || bootstrapInFlight) { scheduleSnapshot(); return; }
      const captured = epoch;
      try {
        const projects = await readProjects(captured);
        if (!sameScope(captured) || !pageVisible) return;
        if (!adoptProjects(projects)) { scheduleSnapshot(); return; }
        await loadSnapshot(currentProject.id, true);
      } catch (error) {
        if (pairingEnded(error)) endPairing();
        else if (!(error && error.stale)) recoverSafeReads();
      }
    }
    function requestHintThread(trailing = false) {
      if (!selectedTask || !pageVisible || !projectCommandsAvailable()) return false;
      const now = Date.now();
      // A first hint reads immediately and once more after the provider may have written
      // its reply without changing the task summary. Subsequent hints share a 5s floor.
      if (trailing || now - lastHintThreadReadAt >= 5000) {
        clearTimeout(hintThreadTimer); hintThreadTimer = undefined;
        lastHintThreadReadAt = now;
        void pollConversation(true);
        return true;
      }
      if (!hintThreadTimer) {
        const captured = epoch, target = selectedTask;
        hintThreadTimer = setTimeout(() => {
          hintThreadTimer = undefined;
          if (captured === epoch && selectedTask === target && pageVisible && projectCommandsAvailable()) requestHintThread();
        }, Math.max(1, lastHintThreadReadAt + 5000 - now));
      }
      return false;
    }
    function dirty() {
      if (!pushEnabled || !pageVisible || !commandsAvailable()) return;
      if (hintCycle) {
        if (hintCycle.phase === 'late' || hintCycle.reading) hintCycle.duringLate = true;
        return;
      }
      const cycle = { epoch, phase:'leading', reading:false, duringLate:false, waitingForBootstrap:false, leadingThreadRead:false };
      hintCycle = cycle;
      hintTimer = setTimeout(() => void reconcileHint(cycle, false), 80);
    }
    async function reconcileHint(cycle, late) {
      if (hintCycle !== cycle || cycle.epoch !== epoch || !pageVisible || !pushEnabled || !commandsAvailable()) return;
      if (bootstrapInFlight) { cycle.waitingForBootstrap = true; return; }
      cycle.phase = late ? 'late' : 'leading';
      const captured = epoch;
      try {
        if (late) {
          // Check for a same-state reply without repeating the all-project or board read.
          requestHintThread(cycle.leadingThreadRead);
          return;
        }
        cycle.reading = true;
        if (!currentProject) {
          const projects = await readProjects(captured);
          if (!sameScope(captured) || hintCycle !== cycle || !pageVisible) return;
          if (!adoptProjects(projects)) { scheduleSnapshot(); return; }
        }
        const loaded = await loadSnapshot(currentProject.id, true);
        if (loaded && hintCycle === cycle && selectedTask && pageVisible) cycle.leadingThreadRead = requestHintThread();
      } catch (error) {
        if (pairingEnded(error)) endPairing();
        else if (!(error && error.stale) && hintCycle === cycle) recoverSafeReads();
      } finally {
        if (hintCycle !== cycle) return;
        cycle.reading = false;
        if (!pageVisible || !pushEnabled || !commandsAvailable()) { clearHintCycle(); return; }
        if (!late) lateHintTimer = setTimeout(() => void reconcileHint(cycle, true), 2500);
        else {
          const another = cycle.duringLate;
          clearHintCycle();
          if (another) dirty();
        }
      }
    }
    function resumed() {
      if (!active()) return;
      const alreadyNegotiating = !!bootstrapInFlight && bootstrapNegotiating;
      pushEnabled = false; clearHintCycle(); clearHintThread(); reconcileOnResume = true;
      if (!pageVisible || alreadyNegotiating) return;
      if (bootstrapInFlight) resubscribePending = true;
      else void bootstrap();
    }
    async function bootstrap(negotiate = true) {
      if (!active() || !pageVisible || bootstrapInFlight) return;
      const flight = {};
      bootstrapInFlight = flight;
      bootstrapNegotiating = negotiate;
      clearTimer('reconnect');
      const captured = epoch;
      announceConnection('Connecting to Quarterdeck…', 'reconnecting');
      try {
        const projects = await readProjects(captured, negotiate);
        if (!sameScope(captured) || bootstrapInFlight !== flight) return;
        bootstrapNegotiating = false;
        if (!adoptProjects(projects)) {
          reconcileOnResume = false;
          connection.state = 'connected'; announceConnection('Online', 'connected'); reconnectAttempt = 0;
          scheduleSnapshot(); return;
        }
        const loaded = await loadSnapshot(currentProject.id);
        if (!loaded) return;
        reconnectAttempt = 0;
        await reconcileOperations();
        if (reconcileOnResume) { reconcileOnResume = false; void pollConversation(true); }
      } catch (error) {
        if (!(error && error.stale)) {
          if (pairingEnded(error)) endPairing();
          else recoverSafeReads();
        }
      } finally {
        if (bootstrapInFlight === flight) { bootstrapInFlight = null; bootstrapNegotiating = false; }
        if (resubscribePending && pageVisible && active()) {
          resubscribePending = false;
          void bootstrap();
        } else if (hintCycle && hintCycle.waitingForBootstrap && pageVisible && pushEnabled) {
          const cycle = hintCycle;
          cycle.waitingForBootstrap = false;
          hintTimer = setTimeout(() => void reconcileHint(cycle, false), 0);
        }
      }
    }
    function connected() { reconnectAttempt = 0; void bootstrap(); }
    retryConnection.onclick = () => { if (active() && pageVisible) { reconnectAttempt = 0; void bootstrap(); } };
    projectSelect.onchange = switchProject;
    newTask.onclick = () => newTaskDialog.showModal();
    cancelNewTask.onclick = () => newTaskDialog.close();
    newTaskForm.onsubmit = createTask;
    inputForm.onsubmit = sendSessionInput;
    inputText.oninput = () => { saveDraft(); syncSelectedTask(currentSnapshot); };
    inputText.onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); announceOperation('Messages must be one line. Tap Send to submit.'); } };
    threadScroller.onscroll = () => { if (atEnd(threadScroller)) jumpLatest.hidden = true; };
    jumpLatest.onclick = () => { threadScroller.scrollTop = threadScroller.scrollHeight; jumpLatest.hidden = true; };
    document.addEventListener('pointerdown', event => {
      if (!stopConfirm.hidden && !stopConfirm.contains(event.target) && !stopTask.contains(event.target)) closeStopConfirmation();
    });
    document.addEventListener('keydown', event => { if (event.key === 'Escape') closeStopConfirmation(true); });
    retryThread.onclick = () => { retryThread.hidden = true; void pollConversation(); };
    reviewDraft.onclick = () => { if (!replacedDraft) return; replacedDraft = false; inputText.value = previousDraft; saveDraft(); previousDraft = ''; syncSelectedTask(currentSnapshot); inputText.focus?.(); };
    startTask.onclick = () => { const task = selectedTask && snapshotTasks(currentSnapshot).find(item => taskId(item) === selectedTask.id); if (task) void performAction('start', task); };
    for (const filter of Array.from(byId('inbox-filters').querySelectorAll('button'))) filter.onclick = () => { selectedFilter = filter.dataset.filter; for (const button of byId('inbox-filters').querySelectorAll('button')) button.setAttribute('aria-pressed', String(button === filter)); renderRows(); };
    stopTask.onclick = () => {
      if (stopTask.disabled) return;
      stopTarget = currentStopTarget();
      if (!stopTarget) { closeStopConfirmation(true); return; }
      stopConfirm.hidden = false;
      stopTask.setAttribute('aria-expanded', 'true');
      cancelStop.focus();
    };
    cancelStop.onclick = () => closeStopConfirmation(true);
    confirmStop.onclick = () => {
      const target = currentStopTarget();
      const allowed = stopTarget && sameStopTarget(stopTarget, target) && !stopTask.disabled;
      closeStopConfirmation(true);
      if (allowed) void performAction('stop', target.task);
    };
    closeTask.onclick = () => { if (history.state && history.state.companionThread) history.back(); else closeSelectedTask(); };
    window.addEventListener('popstate', () => { if (selectedTask) closeSelectedTask(); });
    async function restoreSafeReads() {
      pageVisible = !document.hidden;
      if (!pageVisible || !active()) return;
      clearTimer('reconnect');
      await bootstrap();
      void pollConversation(pushEnabled);
    }
    document.addEventListener('visibilitychange', () => {
      pageVisible = !document.hidden;
      if (!pageVisible) { clearHintCycle(); clearHintThread(); clearTimer('refresh'); clearTimer('conversation'); clearTimer('reconnect'); }
      else void restoreSafeReads();
    });
    window.addEventListener('pagehide', () => {
      pageVisible = false; epoch++; abortOutstanding(); bootstrapInFlight = null; bootstrapNegotiating = false;
      resubscribePending = false; reconcileOnResume = false; conversationInFlight = null; conversationForcePending = false; conversationPoll++;
      pushEnabled = false; clearHintCycle(); clearHintThread(); closeStopConfirmation();
      clearTimer('refresh'); clearTimer('conversation'); clearTimer('reconnect');
    });
    // pageshow fires when a bfcache entry is restored after pagehide. Reconnect only through
    // safe reads; a mutation's retained operation ID is observed, never replayed.
    window.addEventListener('pageshow', () => { void restoreSafeReads(); });
    return { connected, disconnected, dirty, resumed, reconcileOperations, loadSnapshot, bootstrap };
  })();
`;
}
