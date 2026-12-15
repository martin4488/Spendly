/**
 * viewCache.ts
 *
 * Generic stale-while-revalidate cache for secondary views (Budgets, Reflect,
 * Recurring). Same idea as dashboardCache but keyed per view, so any tab can
 * render its last snapshot from localStorage *instantly* (no spinner) while a
 * fresh fetch runs in the background.
 *
 * Flow per view:
 * 1. On mount, read the snapshot → render immediately, skip the spinner.
 * 2. In parallel, refetch from Supabase.
 * 3. When fresh data arrives, replace state and rewrite the snapshot.
 *
 * The boot warm-up (AppShell) also primes these caches during idle time so even
 * the very first visit of the app's life is instant.
 */

const PREFIX = 'spendly_view_cache_';
// When the expenses last changed. Outside PREFIX: it isn't a snapshot.
const STALE_KEY = 'spendly_view_stale_at';

interface Envelope<T> {
  userId: string;
  data: T;
  timestamp: number;
}

/** Read a view snapshot. Returns null if missing, wrong user, or corrupt. */
export function readViewCache<T>(key: string, userId: string): T | null {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    if (!raw) return null;
    const parsed: Envelope<T> = JSON.parse(raw);
    if (parsed.userId !== userId) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

/**
 * Age of a snapshot in ms, or null if there isn't one for this user.
 *
 * Used to skip the mount-time refetch when the boot warm-up already fetched this
 * exact data seconds ago — otherwise Budgets, Reflect and Recurring each loaded
 * twice per session (once prefetched, once on first open). Foreground/realtime
 * syncs still refresh these views, so the staleness window stays small.
 */
export function readViewCacheAge(key: string, userId: string): number | null {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    if (!raw) return null;
    const parsed: Envelope<unknown> = JSON.parse(raw);
    if (parsed.userId !== userId || typeof parsed.timestamp !== 'number') return null;
    return Date.now() - parsed.timestamp;
  } catch {
    return null;
  }
}

/** True when a snapshot exists and is younger than `maxAgeMs`. */
export function isViewCacheFresh(key: string, userId: string, maxAgeMs = 60_000): boolean {
  const age = readViewCacheAge(key, userId);
  if (age === null || age >= maxAgeMs) return false;
  try {
    const staleAt = Number(localStorage.getItem(STALE_KEY)) || 0;
    return Date.now() - age > staleAt;
  } catch {
    return false;
  }
}

/**
 * Something the snapshots are computed from changed: none of them counts as
 * fresh any more. They stay readable — still the best thing to paint first.
 */
export function markViewCachesStale(): void {
  try {
    localStorage.setItem(STALE_KEY, String(Date.now()));
  } catch {}
}

/**
 * Write a view snapshot. Silently ignores quota/serialization errors.
 *
 * Pass as `startedAt` the moment the fetch *began*: an expense saved while it
 * was in flight may not be in the data, and the snapshot must count as older.
 */
export function writeViewCache<T>(key: string, userId: string, data: T, startedAt = Date.now()): void {
  try {
    const env: Envelope<T> = { userId, data, timestamp: startedAt };
    localStorage.setItem(PREFIX + key, JSON.stringify(env));
  } catch {
    // localStorage full or unavailable — a missing cache just means a spinner.
  }
}

/** Drop one snapshot that is known to be wrong. */
export function clearViewCache(key: string): void {
  try { localStorage.removeItem(PREFIX + key); } catch {}
}

/** Clear every view cache (e.g. on sign out, so the next user sees nothing stale). */
export function clearViewCaches(): void {
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(PREFIX)) toRemove.push(k);
    }
    toRemove.forEach(k => localStorage.removeItem(k));
  } catch {}
}
