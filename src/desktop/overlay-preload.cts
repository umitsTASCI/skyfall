import { contextBridge, ipcRenderer } from "electron";

// Minimal bridge for the click-through desktop cursor overlay. It can only
// subscribe to cursor coordinates from the main process; no host APIs, state
// or invoke channels are exposed to this window.
type CursorFeed = { visible: boolean; x: number; y: number; pressed: boolean };

contextBridge.exposeInMainWorld("skyfallOverlay", {
  onCursorFeed: (cb: (feed: CursorFeed) => void): void => {
    ipcRenderer.on("skyfall:cursor-feed", (_event, feed: CursorFeed) => cb(feed));
  },
});
