// Live controls are deliberately separate from the saved, read-only Launch summary.
export const mobileLiveSettingsActionHtml = `<button id="open-live-settings" type="button" disabled>Model &amp; thinking</button>`;
export const mobileLiveSettingsDialogHtml = `<dialog id="live-settings-dialog" aria-labelledby="live-settings-title">
  <div class="live-settings-content">
    <header><h2 id="live-settings-title">Model &amp; thinking</h2><button id="close-live-settings" type="button" aria-label="Close model and thinking">Close</button></header>
    <p id="live-settings-status" role="status" aria-live="polite"></p>
    <label id="live-settings-model-field" for="live-settings-model" hidden>Model<select id="live-settings-model"></select></label>
    <label id="live-settings-thinking-field" for="live-settings-thinking" hidden>Thinking<select id="live-settings-thinking"></select></label>
    <div class="live-settings-actions"><button id="apply-live-settings" type="button" disabled>Apply</button></div>
  </div>
</dialog>`;

export const mobileLiveSettingsCss = `
#task-actions-dialog #open-live-settings { justify-content:space-between; min-height:44px; text-align:left }
#live-settings-dialog { width:min(420px,calc(100% - 24px)); max-height:88dvh; margin:auto; overflow-y:auto; overscroll-behavior:contain; border:1px solid var(--phone-line); border-radius:20px; background:var(--phone-chrome); color:var(--phone-text) }
#live-settings-dialog .live-settings-content { display:grid; gap:12px; min-width:0; padding:16px }
#live-settings-dialog header, #live-settings-dialog .live-settings-actions { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap }
#live-settings-dialog h2 { font-size:18px }
#live-settings-dialog p { overflow-wrap:anywhere; line-height:1.45 }
#live-settings-status { color:var(--phone-muted); font-size:13px }
#live-settings-dialog [hidden] { display:none }
#live-settings-dialog label { display:grid; gap:4px; min-width:0; color:var(--phone-muted); font-size:13px }
#live-settings-dialog select { width:100%; min-width:0; min-height:44px; padding:6px 9px; text-overflow:ellipsis; color:var(--phone-text); background:var(--phone-canvas); border:1px solid var(--phone-line); border-radius:9px; font-size:16px }
#live-settings-dialog button { min-height:44px; min-width:0; padding:6px 10px; border:1px solid var(--phone-line); border-radius:9px; background:var(--phone-surface); color:var(--phone-text) }
#live-settings-dialog button:disabled { opacity:.55 }
#live-settings-dialog #apply-live-settings:not(:disabled) { border-color:var(--phone-accent); color:var(--phone-accent) }
@media (max-width:360px) { #live-settings-dialog .live-settings-actions button { flex:1 1 100% } }
`;

