import { buildMobileProjectIdentityJs, mobileProjectIcon } from "./mobile-project-icon.js";
import { mobileRefreshIcon } from "./mobile-refresh-icon.js";
import { buildMobileTaskCardColorJs } from "./mobile-task-card-color.js";
import { mobileTaskIcon } from "./mobile-task-icon.js";
import { buildMobileWorkspaceViewJs } from "./mobile-workspace-view.js";

// Relay-only Trash controls. The runtime owns lifecycle effects and durable task state.
const trashIcon = `<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v6m4-6v6"/></svg>`;
const backIcon = `<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>`;

/** Insert with the relay inbox controls. */
export const mobileTrashButtonHtml = `<button id="open-trash" type="button" aria-label="Trash" title="Trash" aria-haspopup="dialog" aria-controls="trash-dialog" disabled hidden>${trashIcon}<span>Trash</span></button>`;

/** Insert in the host-owned task actions dialog. */
export const mobileTrashActionHtml = `<button id="trash-task" type="button" aria-label="Move task to Trash" title="Move task to Trash" aria-haspopup="dialog" aria-controls="trash-dialog" disabled hidden>${trashIcon}<span>Move to Trash</span></button>`;

/** Relay Trash sheet. */
export const mobileTrashDialogHtml = `<dialog id="trash-dialog" aria-labelledby="trash-title">
  <div id="trash-content">
    <header id="trash-heading">
      <button id="close-trash" type="button" aria-label="Back to project tasks">${backIcon} Project</button>
      <h2 id="trash-title" tabindex="-1">Trash</h2>
      <p id="trash-project-badge" class="phone-project-badge">${mobileProjectIcon}<span class="sr-only">Project: </span><span id="trash-project" class="phone-project-name"></span></p>
      <button id="refresh-trash" type="button" aria-label="Refresh Trash" title="Refresh Trash">${mobileRefreshIcon}</button>
    </header>
    <p id="trash-status" role="status" aria-live="polite"></p>
    <div id="trash-list-panel"><ul id="trash-list" class="phone-task-list" aria-label="Trashed tasks"></ul><p id="trash-empty"></p></div>
    <div id="trash-confirm-panel" hidden>
      <p id="trash-confirm-task" class="phone-task-card task-reference"><span class="phone-task-mark phone-task-mark--neutral" aria-hidden="true">${mobileTaskIcon}</span><span class="phone-task-content"><span id="trash-confirm-title" class="phone-task-title"></span><span id="trash-confirm-workspace" class="phone-task-workspace"></span></span></p>
      <div class="trash-dialog-actions"><button id="cancel-trash-action" type="button">Cancel</button><button id="confirm-trash-action" type="button"></button></div>
    </div>
  </div>
</dialog>`;

