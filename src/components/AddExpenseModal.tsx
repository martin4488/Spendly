'use client';

import { useState, useEffect, useMemo } from 'react';
import type { User } from '@supabase/auth-js';
import { supabase } from '@/lib/supabase';
import { Category } from '@/types';
import { CURRENCIES, convertCurrency, ensureRates, formatWithCurrency, CurrencyCode } from '@/lib/currency';
import { CATEGORY_ICONS, CATEGORY_COLORS } from '@/lib/utils';
import { X, Calendar, Delete, ChevronDown, Search, Settings, ArrowLeft, Check } from 'lucide-react';
import CategoryIcon, { provideIconRegistry } from '@/components/ui/CategoryIcon';
import * as iconComponents from '@/lib/iconComponents';
import { deriveChildColor } from '@/lib/colorUtils';
import { todayStr, yesterdayStr } from '@/lib/dateUtils';

interface Props {
  user: User;
  defaultCurrency: CurrencyCode;
  onClose: () => void;
  onSaved: () => void;
  editingExpense?: {
    id: string;
    amount: number;
    description: string;
    category_id: string | null;
    date: string;
    original_currency?: string | null;
    original_amount?: number | null;
  } | null;
}

import { CatNode, buildTree, flattenTree } from '@/lib/categoryTree';
import { getCategories, getCategoriesSync, invalidateCategories, onCategoriesChanged } from '@/lib/categoryCache';
import { toast } from '@/lib/toast';
import { enqueueExpense, flushQueue, newExpenseId } from '@/lib/offlineQueue';
import { noteLocalWrite } from '@/lib/localWrites';
import { notifyExpensesChanged } from '@/lib/expenseEvents';

const { getIconComponent } = iconComponents;
// This chunk already carries the icon registry; hand it to CategoryIcon so the
// picker's tiles paint with their glyphs on the very first frame.
provideIconRegistry(iconComponents);

const MONTHS_SHORT_ES = ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];

// ── Frecuentes: exponential decay scoring in localStorage ────────────────────
const FREQ_KEY = 'spendly_cat_freq';
const HALF_LIFE_DAYS = 14;
const DECAY = Math.pow(0.5, 1 / HALF_LIFE_DAYS);

type FreqEntry = { s: number; t: number };
type FreqData = Record<string, FreqEntry>;

