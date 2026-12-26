// Share the response allowlist with the static phone UI, which can read mixed-version snapshots.
export const mobileTaskColorPattern = /^#[0-9a-fA-F]{6}$/;

export function buildMobileTaskCardColorJs(): string {
	return `
    function renderTaskCardColor(target, task) {
      const color = task?.taskColor;
      if (typeof color === 'string' && ${mobileTaskColorPattern}.test(color)) {
        target.style.setProperty('--phone-task-tint', color);
      } else {
        target.style.removeProperty('--phone-task-tint');
      }
    }
`;
}
