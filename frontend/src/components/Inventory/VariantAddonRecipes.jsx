import { useMemo, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../../lib/api';
import toast from 'react-hot-toast';
import { errorMessage } from '../../lib/errorMessage';
import { Loader2, Plus, Trash2, Check, AlertTriangle } from 'lucide-react';

/** What a recipe can belong to, the column that links it, and its save path. */
const KINDS = {
  item: { name: 'dish', tab: 'Dish recipes', field: 'menu_item_id', path: '/inventory/recipes' },
  variant: { name: 'variant', tab: 'Variant recipes', field: 'variant_id', path: '/inventory/recipes/variant' },
  addon: { name: 'addon', tab: 'Addon recipes', field: 'addon_id', path: '/inventory/recipes/addon' },
};

/**
 * Recipe editor: what leaves stock when a dish, variant or addon is sold.
 *
 * Backend semantics (Batch 3A, inventory-deduction.service):
 *  - Dish recipe = ingredients deducted for every unit of the menu item sold.
 *  - Variant recipe = DELTA: extra ingredients deducted ON TOP of the base
 *    recipe when that variant is ordered (e.g. Large = +50g dough).
 *    It is NOT the variant's total recipe.
 *  - Addon recipe = ingredients deducted per addon unit ordered.
 * Saving replaces the existing recipe for that variant/addon.
 */

const RECIPE_UNITS = ['kg', 'g', 'l', 'ml', 'pcs', 'dozen', 'box'];
const UNIT_ALIASES = { gm: 'g', gram: 'g', grams: 'g', ltr: 'l', litre: 'l', liter: 'l', pkt: 'pcs', pack: 'pcs' };

function normaliseUnit(unit) {
  const u = String(unit || '').toLowerCase();
  if (RECIPE_UNITS.includes(u)) return u;
  return UNIT_ALIASES[u] || 'pcs';
}

function asArray(payload) {
  const raw = payload?.data ?? payload;
  if (Array.isArray(raw)) return raw;
  return raw?.items || raw?.data || [];
}

export default function VariantAddonRecipes({ outletId }) {
  const qc = useQueryClient();
  const [kind, setKind] = useState('item'); // a key of KINDS
  const { name: kindName, field } = KINDS[kind];
  const [targetId, setTargetId] = useState('');
  const [rows, setRows] = useState([{ inventory_item_id: '', quantity: '', unit: 'g' }]);
  const [formError, setFormError] = useState('');

  const menuQuery = useQuery({
    queryKey: ['menu-items-recipes', outletId],
    queryFn: () => api.get(`/menu/items?outlet_id=${outletId}&limit=500`),
    enabled: !!outletId,
  });
  const invQuery = useQuery({
    queryKey: ['inv-items-recipes', outletId],
    queryFn: () => api.get(`/inventory/items?outlet_id=${outletId}&limit=500`),
    enabled: !!outletId,
  });
  const recipesQuery = useQuery({
    queryKey: ['inv-recipes', outletId],
    queryFn: () => api.get(`/inventory/recipes?outlet_id=${outletId}`),
    enabled: !!outletId,
  });

  const menuItems = asArray(menuQuery.data);
  const inventoryItems = asArray(invQuery.data);
  const recipes = asArray(recipesQuery.data);

  const targets = useMemo(() => {
    if (kind === 'item') return menuItems.map((item) => ({ id: item.id, label: item.name }));
    const out = [];
    for (const item of menuItems) {
      const list = kind === 'variant' ? item.variants : item.addons;
      for (const entry of list || []) {
        if (entry.is_deleted) continue;
        out.push({ id: entry.id, label: `${item.name} — ${entry.name}` });
      }
    }
    return out;
  }, [menuItems, kind]);

  const existing = useMemo(
    () => recipes.find((r) => r[field] === targetId),
    [recipes, field, targetId],
  );

  const loadExisting = (id) => {
    setTargetId(id);
    setFormError('');
    const recipe = recipes.find((r) => r[field] === id);
    if (recipe?.ingredients?.length) {
      setRows(recipe.ingredients.map((ing) => ({
        inventory_item_id: ing.inventory_item_id,
        quantity: String(Number(ing.quantity)),
        unit: normaliseUnit(ing.unit),
      })));
    } else {
      setRows([{ inventory_item_id: '', quantity: '', unit: 'g' }]);
    }
  };

  const saveMut = useMutation({
    mutationFn: (payload) => api.post(`${KINDS[kind].path}/${targetId}`, payload),
    onSuccess: () => {
      toast.success(existing ? 'Recipe updated — stock will deduct on sale' : 'Recipe saved — stock will deduct on sale');
      qc.invalidateQueries({ queryKey: ['inv-recipes'] });
    },
    onError: (e) => {
      const msg = errorMessage(e, 'Could not save recipe');
      setFormError(msg);
      toast.error(msg);
    },
  });

  const save = () => {
    setFormError('');
    if (!targetId) { setFormError(`Select a ${kindName} first`); return; }
    const ingredients = rows
      .filter((r) => r.inventory_item_id || r.quantity)
      .map((r) => ({
        inventory_item_id: r.inventory_item_id,
        quantity: Number(r.quantity),
        unit: r.unit,
      }));
    if (!ingredients.length) { setFormError('Add at least one ingredient'); return; }
    if (ingredients.some((i) => !i.inventory_item_id)) {
      setFormError('Every row needs an inventory item selected'); return;
    }
    if (ingredients.some((i) => !(i.quantity > 0))) {
      setFormError('Every ingredient quantity must be more than zero'); return;
    }
    const ids = ingredients.map((i) => i.inventory_item_id);
    if (new Set(ids).size !== ids.length) {
      setFormError('Same ingredient listed twice — combine the quantities'); return;
    }
    saveMut.mutate({ ingredients });
  };

  const loading = menuQuery.isLoading || invQuery.isLoading || recipesQuery.isLoading;
  const loadError = menuQuery.error || invQuery.error || recipesQuery.error;

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-6 text-sm" style={{ color: 'var(--text-secondary)' }}>
        <Loader2 className="w-4 h-4 animate-spin" /> Loading menu and stock items…
      </div>
    );
  }
  if (loadError) {
    return (
      <div className="flex items-start gap-2 py-4 text-sm font-bold" style={{ color: 'var(--danger)' }}>
        <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
        <span>Could not load recipe data: {errorMessage(loadError)}</span>
      </div>
    );
  }

  const selectStyle = {
    background: 'var(--bg-secondary)', color: 'var(--text-primary)', borderColor: 'var(--border)',
  };

  return (
    <div className="space-y-4">
      <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
        <strong style={{ color: 'var(--text-primary)' }}>Dish recipe</strong> is deducted for every one sold.{' '}
        <strong style={{ color: 'var(--text-primary)' }}>Variant recipe = extra (delta) ingredients</strong> deducted
        on top of the dish recipe when that variant is ordered — enter only the extra amount, not the full recipe.{' '}
        <strong style={{ color: 'var(--text-primary)' }}>Addon recipe</strong> is deducted per addon unit ordered.
        Saving replaces the recipe already configured for the selected {kindName}.
      </p>

      <div className="flex gap-2">
        {Object.keys(KINDS).map((k) => (
          <button key={k}
            onClick={() => { setKind(k); setTargetId(''); setRows([{ inventory_item_id: '', quantity: '', unit: 'g' }]); setFormError(''); }}
            className="px-4 py-2 rounded-xl text-xs font-black"
            style={{
              background: kind === k ? 'var(--accent)' : 'var(--bg-hover)',
              color: kind === k ? '#fff' : 'var(--text-primary)',
            }}>
            {KINDS[k].tab}
          </button>
        ))}
      </div>

      {targets.length === 0 ? (
        <p className="text-sm py-2" style={{ color: 'var(--text-secondary)' }}>
          {kind === 'item'
            ? 'No dishes on the menu yet. Add menu items first, then set what each one uses from stock here.'
            : `No ${kindName}s found on the menu yet. Add ${kindName}s to menu items first, then configure their stock deduction here.`}
        </p>
      ) : (
        <>
          <select
            aria-label={`Select ${kindName}`}
            className="w-full px-3 py-3 rounded-2xl text-sm font-bold outline-none border"
            style={selectStyle}
            value={targetId}
            onChange={(e) => loadExisting(e.target.value)}>
            <option value="">Select a {kindName}…</option>
            {targets.map((t) => {
              const has = recipes.some((r) => r[field] === t.id);
              return <option key={t.id} value={t.id}>{t.label}{has ? ' ✓ recipe set' : ''}</option>;
            })}
          </select>

          {targetId && (
            <>
              <p className="text-xs font-bold" style={{ color: 'var(--text-secondary)' }}>
                {existing
                  ? `Editing the configured recipe (${existing.ingredients?.length || 0} ingredients). Saving replaces it.`
                  : `No recipe configured yet for this ${kindName} — no stock deducts for it until you save one.`}
              </p>
              <div className="space-y-2">
                {rows.map((row, idx) => (
                  <div key={idx} className="flex gap-2">
                    <select
                      aria-label="Ingredient"
                      className="flex-1 min-w-0 px-3 py-2.5 rounded-xl text-sm font-bold outline-none border"
                      style={selectStyle}
                      value={row.inventory_item_id}
                      onChange={(e) => {
                        const item = inventoryItems.find((i) => i.id === e.target.value);
                        setRows((rs) => rs.map((r, i) => (i === idx
                          ? { ...r, inventory_item_id: e.target.value, unit: item ? normaliseUnit(item.unit) : r.unit }
                          : r)));
                      }}>
                      <option value="">Select ingredient…</option>
                      {inventoryItems.map((item) => (
                        <option key={item.id} value={item.id}>{item.name} ({item.unit})</option>
                      ))}
                    </select>
                    <input
                      aria-label="Quantity"
                      type="number" min="0" step="0.001" placeholder="Qty"
                      className="w-24 px-3 py-2.5 rounded-xl text-sm font-bold outline-none border"
                      style={selectStyle}
                      value={row.quantity}
                      onChange={(e) => setRows((rs) => rs.map((r, i) => (i === idx ? { ...r, quantity: e.target.value } : r)))}
                    />
                    <select
                      aria-label="Unit"
                      className="w-20 px-2 py-2.5 rounded-xl text-sm font-bold outline-none border"
                      style={selectStyle}
                      value={row.unit}
                      onChange={(e) => setRows((rs) => rs.map((r, i) => (i === idx ? { ...r, unit: e.target.value } : r)))}>
                      {RECIPE_UNITS.map((u) => <option key={u} value={u}>{u}</option>)}
                    </select>
                    <button
                      aria-label="Remove ingredient"
                      onClick={() => setRows((rs) => (rs.length > 1 ? rs.filter((_, i) => i !== idx) : rs))}
                      className="px-2.5 rounded-xl"
                      style={{ background: 'var(--bg-hover)', color: 'var(--text-secondary)' }}>
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>

              <button
                onClick={() => setRows((rs) => [...rs, { inventory_item_id: '', quantity: '', unit: 'g' }])}
                className="flex items-center gap-1.5 text-xs font-black px-3 py-2 rounded-xl"
                style={{ background: 'var(--bg-hover)', color: 'var(--text-primary)' }}>
                <Plus className="w-3.5 h-3.5" /> Add ingredient
              </button>

              {formError && (
                <p className="flex items-start gap-2 text-sm font-bold" style={{ color: 'var(--danger)' }}>
                  <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" /> {formError}
                </p>
              )}

              <button
                onClick={save}
                disabled={saveMut.isPending}
                className="w-full py-3.5 rounded-2xl text-sm font-black text-white flex items-center justify-center gap-2 disabled:opacity-50"
                style={{ background: 'var(--accent)' }}>
                {saveMut.isPending
                  ? <><Loader2 className="w-4 h-4 animate-spin" /> Saving…</>
                  : <><Check className="w-4 h-4" /> {existing ? 'Replace recipe' : 'Save recipe'}</>}
              </button>
            </>
          )}
        </>
      )}
    </div>
  );
}
