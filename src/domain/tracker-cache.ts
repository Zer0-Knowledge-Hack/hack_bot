// Folders and lists change rarely, while one burst of events or a few taps would
// read them over and over against the tracker's per-minute limit. Keys carry the
// person whose connection read the value.

import type { Clock, TaskTracker, TrackerCache, TrackerFolder } from "./ports";

const MAX_ENTRIES = 500;

export function createTtlCache(clock: Clock, ttlMs: number): TrackerCache {
  const entries = new Map<string, { value: unknown; until: number }>();
  return {
    get<T>(key: string) {
      const entry = entries.get(key);
      return entry && entry.until > clock.now() ? (entry.value as T) : undefined;
    },
    set(key, value) {
      if (entries.size >= MAX_ENTRIES) entries.clear();
      entries.set(key, { value, until: clock.now() + ttlMs });
    },
    clear: () => entries.clear(),
  };
}

// The cached value, else a fresh one. `fresh` skips what was cached.
export async function cached<T>(
  cache: TrackerCache | undefined,
  key: string,
  load: () => Promise<T>,
  fresh = false,
): Promise<T> {
  const hit = fresh ? undefined : cache?.get<T>(key);
  if (hit !== undefined) return hit;
  const value = await load();
  cache?.set(key, value);
  return value;
}

export const cachedFolders = (
  tracker: Pick<TaskTracker, "listFolders">,
  cache: TrackerCache | undefined,
  userId: number,
  spaceId: string,
  fresh = false,
): Promise<TrackerFolder[]> =>
  cached(cache, `folders:${userId}:${spaceId}`, () => tracker.listFolders(userId, spaceId), fresh);
