// Typed access to the preload bridge. Every window goes through this module.
import type { AppEvent, SkyfallApi } from '../shared/types.ts';

declare global {
  interface Window {
    skyfall: SkyfallApi;
  }
}

export const sf: SkyfallApi = window.skyfall;

export async function call<T = unknown>(method: string, payload: Record<string, unknown> = {}): Promise<T> {
  return (await sf.invoke(method, payload)) as T;
}

export function onEvent(listener: (event: AppEvent) => void): void {
  sf.onEvent(listener);
}
