/** Browser-side reconciliation and scrolling. The renderer supplies only safe message bodies. */
export function buildMobileThreadViewJs(): string {
	return `
  function conversationIdentity(response) {
    return String(response.generation ?? response.conversationGeneration ?? response.sessionInstanceId ?? '');
  }
  function atEnd(scroller) { return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 96; }
  function firstVisibleMessage(scroller) {
    for (const element of scroller.querySelectorAll('[data-entry-id]')) {
      if (element.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top) return { id: element.dataset.entryId, top: element.getBoundingClientRect().top };
    }
    return null;
  }
  function renderConversation(messages, scroller, jumpButton, entries, generation) {
    const follow = !messages.children.length || atEnd(scroller);
    const anchor = !follow && firstVisibleMessage(scroller);
    const existing = new Map(Array.from(messages.children, element => [element.dataset.entryId, element]));
    const fragment = document.createDocumentFragment();
    let appended = 0;
    for (const entry of entries) {
      if (!entry || typeof entry.id !== 'string') continue;
      let element = existing.get(entry.id);
      const fingerprint = JSON.stringify([generation, entry.role, entry.type, entry.kind, entry.text]);
      if (!element || element.dataset.fingerprint !== fingerprint) {
        element = document.createElement('li');
        element.dataset.entryId = entry.id;
        element.dataset.fingerprint = fingerprint;
        const isBoundary = entry.role === 'boundary' || entry.type === 'boundary';
        if (isBoundary) {
          element.className = 'message-boundary';
          element.textContent = ({ started:'Conversation started', resumed:'Conversation resumed', restarted:'New session', compacted:'History compacted', interrupted:'Interrupted', history_gap:'Earlier history unavailable' })[entry.kind] || 'Conversation boundary';
        } else {
          element.className = entry.role === 'user' ? 'message-user' : 'message-assistant';
          if (entry.role !== 'user') {
            const author = document.createElement('p'); author.className = 'message-author'; author.textContent = 'Agent'; element.append(author);
          }
          const content = document.createElement('div'); content.className = 'message-content';
          try { window.renderMobileMessage(content, entry); } catch { content.textContent = String(entry.text ?? ''); }
          element.append(content);
        }
        if (!existing.has(entry.id)) appended++;
      }
      fragment.append(element);
    }
    messages.replaceChildren(fragment);
    if (follow) scroller.scrollTop = scroller.scrollHeight;
    else if (anchor) {
      const restored = Array.from(messages.children).find(element => element.dataset.entryId === anchor.id);
      if (restored) scroller.scrollTop += restored.getBoundingClientRect().top - anchor.top;
    }
    jumpButton.hidden = follow || (appended === 0 && jumpButton.hidden);
  }
`;
}
