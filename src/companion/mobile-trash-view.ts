// Relay-only Trash controls. The runtime owns lifecycle effects and durable task state.
const trashIcon = `<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v6m4-6v6"/></svg>`;

/** Insert with the relay inbox controls. */
export const mobileTrashButtonHtml = `<button id="open-trash" type="button" aria-label="Trash" title="Trash" aria-haspopup="dialog" aria-controls="trash-dialog" disabled hidden>${trashIcon}<span>Trash</span></button>`;

/** Insert in the host-owned task actions dialog. */
export const mobileTrashActionHtml = `<button id="trash-task" type="button" aria-label="Move task to Trash" title="Move task to Trash" aria-haspopup="dialog" aria-controls="trash-dialog" disabled hidden>${trashIcon}<span>Move to Trash</span></button>`;

/** Relay Trash sheet. */
export const mobileTrashDialogHtml = `<dialog id="trash-dialog" aria-labelledby="trash-title">
  <div id="trash-content">
    <header><h2 id="trash-title">Trash</h2><button id="refresh-trash" type="button" aria-label="Refresh Trash">Refresh</button><button id="close-trash" type="button" aria-label="Close Trash">Close</button></header>
    <p id="trash-status" role="status" aria-live="polite"></p>
    <div id="trash-list-panel"><ul id="trash-list" aria-label="Trashed tasks"></ul><p id="trash-empty"></p></div>
    <div id="trash-confirm-panel" hidden><div id="trash-confirm-title" class="task-reference"></div><p id="trash-confirm-warning"></p>
      <div class="trash-dialog-actions"><button id="cancel-trash-action" type="button">Cancel</button><button id="confirm-trash-action" type="button"></button></div>
    </div>
  </div>
</dialog>`;

export const mobileTrashCss = `
body:not([data-companion-mode=relay]) #open-trash, body:not([data-companion-mode=relay]) #trash-task { display:none!important }
#trash-dialog {
  width:min(calc(100% - 24px),400px); max-height:calc(100dvh - 24px); padding:0;
  border:1px solid var(--phone-line); border-radius:20px; background:var(--phone-chrome);
  color:var(--phone-text); box-shadow:0 24px 64px #0009; overscroll-behavior:contain;
}
#trash-dialog::backdrop { background:#05070bd9 }
#trash-content { display:grid; gap:16px; min-width:0; padding:18px 16px 16px; overflow-wrap:anywhere }
#trash-content header { display:flex; align-items:center; justify-content:space-between; gap:8px }
#trash-title { min-width:0; font-size:18px; font-weight:650; letter-spacing:-.01em }
#trash-content p { margin:0; font-size:14px; line-height:1.45 }
#trash-dialog:has(#trash-list-panel[hidden]) #refresh-trash { display:none }
#trash-dialog:has(#trash-list-panel[hidden]) header { min-height:28px }
#trash-dialog #refresh-trash { margin-left:auto; padding-inline:10px }
#trash-empty { color:var(--phone-muted) }
#trash-status { color:var(--phone-warn) }
#trash-status:empty, #trash-empty:empty { display:none }
#trash-list-panel { min-height:0; overflow-y:auto; overscroll-behavior:contain; display:grid; gap:10px }
#trash-list { min-width:0; max-height:45dvh; overflow-y:auto; display:grid; gap:0; margin:0; padding:0; list-style:none }
#trash-list li:last-child { border-bottom:0 }
#trash-list li { border-radius:0; display:block; min-width:0; padding:0; border:0; border-bottom:1px solid var(--phone-line); background:transparent }
#trash-list .trash-list-item { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:12px; min-height:56px; padding:6px 0 }
#trash-list .trash-task-title { min-width:0; overflow-wrap:anywhere; font-size:15px; font-weight:600; line-height:1.35 }
body[data-companion-mode=relay] #trash-list button { min-height:44px; padding:8px 12px; border:1px solid var(--phone-line); border-radius:10px; background:transparent; color:var(--phone-accent); font:inherit; font-weight:600; white-space:nowrap }
body[data-companion-mode=relay] #refresh-trash { justify-self:start; min-height:44px; padding:8px 4px; border:0; background:transparent; color:var(--phone-muted); font:inherit; font-size:13px }
#trash-confirm-panel { display:grid; gap:12px; min-width:0; padding-top:2px }
#trash-confirm-warning { color:var(--phone-muted) }
#trash-content .trash-dialog-actions { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px }
#trash-content .trash-dialog-actions button { min-height:44px }
body[data-companion-mode=relay] #confirm-trash-action { color:var(--phone-error); border-color:var(--phone-error) }
#trash-dialog #confirm-trash-action[data-kind=restore] { color:var(--phone-ink); background:var(--phone-accent); border-color:transparent }
#trash-dialog [hidden], #open-trash[hidden], #trash-task[hidden] { display:none!important }
@media (max-width:360px) { #trash-content { padding:14px 12px 12px } #trash-list .trash-list-item { gap:8px } #task-detail .relay-header { gap:4px } }
`;

/** Inject inside buildMobileUiJs's ui closure; call syncTrashControls on snapshot/selection/busy changes. */
export function buildMobileTrashViewJs(): string {
	return `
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
      trashTarget = null;
      trashListPanel.hidden = false;
      trashConfirmPanel.hidden = true;
      byId('close-trash').hidden = false;
      byId('trash-title').textContent = 'Trash';
    }
    function resetTrashView() {
      trashRead++;
      trashScope = null; trashRevision = null; trashEntries = []; trashTarget = null;
      trashList.replaceChildren(); trashStatus.textContent = ''; trashEmpty.textContent = '';
      byId('trash-confirm-title').textContent = '';
      byId('trash-confirm-warning').textContent = '';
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
        const row = node('li');
        const item = node('div'); item.className = 'trash-list-item';
        const title = node('span', entry.title || 'Untitled task'); title.className = 'trash-task-title';
        const button = node('button', 'Restore');
        button.type = 'button';
        button.setAttribute('aria-label', 'Restore ' + (entry.title || 'Untitled task'));
        button.onclick = () => {
          const scope = trashScope;
          if (!scope || trashRevision === null || !sameTrashScope(scope) ||
              currentSnapshot.revision !== trashRevision || trashActionBlocked()) {
            trashStatus.textContent = 'Project changed or action unavailable. Refresh Trash and try again.'; return;
          }
          trashTarget = { kind:'restore', scope, revision:trashRevision,
            identity:{ id:entry.taskId, createdAt:entry.taskCreatedAt, columnId:'trash', sessionInstanceId:null, launchId:null }, task:entry };
          trashStatus.textContent = '';
          trashListPanel.hidden = true; trashConfirmPanel.hidden = false;
          byId('close-trash').hidden = true;
          byId('trash-confirm-title').textContent = entry.title || 'Untitled task';
          byId('trash-confirm-warning').textContent = 'Returns the task to Review and may resume its agent.';
          confirmTrashAction.dataset.kind = 'restore'; confirmTrashAction.textContent = 'Restore'; byId('cancel-trash-action').focus();
        };
        item.append(title, button); row.append(item); trashList.append(row);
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
      trashDialog.showModal(); void loadTrashList();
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
      byId('trash-confirm-title').textContent = task.title || 'Untitled task';
      byId('trash-confirm-warning').textContent = 'Stops the agent and task terminals. You can restore the task and its work.';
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
    byId('cancel-trash-action').onclick = () => {
      if (trashTarget?.kind === 'trash') { trashDialog.close(); return; }
      showTrashList();
      if (trashDialog.open && trashRevision === null) void loadTrashList();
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
