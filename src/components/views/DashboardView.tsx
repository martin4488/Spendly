'use client';

import { useState, useEffect, useRef, useMemo, useCallback, memo } from 'react';
import type { User } from '@supabase/auth-js';
import { supabase } from '@/lib/supabase';
import { ExpenseListItem, Category } from '@/types';
import { Plus, Search, X } from 'lucide-react';
import CategoryIcon from '@/components/ui/CategoryIcon';
import type { CurrencyCode } from '@/lib/currency';
import { getCategories, getCategoriesSync, onCategoriesChanged } from '@/lib/categoryCache';
import SwipeableRow from '@/components/SwipeableRow';
import { readDashboardCache, writeDashboardCache, buildCategoriesMapFromCache, onDashboardSnapshot } from '@/lib/dashboardCache';
import { useSyncOnForeground } from '@/lib/useSyncOnForeground';
import { toast } from '@/lib/toast';
import { confirmDialog } from '@/lib/confirm';
import { getPendingExpenses, onQueueChange, onExpensesSynced, flushQueue, startAutoFlush, dequeueExpense, type PendingExpense } from '@/lib/offlineQueue';
import { reportRpcFallback } from '@/lib/rpcFallback';
import Amount from '@/components/ui/Amount';
import DashboardSkeleton from '@/components/ui/DashboardSkeleton';
import { toDateStr, addDaysStr } from '@/lib/dateUtils';
import { useLocalToday } from '@/lib/useLocalToday';
import { noteLocalWrite } from '@/lib/localWrites';
import { notifyExpensesChanged, onExpensesChanged } from '@/lib/expenseEvents';

import AddExpenseModal from '@/components/LazyAddExpenseModal';

type ViewMode = 'months' | 'years';

const PENDING_LABEL_DELAY_MS = 3000;

const MONTHS_ES = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
const MONTHS_SHORT_ES = ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];

// Exactly the columns the list renders — `select('*')` also shipped notes,
// user_id and three timestamps that nothing here reads.
const EXPENSE_COLUMNS = 'id, amount, description, date, category_id, is_recurring, original_currency, original_amount';

// Rows are rendered a screenful of days at a time. A year of history is a few
// thousand rows, and each one is a swipeable row + icon + amount (~20 DOM nodes),
// which is enough to make scrolling stutter on a phone if it's all mounted.
const DAYS_PER_PAGE = 30;

function formatDayLabel(dateStr: string, todayStr: string, yesterdayStr: string): string {
  if (dateStr === todayStr) return 'Hoy';
  if (dateStr === yesterdayStr) return 'Ayer';
  const [, m, d] = dateStr.split('-');
  const month = MONTHS_ES[parseInt(m, 10) - 1];
  return `${parseInt(d, 10)} de ${month}`;
}

