import type { RuntimeTaskIndicatorKind } from "../core/api/task-indicators.js";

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
  const ui = (() => {
    const byId = id => document.getElementById(id);
    const columns = ['in_progress', 'review'];
    const project = byId('project');
    const projectSelect = byId('project-select');
    const board = byId('board');
    const refresh = byId('refresh');
    const newTask = byId('new-task');
    const connectionStatus = byId('connection-status');
    const operationStatus = byId('operation-status');
    const detail = byId('task-detail');
    const detailTitle = byId('task-detail-title');
    const detailState = byId('task-detail-state');
    const sessionOutput = byId('session-output');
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
    let outputTimer;
    let reconnectTimer;
    let reconnectAttempt = 0;
    const maxReconnectAttempts = 4;
    let retainedDraft = null;
    let outputCursor = null;
    let outputPoll = 0;
    let outputInFlight = false;
    let outputUnavailable = false;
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
    function pairingEnded(error) { return error && error.code === 'PHONE_PAIRING_ENDED'; }
    function warnPending(message) {
      if (operationStatus.className === 'operation-unknown') return;
      if (pendingOperations.length) announceOperation('An earlier action may have been accepted. Check the desktop before trying again.', true);
      else announceOperation(message);
    }
    function endPairing() {
      connection.state = 'ended';
      disconnected('Not paired, or access has ended. Scan a fresh pairing code from Quarterdeck.', 'ended');
    }
    function announceConnection(message, state) { connectionStatus.textContent = message; connectionStatus.dataset.state = state; }
    function announceOperation(message, unknown) { operationStatus.textContent = message; operationStatus.className = unknown ? 'operation-unknown' : ''; }
    function sameScope(captured) { return captured === epoch && active(); }
    function clearTimer(name) {
      if (name === 'refresh') { clearTimeout(refreshTimer); refreshTimer = undefined; }
      else if (name === 'output') { clearTimeout(outputTimer); outputTimer = undefined; }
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
      announceConnection(message, 'reconnecting');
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
      const projects = availableProjects.length ? availableProjects : projectList(snapshot);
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
      project.textContent = 'Project tasks';
      projectSelect.disabled = true;
      projectSelect.replaceChildren(node('option', 'Connecting…'));
      newTask.disabled = true;
      for (const column of columns) {
        byId(column + '-count').textContent = '';
        byId(column + '-empty').textContent = '';
        byId(column + '-tasks').replaceChildren();
      }
    }
    function render(snapshot) {
      currentSnapshot = snapshot;
      const tasks = snapshotTasks(snapshot);
      project.textContent = snapshotProjectName(snapshot) || 'Project tasks';
      renderProjectPicker(snapshot);
      newTask.disabled = !snapshotProjectId(snapshot) || !snapshotProjectToken(snapshot);
      for (const column of columns) {
        const tasksInColumn = tasks.filter(task => taskColumn(task) === column);
        const list = byId(column + '-tasks');
        const fragment = document.createDocumentFragment();
        for (const task of tasksInColumn) fragment.append(taskRow(task));
        list.replaceChildren(fragment);
        byId(column + '-count').textContent = String(tasksInColumn.length);
        byId(column + '-empty').textContent = tasksInColumn.length ? '' : column === 'review' ? 'No tasks in Review.' : 'No tasks in progress.';
      }
      board.hidden = false;
      if (selectedTask) syncSelectedTask(snapshot);
    }
    function taskRow(task) {
      const row = node('li');
      const title = node('button', task.title || 'Untitled task');
      title.type = 'button'; title.className = 'task-card'; title.onclick = () => selectTask(task);
      row.append(title);
      if (task.preview) { const preview = node('p', task.preview); preview.className = 'preview'; row.append(preview); }
      const footer = node('div'); footer.className = 'card-footer';
      if (canStart(task)) footer.append(actionButton('Start', 'start', task));
      if (canStop(task)) footer.append(actionButton('Stop', 'stop', task));
      const presentation = task.indicator && PHONE_BADGES[task.indicator];
      if (presentation) { const [label, tone, symbol] = presentation; const badge = node('p'); badge.className = 'badge ' + tone; const icon = node('span', symbol + ' '); icon.setAttribute('aria-hidden', 'true'); badge.append(icon, text(label)); footer.append(badge); }
      if (footer.children.length) row.append(footer);
      return row;
    }
    function actionButton(label, kind, task) {
      const button = node('button', label); button.type = 'button'; button.className = kind === 'stop' ? 'danger' : 'start'; button.setAttribute('aria-label', label + ' ' + (task.title || 'task'));
      button.onclick = () => performAction(kind, task); return button;
    }
    function setBusy(value) {
      refresh.disabled = value;
      newTask.disabled = value || !snapshotProjectId(currentSnapshot) || !snapshotProjectToken(currentSnapshot);
      for (const button of Array.from(board.querySelectorAll('button'))) if (button !== refresh) button.disabled = value;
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
        announceConnection('Connected to Quarterdeck.', 'connected');
        if (!quiet) warnPending('Tasks updated.');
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
    function selectTask(task) {
      const next = { id: taskId(task), taskCreatedAt: taskCreatedAt(task), sessionInstanceId: taskSession(task), launchId: taskLaunch(task), title: task.title || 'Untitled task' };
      const sameDraft = retainedDraft && retainedDraft.projectId === snapshotProjectId(currentSnapshot) && retainedDraft.id === next.id && retainedDraft.taskCreatedAt === next.taskCreatedAt && retainedDraft.sessionInstanceId === next.sessionInstanceId && retainedDraft.launchId === next.launchId;
      const sameSelection = selectedTask && selectedTask.id === next.id && selectedTask.taskCreatedAt === next.taskCreatedAt && selectedTask.sessionInstanceId === next.sessionInstanceId && selectedTask.launchId === next.launchId;
      inputText.value = sameDraft ? retainedDraft.text : sameSelection ? inputText.value : '';
      retainedDraft = null;
      selectedTask = next;
      outputCursor = null; outputUnavailable = false; outputPoll++; clearTimer('output');
      detail.hidden = false; detailTitle.textContent = selectedTask.title; detailState.textContent = task.state || task.indicator || 'Review';
      sessionOutput.textContent = selectedTask.sessionInstanceId ? 'Loading session output…' : 'Start this saved task on the desktop or from this page to view its session.';
      syncSelectedTask(currentSnapshot); pollOutput();
    }
    function syncSelectedTask(snapshot) {
      if (!selectedTask) return;
      const task = snapshotTasks(snapshot).find(candidate => taskId(candidate) === selectedTask.id);
      if (!task) { closeSelectedTask(); return; }
      const sessionInstanceId = taskSession(task);
      detailTitle.textContent = task.title || 'Untitled task'; detailState.textContent = task.state || task.indicator || 'Review';
      if (sessionInstanceId !== selectedTask.sessionInstanceId || taskLaunch(task) !== selectedTask.launchId) {
        selectedTask = { id: taskId(task), taskCreatedAt: taskCreatedAt(task), sessionInstanceId, launchId: taskLaunch(task), title: task.title || 'Untitled task' };
        retainedDraft = null; inputText.value = '';
        outputCursor = null; outputUnavailable = false; outputPoll++; clearTimer('output');
        sessionOutput.textContent = sessionInstanceId ? 'This task has a new session. Loading current output…' : 'This session is no longer active.';
        if (sessionInstanceId) pollOutput();
      }
      const liveSession = !!sessionInstanceId && !!taskLaunch(task) && active();
      const inputAvailable = liveSession && task.canInput !== false && !mutationInFlight && !outputUnavailable;
      inputText.disabled = !inputAvailable; sendInput.disabled = !inputAvailable || !inputText.value.trim(); stopTask.disabled = !(liveSession && canStop(task) && !mutationInFlight && !outputUnavailable);
    }
    function closeSelectedTask(preserveDraft = false) {
      if (preserveDraft && selectedTask && inputText.value) retainedDraft = { ...selectedTask, projectId: snapshotProjectId(currentSnapshot), text: inputText.value };
      else if (!preserveDraft) retainedDraft = null;
      selectedTask = null; outputCursor = null; outputUnavailable = false; outputPoll++; clearTimer('output'); detail.hidden = true; inputText.value = '';
    }
    function outputBody(body) {
      const payload = body && (body.output || body);
      return { sessionInstanceId: payload && (payload.sessionInstanceId || payload.sessionId), launchId: payload && payload.launchId, text: payload && (Array.isArray(payload.chunks) ? payload.chunks.join('') : (payload.text || payload.chunk || '')), cursor: payload && (payload.cursor ?? payload.nextCursor ?? null), unavailable: !!(payload && payload.status === 'unavailable'), gap: !!(payload && (payload.gap || payload.truncated)), replaced: !!(payload && (payload.replaced || payload.reset || payload.status === 'reset')), hasMore: !!(payload && payload.hasMore) };
    }
    async function pollOutput() {
      const target = selectedTask;
      const capturedEpoch = epoch;
      const capturedPoll = outputPoll;
      if (!target || !target.sessionInstanceId || outputInFlight || !sameScope(capturedEpoch) || !pageVisible) return;
      outputInFlight = true;
      try {
        const result = await request('/mobile', { kind: 'output', projectId: snapshotProjectId(currentSnapshot), projectToken: snapshotProjectToken(currentSnapshot), taskId: target.id, taskCreatedAt: target.taskCreatedAt, sessionInstanceId: target.sessionInstanceId, launchId: target.launchId, cursor: outputCursor }, capturedEpoch);
        if (!sameScope(capturedEpoch) || capturedPoll !== outputPoll || selectedTask !== target) return;
        const projectId = snapshotProjectId(currentSnapshot);
        const projectToken = snapshotProjectToken(currentSnapshot);
        if (!matchesProjectResponse(result.body, 'output', projectId, projectToken) || result.body.taskId !== target.id || result.body.taskCreatedAt !== target.taskCreatedAt || result.body.sessionInstanceId !== target.sessionInstanceId || result.body.launchId !== target.launchId) throw unexpectedResponse();
        const output = outputBody(result.body);
        if (output.unavailable) { outputUnavailable = true; sessionOutput.textContent = 'Session output is unavailable on the desktop.'; syncSelectedTask(currentSnapshot); return; }
        outputUnavailable = false;
        const chunk = typeof output.text === 'string' ? output.text : '';
        if (output.replaced) sessionOutput.textContent = '[Output was reset by the desktop.]\\n';
        if (output.gap) sessionOutput.textContent += '[Earlier output is unavailable.]\\n';
        if (chunk) { sessionOutput.textContent += chunk; sessionOutput.scrollTop = sessionOutput.scrollHeight; }
        outputCursor = output.cursor;
        if (output.hasMore && sameScope(capturedEpoch) && capturedPoll === outputPoll && selectedTask === target) { outputTimer = setTimeout(pollOutput, 0); return; }
      } catch (error) {
        if (pairingEnded(error)) endPairing();
        else if (!(error && error.stale) && sameScope(capturedEpoch) && selectedTask === target) sessionOutput.textContent += '\\n[Could not read newer output. Refresh to check the desktop.]';
      } finally {
        outputInFlight = false;
        if (sameScope(capturedEpoch) && capturedPoll === outputPoll && selectedTask === target && pageVisible) {
          outputTimer = setTimeout(pollOutput, 2000);
        } else if (sameScope(capturedEpoch) && selectedTask && selectedTask.sessionInstanceId && pageVisible) {
          // A task switch can happen while the prior output read is in flight. Its stale
          // completion must hand polling to the newly selected exact session.
          outputTimer = setTimeout(pollOutput, 0);
        }
      }
    }
    function operationLabel(kind) { return ({ create: 'Create task', start: 'Start', stop: 'Stop', input: 'Send input' })[kind] || 'Request'; }
    async function performAction(kind, task, extra) {
      if (!currentSnapshot || !snapshotProjectId(currentSnapshot) || !snapshotProjectToken(currentSnapshot) || !active()) return;
      if (kind === 'start' && !window.confirm('Tasks created on this phone run in the project’s shared checkout, not an isolated worktree. Start ' + (task.title || 'this task') + '?')) return;
      if (kind === 'stop' && !window.confirm('Stop ' + (task.title || 'this task') + '?')) return;
      const operationId = id();
      const entry = { id: operationId, projectId: snapshotProjectId(currentSnapshot), label: operationLabel(kind), at: Date.now() };
      rememberOperation(entry);
      if (kind === 'input') pendingInputDrafts.set(operationId, { projectId: entry.projectId, task, text: extra.text });
      const captured = epoch;
      mutationInFlight = true;
      setBusy(true); syncSelectedTask(currentSnapshot); announceOperation(entry.label + ' request ' + operationId.slice(0, 8) + ' is being sent…');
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
        if (status === 'unknown') { announceOperation(entry.label + ' outcome is unknown (operation ' + operationId.slice(0, 8) + '). Check the desktop before trying again.', true); return; }
        if (status === 'pending') { announceOperation(entry.label + ' is still pending (operation ' + operationId.slice(0, 8) + '). Its operation ID is retained for a status check.'); return; }
        if (status === 'failed' || status === 'superseded') { forgetOperation(operationId); announceOperation(entry.label + ' was not completed. Refresh before trying a new request.'); return; }
        if (status !== 'completed' && status !== 'completed_with_warning') throw unexpectedResponse();
        forgetOperation(operationId);
        announceOperation(entry.label + ' accepted. Refreshing tasks…');
        // A confirmed receipt, not the later snapshot, permits clearing this exact draft.
        if (kind === 'input' && selectedTask === task && inputText.value === extra.text) inputText.value = '';
        await loadSnapshot(snapshotProjectId(currentSnapshot), true);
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
        announceOperation(entry.label + ' outcome is unknown (operation ' + operationId.slice(0, 8) + '). Check the desktop before trying again.', true);
        if (pairingEnded(error)) endPairing();
      } finally {
        mutationInFlight = false;
        if (sameScope(captured)) { setBusy(false); syncSelectedTask(currentSnapshot); }
      }
    }
    function safeInput(value) {
      if (!value || value.length > 4096 || /[\\p{Cc}\\p{Cf}]/u.test(value)) return null;
      return value;
    }
    async function sendSessionInput(event) {
      event.preventDefault();
      const target = selectedTask;
      const content = safeInput(inputText.value);
      if (!target || !target.sessionInstanceId || !content) { announceOperation('Enter plain text to send. Control sequences are not supported.'); return; }
      await performAction('input', target, { text: content });
      if (selectedTask === target) syncSelectedTask(currentSnapshot);
    }
    async function createTask(event) {
      event.preventDefault();
      const form = new FormData(newTaskForm);
      const title = String(form.get('title') || '').trim();
      const prompt = String(form.get('prompt') || '').trim();
      if (!title || !prompt || !currentSnapshot) return;
      newTaskDialog.close();
      const taskCreatedAt = Date.now();
      await performAction('create', { taskId: null, taskCreatedAt, title, sessionInstanceId: null }, { taskId: id(), taskCreatedAt, title, prompt });
      newTaskForm.reset();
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
              inputText.value === inputDraft.text) inputText.value = '';
          if (status === 'completed' || status === 'completed_with_warning' || status === 'failed' || status === 'superseded') forgetOperation(item.id);
          else announceOperation(item.label + ' outcome is unknown (operation ' + item.id.slice(0, 8) + '). Check the desktop before trying again.', true);
        } catch (error) {
          if (!(error && error.stale)) announceOperation(item.label + ' outcome is unknown (operation ' + item.id.slice(0, 8) + '). Check the desktop before trying again.', true);
          if (pairingEnded(error)) { endPairing(); return; }
        }
      }
    }
    async function switchProject() {
      if (!projectSelect.value || projectSelect.value === snapshotProjectId(currentSnapshot)) return;
      const target = availableProjects.find(entry => entry.id === projectSelect.value);
      if (!target) return;
      epoch++; abortOutstanding(); closeSelectedTask(); pendingInputDrafts.clear(); currentProject = target; clearBoard(); announceOperation('Switching projects…');
      if (await loadSnapshot(target.id)) await reconcileOperations();
    }
    function disconnected(message, state = 'ended') {
      epoch++; abortOutstanding(); clearTimer('refresh'); clearTimer('output'); clearTimer('reconnect'); closeSelectedTask(true); clearBoard();
      announceConnection(message, state);
      warnPending(state === 'ended' ? 'Connection ended. Check any pending action on the desktop; it was not sent again.' : state === 'manual' ? 'Connection could not be verified. Check any pending action on the desktop before trying again.' : 'Reconnecting to Quarterdeck…');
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
        if (!currentProject) { clearBoard(); announceOperation('No available projects on this desktop.'); reconnectAttempt = 0; return; }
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
      else if (active()) void loadSnapshot(snapshotProjectId(currentSnapshot));
    };
    projectSelect.onchange = switchProject;
    newTask.onclick = () => newTaskDialog.showModal();
    cancelNewTask.onclick = () => newTaskDialog.close();
    newTaskForm.onsubmit = createTask;
    inputForm.onsubmit = sendSessionInput;
    inputText.oninput = () => syncSelectedTask(currentSnapshot);
    stopTask.onclick = () => { const task = selectedTask && snapshotTasks(currentSnapshot).find(item => taskId(item) === selectedTask.id); if (task) performAction('stop', task); };
    closeTask.onclick = closeSelectedTask;
    async function restoreSafeReads() {
      pageVisible = !document.hidden;
      if (!pageVisible || !active()) return;
      clearTimer('reconnect');
      await bootstrap();
      pollOutput();
    }
    document.addEventListener('visibilitychange', () => {
      pageVisible = !document.hidden;
      if (!pageVisible) { clearTimer('refresh'); clearTimer('output'); clearTimer('reconnect'); }
      else void restoreSafeReads();
    });
    window.addEventListener('pagehide', () => { pageVisible = false; epoch++; abortOutstanding(); clearTimer('refresh'); clearTimer('output'); clearTimer('reconnect'); });
    // pageshow fires when a bfcache entry is restored after pagehide. Reconnect only through
    // safe reads; a mutation's retained operation ID is observed, never replayed.
    window.addEventListener('pageshow', () => { void restoreSafeReads(); });
    return { connected, disconnected, reconcileOperations, loadSnapshot, bootstrap };
  })();
`;
}