function loadFreqData(): FreqData {
  try {
    const raw = localStorage.getItem(FREQ_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (typeof Object.values(parsed)[0] === 'number') {
      const migrated: FreqData = {};
      const now = Date.now();
      for (const [id, count] of Object.entries(parsed)) {
        migrated[id] = { s: count as number, t: now };
      }
      localStorage.setItem(FREQ_KEY, JSON.stringify(migrated));
      return migrated;
    }
    return parsed;
  } catch { return {}; }
}

function bumpCatFrequency(catId: string) {
  try {
    const data = loadFreqData();
    const now = Date.now();
    const entry = data[catId];
    if (entry) {
      const days = (now - entry.t) / 86_400_000;
      const decayed = entry.s * Math.pow(DECAY, days);
      data[catId] = { s: decayed + 1, t: now };
    } else {
      data[catId] = { s: 1, t: now };
    }
    localStorage.setItem(FREQ_KEY, JSON.stringify(data));
  } catch {}
}

function getTopFrequent(catsById: Map<string, Category>, limit = 10): Category[] {
  const data = loadFreqData();
  const now = Date.now();
  const scores: [string, number][] = [];
  for (const [id, entry] of Object.entries(data)) {
    const days = (now - entry.t) / 86_400_000;
    const current = entry.s * Math.pow(DECAY, days);
    if (current > 0) scores.push([id, current]);
  }
  scores.sort((a, b) => b[1] - a[1]);
  const out: Category[] = [];
  for (const [id] of scores) {
    if (out.length >= limit) break;
    const c = catsById.get(id);
    if (c && !c.hidden) out.push(c);
  }
  return out;
}

type CatState = { map: Map<string, Category>; flat: Category[]; roots: CatNode[] };

function catStateFrom(map: Map<string, Category>): CatState {
  const flat: Category[] = [];
  for (const c of map.values()) if (!c.hidden) flat.push(c);
  return { map, flat, roots: buildTree(flat) };
}

const EMPTY_CATS: CatState = { map: new Map(), flat: [], roots: [] };

export default function AddExpenseModal({ user, defaultCurrency, onClose, onSaved, editingExpense }: Props) {
  // Arrancamos del cache sincrónico (o de la última lista conocida, ver
  // `getCategoriesSync`) para que el picker — que se abre solo al agregar un
  // gasto — pinte lleno desde el primer frame, y refrescamos en segundo plano.
  const [cats, setCats] = useState<CatState>(() => {
    const map = getCategoriesSync(user.id);
    return map ? catStateFrom(map) : EMPTY_CATS;
  });
  const { flat: categories, map: categoriesById, roots } = cats;
  // What the form opens with: the amount as it was typed, in its own currency.
  const [initial] = useState(() => {
    const code = editingExpense?.original_currency as CurrencyCode | null | undefined;
    const foreign = !!code && code in CURRENCIES && !!editingExpense?.original_amount;
    return {
      currency: foreign ? code! : defaultCurrency,
      amountStr: editingExpense ? String(Number(foreign ? editingExpense.original_amount : editingExpense.amount)) : '',
    };
  });
  const [amountStr, setAmountStr] = useState(initial.amountStr);
  const [description, setDescription] = useState(editingExpense?.description || '');
  const [categoryId, setCategoryId] = useState(editingExpense?.category_id || '');
  // `toISOString()` da la fecha en UTC: en UTC-3, a partir de las 21:00 un gasto
  // nuevo nacía fechado al día siguiente. La fecha es del calendario local.
  const [date, setDate] = useState(editingExpense?.date || todayStr());
  const [currency, setCurrency] = useState<CurrencyCode>(initial.currency);
  const [showDatePicker, setShowDatePicker] = useState(false);
  const [showCategoryPicker, setShowCategoryPicker] = useState(!editingExpense);
  // A new expense opens straight onto the picker, and sliding it up from
  // transparent there hid the categories for 300 ms on every add. It only
  // animates when reopened from the header, over a modal that's already showing.
  const [pickerSlides, setPickerSlides] = useState(false);
  const [showCurrencyPicker, setShowCurrencyPicker] = useState(false);
  const [saving, setSaving] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [showCreateCategory, setShowCreateCategory] = useState(false);
  const [newCatName, setNewCatName] = useState('');
  const [newCatIcon, setNewCatIcon] = useState('package');
  const [newCatColor, setNewCatColor] = useState(CATEGORY_COLORS[Math.floor(Math.random() * CATEGORY_COLORS.length)]);
  const [newCatParentId, setNewCatParentId] = useState<string | null>(null);
  const [savingCat, setSavingCat] = useState(false);
  const [rateMissing, setRateMissing] = useState(false);
  const frequentCats = useMemo(
    () => (categoriesById.size > 0 ? getTopFrequent(categoriesById) : []),
    [categoriesById],
  );

  // Same map back (the usual cache hit) → keep the state object, so the picker
  // doesn't rebuild the tree and re-render every tile right after opening.
  const adopt = (map: Map<string, Category>) =>
    setCats(prev => (prev.map === map ? prev : catStateFrom(map)));

  useEffect(() => {
    // Picks up the fresh list when it lands while the modal is open (boot RPC
    // answering after a cold start, or the refetch after an edit).
    const off = onCategoriesChanged((uid, map) => { if (uid === user.id) adopt(map); });
    loadCategories();
    return off;
  }, [user.id]);

  async function loadCategories() {
    const catsMap = await getCategories(user.id);
    // A failed fetch resolves to an empty map — don't wipe the list we're showing.
    if (catsMap.size > 0) adopt(catsMap);
  }

  // O(1) lookup instead of categories.find()
  const selectedCat = categoryId ? categoriesById.get(categoryId) : undefined;
  const headerColor = selectedCat?.color || '#475569';
  const headerIcon = selectedCat?.icon || 'banknote';
  const headerName = selectedCat?.name || 'Categoría';

  const today = todayStr();
  const dateLabel = (() => {
    if (date === today) return 'Hoy';
    if (date === yesterdayStr()) return 'Ayer';
    // Plain string slicing: date-fns + its `es` locale were a whole extra chunk
    // on the path of the most-used screen, just for this label.
    const [, m, d] = date.split('-');
    const month = MONTHS_SHORT_ES[parseInt(m, 10) - 1];
    return month ? `${parseInt(d, 10)} ${month}` : date;
  })();

  const amt = parseFloat(amountStr) || 0;
  const isOtherCurrency = currency !== defaultCurrency;
  // Editing the note or the date of a foreign expense must not re-price it: while
  // the money is untouched, the amount stored back then stands.
  const moneyUntouched = !!editingExpense && currency === initial.currency && amt === parseFloat(initial.amountStr);
  const convertedAmount = !isOtherCurrency ? null
    : moneyUntouched ? Number(editingExpense!.amount)
    : convertCurrency(amt, currency, defaultCurrency);

  // Boot pre-fetches the rates, but the cache can still be cold here (expired,
  // wiped, or a boot that ran offline). Warm it as soon as a foreign currency is
  // picked so the "≈" preview is real and `handleSave` has something to convert
  // with; resolving flips this state, which re-renders and recomputes the line
  // above.
  useEffect(() => {
    if (!isOtherCurrency) { setRateMissing(false); return; }
    let alive = true;
    ensureRates().then((ok) => { if (alive) setRateMissing(!ok); });
    return () => { alive = false; };
  }, [isOtherCurrency, currency]);
  const currencyInfo = CURRENCIES[currency];
  const canSave = !saving && !!amountStr && parseFloat(amountStr) > 0 && !!categoryId;

  const displayWhole = amountStr ? amountStr.split('.')[0] || '0' : '0';
  const displayDec = amountStr.includes('.') ? '.' + (amountStr.split('.')[1] || '') : '';
  const hasDecimals = amountStr.includes('.');

  const saveBtnLabel = (() => {
    if (saving) return 'Guardando...';
    if (editingExpense) {
      return amt > 0 ? `Guardar ${formatWithCurrency(amt, currency)}` : 'Guardar cambios';
    }
    return amt > 0 ? `Agregar ${formatWithCurrency(amt, currency)}` : 'Agregar gasto';
  })();

  // Memoize the heavy flatten + group structures so they don't recompute on every keystroke.
  const allEntries = useMemo(() => flattenTree(roots), [roots]);
  const q = searchQuery.trim().toLowerCase();
  const searchResults = useMemo(
    () => q ? allEntries.filter(e => e.cat.name.toLowerCase().includes(q)) : [],
    [allEntries, q]
  );
  // Pre-compute children-by-parent map (used by sibling counter on category creation) — avoids
  // a fresh categories.filter() per call to openCreateCategory.
  const siblingCountByParent = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of categories) {
      if (c.parent_id) m.set(c.parent_id, (m.get(c.parent_id) || 0) + 1);
    }
    return m;
  }, [categories]);
  // Pre-compute root-grouped entries for the picker (recomputes only when the tree changes)
  const rootGroups = useMemo(() => {
    return roots.map(root => ({
      root,
      entries: flattenTree(root.children, [root]),
    }));
  }, [roots]);

  function handleNumpad(key: string) {
    if (key === 'backspace') { setAmountStr(prev => prev.slice(0, -1)); }
    else if (key === '.') { if (!amountStr.includes('.')) setAmountStr(prev => (prev || '0') + '.'); }
    else {
      if (amountStr.includes('.')) { const d = amountStr.split('.')[1]; if (d && d.length >= 2) return; }
      setAmountStr(prev => prev + key);
    }
  }

  function handleSelectCategory(id: string) {
    setCategoryId(id);
    bumpCatFrequency(id);
    setShowCategoryPicker(false);
    setSearchQuery('');
  }

  function openCreateCategory(parentIdLocal: string | null = null) {
    setNewCatParentId(parentIdLocal);
    setNewCatName('');
    if (parentIdLocal) {
      const parent = categoriesById.get(parentIdLocal);
      setNewCatIcon(parent?.icon || 'package');
      const siblingCount = siblingCountByParent.get(parentIdLocal) || 0;
      setNewCatColor(parent ? deriveChildColor(parent.color, siblingCount) : CATEGORY_COLORS[0]);
    } else {
      setNewCatIcon('package');
      setNewCatColor(CATEGORY_COLORS[Math.floor(Math.random() * CATEGORY_COLORS.length)]);
    }
    setShowCreateCategory(true);
  }

  async function handleCreateCategory() {
    if (!newCatName) return;
    setSavingCat(true);
    try {
      const { data, error } = await supabase.from('categories')
        .insert({ user_id: user.id, name: newCatName, icon: newCatIcon, color: newCatColor, parent_id: newCatParentId })
        .select().single();
      if (error) throw error;
      invalidateCategories();
      await loadCategories();
      if (data) { setCategoryId(data.id); bumpCatFrequency(data.id); setShowCreateCategory(false); setShowCategoryPicker(false); setSearchQuery(''); }
    } catch (err) {
      console.error(err);
      toast('No se pudo crear la categoría. Reintentá.');
    }
    finally { setSavingCat(false); }
  }

  async function handleSave() {
    const amtLocal = parseFloat(amountStr);
    if (!amtLocal || amtLocal <= 0 || !categoryId) return;
    setSaving(true);
    let finalAmount = amtLocal, originalCurrency: string | null = null, originalAmount: number | null = null;
    if (moneyUntouched) {
      finalAmount = Number(editingExpense!.amount);
      originalCurrency = editingExpense!.original_currency ?? null;
      originalAmount = editingExpense!.original_amount ?? null;
    } else if (isOtherCurrency) {
      // A missing rate used to fall through with `finalAmount = amtLocal` and no
      // `original_currency`, so 1000 ARS was stored as 1000 EUR and nothing on
      // screen said so. Refuse the save instead — the amount is unrecoverable
      // once it's in the table.
      await ensureRates();
      const converted = convertCurrency(amtLocal, currency, defaultCurrency);
      if (converted === null) {
        setRateMissing(true);
        setSaving(false);
        toast(`Sin cotización ${currency} → ${defaultCurrency}. Revisá tu conexión y reintentá.`);
        return;
      }
      finalAmount = converted; originalCurrency = currency; originalAmount = amtLocal;
    }
    const data = { user_id: user.id, amount: finalAmount, description: description || null, notes: null, category_id: categoryId, date, original_currency: originalCurrency, original_amount: originalAmount };

    // Editing stays online-only (offline scope covers new expenses only).
    if (editingExpense) {
      try {
        noteLocalWrite(editingExpense.id);
        const { error } = await supabase.from('expenses').update(data).eq('id', editingExpense.id);
        if (error) throw error;
        notifyExpensesChanged();
        onSaved(); onClose();
      } catch (err) {
        console.error(err);
        toast('No se pudo guardar el gasto. Revisá tu conexión y reintentá.');
      } finally { setSaving(false); }
      return;
    }

    // New expense: always through the offline queue, online or not. The modal
    // used to sit on "Guardando..." for the insert round-trip and the list then
    // waited for another one; now the row shows up at once as pending (the
    // Dashboard renders the queue) and the insert happens behind it. The
    // client-generated id is what dedups it against the server row afterwards.
    // `onSaved` waits for the flush so views that reload from the server (and
    // don't render the queue) see the new row.
    const row = { id: newExpenseId(), ...data, queued_at: Date.now() };
    enqueueExpense(row);
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      toast('Sin conexión: el gasto se guardó y se sincronizará al reconectar.', 'info');
    }
    onClose();
    flushQueue().then(onSaved);
  }

  return (
    <div className="fixed inset-0 z-[60] flex flex-col bg-dark-900">

      <div
        className="absolute inset-0 pointer-events-none transition-all duration-300"
        style={{
          background: `linear-gradient(180deg, ${headerColor} 0%, ${headerColor}cc 30%, ${headerColor}44 55%, ${headerColor}0a 75%, transparent 100%)`,
        }}
      />

      <div className="pt-14 pb-8 px-5 relative flex-shrink-0 text-center z-10">
        <button
          onClick={onClose}
          className="absolute top-4 left-4 p-1.5 text-white/60 hover:text-white active:scale-95 transition-all"
        >
          <X size={22} />
        </button>

        <button
          onClick={() => { setPickerSlides(true); setShowCategoryPicker(true); }}
          className="inline-flex items-center gap-2.5 bg-white/15 rounded-full px-4 py-2 mb-6 active:bg-white/25 transition-colors"
        >
          <CategoryIcon icon={headerIcon} color={headerColor} size={28} rounded="full" />
          <span className="text-sm font-semibold text-white/90">{headerName}</span>
          <ChevronDown size={14} className="text-white/50" />
        </button>

        <div className="mb-3">
          {amountStr ? (
            <>
              <span className="text-7xl leading-none font-light text-white tracking-tight">
                {displayWhole}
              </span>
              {hasDecimals && (
                <span className="text-7xl leading-none font-light text-white/35 tracking-tight">
                  {displayDec}
                </span>
              )}
            </>
          ) : (
            <span className="text-7xl leading-none font-light text-white/25 tracking-tight">0</span>
          )}
          <span className="text-base font-medium text-white/40 ml-2 align-top relative top-4">
            {currency}
          </span>
        </div>

        {isOtherCurrency && amt > 0 && convertedAmount !== null && (
          <p className="text-white/35 text-sm mb-3">
            ≈ {formatWithCurrency(convertedAmount, defaultCurrency)}
          </p>
        )}

        {isOtherCurrency && amt > 0 && convertedAmount === null && rateMissing && (
          <p className="text-amber-400/80 text-sm mb-3">
            Sin cotización {currency} → {defaultCurrency}
          </p>
        )}

        <input
          type="text"
          placeholder="Agregar nota..."
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          className="bg-transparent border-none outline-none text-center text-base text-white/50 placeholder:text-white/25 w-full px-8 mb-5"
        />

        <div className="flex items-center justify-center gap-3">
          <button
            onClick={() => setShowDatePicker(!showDatePicker)}
            className="inline-flex items-center gap-2 bg-white/10 hover:bg-white/15 rounded-full px-4 py-2 active:scale-95 transition-all"
          >
            <Calendar size={15} className="text-white/60" />
            <span className="text-sm font-medium text-white/70 capitalize">{dateLabel}</span>
          </button>

          <button
            onClick={() => setShowCurrencyPicker(true)}
            className="inline-flex items-center gap-2 bg-white/10 hover:bg-white/15 rounded-full px-4 py-2 active:scale-95 transition-all"
          >
            <span className="text-base">{currencyInfo.flag}</span>
            <span className="text-sm font-medium text-white/70">{currency}</span>
            <ChevronDown size={13} className="text-white/40" />
          </button>
        </div>
      </div>

      {showDatePicker && (
        <div className="px-5 py-3 bg-dark-800/50 flex-shrink-0 relative z-10">
          <input
            type="date"
            value={date}
            onChange={(e) => {
              const v = e.target.value;
              if (/^\d{4}-\d{2}-\d{2}$/.test(v)) { setDate(v); setShowDatePicker(false); }
            }}
            className="w-full bg-dark-700 border border-dark-600 rounded-xl py-2.5 px-4 text-sm focus:outline-none focus:border-brand-500 transition-colors"
          />
        </div>
      )}

      <div className="flex-1" />

      <div className="flex-shrink-0 relative z-10">
        <div className="px-5 py-3">
          <button
            onClick={handleSave}
            disabled={!canSave}
            className="w-full py-4 rounded-2xl font-bold text-[15px] transition-all duration-200 disabled:opacity-30 active:scale-[0.98]"
            style={{
              backgroundColor: headerColor,
              color: 'white',
              boxShadow: canSave ? `0 4px 24px ${headerColor}40` : 'none',
            }}
          >
            {saveBtnLabel}
          </button>
        </div>

        <div className="px-2 pb-1">
          <div className="grid grid-cols-3 gap-[6px]">
            {['1','2','3','4','5','6','7','8','9','.','0','backspace'].map((key) => {
              const isDel = key === 'backspace';
              const isDot = key === '.';
              return (
                <button
                  key={key}
                  onClick={() => isDel ? handleNumpad('backspace') : handleNumpad(key)}
                  className="py-[15px] text-center text-[22px] font-normal rounded-xl active:scale-95 active:bg-dark-600 transition-all duration-100 bg-dark-800/60 text-white"
                >
                  {isDel ? (
                    <span className="flex items-center justify-center">
                      <Delete size={21} className="text-white/50" />
                    </span>
                  ) : isDot ? (
                    <span className="text-white/40">.</span>
                  ) : (
                    key
                  )}
                </button>
              );
            })}
          </div>
        </div>
        <div className="h-[env(safe-area-inset-bottom)]" />
      </div>

      {/* ── CURRENCY PICKER ── */}
      {showCurrencyPicker && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[60] flex items-end">
          <div className="bg-dark-800 w-full rounded-t-3xl slide-up">
            <div className="flex items-center justify-between p-4 border-b border-dark-700">
              <h3 className="text-base font-bold">Moneda</h3>
              <button onClick={() => setShowCurrencyPicker(false)} className="p-1 text-dark-400"><X size={20} /></button>
            </div>
            {(Object.keys(CURRENCIES) as CurrencyCode[]).map((code) => {
              const c = CURRENCIES[code]; const isActive = currency === code;
              return (
                <button key={code} onClick={() => { setCurrency(code); setShowCurrencyPicker(false); }}
                  className={`w-full flex items-center gap-3 px-4 py-4 border-b border-dark-700/30 active:bg-dark-700/50 transition-colors ${isActive ? 'bg-dark-700/30' : ''}`}>
                  <span className="text-2xl">{c.flag}</span>
                  <div className="flex-1 text-left">
                    <p className="text-sm font-medium">{c.name}</p>
                    <p className="text-xs text-dark-400">{c.code} · {c.symbol}</p>
                  </div>
                  {isActive && <div className="w-6 h-6 rounded-full bg-brand-500 flex items-center justify-center">
                    <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2.5 6L5 8.5L9.5 3.5" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
                  </div>}
                </button>
              );
            })}
            <div className="h-8" />
          </div>
        </div>
      )}

      {/* ── CATEGORY PICKER ── */}
      {showCategoryPicker && !showCreateCategory && (
        <div className={`fixed inset-0 bg-dark-900 z-[60] flex flex-col ${pickerSlides ? 'slide-up' : ''}`}>
          <div className="flex items-center justify-between px-4 pt-5 pb-3 flex-shrink-0">
            <button onClick={() => { setShowCategoryPicker(false); setSearchQuery(''); }} className="p-1 text-dark-400 hover:text-white">
              <ArrowLeft size={24} />
            </button>
            <h2 className="text-base font-bold">Categoría</h2>
            <button onClick={() => openCreateCategory(null)}
              className="w-8 h-8 rounded-full bg-dark-700 flex items-center justify-center text-dark-400 hover:text-white transition-colors">
              <Settings size={16} />
            </button>
          </div>

          <div className="px-4 pb-3 flex-shrink-0">
            <div className="flex items-center gap-2 bg-dark-800 rounded-2xl px-4 py-2.5">
              <Search size={16} className="text-dark-400 flex-shrink-0" />
              <input type="text" placeholder="Buscar categorías" value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="flex-1 bg-transparent text-sm placeholder:text-dark-500 focus:outline-none" />
              {searchQuery && <button onClick={() => setSearchQuery('')} className="text-dark-400"><X size={14} /></button>}
            </div>
          </div>

          <div className="flex-1 overflow-y-auto">
            {q ? (
              searchResults.length === 0 ? (
                <div className="text-center py-10 text-dark-500 text-sm">Sin resultados</div>
              ) : (
                <div>
                  {searchResults.map(({ cat, ancestors }) => {
                    const isActive = categoryId === cat.id;
                    return (
                      <button key={cat.id} onClick={() => handleSelectCategory(cat.id)}
                        className={`w-full flex items-center gap-3 px-5 py-3.5 border-b border-dark-800/60 transition-colors ${isActive ? 'bg-dark-800' : 'active:bg-dark-800/60'}`}>
                        <CategoryIcon icon={cat.icon} color={cat.color} size={36} rounded="full" />
                        <div className="flex-1 text-left">
                          <p className="text-sm font-medium">{cat.name}</p>
                          {ancestors.length > 0 && (
                            <p className="text-xs text-dark-400">{ancestors.map(a => a.name).join(' › ')}</p>
                          )}
                        </div>
                        {isActive && <Check size={18} className="text-brand-400 flex-shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              )
            ) : (
              <div className="pb-8">
                {/* Frecuentes */}
                {frequentCats.length > 0 && (
                  <div className="mx-1.5 mb-3 bg-dark-800 rounded-2xl pt-2.5 pb-3 border border-dark-700/50">
                    <div className="px-3 pb-1.5">
                      <span className="text-[10px] font-bold text-dark-300 uppercase tracking-wider">Frecuentes</span>
                    </div>
                    <div className="grid grid-cols-5 gap-x-1 gap-y-2.5 px-1.5">
                      {frequentCats.map((cat) => {
                        const isActive = categoryId === cat.id;
                        return (
                          <button
                            key={`freq-${cat.id}`}
                            onClick={() => handleSelectCategory(cat.id)}
                            className="flex flex-col items-center gap-1 active:opacity-70 transition-opacity"
                          >
                            <div
                              className="rounded-full flex items-center justify-center shrink-0 overflow-hidden"
                              style={{
                                width: 42,
                                height: 42,
                                boxShadow: isActive ? `0 0 0 2px white, 0 0 0 4px ${cat.color}` : undefined,
                              }}
                            >
                              <CategoryIcon icon={cat.icon} color={cat.color} size={42} rounded="full" />
                            </div>
                            <span
                              className="text-center leading-tight text-dark-200 w-full"
                              style={{
                                fontSize: 10,
                                display: '-webkit-box',
                                WebkitLineClamp: 2,
                                WebkitBoxOrient: 'vertical' as any,
                                overflow: 'hidden',
                                wordBreak: 'break-word',
                              }}
                            >
                              {cat.name}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* All categories by parent — pre-grouped via useMemo */}
                {rootGroups.map(({ root, entries }) => {
                  if (entries.length === 0) return null;
                  return (
                    <div key={root.id} className="mb-2">
                      <div className="px-4 pt-2 pb-1">
                        <span className="text-[10px] font-bold text-dark-400 uppercase tracking-wider">{root.name}</span>
                      </div>
                      <div className="grid grid-cols-5 gap-x-1 gap-y-2.5 px-3">
                        {entries.map(({ cat, ancestors }) => {
                          const isActive = categoryId === cat.id;
                          const depth = ancestors.length - 1;
                          const iconSize = depth === 0 ? 42 : depth === 1 ? 38 : 34;
                          return (
                            <button
                              key={cat.id}
                              onClick={() => handleSelectCategory(cat.id)}
                              className="flex flex-col items-center gap-1 active:opacity-70 transition-opacity"
                            >
                              <div
                                className="rounded-full flex items-center justify-center relative shrink-0 overflow-hidden"
                                style={{
                                  width: iconSize,
                                  height: iconSize,
                                  boxShadow: isActive ? `0 0 0 2px white, 0 0 0 4px ${cat.color}` : undefined,
                                }}
                              >
                                <CategoryIcon icon={cat.icon} color={cat.color} size={iconSize} rounded="full" />
                              </div>
                              <span
                                className="text-center leading-tight text-dark-200 w-full"
                                style={{
                                  fontSize: 10,
                                  display: '-webkit-box',
                                  WebkitLineClamp: 2,
                                  WebkitBoxOrient: 'vertical' as any,
                                  overflow: 'hidden',
                                  wordBreak: 'break-word',
                                }}
                              >
                                {cat.name}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── CREATE CATEGORY ── */}
      {showCreateCategory && (
        <div className="fixed inset-0 bg-dark-900 z-[70] flex flex-col slide-up">
          <div className="flex items-center justify-between px-4 pt-5 pb-3 flex-shrink-0">
            <button onClick={() => setShowCreateCategory(false)} className="p-1 text-dark-400 hover:text-white">
              <ArrowLeft size={24} />
            </button>
            <h2 className="text-base font-bold">Nueva categoría</h2>
            <div className="w-8" />
          </div>

          <div className="px-5 pb-2 flex-shrink-0">
            <p className="text-xs text-dark-400 font-medium mb-2 uppercase tracking-wider">Tipo</p>
            <div className="flex gap-2 overflow-x-auto pb-1" style={{ scrollbarWidth: 'none' }}>
              <button onClick={() => { setNewCatParentId(null); setNewCatIcon('package'); setNewCatColor(CATEGORY_COLORS[Math.floor(Math.random() * CATEGORY_COLORS.length)]); }}
                className={`flex-shrink-0 px-3 py-1.5 rounded-full text-xs font-medium transition-colors ${newCatParentId === null ? 'bg-brand-600 text-white' : 'bg-dark-700 text-dark-300'}`}>
                Principal
              </button>
              {allEntries.map(({ cat, ancestors }) => (
                <button key={cat.id} onClick={() => {
                  setNewCatParentId(cat.id);
                  setNewCatIcon(cat.icon);
                  const siblings = siblingCountByParent.get(cat.id) || 0;
                  setNewCatColor(deriveChildColor(cat.color, siblings));
                }}
                  className={`flex-shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium transition-colors ${newCatParentId === cat.id ? 'bg-brand-600 text-white' : 'bg-dark-700 text-dark-300'}`}>
                  <CategoryIcon icon={cat.icon} color={cat.color} size={16} rounded="full" />
                  <span>{ancestors.length > 0 ? `${ancestors.map(a => a.name).join(' › ')} › ${cat.name}` : cat.name}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="flex-1 overflow-y-auto px-5 pb-8">
            <div className="flex items-center gap-4 py-5">
              <CategoryIcon icon={newCatIcon} color={newCatColor} size={64} rounded="full" iconSize={30} />
              <input type="text" placeholder="Nombre de categoría" value={newCatName}
                onChange={(e) => setNewCatName(e.target.value)} autoFocus
                className="flex-1 text-lg font-semibold bg-transparent focus:outline-none border-b border-dark-700 pb-2 placeholder:text-dark-500" />
            </div>
            <div className="mb-5">
              {newCatParentId ? (
                <div className="flex items-center gap-3 py-2">
                  <div className="w-8 h-8 rounded-full flex-shrink-0" style={{ backgroundColor: newCatColor }} />
                  <span className="text-xs text-dark-500">Color heredado del grupo</span>
                </div>
              ) : (
                <>
                  <p className="text-xs text-dark-400 font-medium mb-2.5 uppercase tracking-wider">Color</p>
                  <div className="flex gap-2 overflow-x-auto pb-2" style={{ scrollbarWidth: 'none' }}>
                    {CATEGORY_COLORS.map((c) => (
                      <button key={c} onClick={() => setNewCatColor(c)}
                        className={`w-8 h-8 rounded-full flex-shrink-0 transition-all ${newCatColor === c ? 'ring-2 ring-white ring-offset-2 ring-offset-dark-900 scale-110' : ''}`}
                        style={{ backgroundColor: c }} />
                    ))}
                  </div>
                </>
              )}
            </div>
            <div>
              <p className="text-xs text-dark-400 font-medium mb-2.5 uppercase tracking-wider">Ícono</p>
              <div className="grid grid-cols-6 gap-2">
                {CATEGORY_ICONS.map((ic) => {
                  const IconComp = getIconComponent(ic);
                  return (
                    <button key={ic} onClick={() => setNewCatIcon(ic)}
                      className={`aspect-square rounded-xl flex items-center justify-center transition-all ${newCatIcon === ic ? 'bg-dark-600 ring-2 ring-brand-500' : 'bg-dark-800 hover:bg-dark-700'}`}>
                      <IconComp size={20} color={newCatIcon === ic ? 'white' : '#94a3b8'} strokeWidth={1.8} />
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="px-4 py-4 bg-dark-900 border-t border-dark-800 flex-shrink-0">
            <button onClick={handleCreateCategory} disabled={!newCatName || savingCat}
              className="w-full py-4 rounded-2xl font-bold text-base transition-all disabled:opacity-30"
              style={{ backgroundColor: newCatColor, color: 'white' }}>
              {savingCat ? 'Creando...' : 'Crear categoría'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
