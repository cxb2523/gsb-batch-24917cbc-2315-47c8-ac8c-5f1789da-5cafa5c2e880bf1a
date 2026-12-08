// Ambient types for the optional in-page probe/debug handle installed by App.
// The handle is read-only-ish convenience for automated verification; the
// production UI never depends on it.
import type { AsciiRenderer } from './engine/AsciiRenderer';

declare global {
  interface Window {
    __AURA__?: {
      readonly renderer: AsciiRenderer;
      getSnapshot: () => ReturnType<AsciiRenderer['getGridSnapshot']>;
    };
  }
}

export {};