// ── Custom chart ──────────────────────────────────────────────────────────────
const WalletChart = memo(function WalletChart({
  data,
  selectedIndex,
  onSelect,
}: {
  data: { name: string; year: string; total: number; isCurrent: boolean }[];
  selectedIndex: number;
  onSelect: (index: number) => void;
}) {
  const W = 340;
  const H = 130;
  const padL = 36;
  const padR = 4;
  const padTop = 24;
  const padBottom = 32;
  const plotH = H - padTop - padBottom;
  const plotW = W - padL - padR;

  const maxVal = Math.max(...data.map(d => d.total), 1);
  const topVal = maxVal * 1.15;
  const midVal = topVal / 2;

  const fmtGrid = (v: number) => v >= 1000 ? `${(v / 1000).toFixed(1).replace('.0', '')}k` : `${Math.round(v)}`;

  const toY = (v: number) => padTop + plotH - (v / topVal) * plotH;
  const baseY = toY(0);
  const midY = toY(midVal);
  const topY = toY(topVal);

  const n = data.length;
  const slotW = plotW / n;
  const barW = slotW * 0.45;

  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} style={{ display: 'block' }}>
      {[
        { y: topY, label: fmtGrid(topVal) },
        { y: midY, label: fmtGrid(midVal) },
      ].map((g, i) => (
        <g key={i}>
          <line x1={padL} y1={g.y} x2={W - padR} y2={g.y} stroke="rgba(255,255,255,0.06)" strokeDasharray="2 3" strokeWidth={1} />
          <text x={padL - 4} y={g.y + 3} textAnchor="end" fill="#71717a" fontSize={9} fontFamily="var(--font-mono)">{g.label}</text>
        </g>
      ))}
      <line x1={padL} y1={baseY} x2={W - padR} y2={baseY} stroke="rgba(255,255,255,0.15)" strokeWidth={1.5} />
      <text x={padL - 4} y={baseY + 3} textAnchor="end" fill="#71717a" fontSize={9} fontFamily="var(--font-mono)">0</text>

      {data.map((entry, i) => {
        const cx = padL + i * slotW + slotW / 2;
        const barH = Math.max((entry.total / topVal) * plotH, entry.total > 0 ? 2 : 0);
        const barX = cx - barW / 2;
        const barY = baseY - barH;
        const isSelected = i === selectedIndex;
        const tapX = padL + i * slotW;

        return (
          <g key={i} style={{ cursor: 'pointer' }} onClick={() => onSelect(i)}>
            <rect x={tapX} y={padTop} width={slotW} height={plotH + padBottom} fill="transparent" />
            <title>{entry.name} {entry.year}: {Math.round(entry.total)}</title>
            <rect
              x={barX}
              y={barY}
              width={barW}
              height={barH}
              rx={3}
              fill={isSelected ? '#f87171' : 'rgba(248,113,113,0.32)'}
              opacity={isSelected ? 1 : 0.7}
            />
            <text x={cx} y={baseY + 13} textAnchor="middle"
              fill={isSelected ? '#f4f4f5' : '#a1a1aa'} fontSize={10}
              fontWeight={isSelected ? 700 : 500}>
              {entry.name}
            </text>
            {entry.year && (
              <text x={cx} y={baseY + 24} textAnchor="middle" fill={isSelected ? '#a1a1aa' : '#71717a'} fontSize={9} fontFamily="var(--font-mono)">
                {entry.year}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
});

/**
 * `next`, but reusing the object from `prev` for every row that didn't change —
 * and `prev` itself when nothing did. Refreshes mostly return exactly what's on
 * screen (the boot RPC landing over last session's snapshot, every sync), and
 * fresh objects for identical rows made every memoized row render again.
 */
function reuseRows(prev: ExpenseListItem[], next: ExpenseListItem[]): ExpenseListItem[] {
  if (prev.length === 0 || next.length === 0) return next;
  const byId = new Map(prev.map(e => [e.id, e]));
  let unchanged = prev.length === next.length;
  const out = next.map((e, i) => {
    const old = byId.get(e.id);
    const row = old
      && Number(old.amount) === Number(e.amount)
      && old.description === e.description
      && old.date === e.date
      && old.category_id === e.category_id
      && old.is_recurring === e.is_recurring
      && (old.original_currency ?? null) === (e.original_currency ?? null)
      && Number(old.original_amount ?? 0) === Number(e.original_amount ?? 0)
      ? old : e;
    if (row !== prev[i]) unchanged = false;
    return row;
  });
  return unchanged ? prev : out;
}

function sameCat(a: Category | null | undefined, b: Category | null | undefined): boolean {
  return a === b || (!!a && !!b
    && a.name === b.name && a.icon === b.icon && a.color === b.color && a.parent_id === b.parent_id);
}

// ─── Memoized expense row ───────────────────────────────────────────────────
// `onEdit` / `onDelete` take the row's data instead of closing over it: the
// parent can then pass the *same* function identity to every row on every
// render, which is what lets this `memo` actually hold. With per-row arrow
// props it never did, so a single keystroke in the search box (or any sync)
// re-rendered every mounted row.
const ExpenseRow = memo(function ExpenseRow({
  expense,
  categoriesMap,
  defaultCurrency,
  pending,
  onEdit,
  onDelete,
}: {
  expense: ExpenseListItem;
  categoriesMap: Map<string, Category>;
  defaultCurrency: CurrencyCode;
  pending?: boolean;
  onEdit: (expense: ExpenseListItem) => void;
  onDelete: (id: string) => void;
}) {
  const cat = expense.category_id ? categoriesMap.get(expense.category_id) : null;
  const parentCat = cat?.parent_id ? categoriesMap.get(cat.parent_id) : null;

  const primaryLabel = parentCat ? parentCat.name : (cat?.name || 'Sin categoría');
  const subLabel = parentCat ? cat?.name : null;

  const catDisplayName = subLabel || cat?.name || '';
  const showDescription = !!expense.description && expense.description !== catDisplayName;

  const handleEdit = useCallback(() => onEdit(expense), [onEdit, expense]);
  const handleDelete = useCallback(() => onDelete(expense.id), [onDelete, expense.id]);

  return (
    <SwipeableRow onTap={handleEdit} onDelete={handleDelete} className="border-b border-dark-800/40">
      <div className="flex items-center gap-2.5 px-3 py-2 bg-dark-900 active:bg-dark-800/60 transition-colors cursor-pointer select-none">
        <CategoryIcon icon={cat?.icon || 'banknote'} color={cat?.color ?? '#475569'} size={36} rounded="xl" />
        <div className="flex-1 min-w-0">
          <p className="text-[12px] font-semibold truncate leading-tight">
            {primaryLabel}
            {subLabel && (
              <span className="text-dark-400 font-normal"> · {subLabel}</span>
            )}
            {expense.is_recurring && ' 🔄'}
            {pending && (
              <span className="ml-1.5 inline-flex items-center gap-0.5 align-middle text-[9px] font-medium text-amber-400/90">
                <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
                pendiente
              </span>
            )}
          </p>
          {showDescription && (
            <p className="text-[10px] text-dark-500 mt-0.5 leading-tight truncate">{expense.description}</p>
          )}
        </div>
        <Amount value={Number(expense.amount)} currency={defaultCurrency} size="sm" color="text-red-400" weight="bold" className="flex-shrink-0" />
      </div>
    </SwipeableRow>
  );
}, (a, b) => {
  if (a.expense !== b.expense || a.defaultCurrency !== b.defaultCurrency || a.pending !== b.pending
    || a.onEdit !== b.onEdit || a.onDelete !== b.onDelete) return false;
  if (a.categoriesMap === b.categoriesMap) return true;
  // A new map (every category refresh) only matters if *this* row's category or
  // its parent actually changed.
  const id = a.expense.category_id;
  const ca = id ? a.categoriesMap.get(id) : null;
  const cb = id ? b.categoriesMap.get(id) : null;
  if (!sameCat(ca, cb)) return false;
  const pid = ca?.parent_id;
  return !pid || sameCat(a.categoriesMap.get(pid), b.categoriesMap.get(pid));
});

// ─────────────────────────────────────────────────────────────────────────────

/**
 * AppShell keeps this view mounted behind the other tabs — it's the one everybody
 * returns to and the costliest to mount. `active` is false while it's hidden:
 * syncs then only mark it dirty, and it reloads when it comes back.
 */
export default function DashboardView({ user, active, onNavigate, defaultCurrency }: { user: User; active: boolean; onNavigate: (tab: any, date?: Date, viewMode?: 'months' | 'years') => void; defaultCurrency: CurrencyCode }) {
  // Read cached snapshot once — on cold start this is what `page.tsx` boot RPC just wrote.
  const cached = useMemo(() => readDashboardCache(user.id), [user.id]);
  const hasCachedData = !!cached;

  const [expenses, setExpenses] = useState<ExpenseListItem[]>(cached?.expenses || []);
  // Prefer the shared category cache's Map: it's the same object across reloads,
  // so `ExpenseRow`'s memo holds instead of every row re-rendering on each sync.
  const [categoriesMap, setCategoriesMap] = useState<Map<string, Category>>(
    () => getCategoriesSync(user.id) || (cached ? buildCategoriesMapFromCache(cached.categories) : new Map())
  );
  const [loading, setLoading] = useState(!hasCachedData);
  const [chartTotals, setChartTotals] = useState<Record<string, number>>(cached?.chartTotals || {});
  const [yearTotals, setYearTotals] = useState<Record<number, number>>({});
  const [viewMode, setViewMode] = useState<ViewMode>('months');
  const [extendedLoaded, setExtendedLoaded] = useState(false);
  const [showAddExpense, setShowAddExpense] = useState(false);
  const [editingExpense, setEditingExpense] = useState<any>(null);
  const [showSearch, setShowSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);

  // Offline write queue: expenses added without a connection, shown optimistically
  // until they sync. Start auto-flush (on reconnect) and track queue changes.
  const [pending, setPending] = useState<PendingExpense[]>(() => getPendingExpenses(user.id));
  useEffect(() => {
    startAutoFlush();
    return onQueueChange(() => setPending(getPendingExpenses(user.id)));
  }, [user.id]);

  const [selectedBarIndex, setSelectedBarIndex] = useState<number>(5);

  // El día local, que se recalcula solo al cambiar de día — antes esto era
  // `useMemo(..., [])` y una PWA abierta pasada la medianoche seguía tratando a
  // ayer como hoy (ver useLocalToday).
  const todayStr = useLocalToday();
  const yesterdayLabelStr = useMemo(() => addDaysStr(todayStr, -1), [todayStr]);
  const currentYear = useMemo(() => Number(todayStr.slice(0, 4)), [todayStr]);
  const currentMonth = useMemo(() => Number(todayStr.slice(5, 7)) - 1, [todayStr]);

  // The list on screen is the live 30-day window (search only filters it).
  const liveListShownRef = useRef(true);
  liveListShownRef.current = viewMode === 'months' && selectedBarIndex === 5;

  // Last known rows for the live period, in each view mode. Tapping back onto the
  // current bar restores these instantly instead of waiting on a refetch.
  const livePeriodRef = useRef<{ months: ExpenseListItem[] | null; years: ExpenseListItem[] | null }>({
    months: cached?.expenses || null,
    years: null,
  });

  // Only swap the map when it's actually a different one — a fresh Map with the
  // same contents would invalidate every memoized row for nothing.
  const adoptCategories = useCallback((map: Map<string, Category>) => {
    setCategoriesMap(prev => (prev === map ? prev : map));
  }, []);

  /**
   * Refresca el período vivo: los últimos 30 días de gastos + los totales del
   * gráfico + el cache.
   *
   * `applyToList` en false actualiza todo menos la lista en pantalla. Sirve para
   * refrescar el gráfico cuando el usuario está mirando un mes pasado — llamarla
   * a secas ahí le reemplazaba la lista por la de los últimos 30 días dejando el
   * encabezado en el mes viejo.
   */
  const loadDashboard = useCallback(async (applyToList = true) => {
    try {
      const now = new Date();
      const start31 = new Date(now);
      start31.setDate(start31.getDate() - 30);
      const startStr = toDateStr(start31);

      const sixMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 5, 1);
      const chartStart = `${sixMonthsAgo.getFullYear()}-${String(sixMonthsAgo.getMonth() + 1).padStart(2, '0')}-01`;

      const [{ data: rpcResult, error: rpcError }, fetchedCats] = await Promise.all([
        supabase.rpc('get_dashboard_data', {
          p_user_id: user.id,
          p_recent_start: startStr,
          p_chart_start: chartStart,
        }),
        getCategories(user.id),
      ]);
      // A failed category fetch resolves to an empty map. Keep the last known
      // list: writing the empty one to the snapshot would leave the add-expense
      // picker with nothing to paint on the next launch.
      const map = fetchedCats.size > 0 ? fetchedCats : getCategoriesSync(user.id) ?? fetchedCats;

      let freshExpenses: ExpenseListItem[] = [];
      let freshTotals: Record<string, number> = {};

      if (rpcError || !rpcResult) {
        reportRpcFallback('get_dashboard_data', rpcError, 'DashboardView');
        const [expRes, chartRes] = await Promise.all([
          supabase.from('expenses').select(EXPENSE_COLUMNS).eq('user_id', user.id).gte('date', startStr).order('date', { ascending: false }).limit(500),
          // Con `limit` y sin `order`, un recorte se queda con filas arbitrarias y
          // los totales del gráfico salen mal sin avisar (mismo problema que la
          // migración 002 arregló adentro de `get_boot_data`).
          supabase.from('expenses').select('date, amount').eq('user_id', user.id).gte('date', chartStart).order('date', { ascending: false }).limit(10000),
        ]);
        // Offline / fetch failed: Supabase resolves with { error } instead of
        // throwing. Bail without clobbering the current list or the cache — otherwise
        // an offline refresh wipes every expense and overwrites the snapshot with [].
        if (expRes.error || chartRes.error) return;
        freshExpenses = expRes.data || [];
        (chartRes.data || []).forEach((e: any) => {
          const month = e.date.slice(0, 7);
          freshTotals[month] = (freshTotals[month] || 0) + Number(e.amount);
        });
      } else {
        freshExpenses = rpcResult.recent_expenses || [];
        (rpcResult.monthly_totals || []).forEach((row: { month: string; total: number }) => {
          freshTotals[row.month] = Number(row.total);
        });
      }

      livePeriodRef.current.months = freshExpenses;
      // Checked on arrival, not on call: if the user tapped a past month while
      // this was in flight, the 30-day list must not land on top of it.
      if (applyToList && liveListShownRef.current) setExpenses(prev => reuseRows(prev, freshExpenses));
      setChartTotals(freshTotals);
      adoptCategories(map);
      writeDashboardCache(user.id, freshExpenses, freshTotals, map);
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  }, [user.id, adoptCategories]);

  // Mount logic: skip the redundant fetch when boot RPC already populated the cache
  // (which is the common case — see `page.tsx`'s `runUnifiedBoot`).
  // Only refetch on mount if there's no usable cache. This halves request volume on
  // every navigation back to Dashboard.
  const didMountFetchRef = useRef(false);
  useEffect(() => {
    if (didMountFetchRef.current) return;
    didMountFetchRef.current = true;
    if (!hasCachedData) {
      loadDashboard();
    }
    // If we have a cache, the boot RPC already refreshed it for this session.
  }, [hasCachedData, loadDashboard]);

  useEffect(() => {
    if (showSearch && searchRef.current) searchRef.current.focus();
  }, [showSearch]);

  // ── Adopt the boot snapshot ──────────────────────────────────────────────
  // We mount off the localStorage cache, which is last session's data; the boot
  // RPC lands a moment later. Take it, but only while we're showing the live
  // current month — never clobber a historical period or a search the user is
  // looking at.
  const canAdoptSnapshot = viewMode === 'months' && selectedBarIndex === 5 && !searchQuery;
  const canAdoptRef = useRef(canAdoptSnapshot);
  canAdoptRef.current = canAdoptSnapshot;

  useEffect(() => {
    return onDashboardSnapshot(snapshot => {
      if (snapshot.userId !== user.id) return;
      livePeriodRef.current.months = snapshot.expenses;
      if (!canAdoptRef.current) return;
      setExpenses(prev => reuseRows(prev, snapshot.expenses));
      setChartTotals(snapshot.chartTotals);
      adoptCategories(getCategoriesSync(user.id) || buildCategoriesMapFromCache(snapshot.categories));
      setLoading(false);
    });
  }, [user.id, adoptCategories]);

  // ── Queued expenses that just reached the server ─────────────────────────
  // Every new expense goes through the offline queue (see AddExpenseModal), and
  // the moment it syncs it leaves the queue. Fold it into the server rows right
  // then, or it would blink out until the reload that follows brings it back.
  useEffect(() => {
    return onExpensesSynced(rows => {
      const mine = rows.filter(r => r.user_id === user.id);
      if (mine.length === 0) return;
      const windowStart = addDaysStr(todayStr, -30);
      const merge = (list: ExpenseListItem[]) => {
        const have = new Set(list.map(e => e.id));
        const added: ExpenseListItem[] = mine
          .filter(r => !have.has(r.id) && r.date >= windowStart)
          .map(r => ({
            id: r.id, amount: r.amount, description: r.description ?? '',
            date: r.date, category_id: r.category_id, is_recurring: false,
            original_currency: r.original_currency, original_amount: r.original_amount,
          }));
        if (added.length === 0) return list;
        return [...added, ...list].sort((a, b) => b.date.localeCompare(a.date));
      };
      const live = livePeriodRef.current.months;
      if (live) {
        const before = new Set(live.map(e => e.id));
        livePeriodRef.current.months = merge(live);
        // The pending overlay counted them in the headline until now; the next
        // reload replaces these with the server's totals.
        setChartTotals(prev => {
          const next = { ...prev };
          for (const r of mine) {
            if (before.has(r.id)) continue;
            const key = r.date.slice(0, 7);
            next[key] = (next[key] || 0) + Number(r.amount);
          }
          return next;
        });
      }
      if (liveListShownRef.current) setExpenses(merge);
    });
  }, [user.id, todayStr]);

  // ── Past periods ──────────────────────────────────────────────────────────
  // Rows of past months/years already fetched this session, so flipping between
  // bars paints at once (and refreshes behind). `periodSeqRef` drops responses
  // for a bar the user already tapped away from — with quick taps, a slow answer
  // for March used to land on top of April. Cleared on any mutation.
  const periodRowsRef = useRef(new Map<string, ExpenseListItem[]>());
  const periodSeqRef = useRef(0);

  const loadPeriodRows = useCallback(async (key: string, start: string, end: string, limit: number) => {
    const seq = ++periodSeqRef.current;
    const known = periodRowsRef.current.get(key);
    if (known) setExpenses(known);
    try {
      const { data, error } = await supabase
        .from('expenses')
        .select(EXPENSE_COLUMNS)
        .eq('user_id', user.id)
        .gte('date', start)
        .lte('date', end)
        .order('date', { ascending: false })
        .limit(limit);
      // Offline: keep whatever is on screen instead of an empty list.
      if (error || !data) return null;
      periodRowsRef.current.set(key, data);
      if (seq === periodSeqRef.current) setExpenses(data);
      return data;
    } catch (err) {
      console.error(err);
      return null;
    }
  }, [user.id]);

  // ── Load expenses for a specific past month ───────────────────────────────
  const loadMonthExpenses = useCallback((year: number, month: number) => {
    const mm = String(month + 1).padStart(2, '0');
    const lastDay = new Date(year, month + 1, 0).getDate();
    return loadPeriodRows(`${year}-${mm}`, `${year}-${mm}-01`, `${year}-${mm}-${String(lastDay).padStart(2, '0')}`, 500);
  }, [loadPeriodRows]);

  // ── Load expenses for a specific past year ────────────────────────────────
  const loadYearExpenses = useCallback(async (year: number) => {
    const data = await loadPeriodRows(String(year), `${year}-01-01`, `${year}-12-31`, 2000);
    if (data && year === currentYear) livePeriodRef.current.years = data;
  }, [loadPeriodRows, currentYear]);

  /** Igual que `loadDashboard` pero para la vista por año. Ver `applyToList` allá. */
  const loadExtended = useCallback(async (applyToList = true) => {
    try {
      const yr = currentYear;
      const yearStart = `${yr}-01-01`;
      const yearEnd = `${yr}-12-31`;

      const [{ data: rpcData, error: rpcError }, { data: currentYearExpData }] = await Promise.all([
        supabase.rpc('get_yearly_totals', {
          p_user_id: user.id,
          p_start_year: yr - 5,
          p_end_year: yr,
        }),
        supabase
          .from('expenses')
          .select(EXPENSE_COLUMNS)
          .eq('user_id', user.id)
          .gte('date', yearStart)
          .lte('date', yearEnd)
          .order('date', { ascending: false })
          .limit(2000),
      ]);

      // No client-side fallback here: the year chart just comes back empty.
      // Worth shouting about for exactly that reason.
      if (rpcError || !rpcData) {
        reportRpcFallback('get_yearly_totals', rpcError, 'DashboardView (vista por año)');
      }

      const totals: Record<number, number> = {};
      (rpcData || []).forEach((row: { year: number; total: number }) => {
        totals[row.year] = Number(row.total);
      });
      setYearTotals(totals);
      livePeriodRef.current.years = currentYearExpData || [];
      if (applyToList) setExpenses(currentYearExpData || []);
      setExtendedLoaded(true);
    } catch (err) {
      console.error(err);
    }
  }, [currentYear, user.id]);

  const handleViewModeChange = useCallback((mode: ViewMode) => {
    setViewMode(mode);
    setSelectedBarIndex(5);
    if (mode === 'years') {
      loadExtended();
    } else if (extendedLoaded) {
      setExtendedLoaded(false);
      loadDashboard();
    }
  }, [extendedLoaded, loadExtended, loadDashboard]);

  // ── Handle bar selection ──────────────────────────────────────────────────
  const handleBarSelect = useCallback(async (index: number) => {
    setSelectedBarIndex(index);
    if (index === 5) {
      periodSeqRef.current++;
      // Back to the live period: paint the rows we already have, then refresh in
      // the background. Waiting on a round-trip here made the most common tap on
      // the chart the slowest one.
      const cachedRows = viewMode === 'months' ? livePeriodRef.current.months : livePeriodRef.current.years;
      if (cachedRows) setExpenses(cachedRows);
      if (viewMode === 'months') loadDashboard();
      else loadYearExpenses(currentYear);
      return;
    }
    if (viewMode === 'months') {
      const offset = 5 - index;
      const targetDate = new Date(currentYear, currentMonth - offset, 1);
      await loadMonthExpenses(targetDate.getFullYear(), targetDate.getMonth());
    } else {
      const targetYear = currentYear - (5 - index);
      await loadYearExpenses(targetYear);
    }
  }, [viewMode, currentYear, currentMonth, loadDashboard, loadMonthExpenses, loadYearExpenses]);

  // ── Derive the selected period info ──────────────────────────────────────
  const selectedPeriod = useMemo(() => {
    if (viewMode === 'months') {
      const offset = 5 - selectedBarIndex;
      const d = new Date(currentYear, currentMonth - offset, 1);
      return { year: d.getFullYear(), month: d.getMonth(), isCurrentPeriod: selectedBarIndex === 5 };
    } else {
      const year = currentYear - (5 - selectedBarIndex);
      return { year, month: -1, isCurrentPeriod: selectedBarIndex === 5 };
    }
  }, [selectedBarIndex, viewMode, currentYear, currentMonth]);

  // ── Hidden behind another tab ────────────────────────────────────────────
  const activeRef = useRef(active);
  activeRef.current = active;
  const dirtyRef = useRef(false);

  // Our own writes reload through `reloadAfterMutation`; this is for the ones
  // made from other screens (an edit in Budgets, a new recurring expense…).
  useEffect(() => onExpensesChanged(() => { if (!activeRef.current) dirtyRef.current = true; }), []);
  useEffect(
    () => onCategoriesChanged((uid, map) => { if (uid === user.id) adoptCategories(map); }),
    [user.id, adoptCategories],
  );

  // ── Cross-device sync ────────────────────────────────────────────────────
  // Refetch when the app returns to the foreground or a realtime change lands.
  // Only refresh the current period + non-search view so we never clobber a
  // historical month/year the user is inspecting.
  const syncNow = useCallback(() => {
    flushQueue();
    if (!active) { dirtyRef.current = true; return; }
    if (searchQuery || !selectedPeriod.isCurrentPeriod) return;
    if (viewMode === 'months') loadDashboard();
    else loadExtended();
  }, [active, searchQuery, selectedPeriod.isCurrentPeriod, viewMode, loadDashboard, loadExtended]);

  useSyncOnForeground(user.id, syncNow);

  /**
   * Refresco después de crear, editar o borrar un gasto.
   *
   * Hay que actualizar dos cosas: la lista del período que el usuario está
   * mirando y los totales del gráfico. Acá se llamaba a `loadDashboard()` a
   * secas, que sólo sabe del período vivo: borrar un gasto mientras se miraba un
   * mes pasado (o la vista por año) reemplazaba la lista por la de los últimos
   * 30 días, con el encabezado todavía en el período viejo.
   */
  const reloadAfterMutation = useCallback(() => {
    periodRowsRef.current.clear();
    if (viewMode === 'years') {
      if (selectedPeriod.isCurrentPeriod) loadExtended();
      // El gráfico de años se refresca sin tocar la lista del año que se mira.
      else { loadYearExpenses(selectedPeriod.year); loadExtended(false); }
      return;
    }
    if (selectedPeriod.isCurrentPeriod) loadDashboard();
    else { loadMonthExpenses(selectedPeriod.year, selectedPeriod.month); loadDashboard(false); }
  }, [viewMode, selectedPeriod, loadDashboard, loadExtended, loadMonthExpenses, loadYearExpenses]);

  const reloadAfterMutationRef = useRef(reloadAfterMutation);
  reloadAfterMutationRef.current = reloadAfterMutation;

  // Back on screen: catch up with whatever changed meanwhile. Not on mount —
  // that's the boot's job.
  const wasActiveRef = useRef(active);
  useEffect(() => {
    const returning = active && !wasActiveRef.current;
    wasActiveRef.current = active;
    if (!returning) return;
    // A cache hit unless categories were edited; then it refetches and
    // `onCategoriesChanged` above delivers the new ones.
    getCategories(user.id);
    if (dirtyRef.current) {
      dirtyRef.current = false;
      reloadAfterMutationRef.current();
    }
  }, [active, user.id]);

  // Whether to overlay queued (offline) expenses — only on the live current month.
  const showPending = selectedPeriod.isCurrentPeriod && viewMode === 'months';

  // ── Header total from selected bar ───────────────────────────────────────
  const accumulatedTotal = useMemo(() => {
    if (viewMode === 'months') {
      const key = `${selectedPeriod.year}-${String(selectedPeriod.month + 1).padStart(2, '0')}`;
      const base = chartTotals[key] || 0;
      // Include pending (offline) expenses for the current month so the headline
      // figure matches the rows shown below.
      const pendingSum = showPending
        ? pending.reduce((s, p) => (p.date.slice(0, 7) === key ? s + Number(p.amount) : s), 0)
        : 0;
      return base + pendingSum;
    }
    return yearTotals[selectedPeriod.year] || 0;
  }, [viewMode, chartTotals, yearTotals, selectedPeriod, showPending, pending]);

  const chartData = useMemo(() => {
    const data: { name: string; year: string; total: number; isCurrent: boolean }[] = [];
    if (viewMode === 'months') {
      for (let i = 5; i >= 0; i--) {
        const m = currentMonth - i;
        const y = currentYear + Math.floor(m / 12);
        const mo = ((m % 12) + 12) % 12;
        const key = `${y}-${String(mo + 1).padStart(2, '0')}`;
        data.push({
          name: MONTHS_SHORT_ES[mo],
          year: String(y),
          total: chartTotals[key] || 0,
          isCurrent: i === 0,
        });
      }
    } else {
      for (let i = 5; i >= 0; i--) {
        const year = currentYear - i;
        data.push({ name: String(year), year: '', total: yearTotals[year] || 0, isCurrent: i === 0 });
      }
    }
    return data;
  }, [viewMode, chartTotals, yearTotals, currentMonth, currentYear]);

  // Merge queued (offline) expenses into the live current-month view. Historical
  // months/years keep only their fetched rows. Dedup by id against server rows so
  // a just-synced expense never shows twice.
  const pendingIds = useMemo(() => new Set(pending.map(p => p.id)), [pending]);
  // Read through a ref by the row callbacks below, so they keep one identity:
  // otherwise every save (the queue changes) re-rendered every row.
  const pendingIdsRef = useRef(pendingIds);
  pendingIdsRef.current = pendingIds;

  // Online, a new expense sits in the queue for one insert round-trip; a pulsing
  // "pendiente" for that instant on every save would read as a problem. Label
  // only rows that have been waiting a while (or any, when offline).
  const [labelClock, setLabelClock] = useState(0);
  const pendingLabelIds = useMemo(() => {
    const now = Date.now();
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    const ids = new Set<string>();
    for (const p of pending) if (offline || now - p.queued_at >= PENDING_LABEL_DELAY_MS) ids.add(p.id);
    return ids;
    // `labelClock` is the re-check tick: it's what makes `Date.now()` re-read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, labelClock]);
  useEffect(() => {
    if (pendingLabelIds.size === pending.length) return;
    const t = setTimeout(() => setLabelClock(n => n + 1), PENDING_LABEL_DELAY_MS);
    return () => clearTimeout(t);
  }, [pending, pendingLabelIds]);
  const displayExpenses = useMemo(() => {
    if (!showPending || pending.length === 0) return expenses;
    const serverIds = new Set(expenses.map(e => e.id));
    const extra: ExpenseListItem[] = pending
      .filter(p => !serverIds.has(p.id))
      .map(p => ({
        id: p.id,
        amount: p.amount,
        description: p.description ?? '',
        date: p.date,
        category_id: p.category_id,
        is_recurring: false,
      }));
    return [...extra, ...expenses];
  }, [expenses, pending, showPending]);

  // Filtrado y agrupado van separados a propósito: sin búsqueda activa esto
  // devuelve la misma referencia, así que un cambio de `categoriesMap` (cada
  // sync) ya no rearma los grupos del día. Y `toLowerCase()` de la consulta sale
  // del loop — se hacía una vez por gasto.
  const filteredExpenses = useMemo(() => {
    if (!searchQuery) return displayExpenses;
    const q = searchQuery.toLowerCase();
    return displayExpenses.filter(e => {
      const cat = e.category_id ? categoriesMap.get(e.category_id) : null;
      const parentCat = cat?.parent_id ? categoriesMap.get(cat.parent_id) : null;
      return (
        (e.description || '').toLowerCase().includes(q) ||
        (cat?.name || '').toLowerCase().includes(q) ||
        (parentCat?.name || '').toLowerCase().includes(q)
      );
    });
  }, [displayExpenses, searchQuery, categoriesMap]);

  const groupedByDay = useMemo(() => {
    const filtered = filteredExpenses;

    const dayMap = new Map<string, ExpenseListItem[]>();
    for (const exp of filtered) {
      const arr = dayMap.get(exp.date);
      if (arr) arr.push(exp);
      else dayMap.set(exp.date, [exp]);
    }

    return Array.from(dayMap.entries())
      .map(([dateStr, exps]) => ({
        date: dateStr,
        label: formatDayLabel(dateStr, todayStr, yesterdayLabelStr),
        total: exps.reduce((sum, e) => sum + Number(e.amount), 0),
        expenses: exps,
      }))
      .sort((a, b) => b.date.localeCompare(a.date));
  }, [filteredExpenses, todayStr, yesterdayLabelStr]);

  const openEdit = useCallback((expense: ExpenseListItem) => {
    // A still-unsynced (pending) expense can't be edited yet — editing hits the DB
    // by id and the row doesn't exist there. Let it sync first.
    if (pendingIdsRef.current.has(expense.id)) {
      toast('Este gasto todavía se está sincronizando. Esperá un momento.', 'info');
      return;
    }
    setEditingExpense({
      id: expense.id,
      amount: Number(expense.amount),
      description: expense.description,
      category_id: expense.category_id,
      date: expense.date,
      original_currency: expense.original_currency,
      original_amount: expense.original_amount,
    });
    setShowAddExpense(true);
  }, []);

  const expensesRef = useRef(expenses);
  expensesRef.current = expenses;

  const handleDelete = useCallback(async (id: string) => {
    if (!(await confirmDialog('¿Eliminar este gasto?'))) return;
    // Pending (offline) expense: just drop it from the queue — it's not in the DB.
    if (pendingIdsRef.current.has(id)) {
      dequeueExpense(id);
      return;
    }
    // Optimistic update — remove instantly, no round-trip wait
    const row = expensesRef.current.find(e => e.id === id);
    setExpenses(prev => prev.filter(e => e.id !== id));
    noteLocalWrite(id);
    const { error } = await supabase.from('expenses').delete().eq('id', id);
    if (error) {
      toast('No se pudo eliminar el gasto. Reintentá.');
      // Put it back by hand: without network the reload below can't.
      if (row) {
        setExpenses(prev => (prev.some(e => e.id === id)
          ? prev
          : [...prev, row].sort((a, b) => b.date.localeCompare(a.date))));
      }
    } else {
      notifyExpensesChanged();
    }
    reloadAfterMutationRef.current();
  }, []);

  // ── Header subtitle from selected period ─────────────────────────────────
  const headerSubtitle = useMemo(() => {
    if (viewMode === 'months') {
      return `${MONTHS_ES[selectedPeriod.month]} ${selectedPeriod.year}`;
    }
    return String(selectedPeriod.year);
  }, [viewMode, selectedPeriod]);

  // Pre-compute search result count so we don't reduce twice in JSX
  const searchResultCount = useMemo(() => {
    if (!searchQuery) return 0;
    let n = 0;
    for (const g of groupedByDay) n += g.expenses.length;
    return n;
  }, [groupedByDay, searchQuery]);

  // ── Progressive rendering ────────────────────────────────────────────────
  // Mount a screenful of days at a time and extend as the sentinel scrolls into
  // view. Grouping/filtering above still runs over everything (it's cheap); this
  // only caps how many rows exist in the DOM.
  const [visibleDays, setVisibleDays] = useState(DAYS_PER_PAGE);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  // Any change of period, mode or query is a different list — start over.
  useEffect(() => {
    setVisibleDays(DAYS_PER_PAGE);
  }, [selectedBarIndex, viewMode, searchQuery]);

  const visibleGroups = useMemo(
    () => (groupedByDay.length <= visibleDays ? groupedByDay : groupedByDay.slice(0, visibleDays)),
    [groupedByDay, visibleDays],
  );
  const hasMoreDays = groupedByDay.length > visibleGroups.length;

  useEffect(() => {
    if (!hasMoreDays) return;
    const el = sentinelRef.current;
    if (!el) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisibleDays(groupedByDay.length);
      return;
    }
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(e => e.isIntersecting)) {
          setVisibleDays(v => v + DAYS_PER_PAGE);
        }
      },
      { rootMargin: '600px 0px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasMoreDays, groupedByDay.length]);

  if (loading) {
    // Show the page skeleton (not a bare spinner) so a cold start with no cache
    // still reveals the dashboard's structure while data loads.
    return active ? <DashboardSkeleton /> : null;
  }

  return (
    <>
    <div className="max-w-lg mx-auto" hidden={!active}>
      {/* Top bar */}
      {showSearch ? (
        <div className="flex items-center gap-2 px-3 pt-4 pb-1">
          <div className="flex-1 relative">
            <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-dark-500" />
            <input
              ref={searchRef}
              type="text"
              placeholder="Buscar gastos..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full bg-dark-800 border border-dark-700 rounded-full py-1.5 pl-8 pr-3 text-xs placeholder:text-dark-500 focus:outline-none focus:border-dark-500 transition-colors"
            />
          </div>
          <button onClick={() => { setShowSearch(false); setSearchQuery(''); }} className="p-1.5 text-dark-400">
            <X size={16} />
          </button>
        </div>
      ) : (
        <div className="relative pt-5 pb-2 text-center">
          <button
            onClick={() => setShowSearch(true)}
            className="absolute top-4 right-3 p-1.5 text-dark-400 hover:text-dark-200 transition-colors"
          >
            <Search size={17} />
          </button>
          <div className="leading-none" style={{ fontSize: 34 }}>
            <Amount value={accumulatedTotal} currency={defaultCurrency} size="xl" weight="extrabold" className="!text-[34px] !tracking-[-1.5px]" />
          </div>
          <p className="text-dark-400 text-[11px] mt-1.5 capitalize font-medium">
            {headerSubtitle}
          </p>
        </div>
      )}

      {/* Toggle */}
      <div className="flex justify-center mb-2">
        <div className="inline-flex bg-dark-800 rounded-full p-0.5">
          <button
            onClick={() => handleViewModeChange('months')}
            className={`px-3 py-1 rounded-full text-[11px] font-medium transition-all ${
              viewMode === 'months' ? 'bg-dark-600 text-white shadow-sm' : 'text-dark-400'
            }`}
          >
            Por meses
          </button>
          <button
            onClick={() => handleViewModeChange('years')}
            className={`px-3 py-1 rounded-full text-[11px] font-medium transition-all ${
              viewMode === 'years' ? 'bg-dark-600 text-white shadow-sm' : 'text-dark-400'
            }`}
          >
            Por año
          </button>
        </div>
      </div>

      {/* Bar chart */}
      {!showSearch && (
        <div className="px-3 mb-0">
          <WalletChart
            data={chartData}
            selectedIndex={selectedBarIndex}
            onSelect={handleBarSelect}
          />
        </div>
      )}

      {/* Spending Overview button */}
      {!showSearch && (
        <div className="px-5 pt-1.5 pb-3.5 flex justify-center">
          <button
            onClick={() => onNavigate('overview', new Date(selectedPeriod.year, selectedPeriod.month === -1 ? 0 : selectedPeriod.month, 1), viewMode)}
            aria-label="Ver detalle de gastos del mes"
            className="inline-flex items-center gap-2 px-3.5 py-1.5 bg-dark-800 rounded-full text-dark-300 hover:text-dark-200 transition-colors"
          >
            <span
              className="w-3.5 h-3.5 rounded-full shrink-0"
              style={{
                background: 'conic-gradient(#22c55e 0 65%, rgba(255,255,255,0.08) 65% 100%)',
              }}
            />
            <span className="text-[11px] font-semibold">Spending Overview</span>
            <span className="text-dark-500 text-[13px] leading-none">›</span>
          </button>
        </div>
      )}

      {/* Search results count */}
      {searchQuery && (
        <div className="px-3 py-1">
          <p className="text-[11px] text-dark-400">
            {searchResultCount} resultado{searchResultCount !== 1 && 's'} para &quot;{searchQuery}&quot;
          </p>
        </div>
      )}

      {/* Expenses by day */}
      <div className="min-h-[200px]">
        {groupedByDay.length === 0 ? (
          <div className="text-center py-10 px-4">
            <div className="text-4xl mb-3">{searchQuery ? '🔍' : '🎯'}</div>
            <p className="text-dark-300 text-sm font-medium">
              {searchQuery ? 'No se encontraron gastos' : 'No hay gastos'}
            </p>
            {!searchQuery && (
              <p className="text-dark-500 text-xs mt-1">Tocá + para agregar tu primer gasto</p>
            )}
          </div>
        ) : (
          visibleGroups.map((group) => (
            <div key={group.date} className="day-group" style={{ containIntrinsicSize: `auto ${24 + group.expenses.length * 53}px` }}>
              <div className="flex items-center justify-between px-3 py-1 bg-dark-800/60">
                <span className="text-[10px] font-semibold text-dark-500 uppercase tracking-wider capitalize">{group.label}</span>
                <Amount value={group.total} currency={defaultCurrency} size="sm" weight="semibold" color="text-dark-500" className="text-[10px]" />
              </div>

              {group.expenses.map((expense) => (
                <ExpenseRow
                  key={expense.id}
                  expense={expense}
                  categoriesMap={categoriesMap}
                  defaultCurrency={defaultCurrency}
                  pending={pendingLabelIds.has(expense.id)}
                  onEdit={openEdit}
                  onDelete={handleDelete}
                />
              ))}
            </div>
          ))
        )}
        {hasMoreDays && <div ref={sentinelRef} className="h-8" aria-hidden />}
      </div>

      {/* FAB — only show for current period */}
      {selectedPeriod.isCurrentPeriod && (
        <button
          onClick={() => { setEditingExpense(null); setShowAddExpense(true); }}
          className="fixed bottom-20 right-4 bg-brand-500 text-white w-12 h-12 rounded-full shadow-xl shadow-black/30 flex items-center justify-center z-40 active:scale-95 transition-transform"
        >
          <Plus size={24} strokeWidth={2.5} />
        </button>
      )}

    </div>

      {/* Outside the hidden part: its warm instance is parked off-screen, already
          painted, and `display: none` would throw that away on every tab change. */}
      <AddExpenseModal
        open={showAddExpense}
        user={user}
        defaultCurrency={defaultCurrency}
        onClose={() => { setShowAddExpense(false); setEditingExpense(null); }}
        onSaved={() => reloadAfterMutation()}
        editingExpense={editingExpense}
      />
    </>
  );
}
