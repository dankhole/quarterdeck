export interface MobileMessageRenderEntry {
	id: string;
	role: "user" | "assistant" | "boundary";
	text?: string | null;
	readonly [key: string]: unknown;
}

/**
 * Local styles for the structured message body. The thread owns message grouping,
 * author labels, bubbles, and its surrounding layout.
 */
export const mobileMessageRendererCss = `
.mobile-message-plain,
.mobile-message-boundary,
.mobile-message-paragraph,
.mobile-message-list,
.mobile-message-code-block {
	margin: 0;
	min-width: 0;
	overflow-wrap: anywhere;
}

.mobile-message-plain,
.mobile-message-boundary {
	white-space: pre-wrap;
}

.message-content > * + * {
	margin-top: .75rem;
}

.mobile-message-heading {
	margin: 0;
	font: inherit;
}

.message-content :is(.mobile-message-heading, strong, mark) {
	font-weight: var(--qd-weight-emphasis);
	color: var(--color-text-emphasis);
}

.message-content strong { font-weight: var(--qd-weight-strong); }
.message-content a :is(strong, mark) {
	color: inherit;
}

.mobile-message-list {
	padding-inline-start: 1.35rem;
}

.mobile-message-list > li + li {
	margin-top: .3rem;
}

.mobile-message-inline-code {
	padding: .08em .28em;
	border-radius: .25rem;
	background: var(--phone-surface);
	color: var(--phone-text, #eaf0f5);
	font: 12px/1.45 var(--font-mono);
}

.mobile-message-link {
	color: var(--phone-accent, #a8f0cf);
	text-decoration-thickness: .08em;
	text-underline-offset: .18em;
}

.mobile-message-code-block {
	overflow: hidden;
	border: 1px solid var(--phone-line, #34414e);
	border-radius: 6px;
	background: var(--color-editor);
}

.mobile-message-code-toolbar {
	display: flex;
	align-items: center;
	justify-content: flex-end;
	gap: .5rem;
	min-height: 44px;
	padding-inline-start: 12px;
	color: var(--color-muted-label);
	font-size: 12px;
}

.mobile-message-code-language {
	margin-inline-end: auto;
}

.mobile-message-copy {
	flex: none;
	min-height: 44px;
	padding: 0 12px;
	border: 0;
	color: var(--phone-accent, #a8f0cf);
	background: transparent;
	font: inherit;
	cursor: pointer;
}

.mobile-message-code-block pre {
	max-width: 100%;
	margin: 0;
	overflow: auto;
	padding: 0 12px 10px;
	font: 12px/1.5 var(--font-mono);
	tab-size: 2;
	color: var(--phone-text, #eaf0f5);
}

.mobile-message-code-block code {
	font: inherit;
	white-space: pre;
}
`;

/**
 * Builds the browser-only, DOM-based renderer for structured companion messages.
 * It intentionally does not accept HTML: all source text enters the DOM through
 * text nodes, while the small Markdown subset below creates its own elements.
 */
