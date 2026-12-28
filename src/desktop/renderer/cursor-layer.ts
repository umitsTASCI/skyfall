// Custom monochrome pointer: a small hollow ring that follows the mouse,
// breathes gently while idle, grows over interactive controls and turns blue
// while pressed. Geometry is driven through CSS custom properties so the
// strict style-src 'self' CSP stays intact (no inline style attributes).

const INTERACTIVE_SELECTOR = [
  "button",
  "a",
  "input",
  "select",
  "textarea",
  "label",
  "[role='button']",
  "[role='tab']",
  "[tabindex]",
].join(",");

export function installCursorLayer(): void {
  const docEl = document.documentElement;
  const layer = document.getElementById("skyfall-cursor");
  if (!(layer instanceof HTMLElement)) return;

  let frame = 0;
  let releaseTimer = 0;
  let nextX = -100;
  let nextY = -100;
  let lastInteractive = false;

  // Write the position on the cursor layer itself instead of :root. A root
  // custom-property change invalidates style for the entire document, which
  // made every pointermove recalculate the full app (and its theme backdrop)
  // on large screens / custom themes.
  const paint = (): void => {
    frame = 0;
    layer.style.setProperty("--cursor-x", `${nextX}px`);
    layer.style.setProperty("--cursor-y", `${nextY}px`);
  };

  const schedulePaint = (): void => {
    if (!frame) frame = requestAnimationFrame(paint);
  };

  const show = (): void => {
    if (docEl.dataset.cursorOn === "true") return;
    docEl.dataset.cursorOn = "true";
  };

  const hide = (): void => {
    if (docEl.dataset.cursorOn === "false") return;
    docEl.dataset.cursorOn = "false";
    window.clearTimeout(releaseTimer);
    layer.classList.remove("is-down");
  };

  const setInteractive = (target: EventTarget | null): void => {
    const interactive =
      target instanceof Element && target.closest(INTERACTIVE_SELECTOR) !== null;
    if (interactive === lastInteractive) return;
    lastInteractive = interactive;
    layer.classList.toggle("is-interactive", interactive);
  };

  document.addEventListener(
    "pointermove",
    (event) => {
      nextX = event.clientX;
      nextY = event.clientY;
      schedulePaint();
      show();
      setInteractive(event.target);
    },
    { passive: true },
  );

  document.addEventListener(
    "pointerdown",
    (event) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      nextX = event.clientX;
      nextY = event.clientY;
      schedulePaint();
      show();
      setInteractive(event.target);
      // Restart the ripple animation even for rapid presses.
      window.clearTimeout(releaseTimer);
      layer.classList.remove("is-down");
      void layer.offsetWidth;
      layer.classList.add("is-down");
    },
    { passive: true, capture: true },
  );

  // Keep the blue click flash visible for a beat after releasing the button.
  const release = (): void => {
    window.clearTimeout(releaseTimer);
    releaseTimer = window.setTimeout(() => layer.classList.remove("is-down"), 200);
  };
  document.addEventListener("pointerup", release, { passive: true, capture: true });
  document.addEventListener("pointercancel", release, { passive: true, capture: true });
  document.addEventListener("mouseleave", hide);
  docEl.addEventListener("pointerleave", (event) => {
    if (event.pointerType === "mouse") hide();
  });
  window.addEventListener("blur", hide);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) hide();
  });

  docEl.dataset.cursorOn = "false";
  docEl.dataset.cursor = "custom";
}
