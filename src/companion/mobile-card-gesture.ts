// Keep the native button click for taps, Enter, Space and assistive technology.
export const mobileCardGestureJs = `
    let cancelCardHold = null;
    for (const list of [activityView, board]) list.addEventListener('scroll', () => cancelCardHold?.());
    window.addEventListener('blur', () => cancelCardHold?.());
    document.addEventListener('visibilitychange', () => cancelCardHold?.());
    function bindCardGesture(card, open) {
      let pointer, timer, x, y, suppress = false;
      function clear() {
        clearTimeout(timer); pointer = undefined;
        delete card.dataset.holding;
        if (cancelCardHold === cancel) cancelCardHold = null;
      }
      function cancel() {
        if (pointer !== undefined) { suppress = true; clear(); }
      }
      card.setAttribute('aria-describedby', 'card-help');
      card.setAttribute('aria-keyshortcuts', 'Shift+F10');
      card.onpointerdown = event => {
        cancelCardHold?.();
        if (!event.isPrimary || event.button !== 0) return;
        pointer = event.pointerId; x = event.clientX; y = event.clientY;
        suppress = false; cancelCardHold = cancel;
        card.setPointerCapture(pointer); card.dataset.holding = 'true';
        timer = setTimeout(() => { cancel(); if (card.isConnected) open(true); }, 500);
      };
      card.onpointermove = event => {
        if (event.pointerId === pointer && Math.hypot(event.clientX - x, event.clientY - y) > 9) cancel();
      };
      card.onpointerup = event => { if (event.pointerId === pointer) clear(); };
      card.onpointercancel = card.onlostpointercapture = cancel;
      card.oncontextmenu = event => event.preventDefault();
      card.onkeydown = event => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault(); cancel(); if (!event.repeat) open(true);
        }
      };
      card.onclick = event => {
        if (suppress && event?.detail) { suppress = false; return; }
        open(false);
      };
    }
`;
