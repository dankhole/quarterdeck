import { mobileChevron, mobileClose } from "./mobile-control-icons.js";
import { mobileNewTaskCss } from "./mobile-new-task-styles.js";
import { mobileProjectIcon } from "./mobile-project-icon.js";

// Workspace and model controls are independently optional on older runtimes.
export const mobileLaunchFormHtml = `<div id="mobile-launch-options" class="phone-setting-rows" hidden>
  <button id="toggle-model-settings" class="phone-setting-row" type="button" aria-expanded="false" aria-controls="mobile-launch-fields" hidden>
    <span>Launch settings</span><span id="mobile-launch-choice-summary">Default</span>${mobileChevron}
  </button>
  <div id="mobile-launch-fields" hidden>
  <label id="new-task-workspace-label" class="phone-setting-row" for="new-task-workspace" hidden><span>Workspace</span>
    <select id="new-task-workspace" name="workspace"><option value="shared">Shared checkout</option><option id="worktree-option" value="worktree">Worktree</option></select>${mobileChevron}
  </label>
  <p id="new-task-workspace-base" hidden></p>
  <div id="mobile-launch-model-settings" hidden>
    <label class="phone-setting-row" for="mobile-launch-agent"><span>Agent</span>
      <select id="mobile-launch-agent"><option value="">Project default</option><option value="claude">Claude</option><option value="codex">Codex</option><option value="pi">Pi</option></select>${mobileChevron}
    </label>
    <div class="mobile-model-field">
      <label class="phone-setting-row" for="mobile-launch-model"><span>Model</span>
        <select id="mobile-launch-model"><option value="">Default model</option></select>${mobileChevron}
      </label>
      <details id="mobile-launch-availability" hidden>
        <summary aria-label="Model availability"><svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="10"/><path d="M12 11v5m0-9v.1"/></svg></summary>
        <p id="mobile-launch-note" role="status"></p>
      </details>
    </div>
    <label class="phone-setting-row" for="mobile-launch-thinking"><span>Thinking</span>
      <select id="mobile-launch-thinking"><option value="">Default</option></select>${mobileChevron}
    </label>
  </div>
  </div>
</div>`;

// Keep Create first in DOM order so implicit submission still creates and starts.
export const mobileNewTaskDialogHtml = `<dialog id="new-task-dialog" aria-labelledby="new-task-title">
  <form id="new-task-form" method="dialog">
    <header>
      <h2 id="new-task-title" tabindex="-1" autofocus>New task</h2>
      <label class="project-picker kb-floating-field kb-floating-picker" for="new-task-project"><span class="kb-floating-label">Project</span>${mobileProjectIcon}<select id="new-task-project"></select>${mobileChevron}</label>
      <button id="cancel-new-task" type="button" aria-label="Cancel">${mobileClose}</button>
    </header>
    <label class="kb-floating-field" for="new-task-name"><span class="kb-floating-label">Title</span><input id="new-task-name" name="title" placeholder=" " maxlength="200" required></label>
    <label class="kb-floating-field" for="new-task-prompt"><span class="kb-floating-label">Instructions</span><textarea id="new-task-prompt" name="prompt" placeholder=" " rows="4" maxlength="4096" required></textarea></label>
    ${mobileLaunchFormHtml}
    <p id="create-status" role="status"></p>
    <div class="dialog-actions">
      <button id="create-task" type="submit"><svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14"><path d="M4 2v10l8-5Z" fill="none" stroke="currentColor"/></svg>Create &amp; start</button>
      <button id="save-task" type="submit">Save only</button>
    </div>
  </form>
</dialog>`;

export const mobileLaunchSummaryHtml = `<p id="mobile-launch-summary" class="mobile-launch-summary" hidden></p>`;

