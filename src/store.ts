// localStorage wrapper: storage can be unavailable or throw, the app must still work.

export const store = {
  get(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string) {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* ignore */
    }
  },
  number(key: string, fallback: number): number {
    const raw = store.get(key);
    const v = Number(raw);
    return raw !== null && Number.isFinite(v) ? v : fallback;
  },
  json<T>(key: string, fallback: T): T {
    const raw = store.get(key);
    if (raw === null) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  },
};

/** Model kind resolved by the backend after loading. */
export type ModelKind = "translategemma" | "chat";