export const mobileTrashCss = `
#trash-dialog {
  --trash-gutter:clamp(14px,5vw,22px);
  --trash-gutter-left:max(var(--trash-gutter),env(safe-area-inset-left));
  --trash-gutter-right:max(var(--trash-gutter),env(safe-area-inset-right));
  inset:0; width:min(100%,720px); max-width:none; height:100dvh; max-height:none; margin:auto;
  border:0; background:var(--phone-canvas); color:var(--phone-text); overscroll-behavior:contain;
}
#trash-dialog::backdrop { background:#05070ba6 }
#trash-content { display:flex; flex-direction:column; min-height:0; height:100%; overflow-wrap:anywhere }
#trash-heading {
  flex:none; display:flex; flex-wrap:nowrap; align-items:center; gap:8px;
  padding:max(8px,env(safe-area-inset-top)) var(--trash-gutter-right) 12px var(--trash-gutter-left);
}
#trash-heading button, #trash-list button { min-width:44px; min-height:44px; border:0; background:transparent }
#close-trash { display:inline-flex; flex:none; align-items:center; gap:3px; padding-inline:0; color:var(--phone-accent); white-space:nowrap }
#trash-title { margin:0; flex:none; font-size:20px; line-height:1.12; font-weight:680; letter-spacing:-.025em }
#trash-project-badge { flex:0 1 auto; overflow:hidden; gap:4px; font-size:12px }
#trash-project-badge svg { width:14px; height:14px }
#trash-project { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
#refresh-trash { flex:none; display:grid; place-items:center; padding:0; margin-inline-start:auto; color:var(--phone-muted) }
#refresh-trash svg { width:18px; height:18px }
#trash-title:focus { outline:none }
#trash-project-badge:has(#trash-project:empty), #trash-status:empty, #trash-empty:empty { display:none }
#trash-status, #trash-empty { color:var(--phone-muted); font-size:14px }
#trash-status { margin:0 var(--trash-gutter-right) 12px var(--trash-gutter-left) }
#trash-list-panel {
  flex:1; min-height:0; overflow:auto; overscroll-behavior:contain;
  padding:0 var(--trash-gutter-right) max(20px,env(safe-area-inset-bottom)) var(--trash-gutter-left);
}
#trash-list .phone-task-card { column-gap:8px }
#trash-content .phone-task-mark--neutral { width:16px }
#trash-list .phone-task-mark--neutral { margin-inline-start:-4px; margin-inline-end:4px }
#trash-list button { flex:none; padding-inline:6px; margin-right:-6px; color:var(--phone-accent); white-space:nowrap }
#trash-empty { padding:16px 0 }
#trash-dialog:has(#trash-list-panel[hidden]) {
  inset:auto 0 0; width:min(100%,440px); height:fit-content; max-height:90dvh; margin:0 auto;
  border:1px solid var(--phone-line); border-bottom:0; border-radius:24px 24px 0 0; background:var(--phone-chrome);
}
#trash-dialog:has(#trash-list-panel[hidden]) #trash-heading { padding-block:24px 14px }
#trash-dialog:has(#trash-list-panel[hidden]) #trash-project-badge { font-size:13px }
#trash-dialog:has(#trash-list-panel[hidden]) :is(#close-trash,#refresh-trash) { display:none }
#trash-dialog:has(#trash-list-panel[hidden]) #trash-title { font-size:24px }
#trash-confirm-panel {
  display:grid; gap:12px;
  padding:0 var(--trash-gutter-right) max(20px,env(safe-area-inset-bottom)) var(--trash-gutter-left);
}
#trash-content .trash-dialog-actions { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px }
#trash-content .trash-dialog-actions button { min-height:48px }
#cancel-trash-action { background:transparent }
#confirm-trash-action { color:var(--phone-error); border-color:var(--phone-error) }
#trash-dialog #confirm-trash-action[data-kind=restore] { color:var(--phone-ink); background:var(--phone-accent); border-color:transparent }
#trash-dialog [hidden], #open-trash[hidden], #trash-task[hidden] { display:none!important }
@media (min-width:721px) {
  #trash-dialog:has(#trash-list-panel[hidden]) { inset:0; margin:auto; border:1px solid var(--phone-line); border-radius:24px }
}
@media (max-width:360px) { #task-detail .relay-header { gap:4px } }
`;

