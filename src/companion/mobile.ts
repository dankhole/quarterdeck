import { buildMobileMessageRendererJs } from "./mobile-message-renderer.js";
import { buildMobileUiJs } from "./mobile-ui.js";

export { mobileCss, mobileHtml } from "./mobile-shell.js";

/** The hosted build binds RELAY_ORIGIN with esbuild; no runtime origin comes from the pairing URL. */
export function buildMobileJs(): string {
	return `(() => {
  'use strict';
  function consumeFragment() {
    const value = location.hash.slice(1);
    if (value) history.replaceState(null, '', location.pathname + location.search);
    return value || null;
  }
  const token = consumeFragment();
  let relay;
  const connection = window.__quarterdeckPhoneConnection = {
    state: 'connecting',
    request(path, payload, signal) { return relay.request(path, payload, signal); },
  };
  ${buildMobileMessageRendererJs()}
  ${buildMobileUiJs()}
  relay = createPhoneTransport(RELAY_ORIGIN, {
    onClose: () => {
      // Retained mutation IDs are observed, never replayed after a broken socket.
      connection.state = 'reconnecting';
      ui.disconnected('Connection interrupted. Reconnecting to Quarterdeck…', 'reconnecting');
    },
    onDirty: () => ui.dirty(),
    onResumed: () => ui.resumed(),
  });
  window.addEventListener('pagehide', () => relay.close());
  async function pairOrResume() {
    try {
      if (token) await relay.request('/pair', { token });
      connection.state = 'connected';
      ui.connected();
    } catch {
      connection.state = 'ended';
      ui.disconnected('Could not verify pairing. Scan a fresh pairing code from Quarterdeck; check any pending action on the desktop.', 'ended');
    }
  }
  pairOrResume();
})();`;
}
