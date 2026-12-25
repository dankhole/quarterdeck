// Appearance is local to this phone browser; it never travels through the relay.
export const phoneCardStyleHtml = `<label id="phone-card-style-control" for="phone-card-style">Card style
  <select id="phone-card-style"><option value="dock">Dock</option><option value="cast">Cast</option></select>
</label>`;

export const phoneCardStyleCss = `
#phone-card-style-control {
  display:flex; align-items:center; justify-content:space-between; gap:12px;
  margin-top:20px; padding-top:12px; border-top:1px solid var(--phone-line);
  color:var(--phone-muted); font-size:13px; font-weight:600;
}
#phone-card-style { min-width:112px; min-height:44px; padding:0 12px; border:1px solid var(--phone-line); border-radius:12px; background:var(--phone-chrome); color:var(--phone-text); font-size:16px }
`;

/** Inject within the phone UI closure, after byId is defined. */
export function buildPhoneCardPreferenceJs(): string {
	return `
    const phoneCardStyleSelect = byId('phone-card-style');
    const phoneCardStyleControl = byId('phone-card-style-control');
    let phoneCardStylePane = byId('inbox'); // The control starts inside Project in the HTML.
    function placePhoneCardStyleControl(pane) {
      if (!pane || !phoneCardStyleControl) return;
      if ((phoneCardStyleControl.parentElement || phoneCardStylePane) === pane) return;
      pane.append(phoneCardStyleControl);
      phoneCardStylePane = pane;
    }
    const phoneCardStyleStorageKey = 'quarterdeck-phone-card-style-v1';
    function phoneCardStyle(value) { return value === 'cast' ? 'cast' : 'dock'; }
    function applyPhoneCardStyle(value) {
      const style = phoneCardStyle(value);
      if (document.documentElement?.dataset) document.documentElement.dataset.phoneCardStyle = style;
      if (phoneCardStyleSelect) phoneCardStyleSelect.value = style;
    }
    let savedPhoneCardStyle = 'dock';
    try { savedPhoneCardStyle = window.localStorage?.getItem(phoneCardStyleStorageKey); } catch { /* Storage may be denied. */ }
    applyPhoneCardStyle(savedPhoneCardStyle);
    if (phoneCardStyleSelect) phoneCardStyleSelect.onchange = () => {
      const style = phoneCardStyle(phoneCardStyleSelect.value);
      applyPhoneCardStyle(style);
      try { window.localStorage?.setItem(phoneCardStyleStorageKey, style); } catch { /* Still usable for this page. */ }
    };
`;
}
