/**
 * must.ts — turn PostgREST's `{ error }` into a throw.
 *
 * A failed query resolves, it doesn't reject: `await supabase.from(…).update(…)`
 * inside a try/catch never reaches the catch, so a save that failed closed its
 * form as if it had worked. Wrap writes in `must()` so the catch is real.
 */
export function must<T extends { error: unknown }>(res: T): T {
  if (res.error) throw res.error;
  return res;
}
