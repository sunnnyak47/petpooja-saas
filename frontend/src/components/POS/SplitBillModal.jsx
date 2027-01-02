import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import Modal from '../Modal';
import { CreditCard, Plus, Trash2, Minus } from 'lucide-react';
import toast from 'react-hot-toast';
import api from '../../lib/api';
import hybridAPI, { isNetworkError } from '../../api/offlineAPI';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import { useRegion } from '../../hooks/useRegion';
import { useCurrency } from '../../hooks/useCurrency';

const IS_ELECTRON = typeof window !== 'undefined' && !!window.electron;

const PAYMENT_METHODS_AU = [
  { value: 'cash',   label: 'Cash' },
  { value: 'card',   label: 'Card' },
  { value: 'eftpos', label: 'EFTPOS' },
];
const PAYMENT_METHODS_IN = [
  { value: 'cash', label: 'Cash' },
  { value: 'card', label: 'Card' },
  { value: 'upi',  label: 'UPI' },
];

function clampSplitCount(v) {
  const n = parseInt(v, 10);
  if (isNaN(n) || n < 2) return 2;
  if (n > 20) return 20;
  return n;
}

export default function SplitBillModal({ isOpen, onClose, orderTotal, orderId, ensureOrder }) {
  const userRegion = useRegion();
  const isAU = userRegion === 'AU';
  const { symbol } = useCurrency();
  const isOnline = useOnlineStatus();
  const queryClient = useQueryClient();
  const methods = isAU ? PAYMENT_METHODS_AU : PAYMENT_METHODS_IN;

  const [splitMode, setSplitMode] = useState('equal');
  const [splitCount, setSplitCount] = useState(2);
  // Raw string so user can clear the field while typing
  const [splitCountInput, setSplitCountInput] = useState('2');
  // Per-slot payment methods for equal mode
  const [slotMethods, setSlotMethods] = useState(['cash', 'cash']);
  // Custom mode: array of { amount: string, method: string }
  const [customSplits, setCustomSplits] = useState([
    { amount: '', method: 'cash' },
    { amount: '', method: 'cash' },
  ]);
  const [isProcessing, setIsProcessing] = useState(false);
  // Items mode: assign each order item to Guest 1 or Guest 2; the server
  // recomputes portions (discount/tax spread proportionally) on execute.
  const [orderItems, setOrderItems] = useState([]);
  const [itemGuest, setItemGuest] = useState({});
  const [itemMethods, setItemMethods] = useState(['cash', 'cash']);
  const idempotencyKey = useRef(
    (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID()
      : `split-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );

  useEffect(() => {
    if (!isOpen || !orderId) { setOrderItems([]); return undefined; }
    let cancelled = false;
    hybridAPI.getOrder(orderId).then((order) => {
      const items = (order?.order_items || []).filter((i) => !i.is_deleted);
      if (!cancelled) {
        setOrderItems(items);
        setItemGuest(Object.fromEntries(items.map((i) => [i.id, 0])));
      }
    }).catch(() => { if (!cancelled) setOrderItems([]); });
    return () => { cancelled = true; };
  }, [isOpen, orderId]);

  const total = Number(orderTotal) || 0;

  const itemPortions = useMemo(() => {
    const subtotal = orderItems.reduce((sum, i) => sum + Number(i.item_total || 0), 0);
    if (!(subtotal > 0)) return [0, 0];
    const guestSubtotal = [0, 1].map((g) => orderItems
      .filter((i) => (itemGuest[i.id] || 0) === g)
      .reduce((sum, i) => sum + Number(i.item_total || 0), 0));
    const first = Math.round(((total * guestSubtotal[0]) / subtotal) * 100) / 100;
    return [first, Math.round((total - first) * 100) / 100];
  }, [orderItems, itemGuest, total]);
  const itemsValid = orderItems.length > 0
    && [0, 1].every((g) => orderItems.some((i) => (itemGuest[i.id] || 0) === g));

  // ── Keep slotMethods in sync when splitCount changes ──
  useEffect(() => {
    setSlotMethods(prev => {
      if (prev.length === splitCount) return prev;
      if (prev.length < splitCount) {
        return [...prev, ...Array(splitCount - prev.length).fill('cash')];
      }
      return prev.slice(0, splitCount);
    });
  }, [splitCount]);

  // ── Equal split amounts (no shared refs, no mutation) ──
  const equalSplits = useMemo(() => {
    if (splitCount < 2 || total === 0) return [];
    const base = Math.floor((total / splitCount) * 100) / 100; // floor to 2dp
    const remainder = Math.round((total - base * splitCount) * 100) / 100;
    return Array.from({ length: splitCount }, (_, i) => ({
      amount: i === splitCount - 1 ? Math.round((base + remainder) * 100) / 100 : base,
      method: slotMethods[i] || 'cash',
    }));
  }, [total, splitCount, slotMethods]);

  // ── Custom split validation ──
  const customTotal = useMemo(
    () => customSplits.reduce((s, c) => s + (parseFloat(c.amount) || 0), 0),
    [customSplits]
  );
  const customRemaining = Math.round((total - customTotal) * 100) / 100;
  const customValid = Math.round(customRemaining * 100) === 0;

  // ── Helpers for equal mode ──
  const handleCountInput = (val) => {
    setSplitCountInput(val);
    const n = clampSplitCount(val);
    setSplitCount(n);
  };
  const nudgeCount = (delta) => {
    const next = clampSplitCount(splitCount + delta);
    setSplitCount(next);
    setSplitCountInput(String(next));
  };
  const handleSlotMethod = (i, method) => {
    setSlotMethods(prev => prev.map((m, idx) => (idx === i ? method : m)));
  };

  // ── Helpers for custom mode ──
  const addCustomSlot = () => {
    if (customSplits.length >= 20) return;
    setCustomSplits(prev => [...prev, { amount: '', method: 'cash' }]);
  };
  const removeCustomSlot = (i) => {
    if (customSplits.length <= 2) return;
    setCustomSplits(prev => prev.filter((_, idx) => idx !== i));
  };
  const updateCustomSlot = (i, field, value) => {
    setCustomSplits(prev => prev.map((s, idx) => idx === i ? { ...s, [field]: value } : s));
  };
  const fillRemainder = (i) => {
    // Auto-fill the remaining amount into this slot
    const othersTotal = customSplits.reduce(
      (s, c, idx) => idx !== i ? s + (parseFloat(c.amount) || 0) : s, 0
    );
    const fill = Math.round((total - othersTotal) * 100) / 100;
    if (fill < 0) return;
    updateCustomSlot(i, 'amount', String(fill));
  };

  // ── Submit ──
  const processSplitPayment = async () => {
    if (splitMode === 'custom' && !customValid) {
      toast.error(`Amounts don't add up — ${customRemaining > 0 ? `${symbol}${customRemaining.toFixed(2)} remaining` : `${symbol}${Math.abs(customRemaining).toFixed(2)} over`}`);
      return;
    }

    const splits = splitMode === 'equal' ? equalSplits : customSplits.map(s => ({
      method: s.method,
      amount: parseFloat(s.amount) || 0,
    }));

    if (splitMode === 'items' && !itemsValid) {
      toast.error('Assign at least one item to each guest');
      return;
    }
    setIsProcessing(true);
    try {
      // The order is created ONLY now, when the split is confirmed — so opening and
      // cancelling the split never leaves a stray order in Live Orders.
      const id = ensureOrder ? await ensureOrder() : orderId;
      if (!id) { toast.error('No active order found'); setIsProcessing(false); return; }
      if (splitMode === 'items') {
        const groups = [0, 1].map((g) => ({
          label: `Guest ${g + 1}`,
          items: orderItems
            .filter((i) => (itemGuest[i.id] || 0) === g)
            .map((i) => ({ order_item_id: i.id, quantity: i.quantity })),
        }));
        if (!isOnline) {
          // Offline item-split: record paise-exact guest portions as split
          // tenders on the one order (no server to mint guest orders).
          const { splitPaise: _sp, toPaise, fromPaise } = await import('../../lib/offlineStore');
          const firstP = toPaise(itemPortions[0]);
          const splits = [
            { method: itemMethods[0], amount: fromPaise(firstP) },
            { method: itemMethods[1], amount: fromPaise(toPaise(total) - firstP) },
          ].filter((x) => x.amount > 0);
          await hybridAPI.processPayment(id, { method: 'split', amount: total, splits });
        } else {
          try {
            await api.post(`/orders/${id}/split`, {
              mode: 'items',
              groups,
              tenders: itemMethods.map((method) => ({ method })),
              idempotency_key: idempotencyKey.current,
            });
          } catch (err) {
            if (!isNetworkError(err)) throw err;
            const splits = [
              { method: itemMethods[0], amount: itemPortions[0] },
              { method: itemMethods[1], amount: Math.round((total - itemPortions[0]) * 100) / 100 },
            ].filter((x) => x.amount > 0);
            await hybridAPI.processPayment(id, { method: 'split', amount: total, splits });
          }
        }
        queryClient.invalidateQueries({ queryKey: ['running-orders'] });
        queryClient.invalidateQueries({ queryKey: ['kds-kots'] });
        queryClient.invalidateQueries({ queryKey: ['tables'] });
        toast.success('Split bill payment processed!');
        onClose(true);
        return;
      }
      const paymentBody = {
        method: 'split',
        amount: total,
        splits: splits.map(s => ({ method: s.method, amount: s.amount })),
        idempotency_key: idempotencyKey.current,
      };
      if (!isOnline) {
        // Offline: record the split payment locally (marks paid + stores splits, synced=0).
        await hybridAPI.processPayment(id, paymentBody);
      } else {
        try {
          await api.post(`/orders/${id}/payment`, paymentBody);
        } catch (err) {
          // Backend briefly unreachable → record the split payment in local SQLite.
          // Real HTTP errors re-throw; browser (non-Electron) is untouched.
          if (isNetworkError(err)) {
            await hybridAPI.processPayment(id, paymentBody);
          } else { throw err; }
        }
      }
      queryClient.invalidateQueries({ queryKey: ['running-orders'] });
      queryClient.invalidateQueries({ queryKey: ['kds-kots'] });
      queryClient.invalidateQueries({ queryKey: ['tables'] });
      toast.success('Split bill payment processed!');
      onClose(true);
    } catch (err) {
      toast.error(err?.response?.data?.message || err.message || 'Payment failed');
    } finally {
      setIsProcessing(false);
    }
  };

  // Show exactly what each guest is charged, paise included.
  const fmt = (n) => (isAU || !Number.isInteger(n) ? n.toFixed(2) : String(n));

  return (
    <Modal isOpen={isOpen} onClose={() => onClose()} title="Split Bill" size="lg">
      <div className="space-y-5">

        {/* Total banner */}
        <div className="flex items-center justify-between px-4 py-3 rounded-xl"
          style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)' }}>
          <span className="text-sm font-semibold" style={{ color: 'var(--text-secondary)' }}>Order Total</span>
          <span className="text-xl font-black" style={{ color: 'var(--text-primary)' }}>{symbol}{fmt(total)}</span>
        </div>

        {/* Mode toggle */}
        <div className="flex rounded-xl overflow-hidden" style={{ border: '1px solid var(--border)' }}>
          {['equal', 'custom', 'items'].map(m => (
            <button key={m} onClick={() => setSplitMode(m)}
              className="flex-1 py-2.5 text-sm font-semibold transition-colors"
              style={{
                background: splitMode === m ? 'var(--accent)' : 'var(--bg-card)',
                color: splitMode === m ? '#fff' : 'var(--text-secondary)',
              }}>
              {m === 'equal' ? 'Split Equally' : m === 'custom' ? 'Custom Amounts' : 'By Items'}
            </button>
          ))}
        </div>

        {/* ── EQUAL MODE ── */}
        {splitMode === 'equal' && (
          <div className="space-y-4">
            {/* People count stepper */}
            <div className="flex items-center gap-3">
              <span className="text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
                Split between
              </span>
              <div className="flex items-center rounded-xl overflow-hidden"
                style={{ border: '1px solid var(--border)', background: 'var(--bg-card)' }}>
                <button
                  onClick={() => nudgeCount(-1)}
                  disabled={splitCount <= 2}
                  className="w-10 h-10 flex items-center justify-center transition-colors disabled:opacity-30"
                  style={{ color: 'var(--text-secondary)' }}
                  onMouseEnter={e => e.currentTarget.style.background = 'var(--bg-hover)'}
                  onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>
                  <Minus className="w-4 h-4" />
                </button>
                <input
                  type="number" min="2" max="20"
                  className="w-12 text-center text-sm font-bold bg-transparent outline-none"
                  style={{ color: 'var(--text-primary)' }}
                  value={splitCountInput}
                  onChange={e => handleCountInput(e.target.value)}
                  onBlur={() => setSplitCountInput(String(splitCount))}
                />
                <button
                  onClick={() => nudgeCount(1)}
                  disabled={splitCount >= 20}
                  className="w-10 h-10 flex items-center justify-center transition-colors disabled:opacity-30"
                  style={{ color: 'var(--text-secondary)' }}
                  onMouseEnter={e => e.currentTarget.style.background = 'var(--bg-hover)'}
                  onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>
                  <Plus className="w-4 h-4" />
                </button>
              </div>
              <span className="text-sm" style={{ color: 'var(--text-secondary)' }}>people</span>
            </div>

            {/* Split cards */}
            <div className="grid grid-cols-2 gap-3">
              {equalSplits.map((s, i) => (
                <div key={i} className="p-4 rounded-xl"
                  style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)' }}>
                  <p className="text-xs font-semibold uppercase tracking-wider mb-1"
                    style={{ color: 'var(--text-secondary)' }}>Bill {i + 1}</p>
                  <p className="text-2xl font-black mb-3" style={{ color: 'var(--accent)' }}>
                    {symbol}{fmt(s.amount)}
                  </p>
                  <select
                    className="w-full text-sm rounded-lg px-2 py-1.5 outline-none"
                    style={{
                      background: 'var(--bg-card)',
                      color: 'var(--text-primary)',
                      border: '1px solid var(--border)',
                    }}
                    value={s.method}
                    onChange={e => handleSlotMethod(i, e.target.value)}>
                    {methods.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
                  </select>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* ── CUSTOM MODE ── */}
        {splitMode === 'custom' && (
          <div className="space-y-3">
            {customSplits.map((s, i) => (
              <div key={i} className="flex items-center gap-2 p-3 rounded-xl"
                style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)' }}>
                <span className="text-sm font-semibold w-16 shrink-0" style={{ color: 'var(--text-secondary)' }}>
                  Bill {i + 1}
                </span>

                {/* Amount input */}
                <div className="relative flex-1">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm font-bold"
                    style={{ color: 'var(--text-secondary)' }}>{symbol}</span>
                  <input
                    type="number" min="0" step="0.01"
                    placeholder="0.00"
                    className="w-full pl-7 pr-2 py-2 rounded-lg text-sm outline-none"
                    style={{
                      background: 'var(--bg-card)',
                      color: 'var(--text-primary)',
                      border: '1px solid var(--border)',
                    }}
                    value={s.amount}
                    onChange={e => updateCustomSlot(i, 'amount', e.target.value)}
                  />
                </div>

                {/* Fill remainder button */}
                <button
                  onClick={() => fillRemainder(i)}
                  className="text-xs px-2 py-2 rounded-lg font-semibold shrink-0 transition-colors"
                  style={{ background: 'rgba(99,102,241,0.12)', color: 'var(--accent)' }}
                  title="Fill remaining amount">
                  Fill
                </button>

                {/* Method select */}
                <select
                  className="text-sm rounded-lg px-2 py-2 outline-none shrink-0"
                  style={{
                    background: 'var(--bg-card)',
                    color: 'var(--text-primary)',
                    border: '1px solid var(--border)',
                  }}
                  value={s.method}
                  onChange={e => updateCustomSlot(i, 'method', e.target.value)}>
                  {methods.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
                </select>

                {/* Remove slot */}
                <button
                  onClick={() => removeCustomSlot(i)}
                  disabled={customSplits.length <= 2}
                  className="w-8 h-8 flex items-center justify-center rounded-lg transition-colors disabled:opacity-30"
                  style={{ color: '#ef4444' }}
                  onMouseEnter={e => e.currentTarget.style.background = 'rgba(239,68,68,0.1)'}
                  onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))}

            {/* Remaining indicator */}
            <div className="flex items-center justify-between px-1">
              <button
                onClick={addCustomSlot}
                disabled={customSplits.length >= 20}
                className="flex items-center gap-1.5 text-sm font-semibold transition-colors disabled:opacity-40"
                style={{ color: 'var(--accent)' }}>
                <Plus className="w-4 h-4" /> Add another bill
              </button>
              <span className={`text-sm font-bold ${customValid ? 'text-green-500' : Math.abs(customRemaining) > 0 ? 'text-amber-400' : 'text-red-400'}`}>
                {customValid
                  ? '✓ Amounts balance'
                  : customRemaining > 0
                    ? `${symbol}${customRemaining.toFixed(2)} remaining`
                    : `${symbol}${Math.abs(customRemaining).toFixed(2)} over`}
              </span>
            </div>
          </div>
        )}

        {/* ── ITEMS MODE ── */}
        {splitMode === 'items' && (
          <div className="space-y-3">
            {!orderId && (
              <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
                Split by items needs a saved order — punch the KOT first, then split the bill.
              </p>
            )}
            {orderId && orderItems.length === 0 && (
              <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>Loading items…</p>
            )}
            {orderItems.map((item) => (
              <div key={item.id} className="flex items-center gap-2 p-3 rounded-xl"
                style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)' }}>
                <span className="flex-1 text-sm font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                  {item.quantity} × {item.name}
                </span>
                <span className="text-sm" style={{ color: 'var(--text-secondary)' }}>
                  {symbol}{fmt(Number(item.item_total || 0))}
                </span>
                {[0, 1].map((g) => (
                  <button key={g}
                    onClick={() => setItemGuest((prev) => ({ ...prev, [item.id]: g }))}
                    className="text-xs px-2 py-1.5 rounded-lg font-semibold"
                    style={(itemGuest[item.id] || 0) === g
                      ? { background: 'var(--accent)', color: '#fff' }
                      : { background: 'rgba(99,102,241,0.12)', color: 'var(--accent)' }}>
                    Guest {g + 1}
                  </button>
                ))}
              </div>
            ))}
            {orderItems.length > 0 && [0, 1].map((g) => (
              <div key={g} className="flex items-center gap-2">
                <span className="text-sm font-semibold w-20" style={{ color: 'var(--text-secondary)' }}>
                  Guest {g + 1}
                </span>
                <span className="text-lg font-black" style={{ color: 'var(--accent)' }}>
                  {symbol}{fmt(itemPortions[g])}
                </span>
                <select
                  className="text-sm rounded-lg px-2 py-2 outline-none"
                  style={{ background: 'var(--bg-card)', color: 'var(--text-primary)', border: '1px solid var(--border)' }}
                  value={itemMethods[g]}
                  onChange={(e) => setItemMethods((prev) => prev.map((m, i) => (i === g ? e.target.value : m)))}>
                  {methods.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
                </select>
              </div>
            ))}
          </div>
        )}

        {/* Submit */}
        <div className="pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
          <button
            onClick={processSplitPayment}
            disabled={isProcessing || (splitMode === 'custom' && !customValid) || (splitMode === 'items' && !itemsValid)}
            className="w-full py-4 rounded-xl text-base font-bold flex items-center justify-center gap-2 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            style={{
              background: 'linear-gradient(135deg, #16a34a, #15803d)',
              color: '#fff',
              boxShadow: '0 6px 18px -6px rgba(22,163,74,0.5)',
            }}>
            <CreditCard className="w-5 h-5" />
            {isProcessing ? 'Processing…' : `Process ${splitMode === 'equal' ? splitCount : splitMode === 'items' ? 2 : customSplits.length} Bills`}
          </button>
        </div>

      </div>
    </Modal>
  );
}