/** Inject inside buildMobileUiJs's ui closure; call syncTrashControls on snapshot/selection/busy changes. */
export function buildMobileTrashViewJs({ includeCardHelpers = true } = {}): string {
	return `
    ${includeCardHelpers ? buildMobileWorkspaceViewJs() + buildMobileTaskCardColorJs() + buildMobileProjectIdentityJs() : ""}
    const openTrash = byId('open-trash');
    const trashTask = byId('trash-task');
    const trashDialog = byId('trash-dialog');
    const trashList = byId('trash-list');
    const trashStatus = byId('trash-status');
    const trashEmpty = byId('trash-empty');
    const trashListPanel = byId('trash-list-panel');
    const trashConfirmPanel = byId('trash-confirm-panel');
    const confirmTrashAction = byId('confirm-trash-action');
    let trashScope = null;
    let trashRevision = null;
    let trashEntries = [];
    let trashTarget = null;
    let restoreOpener = null;
    let trashRead = 0;

    function trashEnabled() { return currentSnapshot && currentSnapshot.trashEnabled === true; }
    function trashIdentity(task) {
      return { id:taskId(task), createdAt:taskCreatedAt(task), columnId:taskColumn(task),
        sessionInstanceId:taskSession(task), launchId:taskLaunch(task) };
    }
    function trashScopeNow() {
      return { epoch, projectId:snapshotProjectId(currentSnapshot), projectToken:snapshotProjectToken(currentSnapshot) };
    }
    function sameTrashScope(scope) {
      return !!scope && scope.epoch === epoch && active() && trashEnabled() &&
        scope.projectId === snapshotProjectId(currentSnapshot) && scope.projectToken === snapshotProjectToken(currentSnapshot);
    }
    function trashActionBlocked() {
      return !projectCommandsAvailable() || mutationInFlight ||
        pendingOperations.some(item => item.projectId === snapshotProjectId(currentSnapshot) &&
          (item.label === operationLabel('trash') || item.label === operationLabel('restore')));
    }
    function selectedTrashTask() {
      if (!selectedTask || !currentSnapshot) return null;
      const task = snapshotTasks(currentSnapshot).find(item => taskId(item) === selectedTask.id && taskCreatedAt(item) === selectedTask.taskCreatedAt);
      return task && (taskColumn(task) === 'in_progress' || taskColumn(task) === 'review') &&
        taskSession(task) === selectedTask.sessionInstanceId && taskLaunch(task) === selectedTask.launchId ? task : null;
    }
    function showTrashList() {
      trashTarget = null; restoreOpener = null;
      trashListPanel.hidden = false;
      trashConfirmPanel.hidden = true;
      byId('close-trash').hidden = false;
      byId('trash-title').textContent = 'Trash';
      renderProjectIdentity(byId('trash-project-badge'), snapshotProjectName(currentSnapshot), snapshotProjectId(currentSnapshot));
    }
    function renderTrashConfirmationTask(task) {
      renderProjectIdentity(byId('trash-project-badge'), snapshotProjectName(currentSnapshot), snapshotProjectId(currentSnapshot));
      byId('trash-confirm-title').textContent = task ? task.title || 'Untitled task' : '';
      renderTaskCardColor(byId('trash-confirm-task'), task);
      renderTaskWorkspace(byId('trash-confirm-workspace'), task);
    }
    function resetTrashView() {
      trashRead++;
      trashScope = null; trashRevision = null; trashEntries = []; trashTarget = null;
      trashList.replaceChildren(); trashStatus.textContent = ''; trashEmpty.textContent = '';
      renderTrashConfirmationTask(null);
      confirmTrashAction.textContent = '';
      showTrashList();
      if (trashDialog.open) trashDialog.close();
      openTrash.hidden = true; trashTask.hidden = true;
    }
    function syncTrashControls() {
      if (!trashEnabled()) { resetTrashView(); return; }
      if (trashScope && (!sameTrashScope(trashScope) ||
          (trashRevision !== null && currentSnapshot.revision !== trashRevision))) {
        trashRead++;
        trashScope = null; trashRevision = null; trashEntries = []; trashTarget = null;
        trashList.replaceChildren(); showTrashList();
        if (trashDialog.open) trashStatus.textContent = 'Project changed. Refresh Trash before restoring.';
      }
      openTrash.hidden = false;
      openTrash.disabled = trashActionBlocked();
      trashTask.hidden = !selectedTask;
      trashTask.disabled = !selectedTrashTask() || trashActionBlocked();
      if (trashTarget && !validTrashTarget(trashTarget)) {
        showTrashList();
        if (trashDialog.open) trashStatus.textContent = 'Task changed. Refresh before trying again.';
      }
    }
    function validTrashTarget(target) {
      if (!target || !sameTrashScope(target.scope) || trashActionBlocked() ||
          currentSnapshot.revision !== target.revision) return false;
      if (target.kind === 'restore') {
        return trashRevision === target.revision && trashEntries.some(item =>
          item.taskId === target.identity.id && item.taskCreatedAt === target.identity.createdAt);
      }
      const task = selectedTrashTask();
      if (!task || target.identity.id !== taskId(task) || target.identity.createdAt !== taskCreatedAt(task)) return false;
      const identity = trashIdentity(task);
      return identity.columnId === target.identity.columnId &&
        identity.sessionInstanceId === target.identity.sessionInstanceId && identity.launchId === target.identity.launchId;
    }
    function renderTrashEntries() {
      trashList.replaceChildren();
      trashEmpty.textContent = trashEntries.length ? '' : 'Trash is empty.';
      for (const entry of trashEntries) {
        const row = node('li'); row.className = 'phone-task-card phone-task-card--list';
        renderTaskCardColor(row, entry);
        const marker = node('span'); marker.className = 'phone-task-mark phone-task-mark--neutral'; marker.setAttribute('aria-hidden', 'true');
        marker.innerHTML = ${JSON.stringify(mobileTaskIcon)};
        const content = node('span'); content.className = 'phone-task-content';
        const title = node('span', entry.title || 'Untitled task'); title.className = 'phone-task-title';
        const meta = node('span'); meta.className = 'phone-task-meta';
        const workspace = node('span');
        const workspaceLabels = renderTaskWorkspace(workspace, entry);
        if (workspaceLabels.length) meta.append(workspace);
        content.append(title, meta);
        const button = node('button', 'Restore');
        button.type = 'button';
        button.setAttribute('aria-label', ['Restore ' + title.textContent, ...workspaceLabels].join(', '));
        button.onclick = () => {
          const scope = trashScope;
          if (!scope || trashRevision === null || !sameTrashScope(scope) ||
              currentSnapshot.revision !== trashRevision || trashActionBlocked()) {
            trashStatus.textContent = 'Project changed or action unavailable. Refresh Trash and try again.'; return;
          }
          trashTarget = { kind:'restore', scope, revision:trashRevision,
            identity:{ id:entry.taskId, createdAt:entry.taskCreatedAt, columnId:'trash', sessionInstanceId:null, launchId:null }, task:entry };
          restoreOpener = button;
          trashStatus.textContent = '';
          trashListPanel.hidden = true; trashConfirmPanel.hidden = false;
          byId('close-trash').hidden = true;
          byId('trash-title').textContent = 'Restore task?';
          renderTrashConfirmationTask(entry);
          confirmTrashAction.dataset.kind = 'restore'; confirmTrashAction.textContent = 'Restore task'; byId('cancel-trash-action').focus();
        };
        row.append(marker, content, button); trashList.append(row);
      }
    }
    async function loadTrashList() {
      if (!trashEnabled() || !projectCommandsAvailable() || mutationInFlight) return;
      const scope = trashScopeNow(), read = ++trashRead;
      trashScope = null; trashRevision = null; trashEntries = []; showTrashList();
      trashList.replaceChildren(); trashEmpty.textContent = '';
      trashStatus.textContent = 'Loading Trash…';
      try {
        const result = await request('/mobile', { kind:'trashList', projectId:scope.projectId, projectToken:scope.projectToken }, scope.epoch);
        if (read !== trashRead || !sameTrashScope(scope) || !trashDialog.open) return;
        const body = result.body;
        if (!matchesProjectResponse(body, 'trashList', scope.projectId, scope.projectToken) ||
            !Number.isSafeInteger(body.revision) || body.revision < 0 || !Array.isArray(body.tasks) ||
            !body.tasks.every(item => record(item) && typeof item.taskId === 'string' && item.taskId.length > 0 &&
              Number.isSafeInteger(item.taskCreatedAt) && item.taskCreatedAt >= 0 && typeof item.title === 'string')) throw unexpectedResponse();
        if (body.revision !== currentSnapshot.revision) {
          trashStatus.textContent = 'Tasks changed. Refresh tasks and Trash before restoring.'; return;
        }
        trashScope = scope; trashRevision = body.revision; trashEntries = body.tasks;
        trashStatus.textContent = ''; renderTrashEntries();
      } catch (error) {
        if (read !== trashRead || !sameTrashScope(scope)) return;
        if (pairingEnded(error)) { endPairing(); return; }
        if (!(error && error.stale)) trashStatus.textContent = 'Could not load Trash. Try refreshing.';
      }
    }
    openTrash.onclick = () => {
      if (openTrash.disabled || !trashEnabled()) return;
      trashDialog.showModal(); void loadTrashList(); byId('trash-title').focus();
    };
    trashTask.onclick = () => {
      const task = selectedTrashTask();
      if (!task || trashTask.disabled || trashActionBlocked()) return;
      const scope = trashScopeNow();
      trashTarget = { kind:'trash', scope, revision:currentSnapshot.revision, identity:trashIdentity(task), task };
      if (!validTrashTarget(trashTarget)) { trashTarget = null; return; }
      const taskActionsDialog = byId('task-actions-dialog');
      if (taskActionsDialog?.open) taskActionsDialog.close();
      trashStatus.textContent = ''; trashListPanel.hidden = true; trashConfirmPanel.hidden = false;
      byId('close-trash').hidden = true;
      byId('trash-title').textContent = 'Move to Trash?';
      renderTrashConfirmationTask(task);
      confirmTrashAction.dataset.kind = 'trash'; confirmTrashAction.textContent = 'Move to Trash';
      trashDialog.showModal(); byId('cancel-trash-action').focus();
    };
    byId('refresh-trash').onclick = async () => {
      if (!trashEnabled() || !projectCommandsAvailable() || mutationInFlight) return;
      const scope = trashScopeNow();
      trashStatus.textContent = 'Refreshing tasks…';
      if (await loadSnapshot(scope.projectId, true) && sameTrashScope(scope) && trashDialog.open) void loadTrashList();
      else if (sameTrashScope(scope) && trashDialog.open) trashStatus.textContent = 'Could not refresh tasks. Try again.';
    };
    byId('close-trash').onclick = () => trashDialog.close();
    function cancelTrashConfirmation() {
      if (trashTarget?.kind === 'trash') { trashDialog.close(); return; }
      const opener = restoreOpener;
      showTrashList();
      if (trashDialog.open && trashRevision === null) void loadTrashList();
      else opener?.focus({ preventScroll:true });
    }
    byId('cancel-trash-action').onclick = cancelTrashConfirmation;
    trashDialog.oncancel = (event) => {
      if (trashTarget?.kind !== 'restore') return;
      event.preventDefault(); cancelTrashConfirmation();
    };
    trashDialog.onclose = () => {
      if (trashDialog.open) return; // An earlier close event may arrive after a rapid reopen.
      trashRead++; trashScope = null; trashRevision = null; trashEntries = []; trashTarget = null;
    };
    confirmTrashAction.onclick = () => {
      const target = trashTarget;
      if (!validTrashTarget(target)) {
        showTrashList(); trashStatus.textContent = 'Task or project changed. Refresh before trying again.'; return;
      }
      // Close before the operation status is announced: a modal would hide the receipt or
      // uncertainty message, including the Check status affordance after a lost reply.
      trashDialog.close();
      void performAction(target.kind, target.task, { expectedRevision:target.revision });
    };
`;
}
