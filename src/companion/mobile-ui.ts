import type { RuntimeTaskIndicatorKind } from "../core/api/task-indicators.js";
import { APP_THEME_IDS } from "../core/app-themes.js";
import { ACTIVITY_GROUPS } from "../core/task-presentation.js";
import { mobileCardGestureJs } from "./mobile-card-gesture.js";
import { buildMobileLaunchViewJs } from "./mobile-launch-view.js";
import { buildMobileLiveSettingsJs } from "./mobile-live-settings-view.js";
import { buildMobileProjectIdentityJs } from "./mobile-project-icon.js";
import { buildMobileTaskCardColorJs } from "./mobile-task-card-color.js";
import { buildMobileTaskPageJs } from "./mobile-task-page-view.js";
import { buildMobileTaskStatusIconsJs } from "./mobile-task-status-icons.js";
import { buildMobileThreadViewJs } from "./mobile-thread-view.js";
import { buildMobileTrashViewJs } from "./mobile-trash-view.js";
import { buildMobileWorkspaceViewJs } from "./mobile-workspace-view.js";

const badges = {
	idle: ["Idle", "neutral"],
	running: ["Running", "running"],
	unconfirmed: ["Not confirmed running", "neutral"],
	approval_required: ["Waiting for approval", "attention"],
	response_pending: ["Response sent", "neutral"],
	interaction_unknown: ["Response outcome unknown", "error"],
	review_ready: ["Ready for review", "review"],
	needs_input: ["Waiting for input", "attention"],
	completed: ["Completed", "review"],
	error: ["Failed", "error"],
	stalled: ["Stalled", "review"],
	interrupted: ["Interrupted", "neutral"],
} satisfies Record<RuntimeTaskIndicatorKind, [string, string]>;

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
    const projectSelect = byId('project-select');
    const createProject = byId('new-task-project');
    const taskActions = byId('task-actions-dialog');
    const moreActions = byId('task-actions');
    let createScope = null;
    const board = byId('inbox');
    const activityView = byId('activity');
    const activityList = byId('activity-list');
    const activityStatus = byId('activity-status');
    const activityEmpty = byId('activity-empty');
    const homeNavigation = byId('home-navigation');
    const showActivity = byId('show-activity');
    const showProject = byId('show-project');
    const refreshActivity = byId('refresh-activity');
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
    const detailProject = byId('task-detail-project');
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
    let projectReadNotice = '';
    let selectedTask = null;
    let listActions = false;
    let homeScreen = 'activity';
    let threadOrigin = 'activity';
    let activityRows = [];
    let activityPartial = false;
    let activitySupported = true;
    let activityInFlight = null;
    let activityPending = false;
    let activityOpening = false;
    let activityRead = 0;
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
    let conversationGeneration = null;
    let conversationPoll = 0;
    let conversationInFlight = null;
    let returnRow = null;
    let inboxScroll = 0;
    let activityScroll = 0;
    let returnScreen = 'project';
    let mutationInFlight = false;
    let pageVisible = !document.hidden;
    let requestQueue = Promise.resolve();
    const aborters = new Set();
    const opStorageKey = 'quarterdeck-phone-pending-operations-v1';
    let pendingOperations = readPendingOperations();
    // Keep sent text and its original project token in memory across navigation, never in sessionStorage.
    const pendingInputDrafts = new Map();
    let pendingTrash = null;
    let pendingThreadBack = null;

    function id() { return crypto.randomUUID(); }
    function text(value) { const node = document.createTextNode(String(value ?? '')); return node; }
    function node(tag, label) { const result = document.createElement(tag); if (label !== undefined) result.textContent = String(label); return result; }
    function active() { return connection && connection.state !== 'ended'; }
    function commandsAvailable() { return active() && connection.state === 'connected'; }
    function projectReadable() { return commandsAvailable() && currentProjectAvailable; }
    // A discovery page or its focused task is never a complete command baseline.
    function projectCommandsAvailable() { return projectReadable() && currentSnapshot?.kind === 'snapshot'; }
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
    function sameProjectScope(captured, projectId, projectToken) {
      return sameScope(captured) && snapshotProjectId(currentSnapshot) === projectId && snapshotProjectToken(currentSnapshot) === projectToken;
    }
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
      clearHintCycle();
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
    function rememberOperation(operation) {
      pendingOperations = [...pendingOperations.filter(item => item.id !== operation.id), operation];
      if (pendingOperations.length > 12) pendingInputDrafts.delete(pendingOperations.shift().id);
      savePendingOperations();
    }
    function pendingForCurrentProject(item) {
      const inputDraft = pendingInputDrafts.get(item.id);
      return item.projectId === snapshotProjectId(currentSnapshot) && (!inputDraft || inputDraft.projectToken === snapshotProjectToken(currentSnapshot));
    }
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
          if (payload.operationId && payload.kind !== 'operation' &&
              (!projectCommandsAvailable() || !sameProjectScope(captured, payload.projectId, payload.projectToken))) throw stale();
          sent = true;
          const response = await connection.request(path, payload, controller.signal);
          if (!sameScope(captured)) throw stale();
          const body = await responseJson(response);
          if (!sameScope(captured)) throw stale();
          if (!response?.ok || body?.kind === 'error') {
            const error = new Error('Quarterdeck rejected the request.');
            error.status = response?.status;
            error.body = body;
            if (body?.kind === 'error' && body.code === 'not_paired') error.code = 'PHONE_PAIRING_ENDED';
            // Fence queued commands before the next exchange, not after a slower page read.
            if ((payload.kind === 'snapshot' || payload.kind === 'taskPage') && (snapshotTooLarge(error) || projectReadRejected(error)) &&
                sameProjectScope(captured, payload.projectId, payload.projectToken)) {
              currentProjectAvailable = false;
              setBusy(false);
            }
            throw error;
          }
          if (body?.kind === payload.kind && (payload.kind === 'projects' || payload.kind === 'snapshot' || payload.kind === 'taskPage' ||
              (payload.kind === 'activity' && body.theme !== undefined))) {
            document.documentElement.dataset.theme = ${JSON.stringify(APP_THEME_IDS)}.includes(body.theme) ? body.theme : 'mobile';
          }
          return { response, body };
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
    ${buildMobileLaunchViewJs()}
    ${buildMobileWorkspaceViewJs()}
    ${buildMobileTaskCardColorJs()}
    ${buildMobileProjectIdentityJs()}
    ${buildMobileTrashViewJs({ includeCardHelpers: false })}
    function projectList(snapshot) {
      const candidates = snapshot && (snapshot.projects || snapshot.availableProjects || snapshot.projectList);
      return Array.isArray(candidates) ? candidates.map(value => ({ id: value && (value.id || value.projectId), token: value && value.projectToken, name: value && (value.name || value.displayName || value.projectName) })).filter(value => typeof value.id === 'string' && typeof value.token === 'string') : [];
    }
    function snapshotProjectId(snapshot) { return snapshot && (snapshot.projectId || snapshot.project && snapshot.project.id || snapshot.selectedProjectId); }
    function snapshotProjectToken(snapshot) { return snapshot ? (snapshot.projectToken || snapshot.project && snapshot.project.projectToken) : currentProject && currentProject.token; }
    function snapshotProjectName(snapshot) { return snapshot && (snapshot.projectName || snapshot.project && (snapshot.project.name || snapshot.project.displayName)) || currentProject && currentProject.name; }
    function taskId(task) { return task && (task.taskId || task.id); }
    function taskCreatedAt(task) { return task && task.taskCreatedAt; }
    function taskSession(task) { return task && (task.sessionInstanceId || task.sessionId || null); }
    function taskLaunch(task) { return task && (task.launchId || null); }
    function taskColumn(task) { return task && task.columnId; }
    function canStart(task) { return !!(task && (task.canStart || task.actions && task.actions.start)); }
    function canStop(task) { return !!(task && (task.canStop || task.actions && task.actions.stop)); }
    function positiveCount(value) { return Number.isSafeInteger(value) && value > 0 ? value : 0; }
    function snapshotTasks(snapshot) { return snapshot?.kind === 'snapshot' && Array.isArray(snapshot.tasks) ? snapshot.tasks : []; }
    ${buildMobileTaskPageJs()}
    ${buildMobileLiveSettingsJs()}
    function renderProjectPicker(snapshot) {
      const projects = availableProjects.length ? [...availableProjects] : projectList(snapshot);
      const selectedId = snapshotProjectId(snapshot) || currentProject && currentProject.id;
      if (selectedId && !projects.some(entry => entry.id === selectedId) && currentProject) projects.unshift(currentProject);
      const changedToken = !!(currentProject && projects.some(entry => entry.id === selectedId && entry.token !== currentProject.token));
      const selectedProject = !changedToken && projects.find(entry => entry.id === selectedId);
      const selectedColor = selectedProject && projectColor(selectedId) || 'var(--phone-muted)';
      for (const picker of [projectSelect, createProject]) {
        picker.parentElement?.style?.setProperty('--phone-project-color', selectedColor);
        const options = projects.map(entry => {
          const option = node('option', entry.name || entry.id);
          option.value = entry.id;
          option.selected = !changedToken && entry.id === selectedId;
          return option;
        });
        if (changedToken) { const placeholder = node('option', 'Project changed · Choose project'); placeholder.value = ''; options.unshift(placeholder); }
        picker.replaceChildren(...options);
        picker.value = changedToken ? '' : selectedId || '';
        picker.disabled = mutationInFlight || !availableProjects.length;
      }
      projectSelect.title = changedToken ? 'Project changed · Choose project' : selectedProject ? selectedProject.name || selectedProject.id : 'Project';
    }
    function clearBoard() {
      projectReadNotice = '';
      currentSnapshot = null;
      board.hidden = true;
      projectSelect.disabled = true;
      projectSelect.replaceChildren(node('option', 'Connecting…'));
      projectSelect.title = 'Connecting…';
      for (const picker of [projectSelect, createProject]) picker.parentElement?.style?.removeProperty('--phone-project-color');
      createProject.disabled = true;
      createProject.replaceChildren(node('option', 'Loading…'));
      newTask.disabled = true;
      conversationList.replaceChildren(); inboxEmpty.textContent = ''; renderPageControls(null);
      syncTrashControls();
    }
    ${mobileCardGestureJs}
    const taskGroups = ${JSON.stringify(ACTIVITY_GROUPS)};
    function groupHeading(column, label, size) {
      const section = node('li'); section.className = 'conversation-section'; section.setAttribute('role', 'presentation');
      const heading = node('h3', label); heading.className = 'conversation-section-heading'; heading.dataset.column = column;
      const count = node('span', String(size)); count.className = 'conversation-section-count';
      count.setAttribute('aria-label', size + (size === 1 ? ' task' : ' tasks'));
      heading.append(count); section.append(heading); return section;
    }
    const renderedCards = new WeakMap();
    function cardKey(task, activity) {
      const scope = activity ? task : currentSnapshot;
      return JSON.stringify([snapshotProjectId(scope), snapshotProjectToken(scope), taskId(task), taskCreatedAt(task)]);
    }
    function renderGroupedTasks(list, tasks) {
      const activity = list === activityList;
      const prior = new Map(Array.from(list.children, row => [row.dataset.rowKey, row]));
      const ordered = [];
      let visibleCount = 0;
      for (const {id: column, label} of taskGroups) {
        const sectionTasks = tasks.filter(task => taskColumn(task) === column);
        if (!sectionTasks.length) continue;
        const key = column + ':' + sectionTasks.length;
        const heading = prior.get(key) || groupHeading(column, label, sectionTasks.length);
        heading.dataset.rowKey = key; ordered.push(heading); prior.delete(key);
        for (const task of sectionTasks) {
          const identity = cardKey(task, activity);
          ordered.push(taskRow(task, activity, identity, prior.get(identity)));
          prior.delete(identity);
        }
        visibleCount += sectionTasks.length;
      }
      for (const row of prior.values()) list.removeChild(row);
      // Moving a connected button through a fragment loses pointer capture and focus.
      // Leave the held (otherwise focused) row in place and order siblings around it.
      const focused = document.activeElement;
      const anchor = ordered.find(row => renderedCards.get(row)?.button.dataset.holding) || ordered.find(row => row.contains(focused));
      let before = null;
      for (let index = ordered.length - 1; index >= 0; index--) {
        const row = ordered[index];
        if (row !== anchor && (row.parentNode !== list || row.nextElementSibling !== before)) list.insertBefore(row, before);
        before = row;
      }
      if (focused && list.contains(focused) && document.activeElement !== focused) focused.focus({ preventScroll:true });
      return visibleCount;
    }
    function render(snapshot) {
      const feedback = byId('create-status');
      if (feedback.textContent === largeProjectNotice || (projectReadNotice && feedback.textContent === projectReadNotice)) feedback.textContent = '';
      projectReadNotice = '';
      currentSnapshot = snapshot;
      renderProjectPicker(snapshot);
      if (newTaskDialog.open) {
        if (snapshot.kind === 'taskPage') feedback.textContent = largeProjectNotice;
        else if (!createScope) prepareCreateScope();
        else syncLaunchAgent();
      }
      newTask.disabled = !projectCommandsAvailable() || !snapshotProjectId(snapshot) || !snapshotProjectToken(snapshot);
      renderPageControls(snapshot);
      inboxEmpty.textContent = renderGroupedTasks(conversationList, projectRows(snapshot)) ? '' : 'No tasks yet.';
      renderProjectIdentity(byId('trash-project-badge'), snapshotProjectName(snapshot), snapshotProjectId(snapshot));
      syncTrashControls();
      showHome();
      if (selectedTask) syncSelectedTask(snapshot);
    }
    ${buildMobileTaskStatusIconsJs()}
    function taskRow(task, activity, key, prior) {
      const row = prior || node('li');
      const card = renderedCards.get(row) || { button:node('button') };
      const title = card.button;
      if (!prior) {
        renderedCards.set(row, card);
        title.type = 'button'; title.className = 'phone-task-card phone-task-card--list conversation-row';
        row.dataset.rowKey = title.dataset.taskKey = key;
        row.append(title);
        bindCardGesture(title, actionsOnly => {
          const latest = card.task;
          if (selectedTask || !pageVisible || !row.parentNode || key !== cardKey(latest, activity)) return;
          if (activity) void openDiscoveryTask(latest, actionsOnly, true);
          else if (!board.hidden && projectRows(currentSnapshot).includes(latest)) {
            if (currentSnapshot.kind === 'taskPage') void openDiscoveryTask(latest, actionsOnly, false);
            else { threadOrigin = 'project'; selectTask(latest, actionsOnly); }
          }
        });
      }
      card.task = task;
      const display = JSON.stringify([task.title, task.projectName, task.indicator, task.pinned, task.hasUncommittedChanges, task.taskColor, task.branch, task.baseRef, task.shared]);
      if (card.display === display) return row;
      card.display = display;
      renderTaskCardColor(title, task);
      const { status, label } = renderTaskRowStatus(task.indicator);
      const content = node('span'); content.className = 'phone-task-content';
      const heading = node('span', task.title || 'Untitled task'); heading.className = 'phone-task-title';
      const meta = node('span'); meta.className = 'phone-task-meta';
      if (activity) {
        const projectLabel = node('span'); projectLabel.className = 'phone-project-badge phone-project-badge--compact';
        renderProjectIdentity(projectLabel, task.projectName, task.projectId);
        meta.append(projectLabel);
      }
      const workspace = node('span');
      const workspaceLabels = renderTaskWorkspace(workspace, task);
      if (workspaceLabels.length) meta.append(workspace);
      const titleRow = node('span'); titleRow.className = 'phone-task-title-row';
      const icons = node('span'); icons.className = 'phone-task-title-icons';
      const uncommitted = renderTaskRowUncommitted(task.hasUncommittedChanges);
      if (task.pinned === true) icons.append(renderTaskPin());
      icons.append(status);
      if (uncommitted) icons.append(uncommitted);
      titleRow.append(heading, icons);
      content.append(titleRow, meta);
      title.replaceChildren(content);
      const indicatorLabels = uncommitted ? [label, 'Uncommitted changes'] : [label];
      if (task.pinned === true) indicatorLabels.unshift('Pinned');
      title.setAttribute('aria-label', [...(activity ? [task.projectName] : []), heading.textContent, ...indicatorLabels, ...workspaceLabels].join(', '));
      return row;
    }
    function showHome() {
      const inThread = !!selectedTask && !listActions;
      homeNavigation.hidden = inThread || !activitySupported;
      activityView.hidden = inThread || !activitySupported || homeScreen !== 'activity';
      board.hidden = inThread || (!currentSnapshot && !!currentProject && !projectReadNotice) || (activitySupported && homeScreen !== 'project');
      inboxHeader.hidden = inThread;
      showActivity.setAttribute('aria-current', homeScreen === 'activity' ? 'page' : 'false');
      showProject.setAttribute('aria-current', homeScreen === 'project' ? 'page' : 'false');
    }
    function renderActivity() {
      const count = renderGroupedTasks(activityList, activityRows);
      activityEmpty.textContent = count || activityPartial ? '' : 'No recent activity.';
      activityStatus.textContent = activityPartial ? 'Partial activity' : '';
    }
    function activityUnsupported(error) {
      return error && (error.status === 400 || error.body && error.body.kind === 'error' && ['not_supported', 'unsupported_request'].includes(error.body.code));
    }
    async function readActivity() {
      if (!activitySupported || !pageVisible || !active()) return;
      if (activityInFlight) { activityPending = true; return; }
      const captured = epoch, read = ++activityRead;
      const flight = {}; activityInFlight = flight;
      try {
        const result = await request('/mobile', { kind:'activity' }, captured);
        if (!sameScope(captured) || read !== activityRead) return;
        const body = result.body;
        if (!record(body) || body.kind !== 'activity' || typeof body.partial !== 'boolean' || !Array.isArray(body.tasks) || body.tasks.length > 64 ||
            body.tasks.some(task => !validDiscoveryRow(task) || typeof task.projectId !== 'string' || typeof task.projectToken !== 'string' ||
              typeof task.projectName !== 'string' || (task.preview !== null && typeof task.preview !== 'string'))) throw unexpectedResponse();
        activityRows = body.tasks; activityPartial = body.partial;
        renderActivity(); showHome();
      } catch (error) {
        if (error && error.stale) return;
        if (pairingEnded(error)) { endPairing(); return; }
        activityRows = []; activityList.replaceChildren(); activityEmpty.textContent = '';
        if (activityUnsupported(error)) {
          activitySupported = false; homeScreen = 'project'; showHome();
          announceOperation('This desktop does not support Activity yet. Showing Project tasks.');
        } else {
          activityStatus.textContent = 'Activity unavailable';
        }
      } finally {
        if (activityInFlight === flight) {
          activityInFlight = null;
          if (activityPending) { activityPending = false; if (sameScope(captured)) void readActivity(); }
        }
      }
    }
    async function openDiscoveryTask(row, actionsOnly, activity) {
      const origin = activity ? 'activity' : 'project';
      if (!commandsAvailable() || mutationInFlight || activityOpening || pageLoading() || selectedTask || homeScreen !== origin) return;
      if (activity && (!activitySupported || !activityRows.includes(row))) return;
      const status = activity ? activityStatus : inboxEmpty;
      const scope = activity ? row : currentSnapshot;
      const target = availableProjects.find(item => item.id === scope.projectId && item.token === scope.projectToken);
      if (!target) { status.textContent = 'Project changed. Refresh ' + origin + '.'; return; }
      const captured = epoch;
      activityOpening = true;
      try {
        const knownPage = matchesProjectResponse(currentSnapshot, 'taskPage', target.id, target.token);
        const view = await readProjectView(target, captured, row, knownPage ? currentSnapshot.page : null);
        if (!sameScope(captured) || homeScreen !== origin || selectedTask || newTaskDialog.open || !pageVisible ||
            !availableProjects.some(item => item.id === target.id && item.token === target.token)) return;
        const exact = exactTask(view, row);
        if (!exact) { status.textContent = 'Task changed. Refresh ' + origin + '.'; return; }
        // Fence queued reads from the previous scope (including an older snapshot of this project).
        epoch++; abortOutstanding(); clearHintCycle();
        if (currentProject?.id !== target.id || currentProject.token !== target.token) {
          pendingTrash = null; resetLaunchOptions(); resetTrashView();
        }
        currentProject = target; currentProjectAvailable = true;
        render(view); scheduleSnapshot();
        threadOrigin = origin; activityScroll = activityView.scrollTop;
        selectTask(exact, actionsOnly);
        void reconcileOperations();
      } catch (error) {
        if (pairingEnded(error)) endPairing();
        else if (!error?.stale && sameScope(captured) && homeScreen === origin) {
          status.textContent = error.pageUnsupported ? pageUnsupportedNotice : error.body?.code === 'task_changed' ?
            'Task changed. Refresh ' + origin + '.' : 'Could not open task. Refresh ' + origin + ' and try again.';
        }
      } finally { activityOpening = false; }
    }
    function closeStopConfirmation(restoreFocus = false) {
      stopTarget = null;
      if (!stopConfirm.open) return;
      stopConfirm.close();
      stopTask.setAttribute('aria-expanded', 'false');
      if (restoreFocus && !stopTask.hidden) moreActions.focus();
    }
    function currentStopTarget() {
      if (!selectedTask || !currentSnapshot || !projectCommandsAvailable() || mutationInFlight) return null;
      const task = snapshotTasks(currentSnapshot).find(item => taskId(item) === selectedTask.id && taskCreatedAt(item) === selectedTask.taskCreatedAt);
      if (!task || !canStop(task) || !taskSession(task) || !taskLaunch(task) ||
          taskSession(task) !== selectedTask.sessionInstanceId || taskLaunch(task) !== selectedTask.launchId) return null;
      return { task, projectId:snapshotProjectId(currentSnapshot), projectToken:snapshotProjectToken(currentSnapshot),
        id:taskId(task), createdAt:taskCreatedAt(task), sessionId:taskSession(task), launchId:taskLaunch(task), title:task.title };
    }
    function setBusy(value) {
      const blocked = value || mutationInFlight;
      newTask.disabled = blocked || !projectCommandsAvailable() || !snapshotProjectId(currentSnapshot) || !snapshotProjectToken(currentSnapshot);
      projectSelect.disabled = blocked || !availableProjects.length;
      syncTrashControls();
      if (!value) syncSelectedTask(currentSnapshot);
    }
    function showRejectedProject(notice) {
      currentProjectAvailable = false;
      projectReadNotice = notice;
      // Retain an open thread and its draft without leaving stale list actions available.
      if (!selectedTask) currentSnapshot = null;
      conversationList.replaceChildren(); renderPageControls(null);
      inboxEmpty.textContent = notice;
      if (newTaskDialog.open) byId('create-status').textContent = notice;
      renderProjectPicker(currentSnapshot); showHome();
      reconnectAttempt = 0; clearTimer('reconnect');
      connection.state = 'connected'; announceConnection('Online', 'connected'); scheduleSnapshot();
    }
    async function loadSnapshot(projectId, quiet = false, page = null) {
      const captured = epoch, focus = selectedTask;
      setBusy(true);
      try {
        const target = projectId ? (currentProject?.id === projectId ? currentProject : availableProjects.find(entry => entry.id === projectId)) : currentProject;
        if (!target) throw new Error('Choose a project first.');
        let view;
        try { view = await readProjectView(target, captured, focus, page); }
        catch (error) {
          if (!sameScope(captured) || !focus || selectedTask !== focus || !error.focusChanged) throw error;
          // Only an explicit exact-task rejection, never absence from a page, retires the selection.
          view = await readTaskPage(target, captured, null, pageFor(target));
        }
        if (!sameScope(captured)) return false;
        if (view.kind === 'taskPage' && selectedTask && selectedTask !== focus) {
          scheduleSnapshot(); return false;
        }
        currentProject = target; currentProjectAvailable = true;
        const priorTask = selectedTask && exactTask(currentSnapshot, selectedTask);
        const nextTask = selectedTask && exactTask(view, selectedTask);
        const taskChanged = priorTask && nextTask && JSON.stringify([priorTask.indicator, priorTask.preview, priorTask.canInput, taskSession(priorTask), taskLaunch(priorTask)]) !==
          JSON.stringify([nextTask.indicator, nextTask.preview, nextTask.canInput, taskSession(nextTask), taskLaunch(nextTask)]);
        const reconnected = connection.state !== 'connected';
        connection.state = 'connected';
        render(view);
        reconnectAttempt = 0;
        clearTimer('reconnect');
        announceConnection('Online', 'connected');
        if (selectedTask && (reconnected || taskChanged)) scheduleConversation(0);
        if (!quiet) warnPending('');
        scheduleSnapshot();
        return view;
      } catch (error) {
        if (error && error.stale) return false;
        if (pairingEnded(error)) endPairing();
        else if (!sameScope(captured)) return false;
        else if (error.pageUnsupported || projectReadRejected(error)) {
          showRejectedProject(error.pageUnsupported ? pageUnsupportedNotice : projectRejectedNotice);
        } else {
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
        void reconcileProjects(); // Independent discovery watchdog, plus the bounded Activity read.
      }, pushEnabled ? 30000 : 5000);
    }
    function scheduleConversation(delay = pushEnabled ? 30000 : 4000) {
      clearTimer('conversation');
      if (pageVisible && commandsAvailable() && selectedTask && !listActions) conversationTimer = setTimeout(() => void pollConversation(), delay);
    }
    // One draft per exact task. Keep its original launch until the user explicitly reviews it.
    function draftKey(task) {
      return JSON.stringify([snapshotProjectId(currentSnapshot), snapshotProjectToken(currentSnapshot), taskId(task), task.taskCreatedAt]);
    }
    function sameDraftLaunch(draft, task) {
      return draft.sessionInstanceId === task.sessionInstanceId && draft.launchId === task.launchId;
    }
    function previousDraft() {
      const draft = selectedTask && drafts.get(draftKey(selectedTask));
      return draft && !sameDraftLaunch(draft, selectedTask) ? draft : null;
    }
    function restoreDraft() {
      const draft = drafts.get(draftKey(selectedTask));
      inputText.value = draft && sameDraftLaunch(draft, selectedTask) ? draft.text : '';
    }
    function saveDraft() {
      if (!selectedTask || previousDraft()) return;
      const key = draftKey(selectedTask);
      if (!inputText.value) { drafts.delete(key); return; }
      const { sessionInstanceId, launchId } = selectedTask;
      drafts.set(key, { sessionInstanceId, launchId, text:inputText.value });
    }
    function clearSentDraft(task, text) {
      const key = draftKey(task);
      const draft = drafts.get(key);
      if (draft && sameDraftLaunch(draft, task) && draft.text === text) drafts.delete(key);
      if (selectedTask && draftKey(selectedTask) === key && sameDraftLaunch(selectedTask, task) && inputText.value === text) inputText.value = '';
    }
    function unresolvedSend() { return pendingOperations.some(item => pendingForCurrentProject(item) && (item.label === 'Send message' || item.label === 'Send input')); }
    function selectTask(task, actionsOnly) {
      saveDraft(); closeStopConfirmation(); clearHintThread();
      const next = { id: taskId(task), taskCreatedAt: taskCreatedAt(task), sessionInstanceId: taskSession(task), launchId: taskLaunch(task), title: task.title || 'Untitled task', historyToken: actionsOnly ? null : id() };
      listActions = actionsOnly;
      returnScreen = threadOrigin;
      inboxScroll = board.scrollTop; returnRow = cardKey(next, false);
      if (!actionsOnly) {
        history.pushState({ companionThread: true, companionThreadToken:next.historyToken, companionOrigin:returnScreen }, '', location.pathname + location.search);
      }
      selectedTask = next;
      restoreDraft();
      conversationGeneration = null; conversationPoll++; conversationInFlight = null; conversationForcePending = false; clearTimer('conversation');
      conversationMessages.replaceChildren(); threadNote.textContent = 'Loading conversation…'; retryThread.hidden = true;
      showHome(); detail.hidden = actionsOnly;
      syncSelectedTask(currentSnapshot);
      if (!selectedTask) return;
      if (actionsOnly) { taskActions.showModal(); return; }
      void pollConversation();
      detailTitle.focus?.({ preventScroll:true });
    }
    function syncSelectedTask(snapshot) {
      if (!selectedTask || !snapshot) return;
      const task = exactTask(snapshot, selectedTask);
      if (!task) {
        if (pendingTrash && pendingTrash.projectId === snapshotProjectId(snapshot) &&
            pendingTrash.projectToken === snapshotProjectToken(snapshot) && pendingTrash.id === selectedTask.id &&
            pendingTrash.createdAt === selectedTask.taskCreatedAt) {
          // A missing task cannot remain actionable while its Trash receipt is uncertain.
          closeSelectedTask(); announceOperation('Task moved or unavailable. Check action status before trying again.', true); return;
        }
        closeSelectedTask(); announceOperation('This task is no longer available.'); return;
      }
      renderLaunchSummary(task);
      byId('actions-task-name').textContent = task.title || 'Untitled task';
      renderTaskCardColor(byId('actions-task-reference'), task);
      renderTaskWorkspace(byId('actions-task-workspace'), task);
      const sessionInstanceId = taskSession(task);
      detailTitle.textContent = task.title || 'Untitled task';
      detailTitle.title = detailTitle.textContent;
      const projectName = snapshotProjectName(snapshot) || 'Project';
      renderProjectIdentity(detailProject, projectName, snapshotProjectId(snapshot));
      renderProjectIdentity(byId('actions-project'), projectName, snapshotProjectId(snapshot));
      const presentation = task.indicator && PHONE_BADGES[task.indicator];
      const working = task.indicator === 'running' && projectReadable();
      const waitingCount = positiveCount(task.delegation && task.delegation.waitingForUserCount);
      const activeCount = positiveCount(task.delegation && task.delegation.activeBackgroundCount);
      const delegationText = waitingCount ? waitingCount + ' subagent' + (waitingCount === 1 ? ' needs' : 's need') + ' input' :
        working && activeCount ? activeCount + ' subagent' + (activeCount === 1 ? '' : 's') : '';
      const statusText = presentation ? presentation[0] : 'Not started';
      if (detailState.textContent !== statusText) detailState.textContent = statusText;
      workingIndicator.hidden = !projectReadable() || !delegationText;
      workingIndicator.dataset.attention = String(waitingCount > 0);
      if (workingLabel.textContent !== delegationText) workingLabel.textContent = delegationText;
      detailState.dataset.tone = presentation ? presentation[1] : 'neutral';
      if (sessionInstanceId !== selectedTask.sessionInstanceId || taskLaunch(task) !== selectedTask.launchId) {
        saveDraft();
        closeLiveSettings();
        selectedTask = { id: taskId(task), taskCreatedAt: taskCreatedAt(task), sessionInstanceId, launchId: taskLaunch(task), title: task.title || 'Untitled task', historyToken:selectedTask.historyToken };
        restoreDraft();
        conversationGeneration = null; conversationPoll++; conversationInFlight = null; conversationForcePending = false; clearTimer('conversation'); conversationMessages.replaceChildren();
        threadNote.textContent = previousDraft() ? '' : 'New session'; retryThread.hidden = true;
        scheduleConversation(0);
      }
      const liveSession = !!sessionInstanceId && !!taskLaunch(task) && projectCommandsAvailable();
      const canReply = liveSession && task.canInput === true;
      const replacedDraft = !!previousDraft();
      const sendPending = unresolvedSend();
      const inputAvailable = canReply && !mutationInFlight && !replacedDraft && !sendPending;
      inputText.disabled = !inputAvailable; sendInput.disabled = !inputAvailable || !safeInput(inputText.value);
      reviewDraft.hidden = !replacedDraft;
      reviewDraft.disabled = sendPending;
      startTask.hidden = !canStart(task); startTask.disabled = !canStart(task) || !projectCommandsAvailable() || mutationInFlight;
      stopTask.hidden = !canStop(task); stopTask.disabled = !(liveSession && canStop(task) && !mutationInFlight);
      syncLiveSettings();
      threadActions.hidden = reviewDraft.hidden && startTask.hidden;
      if (stopTarget && !sameStopTarget(stopTarget, currentStopTarget())) closeStopConfirmation();
      else if (stopTask.hidden) closeStopConfirmation();
      let help = '';
      if (sendPending) help = 'Check send status.';
      else if (replacedDraft) help = 'Session changed. Review your draft.';
      else if (!currentProjectAvailable) help = projectReadNotice || 'Project temporarily unavailable. Retrying…';
      else if (snapshot.kind === 'taskPage') help = largeProjectNotice;
      else if (commandsAvailable()) {
        if (!canReply && task.indicator === 'approval_required') help = 'Review the pending approval request.';
        else if (!canReply && task.indicator === 'interaction_unknown') help = 'Response outcome unknown. Verify delivery before retrying.';
        else if (canReply && inputText.value && !safeInput(inputText.value)) help = 'Use plain text without control characters (up to 4,096 characters).';
      }
      if (composerHelp.textContent !== help) composerHelp.textContent = help;
      syncTrashControls();
    }
    function closeSelectedTask() {
      listActions = false;
      if (taskActions.open) taskActions.close();
      closeLiveSettings();
      const wasThread = !!selectedTask;
      saveDraft(); closeStopConfirmation(); clearHintThread(); selectedTask = null; conversationPoll++; conversationInFlight = null; conversationForcePending = false; clearTimer('conversation'); detail.hidden = true;
      if (wasThread) homeScreen = returnScreen;
      showHome(); inputText.value = '';
      renderLaunchSummary(null); syncTrashControls();
      board.scrollTop = inboxScroll; activityView.scrollTop = activityScroll;
      if (returnRow) {
        const list = returnScreen === 'activity' ? activityList : conversationList;
        const row = Array.from(list.querySelectorAll('button')).find(item => item.dataset.taskKey === returnRow);
        row?.focus?.({ preventScroll:true });
      }
    }
    function sameStopTarget(left, right) {
      return !!right && left.projectId === right.projectId && left.projectToken === right.projectToken &&
        left.id === right.id && left.createdAt === right.createdAt &&
        left.sessionId === right.sessionId && left.launchId === right.launchId && left.title === right.title;
    }
    function conversationFallback(target, fallback = [], unavailable = true) {
      const scrollTop = threadScroller.scrollTop;
      conversationMessages.replaceChildren();
      const task = exactTask(currentSnapshot, target);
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
      if (listActions) return;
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
    function operationLabel(kind) { return ({ create: 'Save task', start: 'Start', stop: 'Stop agent', input: 'Send message', trash: 'Move to Trash', restore: 'Restore task' })[kind] || 'Request'; }
    function closeTrashedTask(target) {
      if (!sameProjectScope(target.epoch, target.projectId, target.projectToken)) return;
      if (selectedTask) {
        if (selectedTask.id !== target.id || selectedTask.taskCreatedAt !== target.createdAt ||
            selectedTask.historyToken !== target.historyToken) return;
        // Close synchronously: the authoritative snapshot may arrive before async popstate.
        closeSelectedTask();
      }
      if (target.historyToken && history.state?.companionThreadToken === target.historyToken) {
        pendingThreadBack = target.historyToken;
        history.back();
      }
    }
    async function performAction(kind, task, extra) {
      if (!currentSnapshot || !snapshotProjectId(currentSnapshot) || !snapshotProjectToken(currentSnapshot) || !projectCommandsAvailable() || mutationInFlight) return;
      const captured = epoch, projectId = snapshotProjectId(currentSnapshot), projectToken = snapshotProjectToken(currentSnapshot);
      if (kind === 'trash' || kind === 'restore') {
        if (!currentSnapshot.trashEnabled || !extra || !Number.isSafeInteger(extra.expectedRevision) ||
            extra.expectedRevision !== currentSnapshot.revision || !taskId(task) || !Number.isSafeInteger(taskCreatedAt(task)) ||
            pendingOperations.some(item => item.projectId === projectId &&
              (item.label === operationLabel('trash') || item.label === operationLabel('restore')))) return;
        if (kind === 'trash') {
          const current = snapshotTasks(currentSnapshot).find(item => taskId(item) === taskId(task) && taskCreatedAt(item) === taskCreatedAt(task));
          if (!current || !['in_progress', 'review'].includes(taskColumn(current)) || taskColumn(current) !== taskColumn(task) ||
              taskSession(current) !== taskSession(task) || taskLaunch(current) !== taskLaunch(task) ||
              !selectedTask || selectedTask.id !== taskId(task) || selectedTask.taskCreatedAt !== taskCreatedAt(task)) return;
        }
      }
      const operationId = id();
      const entry = { id: operationId, projectId, label: operationLabel(kind), at: Date.now() };
      if (kind === 'trash') pendingTrash = { epoch:captured, projectId, projectToken, id:taskId(task), createdAt:taskCreatedAt(task), historyToken:selectedTask.historyToken, operationId };
      rememberOperation(entry);
      if (kind === 'input') pendingInputDrafts.set(operationId, { projectToken, task, text: extra.text });
      mutationInFlight = true;
      setBusy(true); syncSelectedTask(currentSnapshot); announceOperation(entry.label + '…');
      try {
        const common = { kind, projectId, projectToken, operationId };
        const exactTask = { taskId: taskId(task), taskCreatedAt: taskCreatedAt(task) };
        const payload = kind === 'create'
          ? { ...common, ...exactTask, expectedRevision: currentSnapshot.revision, title: task.title || null, prompt: task.prompt, ...(task.launch ? { launch:task.launch } : {}), ...(task.workspace ? { workspace:task.workspace } : {}) }
          : kind === 'start'
            ? { ...common, ...exactTask, expectedRevision: currentSnapshot.revision }
            : kind === 'trash'
              ? { ...common, ...exactTask, expectedRevision: extra.expectedRevision, sourceColumnId:task.columnId, sessionInstanceId:taskSession(task), launchId:taskLaunch(task) }
              : kind === 'restore'
                ? { ...common, ...exactTask, expectedRevision: extra.expectedRevision }
                : kind === 'stop'
                  ? { ...common, ...exactTask, sessionInstanceId: taskSession(task), launchId: taskLaunch(task) }
                  : { ...common, ...exactTask, sessionInstanceId: taskSession(task), launchId: taskLaunch(task), text: extra.text, intent: 'submit', ...(extra.text.includes('\\n') ? { multiline: true } : {}) };
        const result = await request('/mobile', payload, captured);
        if (!sameProjectScope(captured, projectId, projectToken)) return;
        if (!matchesOperationResponse(result.body, 'mutation', projectId, projectToken, operationId)) throw unexpectedResponse();
        const operation = result.body.operation;
        const status = operation.status;
        if (status === 'unknown') { announceOperation(entry.label + ' status unknown. Check status before retrying.', true); return; }
        if (status === 'pending') { announceOperation(entry.label + ' is still pending (operation ' + operationId.slice(0, 8) + '). Its operation ID is retained for a status check.'); return; }
        if (status === 'failed' || status === 'superseded') {
          forgetOperation(operationId);
          if (pendingTrash?.operationId === operationId) pendingTrash = null;
          announceOperation(entry.label + ' was not completed. Check the task before trying again.'); return;
        }
        if (status !== 'completed' && status !== 'completed_with_warning') throw unexpectedResponse();
        forgetOperation(operationId);
        if (kind === 'trash' && pendingTrash?.operationId === operationId) { closeTrashedTask(pendingTrash); pendingTrash = null; }
        announceOperation(entry.label + ' accepted.');
        operationStatus.className = 'operation-confirmed';
        // A confirmed receipt, not the later snapshot, permits clearing this exact draft.
        if (kind === 'input') clearSentDraft(task, extra.text);
        const refreshed = await loadSnapshot(common.projectId, true);
        if (selectedTask) scheduleConversation(0);
        return { status, refreshed:refreshed?.kind === 'snapshot' && refreshed === currentSnapshot };
      } catch (error) {
        if (error && error.stale) {
          if (error.notSent) forgetOperation(operationId);
          if (pendingTrash?.operationId === operationId && error.notSent) pendingTrash = null;
          return;
        }
        if (error && error.notSent) {
          forgetOperation(operationId);
          if (pendingTrash?.operationId === operationId) pendingTrash = null;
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
      if (!value || !value.trim() || value.length > 4096 || /[\\p{Cc}\\p{Cf}]/u.test(value.replaceAll('\\n', ''))) return null;
      return value;
    }
    async function sendSessionInput(event) {
      event.preventDefault();
      if (inputText.disabled) return;
      const target = selectedTask;
      const content = safeInput(inputText.value);
      if (!target || !target.sessionInstanceId || !content) { announceOperation('Enter plain text without control characters to send.'); return; }
      if (unresolvedSend()) { announceOperation('Check the earlier send status.', true); return; }
      await performAction('input', target, { text: content });
      if (selectedTask === target) syncSelectedTask(currentSnapshot);
    }
    async function createTask(event) {
      event.preventDefault();
      if (mutationInFlight) return;
      const feedback = byId('create-status');
      if (projectReadNotice) { feedback.textContent = projectReadNotice; return; }
      if (currentSnapshot?.kind === 'taskPage') { feedback.textContent = largeProjectNotice; return; }
      if (!projectCommandsAvailable() || !currentSnapshot) { feedback.textContent = 'Waiting for the project to reconnect.'; return; }
      if (pendingOperations.some(item => item.projectId === snapshotProjectId(currentSnapshot) && item.label === operationLabel('create'))) {
        feedback.textContent = 'Check the previous save on desktop before creating another task.'; return;
      }
      const startNow = event.submitter === byId('create-task');
      const form = new FormData(newTaskForm);
      const title = String(form.get('title') || '').trim();
      const prompt = String(form.get('prompt') || '').trim();
      if (!title || !prompt) { feedback.textContent = 'Enter a title and instructions.'; return; }
      if (createScope && (!sameProjectScope(createScope.epoch, createScope.id, createScope.token) || createProject.value !== createScope.id)) {
        feedback.textContent = 'Project changed. Close and reopen New task to review the settings.'; return;
      }
      const workspace = readWorkspaceChoice();
      if (workspace === null) { feedback.textContent = 'Check the project and workspace before saving.'; return; }
      const launch = readLaunchChoice();
      if (launch === null) { feedback.textContent = 'Choose an available agent, model and thinking level before saving.'; return; }
      const captured = epoch;
      const projectId = snapshotProjectId(currentSnapshot), token = snapshotProjectToken(currentSnapshot);
      const revision = currentSnapshot.revision;
      const created = { taskId:id(), taskCreatedAt:Date.now(), title, prompt, ...(launch ? { launch } : {}), ...(workspace ? { workspace } : {}) };
      const controls = ['create-task','save-task','cancel-new-task','new-task-name','new-task-prompt','new-task-project'].map(byId);
      feedback.textContent = 'Saving…';
      for (const control of controls) control.disabled = true;
      let receipt;
      try { receipt = await performAction('create', created); }
      finally { for (const control of controls) control.disabled = false; }
      if (!sameScope(captured) || !receipt) { feedback.textContent = 'Save not confirmed. Check the task on desktop before trying again.'; return; }
      newTaskDialog.close(); newTaskForm.reset(); resetLaunchOptions(); feedback.textContent = '';
      if (!startNow) return;
      // A later status reconciliation must never trigger Start. Even an intervening edit
      // to the same card could change the instructions, so require the exact next revision.
      const task = snapshotTasks(currentSnapshot).find(item => taskId(item) === created.taskId && taskCreatedAt(item) === created.taskCreatedAt);
      if (receipt.status !== 'completed' || !receipt.refreshed || !pageVisible || !projectCommandsAvailable() ||
          !sameProjectScope(captured, projectId, token) ||
          currentSnapshot.revision !== revision + 1 || !canStart(task)) {
        announceOperation('Task saved. Start was not sent. Check the task before starting it.'); return;
      }
      await performAction('start', task);
    }
    async function reconcileOperations() {
      const projectId = snapshotProjectId(currentSnapshot);
      const projectToken = snapshotProjectToken(currentSnapshot);
      const candidates = pendingOperations.filter(pendingForCurrentProject);
      for (const item of candidates) {
        const captured = epoch;
        try {
          const result = await request('/mobile', { kind: 'operation', projectId, projectToken, operationId: item.id }, captured);
          if (!sameProjectScope(captured, projectId, projectToken)) return;
          if (!matchesOperationResponse(result.body, 'operation', projectId, projectToken, item.id)) throw unexpectedResponse();
          const status = result.body.operation.status;
          const inputDraft = pendingInputDrafts.get(item.id);
          if ((status === 'completed' || status === 'completed_with_warning') && inputDraft) clearSentDraft(inputDraft.task, inputDraft.text);
          if (status === 'completed' || status === 'completed_with_warning' || status === 'failed' || status === 'superseded') {
            forgetOperation(item.id);
            syncTrashControls();
            if (pendingTrash?.operationId === item.id) {
              if (status === 'completed' || status === 'completed_with_warning') closeTrashedTask(pendingTrash);
              pendingTrash = null;
            }
          } else announceOperation(item.label + ' status unknown. Check status before retrying.', true);
        } catch (error) {
          if (!(error && error.stale)) announceOperation(item.label + ' status unknown. Check status before retrying.', true);
          if (pairingEnded(error)) { endPairing(); return; }
        }
      }
      if (!pendingOperations.some(pendingForCurrentProject) && operationStatus.className === 'operation-unknown') announceOperation('');
      syncSelectedTask(currentSnapshot);
    }
    function prepareCreateScope() {
      createScope = { epoch, id:snapshotProjectId(currentSnapshot), token:snapshotProjectToken(currentSnapshot) };
      createProject.value = createScope.id;
      byId('create-status').textContent = '';
      openLaunchOptions();
    }
    async function switchProject(picker) {
      if (mutationInFlight || !picker.value) return;
      const target = availableProjects.find(entry => entry.id === picker.value);
      if (!target || target.id === currentProject?.id && target.token === currentProject.token) return;
      createScope = null;
      if (newTaskDialog.open) byId('create-status').textContent = 'Loading project…';
      epoch++; abortOutstanding(); clearHintCycle(); closeSelectedTask(); pendingTrash = null; resetLaunchOptions(); resetTrashView(); currentProject = target; currentProjectAvailable = false; clearBoard(); announceOperation('Switching projects…');
      if (await loadSnapshot(target.id)) await reconcileOperations();
    }
    function disconnected(message, state = 'ended') {
      epoch++; abortOutstanding(); bootstrapInFlight = null; bootstrapNegotiating = false; resubscribePending = false;
      conversationInFlight = null; conversationForcePending = false; conversationPoll++; reconcileOnResume = false;
      pushEnabled = false; clearHintCycle(); clearHintThread();
      clearTimer('refresh'); clearTimer('conversation'); clearTimer('reconnect'); closeStopConfirmation();
      if (taskActions.open) taskActions.close();
      closeLiveSettings(); interruptLaunchRead();
      if (state === 'ended') { listActions = false; activityRows = []; activityRead++; activityPending = false; activityList.replaceChildren(); activityView.hidden = true; homeNavigation.hidden = true; currentProjectAvailable = false; drafts.clear(); pendingInputDrafts.clear(); inputText.value = ''; newTaskForm.reset(); resetLaunchOptions(); resetTrashView(); pendingTrash = null; if (newTaskDialog.open) newTaskDialog.close(); selectedTask = null; conversationMessages.replaceChildren(); detail.hidden = true; currentSnapshot = null; board.hidden = true; availableProjects = []; clearBoard(); }
      else { saveDraft(); announceConnection(message, state); if (state === 'reconnecting') scheduleReadRecovery(); syncSelectedTask(currentSnapshot); return; }
      announceConnection(message, state);
      document.documentElement.dataset.theme = 'mobile';
      warnPending('Pairing ended. Scan a new code.');
    }
    async function readProjects(captured, negotiate = false) {
      let result;
      if (negotiate) {
        try {
          result = await request('/mobile', { kind:'projects', push:true }, captured);
          pushEnabled = true; // A successful extended read is the capability acknowledgement.
        } catch (error) {
          if (pairingEnded(error) || !(activityUnsupported(error) || error?.status === 403) || !sameScope(captured)) throw error;
          result = await request('/mobile', { kind:'projects' }, captured); // Legacy read-only fallback, once.
          pushEnabled = false;
        }
      } else result = await request('/mobile', { kind:'projects' }, captured);
      if (!record(result.body) || result.body.kind !== 'projects' || !Array.isArray(result.body.projects)) throw unexpectedResponse();
      return result.body;
    }
    function adoptProjects(body) {
      const projects = projectList(body);
      const prior = currentProject && projects.find(entry => entry.id === currentProject.id && entry.token === currentProject.token);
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
      projectSelect.replaceChildren(node('option', 'No projects available'));
      projectSelect.title = 'No projects available';
      inboxEmpty.textContent = 'No projects yet. Add one on desktop.';
      return false;
    }
    async function reconcileProjects() {
      if (!pageVisible || !commandsAvailable() || bootstrapInFlight) { scheduleSnapshot(); return; }
      const captured = epoch;
      try {
        const projects = await readProjects(captured);
        if (!sameScope(captured) || !pageVisible) return;
        if (!adoptProjects(projects)) { void readActivity(); scheduleSnapshot(); return; }
        await loadSnapshot(currentProject.id, true);
        if (homeScreen === 'activity') void readActivity();
      } catch (error) {
        if (pairingEnded(error)) endPairing();
        else if (!(error && error.stale)) recoverSafeReads();
      }
    }
    function requestHintThread(trailing = false) {
      if (!selectedTask || !pageVisible || !projectReadable()) return false;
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
          if (captured === epoch && selectedTask === target && pageVisible && projectReadable()) requestHintThread();
        }, Math.max(1, lastHintThreadReadAt + 5000 - now));
      }
      return false;
    }
    function dirty() {
      if (!pushEnabled || !pageVisible || !commandsAvailable()) return;
      if (hintCycle) {
        // Only hints before the leading read starts are covered by that read. Coalesce
        // everything after it starts, including the trailing delay, into one more cycle.
        if (hintCycle.started) hintCycle.pending = true;
        return;
      }
      const cycle = { epoch, started:false, pending:false, waitingForBootstrap:false, leadingThreadRead:false };
      hintCycle = cycle;
      hintTimer = setTimeout(() => void reconcileHint(cycle, false), 80);
    }
    async function reconcileHint(cycle, late) {
      if (hintCycle !== cycle || cycle.epoch !== epoch || !pageVisible || !pushEnabled || !commandsAvailable()) return;
      if (bootstrapInFlight) { cycle.waitingForBootstrap = true; return; }
      const captured = epoch;
      try {
        if (late) {
          // Check for a same-state reply without repeating the all-project or board read.
          requestHintThread(cycle.leadingThreadRead);
          return;
        }
        cycle.started = true;
        cycle.pending = false;
        if (!currentProject) {
          const projects = await readProjects(captured);
          if (!sameScope(captured) || hintCycle !== cycle || !pageVisible) return;
          if (!adoptProjects(projects)) { scheduleSnapshot(); return; }
        }
        // A dirty hint refreshes the known page directly. The independent watchdog
        // still checks for a complete snapshot so a smaller project becomes writable.
        const page = currentSnapshot?.kind === 'taskPage' && !projectReadNotice ? pageFor(currentProject) : null;
        const loaded = await loadSnapshot(currentProject.id, true, page);
        if (hintCycle !== cycle || !pageVisible) return;
        if (homeScreen === 'activity') void readActivity();
        if (loaded && selectedTask) cycle.leadingThreadRead = requestHintThread();
      } catch (error) {
        if (pairingEnded(error)) endPairing();
        else if (!(error && error.stale) && hintCycle === cycle) recoverSafeReads();
      } finally {
        if (hintCycle !== cycle) return;
        if (!pageVisible || !pushEnabled || !commandsAvailable()) { clearHintCycle(); return; }
        if (!late) lateHintTimer = setTimeout(() => void reconcileHint(cycle, true), 2500);
        else {
          clearHintCycle();
          if (cycle.pending) dirty();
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
          void readActivity(); scheduleSnapshot(); return;
        }
        const loaded = await loadSnapshot(currentProject.id);
        if (!loaded) { if (homeScreen === 'activity') void readActivity(); return; }
        resumeTrashList(captured);
        reconnectAttempt = 0;
        await reconcileOperations();
        if (homeScreen === 'activity') void readActivity();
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
    refreshActivity.onclick = () => void readActivity();
    showActivity.onclick = () => {
      if (!activitySupported || homeScreen === 'activity' || selectedTask) return;
      homeScreen = 'activity'; history.pushState({ companionScreen:'activity' }, '', location.pathname + location.search);
      showHome(); void readActivity();
    };
    showProject.onclick = () => {
      if (homeScreen === 'project' || selectedTask) return;
      homeScreen = 'project'; history.pushState({ companionScreen:'project' }, '', location.pathname + location.search);
      showHome();
    };
    projectSelect.onchange = () => switchProject(projectSelect);
    createProject.onchange = () => switchProject(createProject);
    newTask.onclick = () => { if (projectCommandsAvailable()) { prepareCreateScope(); newTaskDialog.showModal(); } };
    // A close can hand off to another sheet. Wait until the whole chain is dismissed.
    const actionSheets = [taskActions, stopConfirm, trashDialog, liveDialog];
    for (const sheet of actionSheets) sheet.addEventListener('close', () => {
      Promise.resolve().then(() => {
        if (listActions && !actionSheets.some(dialog => dialog.open)) closeSelectedTask();
      });
    });
    moreActions.onclick = () => { if (selectedTask && !taskActions.open) taskActions.showModal(); };
    byId('close-task-actions').onclick = () => taskActions.close();
    newTaskDialog.oncancel = event => { if (mutationInFlight) event.preventDefault(); };
    cancelNewTask.onclick = () => newTaskDialog.close();
    newTaskForm.onsubmit = createTask;
    inputForm.onsubmit = sendSessionInput;
    inputText.oninput = () => { saveDraft(); syncSelectedTask(currentSnapshot); };
    threadScroller.onscroll = () => { if (atEnd(threadScroller)) jumpLatest.hidden = true; };
    jumpLatest.onclick = () => { threadScroller.scrollTop = threadScroller.scrollHeight; jumpLatest.hidden = true; };
    document.addEventListener('pointerdown', event => {
      if (stopConfirm.open && !stopConfirm.contains(event.target) && !stopTask.contains(event.target)) closeStopConfirmation();
    });
    document.addEventListener('keydown', event => { if (event.key === 'Escape') closeStopConfirmation(true); });
    retryThread.onclick = () => { retryThread.hidden = true; void pollConversation(); };
    reviewDraft.onclick = () => {
      const draft = previousDraft();
      if (!draft || unresolvedSend()) return;
      drafts.delete(draftKey(selectedTask));
      inputText.value = draft.text;
      saveDraft(); syncSelectedTask(currentSnapshot); inputText.focus?.();
    };
    startTask.onclick = () => { const task = selectedTask && exactTask(currentSnapshot, selectedTask); if (canStart(task)) void performAction('start', task); };
    stopTask.onclick = () => {
      if (stopTask.disabled) return;
      stopTarget = currentStopTarget();
      if (!stopTarget) { closeStopConfirmation(true); return; }
      if (taskActions.open) taskActions.close();
      byId('stop-confirm-title').textContent = stopTarget.title || 'Untitled task';
      renderProjectIdentity(byId('stop-confirm-project'), snapshotProjectName(currentSnapshot), snapshotProjectId(currentSnapshot));
      renderTaskCardColor(byId('stop-confirm-task'), stopTarget.task);
      stopConfirm.showModal();
      stopTask.setAttribute('aria-expanded', 'true');
      cancelStop.focus();
    };
    stopConfirm.oncancel = event => { event.preventDefault(); closeStopConfirmation(true); };
    cancelStop.onclick = () => closeStopConfirmation(true);
    confirmStop.onclick = () => {
      const target = currentStopTarget();
      const allowed = stopTarget && sameStopTarget(stopTarget, target) && !stopTask.disabled;
      closeStopConfirmation(true);
      if (allowed) void performAction('stop', target.task);
    };
    closeTask.onclick = () => { if (history.state && history.state.companionThread) history.back(); else closeSelectedTask(); };
    window.addEventListener('popstate', () => {
      if (pendingThreadBack !== null) { pendingThreadBack = null; return; }
      if (selectedTask) closeSelectedTask();
      else if (activitySupported) {
        homeScreen = history.state?.companionScreen === 'project' ? 'project' : 'activity';
        showHome();
      }
    });
    async function restoreSafeReads() {
      pageVisible = !document.hidden;
      if (!pageVisible || !active()) return;
      clearTimer('reconnect');
      // An in-flight bootstrap may already have scheduled discovery before the page hid,
      // then paused to check an operation receipt. Restore its watchdog without a second flight.
      if (bootstrapInFlight) scheduleSnapshot();
      else await bootstrap();
      void pollConversation(pushEnabled);
    }
    document.addEventListener('visibilitychange', () => {
      pageVisible = !document.hidden;
      if (!pageVisible) {
        suspendTrashView();
        clearHintCycle(); clearHintThread(); clearTimer('refresh'); clearTimer('conversation'); clearTimer('reconnect');
      } else void restoreSafeReads();
    });
    window.addEventListener('pagehide', () => {
      pageVisible = false; epoch++; abortOutstanding(); bootstrapInFlight = null; bootstrapNegotiating = false;
      resubscribePending = false; reconcileOnResume = false; conversationInFlight = null; conversationForcePending = false; conversationPoll++;
      pushEnabled = false; activityRead++; activityPending = false; clearHintCycle(); clearHintThread(); closeStopConfirmation(); closeLiveSettings(); interruptLaunchRead();
      suspendTrashView({ restoreList:true });
      clearTimer('refresh'); clearTimer('conversation'); clearTimer('reconnect');
    });
    // pageshow fires when a bfcache entry is restored after pagehide. Reconnect only through
    // safe reads; a mutation's retained operation ID is observed, never replayed.
    window.addEventListener('pageshow', () => { void restoreSafeReads(); });
    return { connected, disconnected, dirty, resumed, reconcileOperations, loadSnapshot, bootstrap };
  })();
`;
}
