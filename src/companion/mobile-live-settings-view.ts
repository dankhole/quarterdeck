// Live controls are deliberately separate from the saved, read-only Launch summary.
export const mobileLiveSettingsActionHtml = `<button id="open-live-settings" type="button" aria-haspopup="dialog" aria-controls="live-settings-dialog" disabled>Model &amp; thinking</button>`;
export const mobileLiveSettingsDialogHtml = `<dialog id="live-settings-dialog" aria-labelledby="live-settings-title">
  <div class="live-settings-content">
    <header><h2 id="live-settings-title" tabindex="-1" autofocus>Model &amp; thinking</h2><button id="close-live-settings" type="button" aria-label="Close model and thinking"><svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M6 18 18 6"/></svg></button></header>
    <p id="live-settings-status" role="status" aria-live="polite"></p>
    <div class="phone-setting-rows">
      <label id="live-settings-model-field" for="live-settings-model" hidden>Model<select id="live-settings-model"></select></label>
      <label id="live-settings-thinking-field" for="live-settings-thinking" hidden>Thinking<select id="live-settings-thinking"></select></label>
    </div>
    <button id="apply-live-settings" type="button" disabled>Apply</button>
  </div>
</dialog>`;

export const mobileLiveSettingsCss = `
#live-settings-dialog {
  width:min(420px,calc(100% - 24px)); max-height:88dvh; margin:auto auto max(12px,env(safe-area-inset-bottom));
  padding:0; overflow-y:auto; overscroll-behavior:contain; border:1px solid var(--phone-line); border-radius:20px;
  background:var(--phone-chrome); color:var(--phone-text);
}
#live-settings-dialog::backdrop { background:#05070bbf }
#live-settings-dialog .live-settings-content { display:grid; gap:14px; padding:8px 16px 16px }
#live-settings-dialog header { display:flex; align-items:center; justify-content:space-between; margin-bottom:-6px }
#live-settings-title { font-size:18px; letter-spacing:-.025em }
#close-live-settings { display:grid; place-items:center; width:44px; height:44px; margin-right:-10px; padding:0; border:0; background:transparent; color:var(--phone-muted) }
#live-settings-status { overflow-wrap:anywhere; line-height:1.45; color:var(--phone-muted); font-size:14px }
#live-settings-status:empty, #live-settings-dialog [hidden],
.live-settings-content:not(:has(label:not([hidden]))) :is(.phone-setting-rows,#apply-live-settings) { display:none }
#apply-live-settings { width:100%; min-height:46px; border:0; border-radius:12px; background:var(--phone-accent); color:var(--phone-ink); font-size:15px; font-weight:650 }
#apply-live-settings:disabled { opacity:1; color:var(--phone-muted); background:var(--phone-surface) }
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
