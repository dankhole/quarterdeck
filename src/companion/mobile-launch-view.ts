import { mobileChevron, mobileClose } from "./mobile-control-icons.js";
import { mobileNewTaskCss } from "./mobile-new-task-styles.js";
import { mobileProjectIcon } from "./mobile-project-icon.js";

// Workspace and model controls are independently optional on older runtimes.
export const mobileLaunchFormHtml = `<div id="mobile-launch-options" hidden>
  <button id="toggle-model-settings" type="button" aria-expanded="false" aria-controls="mobile-launch-fields" hidden>
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M1 5h14M1 11h14M6 2v6m5 0v6" fill="none" stroke="currentColor"/></svg>
    <span class="sr-only">Launch settings: </span><span id="mobile-launch-choice-summary">Default</span>
    ${mobileChevron}
  </button>
  <div id="mobile-launch-fields" class="phone-setting-rows" hidden>
  <label id="new-task-workspace-label" class="kb-floating-field kb-floating-picker" for="new-task-workspace" hidden><span class="kb-floating-label">Workspace</span>
    <select id="new-task-workspace" name="workspace"><option value="shared">Shared checkout</option><option id="worktree-option" value="worktree">Worktree</option></select>${mobileChevron}
  </label>
  <p id="new-task-workspace-base" hidden></p>
  <div id="mobile-launch-model-settings" hidden>
    <label class="kb-floating-field kb-floating-picker" for="mobile-launch-agent"><span class="kb-floating-label">Agent</span>
      <select id="mobile-launch-agent"><option value="">Project default</option><option value="claude">Claude</option><option value="codex">Codex</option><option value="pi">Pi</option></select>${mobileChevron}
    </label>
    <div class="mobile-model-field">
      <label class="kb-floating-field kb-floating-picker" for="mobile-launch-model"><span class="kb-floating-label">Model</span>
        <select id="mobile-launch-model"><option value="">Default model</option></select>${mobileChevron}
      </label>
      <details id="mobile-launch-availability" hidden>
        <summary aria-label="Model availability"><svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="10"/><path d="M12 11v5m0-9v.1"/></svg></summary>
        <p id="mobile-launch-note" role="status"></p>
      </details>
    </div>
    <label class="kb-floating-field kb-floating-picker" for="mobile-launch-thinking"><span class="kb-floating-label">Thinking</span>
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
      <label class="kb-floating-field kb-floating-picker new-task-project-picker" for="new-task-project"><span class="kb-floating-label">Project</span>${mobileProjectIcon}<select id="new-task-project"></select>${mobileChevron}</label>
      <button id="cancel-new-task" type="button" aria-label="Cancel">${mobileClose}</button>
    </header>
    <label class="kb-floating-field" for="new-task-name"><input id="new-task-name" name="title" placeholder=" " maxlength="200" required><span class="kb-floating-label">Title</span></label>
    <label class="kb-floating-field" for="new-task-prompt"><textarea id="new-task-prompt" name="prompt" placeholder=" " rows="10" maxlength="4096" required></textarea><span class="kb-floating-label">Instructions</span></label>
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
#mobile-launch-options { min-width:0; margin-top:-6px }
/* The disclosure and expanded fields remain part of the same compact settings surface. */
#mobile-launch-options #toggle-model-settings {
  display:flex; align-items:center; gap:8px; width:100%; min-width:0; min-height:var(--phone-control-target);
  padding:0 4px; border:0; background:transparent; color:var(--phone-muted);
  text-align:left; font-size:var(--qd-setting-label-size);
}
#toggle-model-settings svg { flex:none }
#mobile-launch-choice-summary { font-size:var(--qd-field-size); font-weight:var(--qd-weight-dialog-display); color:var(--phone-text); overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
#toggle-model-settings .phone-chevron { margin-left:auto }
#toggle-model-settings[aria-expanded=true] .phone-chevron { transform:rotate(180deg) }
#mobile-launch-fields { margin-top:8px }
#mobile-launch-model-settings { display:contents }
.mobile-model-field { position:relative; min-width:0 }
.mobile-model-field .kb-floating-picker { display:block }
.mobile-model-field:has(details:not([hidden])) .kb-floating-picker { margin-right:var(--phone-control-target) }
#mobile-launch-availability summary {
  position:absolute; top:0; right:0; display:grid; place-items:center; cursor:pointer;
  width:var(--phone-control-target); height:var(--qd-field-height); color:var(--color-readable-status-red);
}
#mobile-launch-availability summary::-webkit-details-marker { display:none }
#mobile-launch-availability #mobile-launch-note { margin-top:6px }
#mobile-launch-note, #new-task-workspace-base {
  margin:-6px 0 0; padding-inline:4px; font-size:12px; line-height:1.4; color:var(--color-readable-gray); overflow-wrap:anywhere;
}
#mobile-launch-summary { color:var(--phone-muted); font-size:12px; line-height:1.3; overflow-x:auto; scrollbar-width:none; white-space:nowrap }
`;

