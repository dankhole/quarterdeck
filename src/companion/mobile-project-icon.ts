import { resolveTaskCardColor } from "../core/task-card-colors.js";

// Lucide FolderKanban (ISC), also used by the desktop project switcher.
export const mobileProjectIcon = `<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/><path d="M8 10v4m4-4v2m4-2v6"/></svg>`;

// Static badges and dynamic Activity badges use the same trusted structure. Names are set only via textContent.
function projectBadgeContentHtml(nameId?: string): string {
	const name = nameId
		? `<span id="${nameId}" class="phone-project-name"></span>`
		: '<span class="phone-project-name"></span>';
	return `${mobileProjectIcon}<span class="sr-only">Project: </span>${name}`;
}

export function mobileProjectBadgeHtml(id: string, options: { nameId?: string; compact?: boolean } = {}): string {
	return `<p id="${id}" class="phone-project-badge${options.compact ? " phone-project-badge--compact" : ""}">${projectBadgeContentHtml(options.nameId)}</p>`;
}

// Embed the desktop's stable project-id palette in the static phone asset.
const projectColorsBySeed = Array.from({ length: 40 }, (_, seed) => resolveTaskCardColor("", seed));

export function buildMobileProjectIdentityJs(): string {
	return `
    const projectColorsBySeed = ${JSON.stringify(projectColorsBySeed)};
    function projectColor(id) {
      if (typeof id !== 'string' || !id) return '';
      let hash = 2166136261;
      for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
      return projectColorsBySeed[(hash >>> 0) % projectColorsBySeed.length] || '';
    }
    function renderProjectIdentity(target, name, id) {
      if (!target.querySelector('.phone-project-name')) target.innerHTML = ${JSON.stringify(projectBadgeContentHtml())};
      const label = target.querySelector('.phone-project-name');
      if (label) { label.textContent = name || 'Project'; label.title = name || 'Project'; }
      target.title = name || 'Project';
      target.style.setProperty('--phone-project-color', projectColor(id) || 'var(--phone-muted)');
    }
  `;
}
