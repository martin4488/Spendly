'use client';

import { useState, useEffect, useRef, useMemo } from 'react';
import type { User } from '@supabase/auth-js';
import { supabase } from '@/lib/supabase';
import { CATEGORY_ICONS, CATEGORY_COLORS } from '@/lib/utils';
import { Category, RecurringExpense } from '@/types';
import { CatNode, FlatEntry, buildTree, flattenTree } from '@/lib/categoryTree';
import { getCategories, getCategoriesSync, invalidateCategories } from '@/lib/categoryCache';
import { readViewCache, writeViewCache, isViewCacheFresh } from '@/lib/viewCache';
import { Plus, X, CalendarOff, Delete, Search, Settings, ArrowLeft, Check } from 'lucide-react';
import CategoryIcon from '@/components/ui/CategoryIcon';
import { getIconComponent } from '@/lib/iconComponents';
import { format, parseISO } from 'date-fns';
import { es } from 'date-fns/locale';
import SwipeableRow from '@/components/SwipeableRow';
import Amount from '@/components/ui/Amount';
import OfflineState from '@/components/ui/OfflineState';
import { todayStr } from '@/lib/dateUtils';
import { toast } from '@/lib/toast';
import { must } from '@/lib/must';
import { notifyExpensesChanged } from '@/lib/expenseEvents';

// Warm the Recurring snapshot during boot idle so the first visit is instant.
// Called from AppShell once the chunk is loaded; safe to fail silently.
export async function prefetchRecurring(userId: string): Promise<void> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return;
  const { data: rec, error } = await supabase
    .from('recurring_expenses').select('*').eq('user_id', userId).eq('is_active', true).order('description');
  if (error) return;
  writeViewCache('recurring', userId, { items: rec || [] });
}