export function buildMobileMessageRendererJs(): string {
	return String.raw`(() => {
  'use strict';

  const MAX_LINK_LABEL_LENGTH = 2048;
  const MAX_LINK_DESTINATION_LENGTH = 8192;
  const MAX_INLINE_DEPTH = 8;

  function element(tag, className) {
    const result = document.createElement(tag);
    if (className) result.className = className;
    return result;
  }

  function appendText(parent, value) {
    if (value) parent.append(document.createTextNode(value));
  }

  function isSafeHttpUrl(value) {
    if (!value || value.length > MAX_LINK_DESTINATION_LENGTH || /[\u0000-\u001F\u007F\s]/.test(value)) return null;
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
    } catch {
      return null;
    }
  }

  function appendInline(parent, source, depth) {
    let index = 0;
    while (index < source.length) {
      if (source.startsWith('![', index)) {
        const close = source.indexOf('](', index + 2);
        const end = close === -1 ? -1 : source.indexOf(')', close + 2);
        if (end !== -1) {
          appendText(parent, source.slice(index, end + 1));
          index = end + 1;
          continue;
        }
      }

      if (source[index] === '[') {
        const close = source.indexOf('](', index + 1);
        if (close === -1) {
          appendText(parent, source.slice(index));
          return;
        }
        if (close - index - 1 > MAX_LINK_LABEL_LENGTH) {
          const next = close - MAX_LINK_LABEL_LENGTH;
          appendText(parent, source.slice(index, next));
          index = next;
          continue;
        }
        const end = source.indexOf(')', close + 2);
        if (end === -1) {
          appendText(parent, source.slice(index, close + 2));
          index = close + 2;
          continue;
        }
        const label = source.slice(index + 1, close);
        const destination = source.slice(close + 2, end);
        const safeUrl = isSafeHttpUrl(destination);
        if (safeUrl) {
          const link = element('a', 'mobile-message-link');
          link.href = safeUrl;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.referrerPolicy = 'no-referrer';
          appendInline(link, label, depth + 1);
          parent.append(link);
        } else {
          appendText(parent, label);
        }
        index = end + 1;
        continue;
      }

      if (source[index] === '\`') {
        let ticks = 1;
        while (source[index + ticks] === '\`') ticks++;
        // Fenced-code markers are block syntax. Never let malformed fence-like
        // lines become multi-line inline code and consume their literal markers.
        if (ticks <= 2) {
          const marker = '\`'.repeat(ticks);
          const end = source.indexOf(marker, index + ticks);
          if (end !== -1 && !source.slice(index + ticks, end).includes('\n')) {
            const code = element('code', 'mobile-message-inline-code');
            code.textContent = source.slice(index + ticks, end);
            parent.append(code);
            index = end + ticks;
            continue;
          }
        }
      }

      if (depth < MAX_INLINE_DEPTH && (source.startsWith('**', index) || source.startsWith('__', index))) {
        const marker = source.slice(index, index + 2);
        const end = source.indexOf(marker, index + 2);
        if (end > index + 2) {
          const strong = element('strong');
          appendInline(strong, source.slice(index + 2, end), depth + 1);
          parent.append(strong);
          index = end + 2;
          continue;
        }
      }

      const marker = source[index];
      if (depth < MAX_INLINE_DEPTH && (marker === '*' || marker === '_')) {
        const previous = source[index - 1] || '';
        const next = source[index + 1] || '';
        const canOpen = marker !== '_' || !(/[A-Za-z0-9]/.test(previous) && /[A-Za-z0-9]/.test(next));
        const end = canOpen ? source.indexOf(marker, index + 1) : -1;
        if (end > index + 1) {
          const emphasis = element('em');
          appendInline(emphasis, source.slice(index + 1, end), depth + 1);
          parent.append(emphasis);
          index = end + 1;
          continue;
        }
      }

      const nextSpecial = source.slice(index + 1).search(/[!\[\`*_]/);
      const end = nextSpecial === -1 ? source.length : index + 1 + nextSpecial;
      appendText(parent, source.slice(index, end));
      index = end;
    }
  }

  function codeBlock(lines, language) {
    const block = element('section', 'mobile-message-code-block');
    const toolbar = element('div', 'mobile-message-code-toolbar');
    if (language) {
      const label = element('span', 'mobile-message-code-language');
      label.textContent = language;
      toolbar.append(label);
    }
    const copy = element('button', 'mobile-message-copy');
    copy.type = 'button';
    copy.textContent = 'Copy';
    copy.setAttribute('aria-label', 'Copy code');
    copy.setAttribute('aria-live', 'polite');
    const source = lines.join('\n');
    copy.onclick = async () => {
      copy.disabled = true;
      try {
        const clipboard = globalThis.navigator && globalThis.navigator.clipboard;
        if (!clipboard || typeof clipboard.writeText !== 'function') throw new Error('Clipboard unavailable');
        await clipboard.writeText(source);
        copy.textContent = 'Copied';
      } catch {
        copy.textContent = 'Copy failed';
      }
      setTimeout(() => {
        copy.disabled = false;
        copy.textContent = 'Copy';
      }, 1600);
    };
    toolbar.append(copy);
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.textContent = source;
    pre.append(code);
    block.append(toolbar, pre);
    return block;
  }

  function listMatch(line) {
    const unordered = /^\s*[-+*]\s+(.+)$/.exec(line);
    if (unordered) return { kind: 'ul', value: unordered[1], start: null };
    const ordered = /^\s*(\d{1,9})[.)]\s+(.+)$/.exec(line);
    return ordered ? { kind: 'ol', value: ordered[2], start: Number(ordered[1]) } : null;
  }

  function fenceMatch(line) {
    // \x60 avoids template-literal escaping ambiguity and accepts exactly three ticks.
    return /^ {0,3}\x60{3}\s*([^\s\x60]{0,48})?\s*$/.exec(line);
  }

  function headingMatch(line) {
    return /^ {0,3}(#{1,6})\s+(.+)$/.exec(line);
  }

  function renderAssistant(container, rawText) {
    const fragment = document.createDocumentFragment();
    const lines = rawText.replace(/\r\n?/g, '\n').split('\n');
    let index = 0;
    while (index < lines.length) {
      if (!lines[index].trim()) {
        index++;
        continue;
      }

      const fence = fenceMatch(lines[index]);
      if (fence) {
        const language = fence[1] || '';
        index++;
        const codeLines = [];
        while (index < lines.length && !/^ {0,3}\x60{3}\s*$/.test(lines[index])) codeLines.push(lines[index++]);
        if (index < lines.length) index++;
        fragment.append(codeBlock(codeLines, language));
        continue;
      }

      const heading = headingMatch(lines[index]);
      if (heading) {
        const title = element('h' + heading[1].length, 'mobile-message-heading');
        appendInline(title, heading[2], 0);
        fragment.append(title);
        index++;
        continue;
      }

      const firstList = listMatch(lines[index]);
      if (firstList) {
        const list = element(firstList.kind, 'mobile-message-list');
        if (firstList.kind === 'ol' && firstList.start !== 1) list.start = firstList.start;
        while (index < lines.length) {
          const item = listMatch(lines[index]);
          if (!item || item.kind !== firstList.kind) break;
          const row = document.createElement('li');
          appendInline(row, item.value, 0);
          list.append(row);
          index++;
        }
        fragment.append(list);
        continue;
      }

      const paragraphLines = [];
      while (index < lines.length && lines[index].trim() && !fenceMatch(lines[index]) &&
        !headingMatch(lines[index]) && !listMatch(lines[index])) paragraphLines.push(lines[index++]);
      const paragraph = element('p', 'mobile-message-paragraph');
      appendInline(paragraph, paragraphLines.join('\n'), 0);
      fragment.append(paragraph);
    }
    container.replaceChildren(fragment);
  }

  function renderMobileMessage(container, entry) {
    if (!container || typeof container.replaceChildren !== 'function') return;
    const source = entry && typeof entry.text === 'string' ? entry.text : '';
    if (entry && entry.role === 'assistant') {
      renderAssistant(container, source);
      return;
    }
    const body = element('div', entry && entry.role === 'boundary' ? 'mobile-message-boundary' : 'mobile-message-plain');
    body.textContent = source;
    container.replaceChildren(body);
  }

  window.renderMobileMessage = renderMobileMessage;
})();`;
}
