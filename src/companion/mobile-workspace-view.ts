// Lucide GitBranch, matching desktop task cards. Only static icon markup enters innerHTML.
const gitBranchIcon = `<svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3v12"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>`;

/** Inject into a phone UI closure with the shared text-only node helper. */
export function buildMobileWorkspaceViewJs(): string {
	return `
    function renderTaskWorkspace(target, task) {
      const branch = typeof task?.branch === 'string' && task.branch ? task.branch :
        typeof task?.baseRef === 'string' && task.baseRef ? 'from ' + task.baseRef : '';
      const labels = [];
      target.className = 'phone-task-workspace';
      target.replaceChildren();
      if (branch) {
        const detail = node('span'); detail.className = 'phone-task-branch';
        detail.innerHTML = ${JSON.stringify(gitBranchIcon)};
        const label = node('span', branch); label.className = 'phone-task-branch-label';
        detail.append(label); target.append(detail); labels.push(branch);
      }
      if (task?.shared === true) {
        const shared = node('span', 'Shared'); shared.className = 'phone-task-shared';
        target.append(shared); labels.push('Shared');
      }
      return labels;
    }
`;
}
