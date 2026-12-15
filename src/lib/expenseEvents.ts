/**
 * expenseEvents.ts — "the expenses on the server just changed".
 *
 * Every screen keeps some snapshot of the expenses (the Dashboard's rows, the
 * budgets' spend, Reflect's averages), and a write made from one of them used to
 * leave the others showing the old numbers. Whoever writes calls
 * `notifyExpensesChanged()` once the server has accepted it; the view snapshots
 * go stale and mounted-but-hidden screens know to reload when they come back.
 */

import { markViewCachesStale } from './viewCache';

type Listener = () => void;
const listeners = new Set<Listener>();

export function onExpensesChanged(fn: Listener): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function notifyExpensesChanged(): void {
  markViewCachesStale();
  listeners.forEach(fn => { try { fn(); } catch { /* ignore */ } });
}
