'use client';

import {
  lazy, memo, Suspense, useCallback, useEffect, useRef, useState,
  type ComponentProps, type ComponentType,
} from 'react';
import type AddExpenseModalType from '@/components/AddExpenseModal';
import { todayStr } from '@/lib/dateUtils';

// The add-expense modal is the most-used screen in the app, but it lives in its
// own chunk to keep it out of the boot bundle. `preloadAddExpenseModal()` starts
// the import right after first paint (AppShell).
//
// Even with the chunk and the categories in memory, mounting the picker is a
// whole screen of work — every category tile through React, style, layout and
// paint (~45 ms for 80 categories at 4× CPU throttling, more on a cold launch).
// So for new expenses this wrapper keeps a *warm* instance mounted under
// `visibility: hidden` once the app is idle: opening is just making it visible,
// which costs a paint and nothing else. After every close it's replaced (on
// idle) by a fresh one, so each add starts clean — empty amount, today's date,
// up-to-date "Frecuentes". Editing an expense mounts a fresh instance as before.

type ModalProps = ComponentProps<typeof AddExpenseModalType>;
type Props = Omit<ModalProps, 'onClose' | 'onSaved'> & {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
};

let loaded: ComponentType<ModalProps> | null = null;
let Memoized: ComponentType<ModalProps> | null = null;
let pending: Promise<{ default: ComponentType<ModalProps> }> | null = null;

export function preloadAddExpenseModal() {
  if (!pending) {
    pending = import('@/components/AddExpenseModal').then(m => {
      loaded = m.default;
      return m;
    });
    // Offline before the chunk was ever cached: let the next call retry.
    pending.catch(() => { pending = null; });
  }
  return pending;
}

const Lazy = lazy(preloadAddExpenseModal);

// Hidden = parked off-screen on its own compositor layer. Not `visibility` or
// `pointer-events`: both are inherited, so flipping them restyles and repaints
// every tile on open. A transform on a promoted layer is a compositor-only move
// — the picker is already rastered when it slides in. `will-change: transform`
// makes the wrapper the containing block of the modal's `fixed` children, so
// the wrapper is itself a full-screen fixed box and their geometry is unchanged.
const LAYER = { position: 'fixed', inset: 0, zIndex: 60, willChange: 'transform' } as const;
const SHOWN = { ...LAYER, transform: 'none' } as const;
const HIDDEN = { ...LAYER, transform: 'translate3d(-200vw, 0, 0)' } as const;

function memoized(): ComponentType<ModalProps> | null {
  if (!Memoized && loaded) Memoized = memo(loaded);
  return Memoized;
}

function onIdle(fn: () => void): () => void {
  const w = window as unknown as {
    requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number;
    cancelIdleCallback?: (h: number) => void;
  };
  if (typeof w.requestIdleCallback === 'function') {
    const h = w.requestIdleCallback(fn, { timeout: 1500 });
    return () => w.cancelIdleCallback?.(h);
  }
  const h = window.setTimeout(fn, 300);
  return () => window.clearTimeout(h);
}

/** A cold mount: the old path, used for edits and before the warm one is ready. */
function ColdModal(props: ModalProps) {
  // Chosen once per mount: swapping Lazy → loaded later would remount the modal
  // and drop whatever was typed.
  const [Comp] = useState(() => loaded ?? Lazy);
  return <Suspense fallback={null}><Comp {...props} /></Suspense>;
}

export default function AddExpenseModal({ open, onClose, onSaved, editingExpense, user, defaultCurrency }: Props) {
  // Stable callbacks, so the hidden instance (memo'd) doesn't re-render every
  // time the host view does.
  const closeRef = useRef(onClose);
  const savedRef = useRef(onSaved);
  closeRef.current = onClose;
  savedRef.current = onSaved;
  const stableClose = useCallback(() => closeRef.current(), []);
  const stableSaved = useCallback(() => savedRef.current(), []);

  // `warm`: the hidden instance exists. `dirty`: it has been shown, so it holds
  // the last add's state until it's replaced. `generation` replaces it.
  const [warm, setWarm] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [generation, setGeneration] = useState(0);
  const openRef = useRef(open);
  openRef.current = open;

  // Which instance serves this open is decided when it opens and held until it
  // closes: the warm one turning ready (or clean) mid-add would otherwise swap
  // instances under the user and drop what they typed.
  const servedWarm = useRef(false);
  const wasOpen = useRef(false);
  const ready = warm && !dirty;
  if (open && !wasOpen.current) servedWarm.current = ready && !editingExpense;
  const warmOpen = open && servedWarm.current;
  useEffect(() => { wasOpen.current = open; }, [open]);

  // The mount-time inputs (today, currency) are in the key so a stale instance
  // is replaced — but only while it's hidden; a boot correcting the currency
  // mid-add must not remount the screen being typed into.
  const keyRef = useRef('');
  if (!warmOpen) keyRef.current = `${user.id}|${defaultCurrency}|${todayStr()}|${generation}`;

  // Mount the warm instance once the chunk is in and the app is idle — never on
  // the boot path.
  useEffect(() => {
    let cancel = () => {};
    let alive = true;
    preloadAddExpenseModal().then(() => {
      if (alive) cancel = onIdle(() => setWarm(true));
    }).catch(() => {});
    return () => { alive = false; cancel(); };
  }, []);

  const wasShown = useRef(false);
  if (warmOpen) wasShown.current = true;

  // Closed after being shown: mark it dirty, and swap in a fresh instance while
  // the user isn't looking. Reopened before that runs, the open is served cold.
  useEffect(() => {
    if (warmOpen) return;
    if (!wasShown.current) return;
    wasShown.current = false;
    setDirty(true);
  }, [warmOpen]);

  useEffect(() => {
    if (!dirty || open) return;
    return onIdle(() => {
      if (openRef.current) return;
      setGeneration(g => g + 1);
      setDirty(false);
    });
  }, [dirty, open]);

  const Warm = warm ? memoized() : null;

  return (
    <>
      {Warm && (
        <div
          aria-hidden={!warmOpen}
          style={warmOpen ? SHOWN : HIDDEN}
        >
          <Warm
            key={keyRef.current}
            user={user}
            defaultCurrency={defaultCurrency}
            onClose={stableClose}
            onSaved={stableSaved}
            editingExpense={null}
          />
        </div>
      )}
      {open && !warmOpen && (
        <ColdModal
          user={user}
          defaultCurrency={defaultCurrency}
          onClose={stableClose}
          onSaved={stableSaved}
          editingExpense={editingExpense}
        />
      )}
    </>
  );
}