/** Insert inside buildMobileUiJs's ui closure, after its scope/request helpers. */
export function buildMobileLaunchViewJs(): string {
	return `
    let launchScope = null;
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
    function sameLaunchScope(scope) {
      const now = formScopeNow();
      return !!now && !!scope && now.projectId === scope.projectId && now.projectToken === scope.projectToken && now.epoch === scope.epoch;
    }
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
    async function fetchLaunchModels(agentId) {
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
      try {
        const result = await request('/mobile', { kind:'models', projectId:scope.projectId, projectToken:scope.projectToken, agentId }, scope.epoch);
        if (generation !== launchGeneration || !sameLaunchScope(scope) || (launchEl('agent').value || currentSnapshot.launchAgentId) !== agentId) return;
        const body = result.body;
        if (!matchesProjectResponse(body, 'models', scope.projectId, scope.projectToken) || body.agentId !== agentId || !Array.isArray(body.models) || !Array.isArray(body.levels)) throw unexpectedResponse();
        launchCatalog = body;
        launchLoading = false;
        refreshLaunchModels(launchEl('model').value, launchEl('thinking').value);
        setLaunchNote('');
      } catch (error) {
        if (generation !== launchGeneration || !sameLaunchScope(scope)) return;
        launchLoading = false;
        refreshLaunchModels(launchEl('model').value, launchEl('thinking').value);
        if (pairingEnded(error)) { endPairing(); return; }
        setLaunchNote('Models unavailable. Defaults still work.');
      }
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
      launchScope = null; launchCatalog = null; launchLoading = false;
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
      if (!sameLaunchScope(launchScope)) resetLaunchOptions();
      if (!sameLaunchScope(workspaceScope) || workspaceBaseRef !== workspaceBaseNow()) {
        byId('new-task-workspace').value = 'shared';
        workspaceOffered = Object.hasOwn(currentSnapshot, 'workspace');
        workspaceBaseRef = workspaceBaseNow();
      }
      workspaceScope = scope;
      launchScope = scope;
      const hasLaunch = !!launchScopeNow();
      root.hidden = !hasLaunch && !workspaceOffered;
      byId('toggle-model-settings').hidden = root.hidden;
      launchEl('model-settings').hidden = !hasLaunch;
      refreshWorkspace();
      refreshLaunchChoiceSummary();
      if (!hasLaunch) return;
      // The blank option still names the actual default, and its model controls are usable.
      const agentSelect = launchEl('agent');
      const currentAgent = agentSelect.value;
      const defaultId = currentSnapshot.launchAgentId;
      agentSelect.replaceChildren(launchOption('', launchNames[defaultId]), ...launchAgents
        .filter(id => id !== defaultId || id === currentAgent).map(id => launchOption(id, launchNames[id])));
      agentSelect.value = currentAgent;
      refreshLaunchModels(launchEl('model').value, launchEl('thinking').value);
      refreshLaunchChoiceSummary();
      // Catalog reads happen only when settings expand or the agent changes.
      if (!byId('mobile-launch-fields').hidden && !launchCatalog && !launchLoading) void fetchLaunchModels(launchEl('agent').value || defaultId);
    }
    function readLaunchChoice() {
      const scope = launchScopeNow();
      const root = launchEl('options');
      if (!root || root.hidden || launchEl('model-settings').hidden) return undefined;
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
