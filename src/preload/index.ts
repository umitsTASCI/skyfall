// Preload bridge: the only surface a renderer gets. No Node APIs leak into pages.
import { contextBridge, ipcRenderer } from 'electron';
import { IPC_EVENT, IPC_INVOKE, type AppEvent, type SkyfallApi } from '../shared/types.ts';

const api: SkyfallApi = {
  platform: process.platform,
  invoke(method: string, payload?: unknown): Promise<unknown> {
    return ipcRenderer.invoke(IPC_INVOKE, method, payload ?? {});
  },
  onEvent(listener: (event: AppEvent) => void): () => void {
    const handler = (_event: Electron.IpcRendererEvent, payload: AppEvent) => {
      try {
        listener(payload);
      } catch {
        /* a broken listener must never take the bridge down */
      }
    };
    ipcRenderer.on(IPC_EVENT, handler);
    return () => {
      ipcRenderer.removeListener(IPC_EVENT, handler);
    };
  },
};

contextBridge.exposeInMainWorld('skyfall', api);
