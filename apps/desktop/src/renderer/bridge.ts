let scoped: unknown;

/** Sets the bridged API in module scope so production web builds never attach `window.b2`. */
export function setBridge(bridge: unknown): void {
  scoped = bridge;
}

/** Module-scoped bridge when set by `boot.ts`, otherwise Electron's `window.b2`. */
export function getBridge<T>(): T {
  return (scoped ?? (window as unknown as { b2: T }).b2) as T;
}
