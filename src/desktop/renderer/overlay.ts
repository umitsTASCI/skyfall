// Desktop cursor overlay: mirrors the in-app monochrome ring on the real
// display while Skyfall drives the computer. The main process sends
// display-relative DIP coordinates and the pressed state; geometry travels
// through CSS custom properties so the strict style-src 'self' CSP stays intact.

type CursorFeed = {
  visible: boolean;
  x: number;
  y: number;
  pressed: boolean;
};

type OverlayBridge = {
  onCursorFeed: (cb: (feed: CursorFeed) => void) => void;
};

const bridge = (window as unknown as { skyfallOverlay?: OverlayBridge }).skyfallOverlay;
const docEl = document.documentElement;
const layer = document.getElementById("desktop-cursor");
docEl.dataset.cursorVisible = "false";

if (layer instanceof HTMLElement && bridge) {
  let releaseTimer = 0;
  let lastPressed = false;
  let lastVisible = false;

  const hide = (): void => {
    if (lastVisible) {
      lastVisible = false;
      docEl.dataset.cursorVisible = "false";
    }
    window.clearTimeout(releaseTimer);
    layer.classList.remove("is-down");
    lastPressed = false;
  };

  bridge.onCursorFeed((feed) => {
    if (!feed || feed.visible !== true) {
      hide();
      return;
    }
    docEl.style.setProperty("--cursor-x", `${feed.x}px`);
    docEl.style.setProperty("--cursor-y", `${feed.y}px`);
    if (!lastVisible) {
      lastVisible = true;
      docEl.dataset.cursorVisible = "true";
    }
    const pressed = feed.pressed === true;
    if (pressed === lastPressed) return;
    lastPressed = pressed;
    window.clearTimeout(releaseTimer);
    if (pressed) {
      // Restart the ripple animation even for rapid presses.
      layer.classList.remove("is-down");
      void layer.offsetWidth;
      layer.classList.add("is-down");
    } else {
      // Keep the blue click flash visible for a beat after releasing.
      releaseTimer = window.setTimeout(() => layer.classList.remove("is-down"), 200);
    }
  });
}
