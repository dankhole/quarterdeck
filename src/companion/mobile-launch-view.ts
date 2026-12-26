// Optional relay-phone controls. Older runtimes omit snapshot.launchAgentId entirely.
export const mobileLaunchFormHtml = `<div id="mobile-launch-options" class="phone-setting-rows" hidden>
  <label id="new-task-workspace-label" for="new-task-workspace" hidden>Workspace
    <select id="new-task-workspace" name="workspace"><option value="shared">Shared checkout</option><option id="worktree-option" value="worktree">Worktree</option></select>
  </label>
  <p id="new-task-workspace-base" hidden></p>
  <button id="toggle-model-settings" type="button" aria-expanded="false" aria-controls="mobile-launch-fields" hidden><span>Model settings</span><span id="mobile-launch-choice-summary">Default</span><svg class="mobile-launch-chevron" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.7"/></svg></button>
  <div id="mobile-launch-fields" class="phone-setting-rows" hidden>
    <label for="mobile-launch-agent">Agent
      <select id="mobile-launch-agent"><option value="">Project default</option><option value="claude">Claude</option><option value="codex">Codex</option><option value="pi">Pi</option></select>
    </label>
    <label for="mobile-launch-model">Model
      <select id="mobile-launch-model"><option value="">Default model</option></select>
    </label>
    <label for="mobile-launch-thinking">Thinking
      <select id="mobile-launch-thinking"><option value="">Default</option></select>
    </label>
    <p id="mobile-launch-note" role="status" hidden></p>
  </div>
</div>`;

export const mobileLaunchSummaryHtml = `<p id="mobile-launch-summary" class="mobile-launch-summary" hidden></p>`;

export const mobileLaunchCss = `
#mobile-launch-options[hidden], #mobile-launch-options [hidden], #mobile-launch-summary[hidden] { display:none!important }
#mobile-launch-options { min-width:0 }
/* The disclosure and expanded fields remain part of the same compact settings surface. */
#mobile-launch-options #toggle-model-settings {
  display:flex; align-items:center; gap:6px; width:100%; min-width:0; min-height:52px;
  padding:0; border:0; border-radius:0; background:transparent; color:var(--phone-muted);
  text-align:left; font-size:14px; font-weight:600;
}
#new-task-workspace-label:not([hidden]) ~ #toggle-model-settings { border-top:1px solid var(--phone-line) }
#toggle-model-settings > span:first-child { flex:none }
#mobile-launch-choice-summary { margin-left:auto; color:var(--phone-text); font-size:13px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:400 }
.mobile-launch-chevron { flex:none; color:var(--phone-muted) }
#toggle-model-settings[aria-expanded=true] .mobile-launch-chevron { transform:rotate(180deg) }
#new-task-form #mobile-launch-options label { display:flex; color:var(--phone-muted); font-weight:400 }
#mobile-launch-fields { min-width:0; padding-inline:0; border-radius:0; background:transparent }
#mobile-launch-fields label:first-child { border-top:1px solid var(--phone-line) }
#mobile-launch-note, #new-task-workspace-base {
  margin:0; padding:4px 14px 10px; font-size:12px; line-height:1.4; color:var(--phone-muted); overflow-wrap:anywhere;
}
#mobile-launch-note { border-top:1px solid var(--phone-line) }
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
    function refreshLaunchThinking(selected) {
      const select = launchEl('thinking');
      const model = launchModels().find(item => launchModelKey(item) === launchEl('model').value);
      const levels = launchLevels(model);
      const options = [launchOption('', 'Default'), ...levels.map(level => launchOption(level, level))];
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
      const options = [launchOption('', 'Default'), ...models.map(item => launchOption(launchModelKey(item), (item.label || item.id) + (item.provider ? ' · ' + item.provider : '')))];
      if (selectedModel && !models.some(item => launchModelKey(item) === selectedModel)) options.push(launchOption(selectedModel, 'Unavailable model'));
      select.replaceChildren(...options);
      select.value = selectedModel || '';
      select.disabled = launchLoading || !launchCatalog;
      refreshLaunchThinking(selectedThinking);
      refreshLaunchChoiceSummary();
    }
    function refreshLaunchChoiceSummary() {
      const agent = launchEl('agent').value;
      const model = launchEl('model');
      const thinking = launchEl('thinking').value;
      const parts = [agent ? launchNames[agent] : launchNames[currentSnapshot?.launchAgentId] || 'Default'];
      if (model.value) parts.push(launchModels().find(item => launchModelKey(item) === model.value)?.label || 'Model');
      if (thinking) parts.push(thinking);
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
      const note = launchEl('note');
      note.textContent = message;
      note.hidden = !message;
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
      byId('new-task-workspace').onchange = refreshWorkspace;
      byId('toggle-model-settings').onclick = () => {
        const fields = byId('mobile-launch-fields');
        fields.hidden = !fields.hidden;
        byId('toggle-model-settings').setAttribute('aria-expanded', String(!fields.hidden));
        if (!fields.hidden) void fetchLaunchModels(agent.value || currentSnapshot.launchAgentId);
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
      if (!sameLaunchScope(launchScope)) {
        ++launchGeneration;
        launchCatalog = null; launchLoading = false;
        launchEl('agent').value = '';
        launchEl('model').value = '';
        launchEl('thinking').value = '';
        byId('mobile-launch-fields').hidden = true;
        byId('toggle-model-settings').setAttribute('aria-expanded', 'false');
      }
      if (!sameLaunchScope(workspaceScope) || workspaceBaseRef !== workspaceBaseNow()) {
        byId('new-task-workspace').value = 'shared';
        workspaceOffered = Object.hasOwn(currentSnapshot, 'workspace');
        workspaceBaseRef = workspaceBaseNow();
      }
      workspaceScope = scope;
      launchScope = scope;
      const hasLaunch = !!launchScopeNow();
      root.hidden = !hasLaunch && !workspaceOffered;
      byId('toggle-model-settings').hidden = !hasLaunch;
      if (!hasLaunch) byId('mobile-launch-fields').hidden = true;
      refreshWorkspace();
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
      if (!root || root.hidden || byId('toggle-model-settings').hidden) return undefined;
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