// ── Main component ────────────────────────────────────────────────────────────
export default function RecurringView({ user }: { user: User }) {
  // Stale-while-revalidate: hydrate from the last snapshot so repeat visits (and
  // first visits warmed by the boot prefetch) render instantly, no spinner.
  const cached = useMemo(() => readViewCache<{ items: RecurringExpense[] }>('recurring', user.id), [user.id]);
  const cachedCats = useMemo(() => getCategoriesSync(user.id), [user.id]);

  const [items, setItems] = useState<RecurringExpense[]>(cached?.items || []);
  const [categories, setCategories] = useState<Category[]>(cachedCats ? Array.from(cachedCats.values()) : []);
  const [categoriesMap, setCategoriesMap] = useState<Map<string, Category>>(cachedCats || new Map());
  const [loading, setLoading] = useState(!cached);
  const [offline, setOffline] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);

  // Form state
  const [amount, setAmount] = useState('');
  const [description, setDescription] = useState('');
  const [notes, setNotes] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [frequency, setFrequency] = useState<'weekly' | 'monthly' | 'yearly'>('monthly');
  const [dayOfMonth, setDayOfMonth] = useState('1');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [saving, setSaving] = useState(false);

  // Category picker state
  const [showCategoryPicker, setShowCategoryPicker] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [showCreateCategory, setShowCreateCategory] = useState(false);
  const [newCatName, setNewCatName] = useState('');
  const [newCatIcon, setNewCatIcon] = useState('package');
  const [newCatColor, setNewCatColor] = useState(CATEGORY_COLORS[Math.floor(Math.random() * CATEGORY_COLORS.length)]);
  const [newCatParentId, setNewCatParentId] = useState<string | null>(null);
  const [savingCat, setSavingCat] = useState(false);

  // Skip the mount refetch when the boot warm-up already primed this snapshot.
  useEffect(() => {
    if (cached && isViewCacheFresh('recurring', user.id)) return;
    loadData(!!cached);
  }, []);

  // `silent` skips the full-screen spinner when we already have a snapshot to
  // show — the refresh then swaps in fresh data without a flash.
  async function loadData(silent = false) {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      if (!silent) { setOffline(true); setLoading(false); }
      return;
    }
    setOffline(false);
    if (!silent) setLoading(true);
    const [{ data: rec, error }, catsMap] = await Promise.all([
      supabase.from('recurring_expenses').select('*').eq('user_id', user.id).eq('is_active', true).order('description'),
      getCategories(user.id),
    ]);
    if (error) { if (!silent) { setOffline(true); setLoading(false); } return; }
    const list = rec || [];
    setItems(list);
    setCategoriesMap(catsMap);
    setCategories(Array.from(catsMap.values()));
    setLoading(false);
    writeViewCache('recurring', user.id, { items: list });
  }

  function openForm(item?: RecurringExpense) {
    if (item) {
      setEditingId(item.id);
      setAmount(String(item.amount));
      setDescription(item.description);
      setNotes(item.notes || '');
      setCategoryId(item.category_id || '');
      setFrequency(item.frequency);
      setDayOfMonth(String(item.day_of_month));
      setStartDate((item as any).start_date || '');
      setEndDate(item.end_date || '');
    } else {
      setEditingId(null);
      setAmount('');
      setDescription('');
      setNotes('');
      setCategoryId('');
      setFrequency('monthly');
      setDayOfMonth('1');
      setStartDate(todayStr());
      setEndDate('');
    }
    setShowForm(true);
  }

  async function handleSave() {
    if (!amount) return;
    setSaving(true);
    // Calendario local, no UTC: de noche `toISOString()` adelanta un día.
    const today = todayStr();
    const effectiveStart = startDate || today;
    const data = {
      user_id: user.id,
      amount: parseFloat(amount),
      description: description || selectedCat?.name || '',
      notes: null,
      category_id: categoryId || null,
      frequency,
      day_of_month: parseInt(dayOfMonth),
      start_date: effectiveStart,
      end_date: endDate || null,
      is_active: true,
      ...(editingId ? { last_generated: null } : {}),
    };
    try {
      if (editingId) {
        must(await supabase.from('recurring_expenses').update(data).eq('id', editingId));
        must(await supabase
          .from('expenses')
          .delete()
          .eq('recurring_id', editingId)
          .eq('is_recurring', true)
          .gt('date', today));
      } else {
        must(await supabase.from('recurring_expenses').insert(data));
      }
      const { error: genError } = await supabase.rpc('generate_recurring_expenses', { p_user_id: user.id });
      if (genError) {
        // It IS saved; only its expenses are missing. Lift the once-a-day
        // throttle so the next launch generates them.
        try { localStorage.removeItem(`spendly_recurring_run_${user.id}`); } catch {}
        toast('Gasto fijo guardado. Sus gastos se van a generar la próxima vez que abras la app.', 'info');
      }
      notifyExpensesChanged();
      setShowForm(false);
      loadData();
    } catch (err) {
      console.error(err);
      toast('No se pudo guardar el gasto fijo. Reintentá.');
    }
    finally { setSaving(false); }
  }

  // Soft delete: deactivate only
  async function handleDelete(id: string) {
    const today = todayStr();
    const { error } = await supabase
      .from('recurring_expenses')
      .update({ is_active: false, end_date: today })
      .eq('id', id);
    if (error) { toast('No se pudo eliminar el gasto fijo. Reintentá.'); return; }
    setItems(prev => prev.filter(i => i.id !== id));
  }

  function handleNumpad(key: string) {
    if (key === 'backspace') {
      setAmount(prev => prev.slice(0, -1));
    } else if (key === '.') {
      if (!amount.includes('.')) setAmount(prev => (prev || '0') + '.');
    } else {
      if (amount.includes('.')) {
        const decimals = amount.split('.')[1];
        if (decimals && decimals.length >= 2) return;
      }
      setAmount(prev => prev + key);
    }
  }

  // Estas tres se recalculaban en cada render — incluyendo cada tecla del
  // buscador y cada dígito del teclado numérico — y `grouped` era O(padres ×
  // categorías) porque hacía un filter completo por cada padre.
  const grouped = useMemo(() => {
    const subcatsByParent = new Map<string, Category[]>();
    const parents: Category[] = [];
    for (const c of categories) {
      if (!c.parent_id) { parents.push(c); continue; }
      let arr = subcatsByParent.get(c.parent_id);
      if (!arr) { arr = []; subcatsByParent.set(c.parent_id, arr); }
      arr.push(c);
    }
    return parents.map(p => ({ parent: p, subcats: subcatsByParent.get(p.id) || [] }));
  }, [categories]);

  const parentCats = useMemo(() => grouped.map(g => g.parent), [grouped]);

  // El picker de categorías se re-renderiza con cada tecla del buscador, y
  // armaba el árbol entero adentro del JSX en cada uno: un `buildTree` sobre
  // todas las categorías más un `flattenTree` por raíz. Ahora se recorre una vez
  // por cambio de categorías, como ya hacía BudgetsView.
  const pickerRoots = useMemo(() => buildTree(categories), [categories]);
  const pickerAllEntries = useMemo(() => flattenTree(pickerRoots), [pickerRoots]);
  const pickerGroups = useMemo(
    () => pickerRoots
      .map(root => ({ root, entries: flattenTree(root.children, [root]) }))
      .filter(g => g.entries.length > 0),
    [pickerRoots],
  );

  const q = searchQuery.trim().toLowerCase();
  const searchResults: Array<{ cat: Category; parent?: Category }> = useMemo(
    () => q
      ? categories.filter(c => c.name.toLowerCase().includes(q)).map(c => ({
          cat: c,
          parent: c.parent_id ? categoriesMap.get(c.parent_id) : undefined,
        }))
      : [],
    [q, categories, categoriesMap],
  );

  const pickerResults = useMemo(
    () => (q ? pickerAllEntries.filter(e => e.cat.name.toLowerCase().includes(q)) : []),
    [q, pickerAllEntries],
  );

  function handleSelectCategory(id: string) {
    setCategoryId(id);
    setShowCategoryPicker(false);
    setSearchQuery('');
  }

  function openCreateCategory(parentId: string | null = null) {
    setNewCatParentId(parentId);
    setNewCatName('');
    setNewCatIcon('package');
    setNewCatColor(CATEGORY_COLORS[Math.floor(Math.random() * CATEGORY_COLORS.length)]);
    setShowCreateCategory(true);
  }

  async function handleCreateCategory() {
    if (!newCatName) return;
    setSavingCat(true);
    try {
      const { data } = must(await supabase.from('categories')
        .insert({ user_id: user.id, name: newCatName, icon: newCatIcon, color: newCatColor, parent_id: newCatParentId })
        .select().single());
      if (data) {
        invalidateCategories();
        const catsMap = await getCategories(user.id);
        setCategoriesMap(catsMap);
        setCategories(Array.from(catsMap.values()));
        setCategoryId(data.id);
        setShowCreateCategory(false);
        setShowCategoryPicker(false);
        setSearchQuery('');
      }
    } catch (err) {
      console.error(err);
      toast('No se pudo crear la categoría. Reintentá.');
    }
    finally { setSavingCat(false); }
  }

  const selectedCat = categoryId ? categoriesMap.get(categoryId) : undefined;

  const totalMonthly = items.reduce((sum, i) => {
    if (i.frequency === 'monthly') return sum + Number(i.amount);
    if (i.frequency === 'weekly') return sum + Number(i.amount) * 4.33;
    if (i.frequency === 'yearly') return sum + Number(i.amount) / 12;
    return sum;
  }, 0);

  const freqLabels: Record<string, string> = { weekly: 'Semanal', monthly: 'Mensual', yearly: 'Anual' };

  // Una sola vez por render, no una por fila: `todayStr()` construye un Date.
  const today = todayStr();

  if (offline) return <OfflineState onRetry={loadData} />;

  return (
    <div className="px-4 pt-6 pb-24 max-w-lg mx-auto page-transition">
      <div className="flex items-center justify-between mb-5">
        <h1 className="text-xl font-bold">Gastos fijos</h1>
        <button
          onClick={() => openForm()}
          className="bg-brand-600 hover:bg-brand-500 text-white p-2.5 rounded-xl transition-colors shadow-lg shadow-brand-600/20"
        >
          <Plus size={18} />
        </button>
      </div>

      {/* Summary */}
      <div className="bg-dark-800 rounded-xl p-4 mb-5">
        <p className="text-dark-400 text-xs">Total mensual estimado</p>
        <Amount value={totalMonthly} size="lg" weight="bold" decimals={false} />
        <p className="text-dark-500 text-xs mt-1">{items.length} gastos activos</p>
      </div>

      {loading ? (
        <div className="flex justify-center py-10">
          <div className="w-7 h-7 border-2 border-brand-500/30 border-t-brand-500 rounded-full animate-spin" />
        </div>
      ) : items.length === 0 ? (
        <div className="text-center py-10">
          <div className="text-5xl mb-4">🔄</div>
          <p className="text-dark-300 font-medium">No tenés gastos fijos</p>
          <p className="text-dark-500 text-sm mt-1">Agregá cosas como alquiler, Netflix, gym...</p>
          <button onClick={() => openForm()} className="mt-4 bg-brand-600 text-white text-sm font-medium px-5 py-2.5 rounded-xl">
            Agregar gasto fijo
          </button>
        </div>
      ) : (
        <div className="space-y-2">
          {items.map((item) => {
            const cat = item.category_id ? categoriesMap.get(item.category_id) : null;
            return (
              <SwipeableRow
                key={item.id}
                onTap={() => openForm(item)}
                onDelete={() => handleDelete(item.id)}
                className="rounded-xl"
              >
                <div className="p-3.5 flex items-center gap-3 bg-dark-800">
                  <CategoryIcon icon={cat?.icon || 'repeat'} color={cat?.color || '#475569'} size={40} rounded="xl" />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold truncate">{item.description}</p>
                    <p className="text-xs text-dark-400">
                      {freqLabels[item.frequency]}
                      {item.frequency !== 'weekly' && ` · Día ${item.day_of_month}`}
                      {cat && ` · ${cat.name}`}
                    </p>
                    {(item as any).start_date && (item as any).start_date < today && (
                      <p className="text-[10px] text-dark-500 mt-0.5">
                        Desde {format(parseISO((item as any).start_date), "d MMM yyyy", { locale: es })}
                      </p>
                    )}
                    {item.end_date && (
                      <p className="text-[10px] text-dark-500 mt-0.5">
                        Hasta {format(parseISO(item.end_date), "d MMM yyyy", { locale: es })}
                      </p>
                    )}
                  </div>
                  <Amount value={Number(item.amount)} size="sm" weight="bold" className="flex-shrink-0" decimals={false} />
                </div>
              </SwipeableRow>
            );
          })}
        </div>
      )}

      {/* ── Form Modal ── */}
      {showForm && !showCategoryPicker && !showCreateCategory && (
        <div className="fixed inset-0 bg-dark-900 z-[60] flex flex-col slide-up">
          <div className="flex items-center justify-between px-4 pt-5 pb-3 flex-shrink-0">
            <button onClick={() => setShowForm(false)} className="p-1 text-dark-400 hover:text-white">
              <X size={24} />
            </button>
            <h2 className="text-base font-bold">{editingId ? 'Editar gasto fijo' : 'Nuevo gasto fijo'}</h2>
            <div className="w-8" />
          </div>

          {/* Amount display */}
          <div className="px-5 py-4 flex-shrink-0 border-b border-dark-800">
            <p className="text-xs text-dark-400 font-medium mb-1">Monto *</p>
            <p className="text-3xl font-extrabold text-white">{amount || '0'}</p>
          </div>

          <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
            {/* Category */}
            <div>
              <label className="text-xs text-dark-400 font-medium mb-1.5 block">Categoría</label>
              <button
                onClick={() => setShowCategoryPicker(true)}
                className="w-full flex items-center gap-3 bg-dark-800 border border-dark-700 rounded-xl py-3 px-4 text-left transition-colors active:bg-dark-700"
              >
                {selectedCat ? (
                  <>
                    <CategoryIcon icon={selectedCat.icon} color={selectedCat.color} size={28} rounded="full" />
                    <span className="flex-1 text-sm">{selectedCat.name}</span>
                  </>
                ) : (
                  <>
                    <div className="w-7 h-7 rounded-full bg-dark-700 flex items-center justify-center flex-shrink-0">
                      <span className="text-dark-400 text-xs">🏷️</span>
                    </div>
                    <span className="flex-1 text-sm text-dark-500">Elegir categoría</span>
                  </>
                )}
                <span className="text-dark-500 text-xs">›</span>
              </button>
            </div>

            {/* Frequency + day */}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-dark-400 font-medium mb-1.5 block">Frecuencia</label>
                <select
                  value={frequency}
                  onChange={(e) => setFrequency(e.target.value as any)}
                  className="w-full bg-dark-800 border border-dark-700 rounded-xl py-3 px-4 text-sm focus:outline-none focus:border-brand-500 transition-colors appearance-none"
                >
                  <option value="weekly">Semanal</option>
                  <option value="monthly">Mensual</option>
                  <option value="yearly">Anual</option>
                </select>
              </div>
              <div>
                <label className="text-xs text-dark-400 font-medium mb-1.5 block">Día del mes</label>
                <input
                  type="number" min="1" max="28"
                  value={dayOfMonth}
                  onChange={(e) => setDayOfMonth(e.target.value)}
                  className="w-full bg-dark-800 border border-dark-700 rounded-xl py-3 px-4 text-sm focus:outline-none focus:border-brand-500 transition-colors"
                />
              </div>
            </div>

            {/* Start date */}
            <div>
              <label className="text-xs text-dark-400 font-medium mb-1.5 block">Fecha de inicio</label>
              <input
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="w-full bg-dark-800 border border-dark-700 rounded-xl py-3 px-4 text-sm focus:outline-none focus:border-brand-500 transition-colors"
              />
              {startDate && startDate < today && (
                <p className="text-[10px] text-brand-400 mt-1">⚡ Se generarán automáticamente los gastos desde esta fecha</p>
              )}
            </div>

            {/* End date */}
            <div>
              <label className="text-xs text-dark-400 font-medium mb-1.5 flex items-center gap-1.5">
                <CalendarOff size={12} /> Fecha de finalización (opcional)
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="date" value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  className="flex-1 bg-dark-800 border border-dark-700 rounded-xl py-3 px-4 text-sm focus:outline-none focus:border-brand-500 transition-colors"
                />
                {endDate && (
                  <button onClick={() => setEndDate('')} className="p-2.5 bg-dark-800 border border-dark-700 rounded-xl text-dark-400 hover:text-red-400 transition-colors">
                    <X size={16} />
                  </button>
                )}
              </div>
              {!endDate && <p className="text-[10px] text-dark-500 mt-1">Sin fecha = se repite indefinidamente</p>}
            </div>

            {/* Description (optional) */}
            <div>
              <label className="text-xs text-dark-400 font-medium mb-1.5 block">Descripción (opcional)</label>
              <input
                type="text"
                placeholder="Ej: Alquiler, Netflix, Gym..."
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="w-full bg-dark-800 border border-dark-700 rounded-xl py-3 px-4 text-sm placeholder:text-dark-500 focus:outline-none focus:border-brand-500 transition-colors"
              />
            </div>
          </div>

          {/* Bottom: save + numpad */}
          <div className="flex-shrink-0">
            <div className="px-5 py-3">
              <button
                onClick={handleSave}
                disabled={saving || !amount}
                className="w-full bg-brand-600 hover:bg-brand-500 disabled:opacity-30 text-white font-bold py-4 rounded-2xl transition-all text-base"
              >
                {saving ? 'Guardando...' : editingId ? 'Guardar cambios' : 'Agregar gasto fijo'}
              </button>
            </div>
            <div className="border-t border-dark-700">
              <div className="grid grid-cols-3">
                {['1','2','3','4','5','6','7','8','9','.','0','backspace'].map((key) => {
                  const isDel = key === 'backspace';
                  return (
                    <button key={key}
                      onClick={() => isDel ? handleNumpad('backspace') : handleNumpad(key)}
                      className="py-[14px] text-center text-xl font-medium border-b border-r border-dark-800 active:bg-dark-700 transition-colors bg-dark-900 text-white"
                    >
                      {isDel ? <span className="flex items-center justify-center"><Delete size={22} /></span> : key}
                    </button>
                  );
                })}
              </div>
              <div className="h-[env(safe-area-inset-bottom)]" />
            </div>
          </div>
        </div>
      )}

      {/* ── Category Picker ── */}
      {showForm && showCategoryPicker && !showCreateCategory && (
        <div className="fixed inset-0 bg-dark-900 z-[70] flex flex-col slide-up">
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
            <div className="flex items-center gap-2 bg-dark-800 rounded-2xl px-4 py-3">
              <Search size={16} className="text-dark-400 flex-shrink-0" />
              <input type="text" placeholder="Buscar categorías" value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="flex-1 bg-transparent text-sm placeholder:text-dark-500 focus:outline-none" />
              {searchQuery && <button onClick={() => setSearchQuery('')} className="text-dark-400"><X size={14} /></button>}
            </div>
          </div>
          <div className="flex-1 overflow-y-auto">
            {q ? (
              pickerResults.length === 0 ? (
                <div className="text-center py-10 text-dark-500 text-sm">Sin resultados</div>
              ) : (
                <div>
                  {pickerResults.map(({ cat, ancestors }) => {
                    const isActive = categoryId === cat.id;
                    return (
                      <button key={cat.id} onClick={() => handleSelectCategory(cat.id)}
                        className={`w-full flex items-center gap-3 px-5 py-3.5 border-b border-dark-800/60 transition-colors ${isActive ? 'bg-dark-800' : 'active:bg-dark-800/60'}`}>
                        <CategoryIcon icon={cat.icon} color={cat.color} size={36} rounded="full" />
                        <div className="flex-1 text-left">
                          <p className="text-sm font-medium">{cat.name}</p>
                          {ancestors.length > 0 && <p className="text-xs text-dark-400">{ancestors.map((a: any) => a.name).join(' › ')}</p>}
                        </div>
                        {isActive && <Check size={18} className="text-brand-400 flex-shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              )
            ) : (
              <div className="pb-8">
                {pickerGroups.map(({ root, entries }) => {
                  return (
                    <div key={root.id} className="mb-6">
                      <div className="px-4 pt-4 pb-2">
                        <span className="text-xs font-bold text-dark-400 uppercase tracking-wider">{root.name}</span>
                      </div>
                      <div className="grid grid-cols-4 gap-x-2 gap-y-4 px-4">
                        {entries.map(({ cat, ancestors }) => {
                          const isActive = categoryId === cat.id;
                          const depth = ancestors.length - 1;
                          const iconSize = depth === 0 ? 52 : depth === 1 ? 46 : 40;
                          return (
                            <button key={cat.id} onClick={() => handleSelectCategory(cat.id)}
                              className="flex flex-col items-center gap-1.5 active:opacity-70 transition-opacity">
                              <div className="rounded-full flex items-center justify-center relative flex-shrink-0 overflow-hidden"
                                style={{ width: iconSize, height: iconSize,
                                  boxShadow: isActive ? `0 0 0 3px white, 0 0 0 5px ${cat.color}` : undefined }}>
                                <CategoryIcon icon={cat.icon} color={cat.color} size={iconSize} rounded="full" />
                                {isActive && (
                                  <div className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-brand-500 flex items-center justify-center">
                                    <Check size={9} className="text-white" strokeWidth={3} />
                                  </div>
                                )}
                              </div>
                              <span className="text-center leading-tight text-dark-200 w-full"
                                style={{ fontSize: 11, display: '-webkit-box', WebkitLineClamp: 2,
                                  WebkitBoxOrient: 'vertical' as any, overflow: 'hidden', wordBreak: 'break-word' }}>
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

      {/* ── Create Category ── */}
      {showForm && showCreateCategory && (
        <div className="fixed inset-0 bg-dark-900 z-[80] flex flex-col slide-up">
          <div className="flex items-center justify-between px-4 pt-5 pb-3 flex-shrink-0">
            <button onClick={() => setShowCreateCategory(false)} className="p-1 text-dark-400 hover:text-white">
              <ArrowLeft size={24} />
            </button>
            <h2 className="text-base font-bold">Nueva categoría</h2>
            <div className="w-8" />
          </div>

          {/* Parent selector */}
          <div className="px-5 pb-2 flex-shrink-0">
            <p className="text-xs text-dark-400 font-medium mb-2 uppercase tracking-wider">Tipo</p>
            <div className="flex gap-2 overflow-x-auto pb-1" style={{ scrollbarWidth: 'none' }}>
              <button onClick={() => setNewCatParentId(null)}
                className={`flex-shrink-0 px-3 py-1.5 rounded-full text-xs font-medium transition-colors ${newCatParentId === null ? 'bg-brand-600 text-white' : 'bg-dark-700 text-dark-300'}`}>
                Principal
              </button>
              {parentCats.map(p => (
                <button key={p.id} onClick={() => setNewCatParentId(p.id)}
                  className={`flex-shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium transition-colors ${newCatParentId === p.id ? 'bg-brand-600 text-white' : 'bg-dark-700 text-dark-300'}`}>
                  <CategoryIcon icon={p.icon} color={p.color} size={16} rounded="full" /><span>{p.name}</span>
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
              <p className="text-xs text-dark-400 font-medium mb-2.5 uppercase tracking-wider">Color</p>
              <div className="flex gap-2 overflow-x-auto pb-2" style={{ scrollbarWidth: 'none' }}>
                {CATEGORY_COLORS.map((c) => (
                  <button key={c} onClick={() => setNewCatColor(c)}
                    className={`w-8 h-8 rounded-full flex-shrink-0 transition-all ${newCatColor === c ? 'ring-2 ring-white ring-offset-2 ring-offset-dark-900 scale-110' : ''}`}
                    style={{ backgroundColor: c }} />
                ))}
              </div>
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