export const mobileLaunchCss = `${mobileNewTaskCss}
#mobile-launch-options[hidden], #mobile-launch-options [hidden], #mobile-launch-summary[hidden] { display:none!important }
#toggle-model-settings { width:100%; padding:0; border:0; background:transparent; text-align:left }
#toggle-model-settings[aria-expanded=true] .phone-chevron { transform:rotate(180deg) }
.mobile-model-field { position:relative; min-width:0 }
.mobile-model-field:has(details:not([hidden])) .phone-setting-row { margin-inline-end:var(--phone-control-target) }
#mobile-launch-availability summary {
  position:absolute; top:0; right:0; display:grid; place-items:center; cursor:pointer;
  width:var(--phone-control-target); height:var(--phone-setting-height); color:var(--color-readable-status-red);
}
#mobile-launch-availability summary::-webkit-details-marker { display:none }
#mobile-launch-note, #new-task-workspace-base {
  padding-bottom:10px; font-size:12px; line-height:1.4; color:var(--phone-muted); overflow-wrap:anywhere;
}
#mobile-launch-summary { color:var(--phone-muted); font-size:12px; line-height:1.3; overflow-x:auto; scrollbar-width:none; white-space:nowrap }
`;

/** Insert inside buildMobileUiJs's ui closure, after its scope/request helpers. */
export function buildMobileLaunchViewJs(): string {
	return `
    let launchScope = null;
    let launchDefaultId = null;
    let launchGeneration = 0;
    let launchCatalog = null;
    let launchLoading = false;
    let launchBound = false;
    let workspaceScope = null;
    let workspaceBaseRef = null;
    let workspaceOffered = false;
    const launchAgents = ['claude', 'codex', 'pi'];
    const launchNames = { claude:'Claude', codex:'Codex', pi:'Pi' };
    function launchEl(id) { return byId('mobile-launch-' + id); }
    function formScopeNow() {
      if (!currentSnapshot) return null;
      const projectId = snapshotProjectId(currentSnapshot), projectToken = snapshotProjectToken(currentSnapshot);
      return projectId && projectToken ? { projectId, projectToken, epoch } : null;
    }
    function launchScopeNow() {
      return currentSnapshot && launchAgents.includes(currentSnapshot.launchAgentId) ? formScopeNow() : null;
    }
    function sameLaunchProject(scope) {
      return !!scope && scope.projectId === snapshotProjectId(currentSnapshot) && scope.projectToken === snapshotProjectToken(currentSnapshot);
    }
    function sameLaunchScope(scope) { return sameLaunchProject(scope) && scope.epoch === epoch; }
    function launchOption(value, label) { const option = node('option', label); option.value = value; return option; }
    // Provider is part of identity: Pi catalogs can contain identical IDs at different providers.
    function launchModelKey(model) { return JSON.stringify([model.id, model.provider || '']); }
    function launchModels() { return launchCatalog && Array.isArray(launchCatalog.models) ? launchCatalog.models : []; }
    function launchLevels(model) {
      const values = model && Array.isArray(model.levels) ? model.levels : launchCatalog && Array.isArray(launchCatalog.levels) ? launchCatalog.levels : [];
      return values.filter(value => typeof value === 'string' && value.length);
    }
    // The preview is display-only: empty values still inherit the agent's choices at launch.
    function launchDefaultLabel(value) {
      if (launchLoading) return 'Loading…';
      if (value) return value + ' (default)';
      const agent = launchEl('agent').value || currentSnapshot?.launchAgentId;
      return agent ? 'Set by ' + launchNames[agent] : 'Default';
    }
    function launchModelLabel(item) { return (item.label || item.id) + (item.provider ? ' · ' + item.provider : ''); }
    function refreshLaunchThinking(selected) {
      const select = launchEl('thinking');
      const model = launchModels().find(item => launchModelKey(item) === launchEl('model').value);
      const levels = launchLevels(model);
      const inherited = launchEl('model').value ? model?.defaultThinking : launchCatalog?.defaultThinking;
      const preview = levels.includes(inherited) ? inherited : undefined;
      const options = [launchOption('', launchDefaultLabel(preview)), ...levels.map(level => launchOption(level, level))];
      if (selected && !levels.includes(selected)) options.push(launchOption(selected, selected + ' (unavailable)'));
      select.replaceChildren(...options);
      select.value = selected || '';
      select.disabled = launchLoading || !levels.length;
      // A selected level is never cleared merely because the catalog changed or is loading.
      if (selected) select.disabled = launchLoading;
    }
    function refreshLaunchModels(selectedModel, selectedThinking) {
      const select = launchEl('model');
      const models = launchModels().filter(item => item && typeof item.id === 'string' && item.id.length && (item.provider === undefined || typeof item.provider === 'string'));
      const inherited = models.find(item => item.isDefault === true);
      const options = [launchOption('', launchDefaultLabel(inherited && launchModelLabel(inherited))), ...models.map(item => launchOption(launchModelKey(item), launchModelLabel(item)))];
      if (selectedModel && !models.some(item => launchModelKey(item) === selectedModel)) options.push(launchOption(selectedModel, 'Unavailable model'));
      select.replaceChildren(...options);
      select.value = selectedModel || '';
      // A failed refresh must still let the user discard an unverified selection.
      select.disabled = launchLoading || (!launchCatalog && !selectedModel);
      refreshLaunchThinking(selectedThinking);
      refreshLaunchChoiceSummary();
    }
    function refreshLaunchChoiceSummary() {
      const agent = launchEl('agent').value;
      const model = launchEl('model');
      const thinking = launchEl('thinking').value;
      const parts = launchScopeNow() ? [launchNames[agent || currentSnapshot.launchAgentId]] : [];
      if (model.value) parts.push(launchModels().find(item => launchModelKey(item) === model.value)?.label || 'Model');
      if (thinking) parts.push(thinking);
      if (workspaceOffered) {
        parts.push(byId('new-task-workspace').value === 'worktree' ? 'Worktree' : 'Shared');
        if (workspaceBaseRef) parts.push(workspaceBaseRef);
      }
      byId('mobile-launch-choice-summary').textContent = parts.join(' · ');
    }
    function workspaceBaseNow() {
      if (!currentSnapshot || !Object.hasOwn(currentSnapshot, 'workspace')) return undefined;
      const base = currentSnapshot.workspace?.baseRef;
      return base === null || (typeof base === 'string' && base.trim().length) ? base : undefined;
    }
    function refreshWorkspace() {
      const selector = byId('new-task-workspace');
      const base = workspaceBaseNow();
      const available = !!currentSnapshot && Object.hasOwn(currentSnapshot, 'workspace');
      byId('new-task-workspace-label').hidden = !available;
      byId('worktree-option').disabled = typeof base !== 'string';
      const detail = byId('new-task-workspace-base');
      detail.textContent = selector.value === 'worktree' && typeof base === 'string' ? 'Base: ' + base : '';
      detail.hidden = !detail.textContent;
    }
    function readWorkspaceChoice() {
      const root = launchEl('options');
      if (!root || root.hidden) return undefined;
      if (!workspaceOffered && !Object.hasOwn(currentSnapshot || {}, 'workspace')) return undefined;
      if (!workspaceOffered || !workspaceScope || !sameLaunchScope(workspaceScope)) return null;
      const base = workspaceBaseNow();
      if (base === undefined || base !== workspaceBaseRef) return null;
      const value = byId('new-task-workspace').value;
      if (value === 'shared') return { useWorktree:false, baseRef:base };
      if (value === 'worktree' && typeof base === 'string') return { useWorktree:true, baseRef:base };
      return null;
    }
    function setLaunchNote(message) {
      const availability = launchEl('availability');
      availability.hidden = !message || launchLoading;
      availability.open = false;
      launchEl('model').setAttribute('aria-busy', String(launchLoading));
      launchEl('note').textContent = message;
    }
    function invalidateLaunchCatalog() {
      ++launchGeneration;
      launchCatalog = null; launchLoading = false;
      setLaunchNote('');
    }
    function interruptLaunchRead() {
      if (!launchScope) return;
      // Neither a queued read nor a previously loaded catalog survives a connection change.
      invalidateLaunchCatalog();
      refreshLaunchModels(launchEl('model').value, launchEl('thinking').value);
      launchEl('agent').disabled = launchEl('model').disabled = launchEl('thinking').disabled = true;
      setLaunchNote('Close and reopen New task to review the settings.');
    }
    async function fetchLaunchModels(agentId) {
      if (!sameLaunchScope(launchScope)) return;
      const scope = launchScopeNow();
      const generation = ++launchGeneration;
      const selectedModel = launchEl('model').value, selectedThinking = launchEl('thinking').value;
      launchCatalog = null;
      launchLoading = true;
      refreshLaunchModels(selectedModel, selectedThinking);
      setLaunchNote('Loading models…');
      if (!scope || !launchAgents.includes(agentId) || !commandsAvailable()) {
        launchLoading = false;
        refreshLaunchModels(selectedModel, selectedThinking);
        setLaunchNote('Models unavailable. Defaults still work.');
        return;
      }
      let body;
      try {
        const result = await request('/mobile', { kind:'models', projectId:scope.projectId, projectToken:scope.projectToken, agentId }, scope.epoch);
        body = result.body;
      } catch (error) {
        if (generation === launchGeneration && sameLaunchScope(scope) && pairingEnded(error)) { endPairing(); return; }
      }
      if (generation !== launchGeneration || !sameLaunchScope(scope)) return;
      launchLoading = false;
      // A snapshot ahead of this read in the relay queue may have changed the default.
      if ((launchEl('agent').value || currentSnapshot.launchAgentId) !== agentId) { syncLaunchAgent(); return; }
      if (matchesProjectResponse(body, 'models', scope.projectId, scope.projectToken) && body.agentId === agentId &&
          Array.isArray(body.models) && Array.isArray(body.levels)) launchCatalog = body;
      refreshLaunchModels(launchEl('model').value, launchEl('thinking').value);
      setLaunchNote(launchCatalog ? '' : 'Models unavailable. Defaults still work.');
    }
    function bindLaunchOptions() {
      if (launchBound) return;
      const agent = launchEl('agent');
      if (!agent) return;
      launchBound = true;
      agent.onchange = () => {
        // A different agent's catalog can never authorize the old agent's model or level.
        launchEl('model').value = '';
        launchEl('thinking').value = '';
        if (!launchScopeNow()) { syncLaunchAgent(true); return; }
        refreshLaunchChoiceSummary();
        void fetchLaunchModels(agent.value || currentSnapshot.launchAgentId);
      };
      launchEl('model').onchange = () => { refreshLaunchThinking(''); refreshLaunchChoiceSummary(); };
      launchEl('thinking').onchange = refreshLaunchChoiceSummary;
      byId('new-task-workspace').onchange = () => { refreshWorkspace(); refreshLaunchChoiceSummary(); };
      byId('toggle-model-settings').onclick = () => {
        const fields = byId('mobile-launch-fields');
        fields.hidden = !fields.hidden;
        byId('toggle-model-settings').setAttribute('aria-expanded', String(!fields.hidden));
        if (!fields.hidden && launchScopeNow()) void fetchLaunchModels(agent.value || currentSnapshot.launchAgentId);
      };
    }
    function resetLaunchOptions() {
      ++launchGeneration;
      launchScope = null; launchDefaultId = null; launchCatalog = null; launchLoading = false;
      workspaceScope = null; workspaceBaseRef = null; workspaceOffered = false;
      const root = launchEl('options');
      if (!root) return;
      root.hidden = true;
      launchEl('agent').value = '';
      launchEl('model').value = '';
      launchEl('thinking').value = '';
      byId('mobile-launch-fields').hidden = true;
      byId('toggle-model-settings').setAttribute('aria-expanded', 'false');
      byId('new-task-workspace').value = 'shared';
      refreshWorkspace();
      setLaunchNote('');
      refreshLaunchModels('', '');
    }
    function openLaunchOptions() {
      const root = launchEl('options');
      if (!root) return;
      const scope = formScopeNow();
      if (!scope) { resetLaunchOptions(); return; }
      bindLaunchOptions();
      if (!sameLaunchProject(launchScope)) resetLaunchOptions();
      else if (!sameLaunchScope(launchScope)) invalidateLaunchCatalog();
      if (!sameLaunchProject(workspaceScope) || workspaceBaseRef !== workspaceBaseNow()) {
        byId('new-task-workspace').value = 'shared';
        workspaceOffered = Object.hasOwn(currentSnapshot, 'workspace');
        workspaceBaseRef = workspaceBaseNow();
      }
      workspaceScope = scope;
      launchScope = scope;
      refreshWorkspace();
      syncLaunchAgent(true);
    }
    function syncLaunchAgent(opening = false) {
      if (!sameLaunchScope(launchScope)) return;
      const defaultId = launchScopeNow() ? currentSnapshot.launchAgentId : null;
      if (!opening && defaultId === launchDefaultId) return;
      const agentSelect = launchEl('agent');
      // A pinned model or level already implies its agent in readLaunchChoice. Make that
      // agent explicit rather than discarding the draft or reinterpreting it for a new default.
      const pinned = launchEl('model').value || launchEl('thinking').value;
      const currentAgent = agentSelect.value || (pinned && launchDefaultId !== defaultId ? launchDefaultId : '');
      const changed = !defaultId || !launchDefaultId || (!currentAgent && defaultId !== launchDefaultId);
      launchDefaultId = defaultId;
      const root = launchEl('options');
      // If discovery disappears, a pinned agent must remain visible and explicitly clearable.
      const hideAgent = !defaultId && !currentAgent;
      root.hidden = hideAgent && !workspaceOffered;
      byId('toggle-model-settings').hidden = root.hidden;
      launchEl('model-settings').hidden = hideAgent;
      if (changed) invalidateLaunchCatalog();
      agentSelect.disabled = false;
      const agents = defaultId ? launchAgents.filter(id => id !== defaultId || id === currentAgent) : currentAgent ? [currentAgent] : [];
      agentSelect.replaceChildren(launchOption('', launchNames[defaultId] || 'Use project default'),
        ...agents.map(id => launchOption(id, launchNames[id] + (defaultId ? '' : ' (unavailable)'))));
      agentSelect.value = currentAgent || '';
      refreshLaunchModels(launchEl('model').value, launchEl('thinking').value);
      if (!defaultId) {
        if (currentAgent) setLaunchNote('Agent unavailable. Choose Use project default to clear these launch choices.');
        return;
      }
      // Never discover models for a closed form, collapsed settings or an unrelated snapshot.
      if ((opening || (newTaskDialog.open && changed)) && !byId('mobile-launch-fields').hidden && !launchCatalog && !launchLoading)
        void fetchLaunchModels(currentAgent || defaultId);
    }
    function readLaunchChoice() {
      const scope = launchScopeNow();
      const root = launchEl('options');
      if (!root || root.hidden || launchEl('model-settings').hidden) return launchEl('agent')?.value ? null : undefined;
      if (!scope || !sameLaunchScope(launchScope)) return null;
      const explicitAgent = launchEl('agent').value;
      const agentId = explicitAgent || currentSnapshot.launchAgentId;
      if (!launchAgents.includes(agentId)) return null;
      const modelKey = launchEl('model').value, thinking = launchEl('thinking').value;
      if (!explicitAgent && !modelKey && !thinking) return undefined;
      if (modelKey || thinking) {
        if (launchLoading || !launchCatalog || launchCatalog.agentId !== agentId) return null;
      }
      const model = modelKey && launchModels().find(item => launchModelKey(item) === modelKey);
      if (modelKey && !model) return null;
      if (thinking && !launchLevels(model || null).includes(thinking)) return null;
      return { agentId, ...(model ? { model:model.id, ...(model.provider ? { provider:model.provider } : {}) } : {}), ...(thinking ? { thinking } : {}) };
    }
    function renderLaunchSummary(task) {
      const summary = launchEl('summary');
      if (!summary) return;
      const launch = task && task.launch;
      if (!launchScopeNow() || !launch || !launchAgents.includes(launch.agentId)) { summary.hidden = true; summary.textContent = ''; return; }
      const parts = ['Launch', launchNames[launch.agentId]];
      if (typeof launch.model === 'string' && launch.model) parts.push(launch.model);
      if (typeof launch.thinking === 'string' && launch.thinking) parts.push(launch.thinking);
      if (parts.length === 2) parts.push('Defaults');
      summary.textContent = parts.join(' · ');
      summary.title = 'Starting choices, not live status: ' + parts.slice(1).join(', ') + (launch.provider ? ', provider ' + launch.provider : '');
      summary.hidden = false;
    }
`;
}
