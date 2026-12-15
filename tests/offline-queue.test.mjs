/**
 * La cola de gastos sin sincronizar, y sobre todo cuándo tiene derecho a tirar uno.
 *
 * El bug que motivó estas pruebas: postgrest-js no rechaza cuando se cae la red,
 * resuelve con `{ error, status: 0 }`. La cola lo tomaba por un rechazo del
 * servidor y descartaba el gasto: con mala señal (el navegador sigue diciendo
 * `onLine`) cada gasto nuevo se perdía.
 *
 * También fija que un snapshot pedido antes de un cambio no cuente como fresco.
 *
 * No necesita red ni credenciales: supabase está stubbeado.
 */

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k),
};

// Los reintentos se programan con setTimeout: se anotan en vez de esperarlos.
let timers = [];
globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
globalThis.clearTimeout = () => {};

const USER = 'user-1';
let answers = [];
let inserts = [];
globalThis.__supabase = {
  auth: { getSession: async () => ({ data: { session: { user: { id: USER } } } }) },
  from: () => ({
    insert: async rows => { inserts.push(rows); return answers.shift() ?? { error: null, status: 201 }; },
  }),
};

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './supabase') {
      return { url: 'data:text/javascript,export const supabase = globalThis.__supabase;', shortCircuit: true };
    }
    // El código usa imports sin extensión (los resuelve el bundler).
    if (/^\.\/\w+$/.test(specifier)) return next(`${specifier}.ts`, context);
    return next(specifier, context);
  },
});

const { enqueueExpense, flushQueue, getPendingExpenses } = await import('../src/lib/offlineQueue.ts');
const { isViewCacheFresh, markViewCachesStale, writeViewCache } = await import('../src/lib/viewCache.ts');

const NETWORK_DOWN = { error: { message: 'TypeError: Failed to fetch', code: '' }, status: 0 };
const rejected = (status, code) => ({ error: { message: 'x', code }, status });
const row = id => ({ id, user_id: USER, amount: 1, date: '2026-01-01', queued_at: 0 });
const pendingIds = () => getPendingExpenses(USER).map(e => e.id);

beforeEach(() => { store.clear(); answers = []; inserts = []; timers = []; });

test('sin red el gasto queda en la cola y se programa un reintento', async () => {
  enqueueExpense(row('a'));
  answers = [NETWORK_DOWN];
  await flushQueue();
  assert.deepEqual(pendingIds(), ['a']);
  assert.equal(timers.length, 1);
});

test('el reintento lo manda cuando vuelve la señal', async () => {
  enqueueExpense(row('a'));
  answers = [NETWORK_DOWN];
  await flushQueue();
  timers[0].fn();
  await flushQueue();
  assert.deepEqual(pendingIds(), []);
});

test('varios gastos sin red: no se pierde ninguno', async () => {
  for (const id of ['a', 'b', 'c']) enqueueExpense(row(id));
  answers = [NETWORK_DOWN];
  await flushQueue();
  assert.deepEqual(pendingIds(), ['a', 'b', 'c']);
  assert.equal(inserts.length, 1);
});

test('un 5xx o un token vencido tampoco lo descartan', async () => {
  for (const answer of [rejected(503, ''), rejected(401, 'PGRST301')]) {
    store.clear();
    enqueueExpense(row('a'));
    answers = [answer];
    await flushQueue();
    assert.deepEqual(pendingIds(), ['a']);
  }
});

test('un duplicado ya había llegado: sale de la cola', async () => {
  enqueueExpense(row('a'));
  answers = [rejected(409, '23505')];
  await flushQueue();
  assert.deepEqual(pendingIds(), []);
});

test('un rechazo de la base descarta sólo esa fila', async (t) => {
  t.mock.method(console, 'error', () => {});
  enqueueExpense(row('mala'));
  enqueueExpense(row('buena'));
  // El lote falla entero; después van de a una.
  answers = [rejected(409, '23503'), rejected(409, '23503'), { error: null, status: 201 }];
  await flushQueue();
  assert.deepEqual(pendingIds(), []);
  assert.equal(inserts.length, 3);
});

test('un snapshot pedido antes de un cambio no es fresco, uno posterior sí', () => {
  const before = Date.now() - 50;
  markViewCachesStale();
  writeViewCache('budgets', USER, {}, before);
  assert.equal(isViewCacheFresh('budgets', USER), false);
  writeViewCache('budgets', USER, {}, Date.now() + 5);
  assert.equal(isViewCacheFresh('budgets', USER), true);
});

test('sincronizar un gasto vence los snapshots', async () => {
  writeViewCache('budgets', USER, {});
  enqueueExpense(row('a'));
  await flushQueue();
  assert.equal(isViewCacheFresh('budgets', USER), false);
});