/** Insert in the mobile UI closure, after request and snapshot helpers. Never poll live settings. */
export function buildMobileLiveSettingsJs(): string {
	return `
    const liveDialog = byId('live-settings-dialog');
    const liveOpen = byId('open-live-settings');
    const liveStatus = byId('live-settings-status');
    const liveModel = byId('live-settings-model');
    const liveThinking = byId('live-settings-thinking');
    const liveModelField = byId('live-settings-model-field');
    const liveThinkingField = byId('live-settings-thinking-field');
    const liveApply = byId('apply-live-settings');
    let liveTarget = null, liveValue = null, liveCatalog = null, liveGeneration = 0, livePending = false, liveUncertain = false;
    let liveBusyIndicator = null, liveUnsupported = null;
    function liveIdentity(task) {
      return task && taskSession(task) && taskLaunch(task) ? {
        projectId:snapshotProjectId(currentSnapshot), projectToken:snapshotProjectToken(currentSnapshot),
        taskId:taskId(task), taskCreatedAt:taskCreatedAt(task), sessionInstanceId:taskSession(task), launchId:taskLaunch(task)
      } : null;
    }
    function sameLiveIdentity(left, right) {
      return !!left && !!right && Object.keys(left).every(key => left[key] === right[key]);
    }
    function currentLiveTarget() {
      if (!selectedTask || !currentSnapshot || !projectCommandsAvailable()) return null;
      const task = snapshotTasks(currentSnapshot).find(item => taskId(item) === selectedTask.id && taskCreatedAt(item) === selectedTask.taskCreatedAt);
      const identity = liveIdentity(task);
      return identity && identity.sessionInstanceId === selectedTask.sessionInstanceId && identity.launchId === selectedTask.launchId ? identity : null;
    }
    function clearLiveChoices() {
      liveValue = liveCatalog = null;
      liveModel.replaceChildren(); liveThinking.replaceChildren();
      liveModel.value = liveThinking.value = '';
      liveModelField.hidden = liveThinkingField.hidden = true;
      liveApply.disabled = true;
    }
    function closeLiveSettings() {
      ++liveGeneration; liveTarget = null; livePending = liveUncertain = false; liveBusyIndicator = null;
      clearLiveChoices();
      if (liveDialog.open) liveDialog.close();
    }
    function selectedLiveTask() {
      return selectedTask && currentSnapshot && snapshotTasks(currentSnapshot).find(item =>
        taskId(item) === selectedTask.id && taskCreatedAt(item) === selectedTask.taskCreatedAt);
    }
    function syncLiveSettings() {
      const target = currentLiveTarget(), task = selectedLiveTask();
      if (liveUnsupported && !sameLiveIdentity(liveUnsupported, target)) liveUnsupported = null;
      const knownOtherAgent = task?.launch?.agentId && task.launch.agentId !== 'pi';
      liveOpen.hidden = !!knownOtherAgent || !!(target && sameLiveIdentity(target, liveUnsupported));
      liveOpen.disabled = !target || mutationInFlight;
      if (liveDialog.open && (!sameLiveIdentity(liveTarget, target) || knownOtherAgent)) closeLiveSettings();
      else if (liveDialog.open && liveBusyIndicator !== null && !livePending && task?.indicator !== liveBusyIndicator &&
          task?.state === 'review' && task.canInput === true) {
        liveBusyIndicator = null;
        void readLiveSettings();
      }
    }
    function liveOption(value, label) { const option = node('option', label); option.value = value; return option; }
    function liveModelKey(model) { return JSON.stringify([model.id, model.provider || '']); }
    function selectedLiveModel() { return liveCatalog?.models?.find(model => liveModelKey(model) === liveModel.value); }
    function updateLiveThinking() {
      const model = selectedLiveModel();
      const levels = model?.levels || [];
      liveThinking.replaceChildren(...levels.map(level => liveOption(level, level)));
      liveThinking.value = levels.includes(liveValue?.thinking) ? liveValue.thinking : levels[0] || '';
      updateLiveApply();
    }
    function liveChoice() {
      const model = selectedLiveModel();
      if (!model || !model.levels.includes(liveThinking.value)) return null;
      return { agentId:'pi', model:model.id, ...(model.provider ? { provider:model.provider } : {}), thinking:liveThinking.value };
    }
    function updateLiveApply() {
      const choice = liveChoice();
      liveApply.disabled = !liveTarget || livePending || liveUncertain || !projectCommandsAvailable() || mutationInFlight || !liveValue || !choice ||
        JSON.stringify(choice) === JSON.stringify(liveValue);
    }
    function validLiveCurrent(current) {
      return record(current) && ['pi','codex','claude'].includes(current.agentId) && typeof current.model === 'string' && !!current.model &&
        (current.provider === undefined || typeof current.provider === 'string') && typeof current.thinking === 'string' && !!current.thinking;
    }
    function validLiveCatalog(catalog, agentId) {
      return record(catalog) && catalog.agentId === agentId && Array.isArray(catalog.models) && Array.isArray(catalog.levels) &&
        catalog.models.every(model => record(model) && typeof model.id === 'string' && !!model.id &&
          (model.provider === undefined || typeof model.provider === 'string') && typeof model.label === 'string' &&
          Array.isArray(model.levels) && model.levels.every(level => typeof level === 'string'));
    }
    function showLiveRead(body) {
      clearLiveChoices();
      liveBusyIndicator = null;
      if (!['ready','busy','unsupported','unknown'].includes(body.status)) throw unexpectedResponse();
      if (body.status === 'unsupported') {
        liveUnsupported = liveTarget;
        liveOpen.hidden = true;
        liveStatus.textContent = 'Live settings unavailable for this session.';
        return;
      }
      if (body.status !== 'ready') {
        liveBusyIndicator = body.status === 'busy' ? selectedLiveTask()?.indicator ?? 'unconfirmed' : null;
        liveStatus.textContent = body.status === 'busy' ? 'Agent is busy. Waiting until ready…' : 'Could not confirm settings. Check on desktop.';
        return;
      }
      if (!validLiveCurrent(body.current) || !validLiveCatalog(body.catalog, body.current.agentId)) throw unexpectedResponse();
      if (body.current.agentId !== 'pi') {
        liveUnsupported = liveTarget;
        liveOpen.hidden = true;
        liveStatus.textContent = 'Live settings unavailable for this session.';
        return;
      }
      liveValue = { agentId:'pi', model:body.current.model, ...(body.current.provider ? { provider:body.current.provider } : {}), thinking:body.current.thinking };
      liveCatalog = body.catalog;
      const models = liveCatalog.models;
      liveModel.replaceChildren(...models.map(model => liveOption(liveModelKey(model), model.label + (model.provider ? ' · ' + model.provider : ''))));
      const currentModel = models.find(model => model.id === liveValue.model && (model.provider || '') === (liveValue.provider || ''));
      liveModel.value = currentModel ? liveModelKey(currentModel) : '';
      updateLiveThinking();
      liveModelField.hidden = liveThinkingField.hidden = false;
      liveStatus.textContent = currentModel ? '' : 'Current model unavailable. Check on desktop.';
    }
    async function readLiveSettings() {
      const target = liveTarget, generation = ++liveGeneration, captured = epoch;
      if (!target || !sameLiveIdentity(target, currentLiveTarget()) || livePending) return;
      livePending = true;
      clearLiveChoices();
      liveStatus.textContent = 'Reading settings…';
      try {
        const { body } = await request('/mobile', { kind:'liveSettings', ...target }, captured);
        if (generation !== liveGeneration || !liveDialog.open || !sameLiveIdentity(target, currentLiveTarget())) return;
        if (!record(body) || body.kind !== 'liveSettings' || !sameLiveIdentity(target, body)) throw unexpectedResponse();
        liveUncertain = false;
        showLiveRead(body);
      } catch (error) {
        if (generation !== liveGeneration || !liveDialog.open || error?.stale) return;
        clearLiveChoices();
        liveStatus.textContent = activityUnsupported(error) ? 'Live settings unavailable. Update Quarterdeck.' : 'Could not confirm settings. Check on desktop.';
        if (pairingEnded(error)) endPairing();
      } finally {
        if (generation === liveGeneration) { livePending = false; updateLiveApply(); }
      }
    }
    async function changeLiveSettings() {
      const target = liveTarget, choice = liveChoice(), expected = liveValue;
      if (!target || !choice || !expected || livePending || mutationInFlight || !projectCommandsAvailable() ||
          liveApply.disabled || !sameLiveIdentity(target, currentLiveTarget())) return;
      const generation = ++liveGeneration, captured = epoch, operationId = id();
      let notice = '';
      livePending = true;
      clearLiveChoices();
      liveStatus.textContent = 'Applying…';
      try {
        const { body } = await request('/mobile', { kind:'changeLiveSettings', ...target, operationId, expected, choice }, captured);
        if (generation !== liveGeneration || !liveDialog.open || !sameLiveIdentity(target, currentLiveTarget())) return;
        if (!matchesOperationResponse(body, 'mutation', target.projectId, target.projectToken, operationId)) throw unexpectedResponse();
        const status = body.operation.status;
        // A completed receipt is issued only after the adapter confirms exact readback.
        // Even then, read again before presenting an effective value on the phone.
        liveUncertain = status !== 'completed' && status !== 'failed' && status !== 'superseded';
        notice = status === 'completed' ? '' : status === 'failed' || status === 'superseded' ? 'Change not applied.' :
          'Outcome uncertain. Check on desktop before another change.';
        liveStatus.textContent = notice || 'Reading settings…';
      } catch (error) {
        if (generation !== liveGeneration || !liveDialog.open || error?.stale) return;
        liveUncertain = !error?.notSent;
        notice = error?.notSent ? 'Change was not sent.' : 'Outcome uncertain. Check on desktop before another change.';
        liveStatus.textContent = notice;
        if (pairingEnded(error)) { endPairing(); return; }
      } finally {
        if (generation === liveGeneration) {
          livePending = false;
          if (liveDialog.open && sameLiveIdentity(target, currentLiveTarget())) {
            const uncertain = liveUncertain;
            await readLiveSettings();
            if (generation + 1 === liveGeneration && notice && liveDialog.open) {
              liveUncertain = uncertain;
              liveStatus.textContent = notice + (liveStatus.textContent ? ' ' + liveStatus.textContent : '');
              updateLiveApply();
            }
          }
        }
      }
    }
    liveOpen.onclick = () => {
      const target = currentLiveTarget();
      if (!target || liveOpen.disabled) return;
      liveTarget = target; liveUncertain = false; liveBusyIndicator = null;
      clearLiveChoices(); liveStatus.textContent = 'Reading settings…';
      taskActions.close(); liveDialog.showModal();
      void readLiveSettings();
    };
    byId('close-live-settings').onclick = closeLiveSettings;
    liveDialog.addEventListener('close', closeLiveSettings);
    liveModel.onchange = updateLiveThinking;
    liveThinking.onchange = updateLiveApply;
    liveApply.onclick = () => { void changeLiveSettings(); };
`;
}
