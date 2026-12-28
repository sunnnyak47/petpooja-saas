import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useSelector } from 'react-redux';
import api from '../lib/api';
import { offlineWrite } from '../lib/offlineMutate';
import { useMenuItems } from '../hooks/queries/useMenuItems';
import { qk } from '../lib/queryKeys';
import { useCurrency } from '../hooks/useCurrency';
import { useRegion } from '../hooks/useRegion';
import { AU_DIETARY_TAGS, AU_TAG_MAP, getTagMap } from '../constants/dietaryTags';
import DietaryTagPicker from '../components/Menu/DietaryTagPicker';
import toast from 'react-hot-toast';
import Modal from '../components/Modal';
import ConfirmDialog from '../components/ConfirmDialog';
import {
  Leaf, Drumstick, Egg, Plus, Edit, Trash2, Search, FolderPlus,
  Loader, ToggleLeft, ToggleRight, CheckSquare, Square, Percent,
  ArrowUpRight, ArrowDownRight, Tag, Camera, Sparkles, AlertTriangle,
  ChevronDown, ChevronUp, X,
} from 'lucide-react';
import { useState, useMemo } from 'react';
import AIMenuSyncModal from '../components/Menu/AIMenuSyncModal';

// Coerce any legacy/variant value (e.g. 'non-veg', 'Non Veg') to the canonical
// enum the backend expects: 'veg' | 'non_veg' | 'egg'. Lets old onboarding data
// display correctly and self-heal on the next save.
const normalizeFoodType = (v) => {
  const s = String(v || '').toLowerCase().replace(/[\s-]+/g, '_');
  if (s === 'egg') return 'egg';
  if (s === 'non_veg' || s === 'nonveg' || s === 'non_vegetarian') return 'non_veg';
  return 'veg';
};

// Schedule times are stored as DateTime @db.Time and come back as ISO strings
// (e.g. "1970-01-01T08:00:00.000Z"). An <input type="time"> only accepts "HH:MM",
// so normalize on load or existing slots render blank when editing. Extract the
// HH:MM substring (not new Date()) to avoid timezone shifting the value.
const toHHMM = (t) => {
  if (!t) return '';
  const m = String(t).match(/T(\d{2}:\d{2})/) || String(t).match(/^(\d{2}:\d{2})/);
  return m ? m[1] : '';
};

const FOOD_ICONS = { veg: Leaf, non_veg: Drumstick, egg: Egg };
const FOOD_COLORS = { veg: 'text-green-500', non_veg: 'text-red-500', egg: 'text-yellow-500' };
const BORDER_COLORS = { veg: 'border-l-green-500', non_veg: 'border-l-red-500', egg: 'border-l-yellow-500' };
const SQUARE_ICONS = {
  veg: <div className="w-3 h-3 border border-green-500 flex items-center justify-center p-[1px]"><div className="w-full h-full bg-green-500 rounded-full"></div></div>,
  non_veg: <div className="w-3 h-3 border border-red-500 flex items-center justify-center p-[1px]"><div className="w-full h-full bg-red-500 rounded-full"></div></div>,
  egg: <div className="w-3 h-3 border border-yellow-500 flex items-center justify-center p-[1px]"><div className="w-full h-full bg-yellow-500 rounded-full"></div></div>
};

const EMPTY_ITEM_BASE = {
  name: '', short_code: '', description: '', base_price: '', category_id: '',
  food_type: 'veg', kitchen_station: 'KITCHEN',
  is_available: true, image_url: '',
  tags: [], allergen_info: '',
  // Pricing UX: 'single' = one price (optional label); 'multiple' = named variants.
  price_mode: 'single', single_price: '', single_name: '',
  variants: [], addons: [], menu_schedules: []
};

// The form collects ABSOLUTE prices, but the schema stores base_price + per-variant
// price_addition (a delta). These two helpers map between them so the backend, POS and
// pricing engine keep working unchanged (unit = base_price + price_addition).
//   single   -> base_price = price; optional single named variant (delta 0)
//   multiple -> base_price = first variant's price; each variant stores price - base
const buildPricing = (form) => {
  if (form.price_mode === 'multiple') {
    const rows = (form.variants || []).filter(v => String(v.price ?? '') !== '' || (v.name || '').trim() !== '');
    const base = Number(rows[0]?.price) || 0;
    return {
      base_price: base,
      variants: rows.map((v, i) => ({
        name: (v.name || '').trim() || `Option ${i + 1}`,
        price_addition: (Number(v.price) || 0) - base,
        is_default: i === 0,
      })),
    };
  }
  const price = Number(form.single_price) || 0;
  const name = (form.single_name || '').trim();
  return {
    base_price: price,
    variants: name ? [{ name, price_addition: 0, is_default: true }] : [],
  };
};

const toFormPricing = (item) => {
  const vars = (Array.isArray(item.variants) ? item.variants : []).filter(v => !v.is_deleted);
  const abs = (v) => String(Number(item.base_price || 0) + Number(v.price_addition || 0));
  if (vars.length >= 2) {
    return { price_mode: 'multiple', single_price: '', single_name: '',
      variants: vars.map(v => ({ name: v.name || '', price: abs(v) })) };
  }
  if (vars.length === 1) {
    return { price_mode: 'single', single_price: abs(vars[0]), single_name: vars[0].name || '', variants: [] };
  }
  return { price_mode: 'single',
    single_price: (item.base_price === '' || item.base_price == null) ? '' : String(item.base_price),
    single_name: '', variants: [] };
};

// The menu-items query cache may be a bare array OR an object shaped
// `{ items: [...] }` (see useMenuItems). These helpers read/write the list while
// preserving whichever shape is currently cached so optimistic updates don't
// silently change the container type the page reads from.
const readItemList = (cache) =>
  Array.isArray(cache) ? cache : Array.isArray(cache?.items) ? cache.items : [];
const writeItemList = (cache, list) => {
  if (Array.isArray(cache)) return list;
  if (cache && typeof cache === 'object') return { ...cache, items: list };
  return list; // undefined/unknown → bare array (matches the page's read fallback)
};

export default function MenuPage() {
  const { user } = useSelector((s) => s.auth);
  const outletId = user?.outlet_id;
  const userRegion = useRegion();
  const isAU = userRegion === 'AU';
  const { symbol, format } = useCurrency();
  const EMPTY_ITEM = { ...EMPTY_ITEM_BASE, gst_rate: isAU ? 10 : 5 };
  const queryClient = useQueryClient();
  
  // Filters
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [vegFilter, setVegFilter] = useState('');
  const [gstFilter, setGstFilter] = useState('');
  const [sortBy, setSortBy] = useState('name'); // name, price_asc, price_desc
  
  // Selection
  const [selectedItems, setSelectedItems] = useState(new Set());
  const [selectionMode, setSelectionMode] = useState(false);
  const [viewMode, setViewMode] = useState('items'); 

  // Modal states
  const [isAddCatOpen, setIsAddCatOpen] = useState(false);
  const [isItemModalOpen, setIsItemModalOpen] = useState(false);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  const [isBulkOpen, setIsBulkOpen] = useState(false);
  const [isAISyncOpen, setIsAISyncOpen] = useState(false);
  const [selectedItem, setSelectedItem] = useState(null);

  const [catForm, setCatForm] = useState({ name: '', description: '', display_order: 1, station: 'KITCHEN' });
  const [catDeleteTarget, setCatDeleteTarget] = useState(null);
  const canManageCats = user?.role === 'owner' || user?.role === 'manager';
  const [itemForm, setItemForm] = useState({ ...EMPTY_ITEM });
  const [bulkForm, setBulkForm] = useState({ type: 'percentage', value: 0 });

  // Data queries
  const { data: categories } = useQuery({
    queryKey: ['menuCategories', outletId],
    queryFn: () => api.get(`/menu/categories?outlet_id=${outletId}`).then(r => Array.isArray(r.data) ? r.data : (r.data?.categories || [])),
    enabled: !!outletId,
  });

  // Shared menu-items fetch. Keeps the 'menuItemsAll' key + default (0) staleTime
  // so the existing invalidateQueries({ queryKey: ['menuItemsAll'] }) calls in
  // this page and AIMenuSyncModal continue to refetch exactly as before.
  const { data: menuData, isLoading: itemsLoading } = useMenuItems(outletId, {
    queryKey: qk.menuItemsAll(outletId),
    staleTime: 0,
  });

  const { data: addonGroups } = useQuery({
    queryKey: ['addonGroups', outletId],
    queryFn: () => api.get(`/menu/addon-groups?outlet_id=${outletId}`).then(r => Array.isArray(r.data) ? r.data : (r.data?.groups || [])),
    enabled: !!outletId,
  });

  // Addon panel local state
  const [showNewGroupForm, setShowNewGroupForm] = useState(false);
  const [newGroupForm, setNewGroupForm] = useState({ name: '', is_required: false, max_selection: 5 });
  const [expandedAddonGroups, setExpandedAddonGroups] = useState(new Set());
  const [newAddonInput, setNewAddonInput] = useState({ groupId: null, name: '', price: '' });

  // Mutations
  const resetCatForm = () => setCatForm({ name: '', description: '', display_order: 1, station: 'KITCHEN' });

  // Query keys the two useQuery calls above already use — reused verbatim for
  // optimistic setQueryData / invalidateQueries so writes appear INSTANTLY.
  const catsKey = ['menuCategories', outletId];
  const itemsKey = qk.menuItemsAll(outletId); // ['menuItemsAll', outletId]

  const addCatMutation = useMutation({
    mutationFn: (d) => offlineWrite({ method: 'POST', url: '/menu/categories', body: d, apiCall: () => api.post('/menu/categories', d) }),
    onMutate: async (d) => {
      await queryClient.cancelQueries({ queryKey: catsKey });
      const previous = queryClient.getQueryData(catsKey);
      const tempId = 'offline-' + crypto.randomUUID();
      queryClient.setQueryData(catsKey, (old) => [...(Array.isArray(old) ? old : []), { id: tempId, ...d }]);
      return { previous };
    },
    onSuccess: () => {
      toast.success('Category created!');
      setIsAddCatOpen(false);
      resetCatForm();
    },
    onError: (e, _v, ctx) => {
      if (ctx?.previous !== undefined) queryClient.setQueryData(catsKey, ctx.previous);
      toast.error(e.message || 'Failed to create category');
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: catsKey }),
  });

  const updateCatMutation = useMutation({
    mutationFn: ({ id, ...d }) => offlineWrite({ method: 'PATCH', url: `/menu/categories/${id}`, body: d, apiCall: () => api.patch(`/menu/categories/${id}`, d) }),
    onMutate: async ({ id, ...d }) => {
      await queryClient.cancelQueries({ queryKey: catsKey });
      const previous = queryClient.getQueryData(catsKey);
      queryClient.setQueryData(catsKey, (old) => Array.isArray(old) ? old.map((c) => c.id === id ? { ...c, ...d } : c) : old);
      return { previous };
    },
    onSuccess: () => {
      toast.success('Category updated');
      setIsAddCatOpen(false);
      resetCatForm();
    },
    onError: (e, _v, ctx) => {
      if (ctx?.previous !== undefined) queryClient.setQueryData(catsKey, ctx.previous);
      toast.error(e.message || 'Failed to update category');
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: catsKey }),
  });

  const deleteCatMutation = useMutation({
    mutationFn: (id) => offlineWrite({ method: 'DELETE', url: `/menu/categories/${id}`, body: {}, apiCall: () => api.delete(`/menu/categories/${id}`) }),
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: catsKey });
      const previous = queryClient.getQueryData(catsKey);
      queryClient.setQueryData(catsKey, (old) => Array.isArray(old) ? old.filter((c) => c.id !== id) : old);
      return { previous };
    },
    onSuccess: (_r, id) => {
      toast.success('Category deleted');
      if (categoryFilter === id) setCategoryFilter('');
      setCatDeleteTarget(null);
    },
    // Backend blocks deleting a non-empty category — rollback + surface message.
    onError: (e, _v, ctx) => {
      if (ctx?.previous !== undefined) queryClient.setQueryData(catsKey, ctx.previous);
      toast.error(e.message || 'Failed to delete category');
      setCatDeleteTarget(null);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: catsKey }),
  });

  const saveItemMutation = useMutation({
    mutationFn: (d) => offlineWrite({
      method: d.id ? 'PATCH' : 'POST',
      url: d.id ? `/menu/items/${d.id}` : '/menu/items',
      body: d,
      apiCall: () => d.id ? api.patch(`/menu/items/${d.id}`, d) : api.post('/menu/items', d),
    }),
    onMutate: async (d) => {
      await queryClient.cancelQueries({ queryKey: itemsKey });
      const previous = queryClient.getQueryData(itemsKey);
      queryClient.setQueryData(itemsKey, (old) => {
        const list = readItemList(old);
        if (d.id) return writeItemList(old, list.map((i) => i.id === d.id ? { ...i, ...d } : i));
        // New item: attach the category object so the card's `item.category?.name` renders.
        const cat = (categories || []).find((c) => String(c.id) === String(d.category_id));
        const optimistic = { ...d, id: 'offline-' + crypto.randomUUID(), category: cat ? { id: cat.id, name: cat.name } : undefined };
        return writeItemList(old, [optimistic, ...list]);
      });
      return { previous };
    },
    onSuccess: () => {
      toast.success(`Menu item ${itemForm.id ? 'updated' : 'added'}!`);
      setIsItemModalOpen(false);
    },
    onError: (e, _v, ctx) => {
      if (ctx?.previous !== undefined) queryClient.setQueryData(itemsKey, ctx.previous);
      toast.error(e.message || 'Failed to save item');
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: itemsKey }),
  });

  const deleteItemMutation = useMutation({
    mutationFn: (id) => offlineWrite({ method: 'DELETE', url: `/menu/items/${id}`, body: {}, apiCall: () => api.delete(`/menu/items/${id}`) }),
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: itemsKey });
      const previous = queryClient.getQueryData(itemsKey);
      queryClient.setQueryData(itemsKey, (old) => writeItemList(old, readItemList(old).filter((i) => i.id !== id)));
      return { previous };
    },
    onSuccess: () => {
      toast.success('Item deleted!');
      setIsDeleteOpen(false);
    },
    onError: (e, _v, ctx) => {
      if (ctx?.previous !== undefined) queryClient.setQueryData(itemsKey, ctx.previous);
      toast.error(e.message || 'Failed to delete item');
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: itemsKey }),
  });

  const createGroupMutation = useMutation({
    mutationFn: (d) => api.post('/menu/addon-groups', d).then(r => r.data),
    onSuccess: () => {
      toast.success('Addon group created!');
      setShowNewGroupForm(false);
      setNewGroupForm({ name: '', is_required: false, max_selection: 5 });
    },
    onError: (e) => toast.error(e.response?.data?.message || e.message || 'Failed to create group'),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['addonGroups', outletId] }),
  });

  const toggleStatusMutation = useMutation({
    mutationFn: (item) => offlineWrite({ method: 'PATCH', url: `/menu/items/${item.id}`, body: { is_available: !item.is_available }, apiCall: () => api.patch(`/menu/items/${item.id}`, { is_available: !item.is_available }) }),
    onMutate: async (item) => {
      await queryClient.cancelQueries({ queryKey: itemsKey });
      const previous = queryClient.getQueryData(itemsKey);
      queryClient.setQueryData(itemsKey, (old) => writeItemList(old, readItemList(old).map((i) => i.id === item.id ? { ...i, is_available: !item.is_available } : i)));
      return { previous };
    },
    onError: (e, _v, ctx) => {
      if (ctx?.previous !== undefined) queryClient.setQueryData(itemsKey, ctx.previous);
      toast.error(e.message);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: itemsKey }),
  });

  const bulkUpdateMutation = useMutation({
    mutationFn: async () => {
      // Compute each new price client-side (2dp, never rounded to whole units) and
      // send the backend's transactional bulk-price-update contract:
      //   { outlet_id, items: [{ item_id, new_price }] }
      const items = Array.from(selectedItems)
        .map((id) => {
          const item = dbItems.find((i) => i.id === id);
          if (!item) return null;
          const newPrice = bulkForm.type === 'percentage'
            ? Number(item.base_price) * (1 + Number(bulkForm.value) / 100)
            : Number(item.base_price) + Number(bulkForm.value);
          return { item_id: id, new_price: Number(Math.max(0, newPrice).toFixed(2)) };
        })
        .filter(Boolean);
      await api.post(`/menu/items/bulk-price-update`, { outlet_id: outletId, items });
    },
    onSuccess: () => {
      toast.success('Bulk price updated successfully!');
      queryClient.invalidateQueries({ queryKey: ['menuItemsAll'] });
      setSelectedItems(new Set());
      setSelectionMode(false);
      setIsBulkOpen(false);
    },
    onError: (e) => toast.error(e.message || 'Bulk update failed')
  });

  const bulkAvailabilityMutation = useMutation({
    mutationFn: (isAvailable) => api.post('/menu/items/bulk-availability', {
      outlet_id: outletId,
      items: Array.from(selectedItems).map((id) => ({ item_id: id, is_available: isAvailable })),
    }),
    onSuccess: (_res, isAvailable) => {
      toast.success(isAvailable ? 'Selected items marked available' : 'Selected items marked unavailable (86)');
      queryClient.invalidateQueries({ queryKey: ['menuItemsAll'] });
      setSelectedItems(new Set());
      setSelectionMode(false);
    },
    onError: (e) => toast.error(e.message || 'Bulk availability update failed'),
  });

  // Photo Upload — compress to base64 data URL so it persists in DB
  const [imageUploading, setImageUploading] = useState(false);
  const compressImage = (file, maxW = 480, maxH = 480, quality = 0.75) =>
    new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = (ev) => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement('canvas');
          let w = img.width, h = img.height;
          if (w > maxW || h > maxH) {
            const ratio = Math.min(maxW / w, maxH / h);
            w = Math.round(w * ratio);
            h = Math.round(h * ratio);
          }
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', quality));
        };
        img.src = ev.target.result;
      };
      reader.readAsDataURL(file);
    });

  const handleImageUpload = async (e) => {
     const file = e.target.files[0];
     if(!file) return;

     setImageUploading(true);
     try {
        // Compress and convert to base64 data URL (stored directly in DB)
        const dataUrl = await compressImage(file);
        setItemForm(prev => ({ ...prev, image_url: dataUrl }));
        toast.success('Photo added!');

        // Also try server upload for a proper URL (optional, best-effort)
        const formData = new FormData();
        formData.append('image', file);
        try {
           const { data } = await api.post('/menu/upload-image', formData, {
              headers: { 'Content-Type': 'multipart/form-data' }
           });
           const serverUrl = data?.url || data?.data?.url;
           if (serverUrl) {
              // Verify the server URL actually loads before using it
              const testImg = new Image();
              testImg.onload = () => setItemForm(prev => ({ ...prev, image_url: serverUrl }));
              testImg.onerror = () => {}; // keep data URL
              testImg.src = serverUrl;
           }
        } catch { /* server upload failed — data URL is already set, no problem */ }
     } catch(err) {
        toast.error('Photo processing failed');
     } finally {
        setImageUploading(false);
     }
  };

  const dbItems = menuData?.items || menuData || [];
  
  // Filtering & Sorting
  const filteredItems = useMemo(() => {
    let filtered = dbItems;
    if (search) {
      const q = search.toLowerCase();
      filtered = filtered.filter(i => i.name.toLowerCase().includes(q) || i.short_code?.toLowerCase().includes(q));
    }
    if (categoryFilter) filtered = filtered.filter(i => String(i.category_id) === String(categoryFilter));
    if (vegFilter) {
      if (isAU) {
        filtered = filtered.filter(i => Array.isArray(i.tags) && i.tags.includes(vegFilter));
      } else {
        filtered = filtered.filter(i => i.food_type === vegFilter);
      }
    }
    if (gstFilter) filtered = filtered.filter(i => String(i.gst_rate) === gstFilter);
    
    filtered.sort((a,b) => {
       if (sortBy === 'name') return a.name.localeCompare(b.name);
       if (sortBy === 'price_asc') return Number(a.base_price) - Number(b.base_price);
       if (sortBy === 'price_desc') return Number(b.base_price) - Number(a.base_price);
       return 0;
    });

    return filtered;
  }, [dbItems, search, categoryFilter, vegFilter, gstFilter, sortBy]);

  const stats = useMemo(() => ({
     total: dbItems.length,
     active: dbItems.filter(i=>i.is_available).length,
     inactive: dbItems.filter(i=>!i.is_available).length,
     veg: dbItems.filter(i=>i.food_type==='veg').length,
     nonVeg: dbItems.filter(i=>i.food_type==='non_veg').length,
     tagged: dbItems.filter(i=>Array.isArray(i.tags) && i.tags.length > 0).length,
  }), [dbItems]);

  const toggleSelection = (id) => {
    const next = new Set(selectedItems);
    if(next.has(id)) next.delete(id); else next.add(id);
    setSelectedItems(next);
  };
  const toggleSelectAll = () => {
    if(selectedItems.size === filteredItems.length) setSelectedItems(new Set());
    else setSelectedItems(new Set(filteredItems.map(i=>i.id)));
  };

  const openEdit = (item) => {
    setItemForm({
      id: item.id, name: item.name || '', short_code: item.short_code || '', description: item.description || '',
      category_id: item.category_id || '',
      ...toFormPricing(item),
      food_type: normalizeFoodType(item.food_type), kitchen_station: item.kitchen_station || 'KITCHEN',
      gst_rate: item.gst_rate ?? (isAU ? 10 : 5), is_available: item.is_available ?? true,
      image_url: item.image_url || '',
      tags: Array.isArray(item.tags) ? item.tags : [],
      allergen_info: item.allergen_info || '',
      addons: item.addons || [],
      menu_schedules: Array.isArray(item.menu_schedules)
        ? item.menu_schedules.map(s => ({
            day_of_week: s.day_of_week ?? 1,
            start_time: toHHMM(s.start_time),
            end_time: toHHMM(s.end_time),
          }))
        : []
    });
    setIsItemModalOpen(true);
  };

  return (
    <div className="flex flex-col gap-4 animate-fade-in relative h-[calc(100vh-6rem)]">
      
      {/* Top Stats & Actions Bar */}
      <div className="bg-surface-900 border border-surface-800 rounded-2xl p-4 flex items-center justify-between shadow-sm">
         <div className="flex gap-6">
            <div>
               <p className="text-[10px] text-surface-500 uppercase font-bold tracking-widest">Total Items</p>
               <p className="text-2xl font-black text-white">{stats.total}</p>
            </div>
            <div className="border-l border-surface-800 pl-6">
               <p className="text-[10px] text-surface-500 uppercase font-bold tracking-widest">Active Status</p>
               <p className="text-lg font-bold"><span className="text-success-400">{stats.active}</span> <span className="text-surface-600">|</span> <span className="text-surface-400">{stats.inactive} Off</span></p>
            </div>
            <div className="border-l border-surface-800 pl-6">
               <p className="text-[10px] text-surface-500 uppercase font-bold tracking-widest">{isAU ? 'Dietary Tags' : 'Dietary Type'}</p>
               {isAU ? (
                 <p className="text-lg font-bold"><span className="text-teal-400">{stats.tagged} Tagged</span> <span className="text-surface-600">|</span> <span className="text-surface-400">{stats.total - stats.tagged} Untagged</span></p>
               ) : (
                 <p className="text-lg font-bold"><span className="text-green-500">{stats.veg} Veg</span> <span className="text-surface-600">|</span> <span className="text-red-500">{stats.nonVeg} NonVeg</span></p>
               )}
            </div>
         </div>
         <div className="flex gap-2">
            <button onClick={() => setSelectionMode(!selectionMode)} className={`btn-surface text-sm ${selectionMode ? 'bg-brand-500/20 text-brand-400 border-brand-500/30' : ''}`}>
               {selectionMode ? 'Cancel Selection' : 'Bulk Edit'}
            </button>
            {selectionMode && selectedItems.size > 0 && (
               <>
               <button onClick={() => setIsBulkOpen(true)} className="btn-primary flex items-center gap-2">
                 <Percent className="w-4 h-4"/> Update Prices ({selectedItems.size})
               </button>
               <button onClick={() => bulkAvailabilityMutation.mutate(true)} disabled={bulkAvailabilityMutation.isPending} className="btn-secondary flex items-center gap-2 disabled:opacity-50">
                 Mark Available
               </button>
               <button onClick={() => bulkAvailabilityMutation.mutate(false)} disabled={bulkAvailabilityMutation.isPending} className="btn-secondary flex items-center gap-2 disabled:opacity-50">
                 Mark 86
               </button>
               </>
            )}
            <button data-tour="menu.aiscan" onClick={() => setIsAISyncOpen(true)} className="btn-secondary flex items-center gap-2">
               <Sparkles className="w-4 h-4" /> AI Sync
            </button>
            <button data-tour="menu.add" onClick={() => { setItemForm({...EMPTY_ITEM}); setIsItemModalOpen(true); }} className="btn-primary shadow-lg shadow-brand-500/20">
              <Plus className="w-4 h-4 mr-1"/> Add Item
            </button>
         </div>
      </div>

      <div className="flex gap-4 flex-1 min-h-0">
         {/* Left Sidebar: Categories */}
         <div className="w-64 bg-surface-900 border border-surface-800 rounded-2xl p-4 flex flex-col min-h-0">
            <div className="flex items-center justify-between mb-4">
              <h2 className="font-bold text-white uppercase text-sm tracking-wider">Categories</h2>
              <button onClick={() => setIsAddCatOpen(true)} className="text-brand-400 hover:text-brand-300 bg-brand-500/10 p-1.5 rounded-lg"><Plus className="w-4 h-4"/></button>
            </div>
            <div className="flex-1 overflow-y-auto space-y-1">
                <button onClick={() => { setCategoryFilter(''); setViewMode('items'); }} className={`w-full text-left px-3 py-2.5 rounded-xl font-medium flex items-center justify-between transition-colors ${!categoryFilter && viewMode === 'items' ? 'tab-btn-active' : 'text-surface-300 hover:bg-surface-800'}`}>
                  <span>All Items</span>
                  <span className={`text-xs px-2 py-0.5 rounded-full ${!categoryFilter && viewMode === 'items' ? 'bg-white/20' : 'bg-surface-800'}`}>{stats.total}</span>
                </button>
                <div className="h-4 border-b border-surface-800 mb-2"></div>
                {(categories || []).map(cat => {
                  const count = dbItems.filter(i => i.category_id === cat.id).length;
                  return (
                    <div key={cat.id} className={`group w-full px-3 py-2.5 rounded-xl font-medium flex items-center justify-between transition-colors ${categoryFilter === cat.id ? 'tab-btn-active' : 'text-surface-300 hover:bg-surface-800'}`}>
                      <button onClick={() => setCategoryFilter(cat.id)} className="flex-1 min-w-0 text-left">
                        <span className="truncate block pr-2">{cat.name}</span>
                      </button>
                      <div className="flex items-center gap-1 shrink-0">
                        {canManageCats && (
                          <>
                            <button
                              onClick={(e) => { e.stopPropagation(); setCatForm({ id: cat.id, name: cat.name, description: cat.description || '', display_order: cat.display_order || 1, station: cat.station || 'KITCHEN' }); setIsAddCatOpen(true); }}
                              title="Rename category"
                              className="opacity-0 group-hover:opacity-100 p-1 rounded-md hover:bg-surface-700 text-surface-300 transition-opacity">
                              <Edit className="w-3.5 h-3.5" />
                            </button>
                            <button
                              onClick={(e) => { e.stopPropagation(); setCatDeleteTarget(cat); }}
                              title="Delete category"
                              className="opacity-0 group-hover:opacity-100 p-1 rounded-md hover:bg-red-500/20 text-red-400 transition-opacity">
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </>
                        )}
                        <span className={`text-xs px-2 py-0.5 rounded-full ${categoryFilter === cat.id ? 'bg-white/20' : 'bg-surface-800'}`}>{count}</span>
                      </div>
                    </div>
                  );
               })}
            </div>
         </div>

         {/* Right Main Area */}
         <div className="flex-1 flex flex-col min-w-0 bg-surface-900 border border-surface-800 rounded-2xl p-4">
            
            {/* Search & Filters */}
            <div className="flex gap-3 mb-4">
               <div className="relative flex-1">
                 <Search className="w-4 h-4 absolute left-3 top-3 text-surface-500" />
                 <input className="input w-full pl-9 bg-surface-950 border-surface-700" placeholder="Search item name or short code..." value={search} onChange={e=>setSearch(e.target.value)} />
               </div>
               {isAU ? (
                 <select className="input w-40 bg-surface-950 border-surface-700 text-sm" value={vegFilter} onChange={e=>setVegFilter(e.target.value)}>
                   <option value="">Tags: All</option>
                   {AU_DIETARY_TAGS.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                 </select>
               ) : (
                 <select className="input w-36 bg-surface-950 border-surface-700 text-sm" value={vegFilter} onChange={e=>setVegFilter(e.target.value)}>
                   <option value="">Diet: All</option>
                   <option value="veg">Vegetarian</option>
                   <option value="non_veg">Non-Veg</option>
                   <option value="egg">Contains Egg</option>
                 </select>
               )}
               <select className="input w-32 bg-surface-950 border-surface-700 text-sm" value={gstFilter} onChange={e=>setGstFilter(e.target.value)}>
                 <option value="">{isAU ? 'GST: All' : 'GST: All'}</option>
                 {isAU ? (
                   <>
                     <option value="10">GST: 10%</option>
                     <option value="0">GST-Free</option>
                   </>
                 ) : (
                   <>
                     <option value="5">GST: 5%</option>
                     <option value="12">GST: 12%</option>
                     <option value="18">GST: 18%</option>
                     <option value="0">Exempt</option>
                   </>
                 )}
               </select>
               <select className="input w-40 bg-surface-950 border-surface-700 text-sm" value={sortBy} onChange={e=>setSortBy(e.target.value)}>
                 <option value="name">Sort: A-Z</option>
                 <option value="price_asc">Price: Low to High</option>
                 <option value="price_desc">Price: High to Low</option>
               </select>
            </div>

            {selectionMode && (
               <div className="bg-brand-500/10 border border-brand-500/20 p-2 rounded-xl mb-4 flex items-center justify-between text-sm">
                  <div className="flex items-center gap-3 ml-2">
                     <button onClick={toggleSelectAll} className="flex items-center gap-2 text-brand-400 font-bold">
                        {selectedItems.size === filteredItems.length && filteredItems.length > 0 ? <CheckSquare className="w-4 h-4"/> : <Square className="w-4 h-4"/>} Select All
                     </button>
                     <span className="text-brand-200">| {selectedItems.size} items selected</span>
                  </div>
               </div>
            )}

            {/* Item Grid */}
            <div className="flex-1 overflow-y-auto px-1 pb-4">
              {viewMode === 'items' ? (
                <div className="grid grid-cols-1 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                  {itemsLoading ? [...Array(8)].map((_, i) => <div key={i} className="h-32 bg-surface-800 rounded-2xl animate-pulse"/>)
                  : filteredItems.map(item => (
                    <div key={item.id} className={`group bg-surface-800/40 border border-surface-700 rounded-2xl overflow-hidden shadow-sm hover:shadow-md transition-all relative ${selectionMode && selectedItems.has(item.id) ? 'ring-2 ring-brand-500 bg-brand-500/5' : ''}`}>
                       
                       {selectionMode && (
                          <button onClick={(e) => { e.stopPropagation(); toggleSelection(item.id); }} className="absolute top-2 right-2 z-20 text-brand-400 drop-shadow-md">
                             {selectedItems.has(item.id) ? <CheckSquare className="w-5 h-5 fill-surface-900"/> : <Square className="w-5 h-5 fill-surface-900 border-surface-300 text-surface-400"/>}
                          </button>
                       )}
                       
                       {/* Image */}
                       <div className="h-36 bg-surface-950 flex items-center justify-center relative overflow-hidden">
                          {item.image_url ? (
                             <img src={item.image_url} alt={item.name} className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105" onError={e => { e.target.onerror = null; e.target.style.display = 'none'; }} />
                          ) : (
                             <div className="flex flex-col items-center gap-1">
                                <Camera className="w-8 h-8 text-surface-700/40" />
                                <span className="text-[9px] text-surface-700/40 font-medium">No photo</span>
                             </div>
                          )}
                          <div className={`absolute left-0 top-0 bottom-0 w-1 ${BORDER_COLORS[item.food_type] || 'bg-surface-600'}`}></div>
                       </div>
                       
                       <div className="p-3 relative">
                          <div className="flex justify-between items-start mb-1">
                             <div className="flex items-center gap-1.5 flex-wrap">
                                {isAU ? (
                                  Array.isArray(item.tags) && item.tags.length > 0 ? (
                                    item.tags.slice(0, 3).map(tv => {
                                      const t = AU_TAG_MAP[tv];
                                      return t ? (
                                        <span key={tv} className={`text-[8px] font-black uppercase px-1.5 py-0.5 rounded ${t.bg} ${t.text} border ${t.border}`}>{t.abbr}</span>
                                      ) : null;
                                    })
                                  ) : (
                                    <span className="text-[8px] font-bold uppercase px-1.5 py-0.5 rounded bg-surface-800 text-surface-500 border border-surface-700">No Tags</span>
                                  )
                                ) : (
                                  <>
                                    {SQUARE_ICONS[item.food_type]}
                                    <span className="text-[9px] font-bold uppercase tracking-wider text-surface-400 px-1 bg-surface-900 rounded">{item.category?.name || 'Uncategorized'}</span>
                                  </>
                                )}
                             </div>
                             <button onClick={(e) => { e.stopPropagation(); toggleStatusMutation.mutate(item); }} title="Toggle Availability" className="z-10">
                                {item.is_available ? <ToggleRight className="w-6 h-6 text-success-500 text-shadow-sm hover:scale-110 transition-transform" /> : <ToggleLeft className="w-6 h-6 text-surface-500 hover:scale-110 transition-transform" />}
                             </button>
                          </div>
                          
                          <p className="font-bold text-white text-base leading-tight mb-0.5 pr-2 truncate">{item.name}</p>
                          <div className="flex items-end justify-between mt-2">
                             {item.variants?.length >= 2 ? (() => {
                               const prices = item.variants.map(v => Number(item.base_price) + Number(v.price_addition || 0));
                               const lo = Math.min(...prices), hi = Math.max(...prices);
                               return <p className="text-sm font-black text-brand-400">{lo === hi ? format(lo) : `${format(lo)} – ${format(hi)}`}</p>;
                             })() : (
                               <p className="text-lg font-black text-brand-400">{format(item.base_price)}</p>
                             )}
                             {item.short_code && <span className="font-mono text-xs text-surface-500 font-bold bg-surface-900 px-1.5 py-0.5 rounded border border-surface-700">{item.short_code}</span>}
                          </div>
                       </div>
                       
                       {/* Hover Actions Bar */}
                       <div className="absolute left-0 right-0 bottom-0 -mb-10 group-hover:mb-0 bg-surface-900/95 backdrop-blur border-t border-surface-700 flex transition-all duration-200 opacity-0 group-hover:opacity-100 p-1 z-10 gap-1 rounded-b-2xl">
                          <button disabled={selectionMode} onClick={() => openEdit(item)} className="flex-1 flex items-center justify-center gap-1 py-1.5 hover:bg-surface-800 rounded-lg text-xs font-semibold text-surface-300"><Edit className="w-3.5 h-3.5"/> Edit</button>
                          <button disabled={selectionMode} onClick={() => {setSelectedItem(item); setIsDeleteOpen(true)}} className="flex-1 flex items-center justify-center gap-1 py-1.5 hover:bg-red-500/20 rounded-lg text-xs font-semibold text-red-400"><Trash2 className="w-3.5 h-3.5"/> Trash</button>
                       </div>
                    </div>
                  ))}
                </div>
              ) : null}

              {viewMode === 'items' && filteredItems.length === 0 && !itemsLoading && (
                 <div className="py-20 text-center">
                    <Tag className="w-16 h-16 mx-auto mb-4 text-surface-700 opacity-30" />
                    <h3 className="text-xl font-bold text-surface-400">No items found</h3>
                    <p className="text-surface-500 mt-2">Try adjusting your search criteria or add a new item.</p>
                 </div>
              )}
            </div>
         </div>
      </div>

      {/* ADD/EDIT ITEM MODAL */}
      <Modal isOpen={isItemModalOpen} onClose={() => setIsItemModalOpen(false)} title={itemForm.id ? "Edit Menu Item" : "Add New Menu Item"} size="xl">
         <form onSubmit={(e) => {
            e.preventDefault();
            const pricing = buildPricing(itemForm);
            if (itemForm.price_mode === 'multiple' && pricing.variants.length === 0) { toast.error('Add at least one variant with a price'); return; }
            if (!(pricing.base_price > 0)) { toast.error('Enter a price greater than 0'); return; }
            saveItemMutation.mutate({ ...itemForm, outlet_id: outletId, ...pricing, menu_schedules: (itemForm.menu_schedules || []).filter(s => s.start_time && s.end_time) });
         }} className="mt-4">
            <div className="grid grid-cols-3 gap-6">
               {/* Left Col - Basics */}
               <div className="col-span-2 space-y-4">
                  <div className="grid grid-cols-3 gap-4">
                     <div className="col-span-2">
                        <label className="block text-xs font-bold uppercase tracking-wider text-surface-400 mb-1">Item Name *</label>
                        <input required type="text" className="input w-full font-semibold" value={itemForm.name} onChange={e=>setItemForm({...itemForm, name: e.target.value})} />
                     </div>
                     <div>
                        <label className="block text-xs font-bold uppercase tracking-wider text-surface-400 mb-1">Short Code</label>
                        <input type="text" className="input w-full font-mono uppercase" placeholder="e.g. PT" maxLength={5} value={itemForm.short_code} onChange={e=>setItemForm({...itemForm, short_code: e.target.value})} />
                     </div>
                  </div>
                  <div>
                     <label className="block text-xs font-bold uppercase tracking-wider text-surface-400 mb-1">Description</label>
                     <textarea className="input w-full h-20 resize-none" value={itemForm.description} onChange={e=>setItemForm({...itemForm, description: e.target.value})} />
                  </div>
                  <div className="grid grid-cols-2 gap-4">
                     <div>
                        <label className="block text-xs font-bold uppercase tracking-wider text-surface-400 mb-1">Category *</label>
                        <select required className="input w-full" value={itemForm.category_id} onChange={e => {
                              const cat = (categories||[]).find(c => c.id === e.target.value);
                              setItemForm({ ...itemForm, category_id: e.target.value, kitchen_station: itemForm.kitchen_station !== 'KITCHEN' ? itemForm.kitchen_station : (cat?.station || 'KITCHEN') });
                           }}>
                           <option value="" disabled>Select...</option>
                           {(categories||[]).map(c=><option key={c.id} value={c.id}>{c.name}</option>)}
                        </select>
                     </div>
                     {isAU ? (
                       <div className="col-span-2">
                         <label className="block text-xs font-bold uppercase tracking-wider text-surface-400 mb-2">Dietary & Allergen Tags</label>
                         <DietaryTagPicker
                           region="AU"
                           outletId={outletId}
                           selectedTags={itemForm.tags || []}
                           onChange={(newTags) => setItemForm({ ...itemForm, tags: newTags })}
                         />
                         <div className="mt-3">
                           <label className="block text-xs font-bold uppercase tracking-wider text-surface-400 mb-1">Allergen Notes (optional)</label>
                           <textarea className="input w-full h-16 resize-none text-sm" placeholder="e.g. May contain traces of sesame..." value={itemForm.allergen_info || ''} onChange={e => setItemForm({...itemForm, allergen_info: e.target.value})} />
                         </div>
                       </div>
                     ) : (
                       <div className="col-span-2 space-y-3">
                         <div>
                           <label className="block text-xs font-bold uppercase tracking-wider text-surface-400 mb-1">Dietary Type *</label>
                           <select className="input w-full" value={itemForm.food_type} onChange={e=>setItemForm({...itemForm, food_type: e.target.value})}>
                             <option value="veg">Vegetarian</option>
                             <option value="non_veg">Non-Vegetarian</option>
                             <option value="egg">Contains Egg</option>
                           </select>
                         </div>
                         <div>
                           <label className="block text-xs font-bold uppercase tracking-wider text-surface-400 mb-2">Additional Tags &amp; Allergens</label>
                           <DietaryTagPicker
                             region="IN"
                             outletId={outletId}
                             selectedTags={itemForm.tags || []}
                             onChange={(newTags) => setItemForm({ ...itemForm, tags: newTags })}
                           />
                         </div>
                         <div>
                           <label className="block text-xs font-bold uppercase tracking-wider text-surface-400 mb-1">Allergen Notes (optional)</label>
                           <textarea className="input w-full h-16 resize-none text-sm" placeholder="e.g. May contain traces of nuts..." value={itemForm.allergen_info || ''} onChange={e => setItemForm({...itemForm, allergen_info: e.target.value})} />
                         </div>
                       </div>
                     )}
                  </div>
               </div>

               {/* Right Col - Pricing & Image */}
               <div className="space-y-4">
                  <div className="bg-surface-800 p-4 rounded-xl border border-surface-700">
                     <label className="block text-xs font-bold uppercase tracking-wider text-surface-400 mb-2 text-center">Pricing *</label>
                     <div className="grid grid-cols-2 gap-2 mb-3">
                        <button type="button" onClick={() => setItemForm({ ...itemForm, price_mode: 'single' })}
                           className={`py-2 rounded-lg text-[11px] font-bold uppercase tracking-wide transition-colors ${itemForm.price_mode !== 'multiple' ? 'bg-brand-500 text-white' : 'bg-surface-900 text-surface-400 hover:bg-surface-700'}`}>Single Price</button>
                        <button type="button" onClick={() => setItemForm({ ...itemForm, price_mode: 'multiple', variants: itemForm.variants.length ? itemForm.variants : [{ name: '', price: '' }] })}
                           className={`py-2 rounded-lg text-[11px] font-bold uppercase tracking-wide transition-colors ${itemForm.price_mode === 'multiple' ? 'bg-brand-500 text-white' : 'bg-surface-900 text-surface-400 hover:bg-surface-700'}`}>Multiple Variants</button>
                     </div>
                     {itemForm.price_mode !== 'multiple' ? (
                        <>
                           <div className="flex items-center justify-center gap-1">
                              <span className="text-surface-500 text-lg font-bold">{symbol}</span>
                              <input required type="number" min="0" step="any" placeholder="0" className="input w-full text-center text-3xl font-black text-brand-400 p-2" value={itemForm.single_price} onChange={e=>setItemForm({...itemForm, single_price: e.target.value})} />
                           </div>
                           <input type="text" maxLength={50} className="input w-full mt-2 text-sm text-center" placeholder="Label (optional) — e.g. Regular" value={itemForm.single_name} onChange={e=>setItemForm({...itemForm, single_name: e.target.value})} />
                        </>
                     ) : (
                        <p className="text-[11px] text-surface-400 text-center py-2 leading-relaxed">Set a price for each option in the <span className="text-brand-400 font-bold">Variants</span> section below.</p>
                     )}
                  </div>
                  <div>
                     <label className="block text-xs font-bold uppercase tracking-wider text-surface-400 mb-1">GST Category *</label>
                     <select className="input w-full" value={itemForm.gst_rate} onChange={e=>setItemForm({...itemForm, gst_rate: Number(e.target.value)})}>
                        {isAU ? (
                          <>
                            <option value={10}>10%</option>
                            <option value={0}>GST-Free (0%)</option>
                          </>
                        ) : (
                          <>
                            <option value={5}>5%</option><option value={12}>12%</option>
                            <option value={18}>18%</option><option value={0}>Exempt (0%)</option>
                          </>
                        )}
                     </select>
                  </div>
                  <div>
                     <label className="block text-xs font-bold uppercase tracking-wider text-surface-400 mb-1">KDS Station</label>
                     <select className="input w-full" value={itemForm.kitchen_station} onChange={e=>setItemForm({...itemForm, kitchen_station: e.target.value})}>
                        <option value="KITCHEN">Kitchen</option>
                        <option value="BAR">Bar</option>
                        <option value="DESSERT">Dessert</option>
                        <option value="PACKING">Packing</option>
                     </select>
                  </div>
                  <div className="border-2 border-dashed border-surface-600 hover:border-brand-500 transition-colors rounded-xl text-center cursor-pointer relative overflow-hidden group" style={{ minHeight: '160px' }}>
                     {itemForm.image_url ? (
                        <>
                           <img src={itemForm.image_url} alt="Item" className="w-full h-full object-cover rounded-lg" style={{ minHeight: '160px', maxHeight: '200px' }} />
                           {imageUploading && (
                              <div className="absolute inset-0 bg-black/40 flex items-center justify-center rounded-lg">
                                 <Loader className="w-6 h-6 text-white animate-spin" />
                              </div>
                           )}
                           <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center rounded-lg">
                              <span className="text-white text-xs font-bold px-4 py-1.5 bg-black/60 rounded-full backdrop-blur-sm">Change Photo</span>
                           </div>
                        </>
                     ) : (
                        <div className="flex flex-col items-center justify-center py-8">
                           <div className="w-12 h-12 rounded-full bg-surface-800 flex items-center justify-center mb-3">
                              <Camera className="w-6 h-6 text-surface-400" />
                           </div>
                           <p className="text-sm font-semibold text-surface-300">Upload Photo</p>
                           <p className="text-[10px] text-surface-500 mt-1">JPG, PNG — max 5 MB</p>
                        </div>
                     )}
                     <input type="file" className="absolute inset-0 opacity-0 cursor-pointer" accept="image/*" onChange={handleImageUpload} />
                  </div>
                  <label className="flex items-center gap-3 bg-surface-800 rounded-xl p-3 cursor-pointer select-none">
                     <button type="button" onClick={() => setItemForm({ ...itemForm, is_available: !itemForm.is_available })}>
                        {itemForm.is_available ? <ToggleRight className="w-7 h-7 text-success-500" /> : <ToggleLeft className="w-7 h-7 text-surface-500" />}
                     </button>
                     <p className="text-sm font-bold text-white">Item Available <span className="block text-[10px] text-surface-400 font-normal">Show on POS and Online</span></p>
                  </label>
               </div>
            </div>

            {/* Advanced Sections (Variants / Addons / Schedules) */}
            <div className="mt-8 border-t border-surface-800 pt-6 space-y-8">
               
               {/* VARIANTS — only in multiple-price mode. Each row is an ABSOLUTE price. */}
               {itemForm.price_mode === 'multiple' && (
               <div className="bg-surface-800/30 rounded-2xl p-5 border border-surface-700/50">
                  <div className="flex justify-between items-center mb-4">
                     <div>
                        <h4 className="font-black text-sm text-white tracking-widest uppercase">Variants</h4>
                        <p className="text-[10px] text-surface-500 font-bold uppercase mt-1">E.g. S / M / L or Half / Full — enter each price</p>
                     </div>
                     <button type="button" onClick={() => setItemForm({
                        ...itemForm,
                        variants: [...itemForm.variants, { name: '', price: '' }]
                     })} className="btn-surface py-1.5 px-3 text-xs border-brand-500/20 text-brand-400">
                        <Plus className="w-3.5 h-3.5 mr-1"/> Add Variant
                     </button>
                  </div>

                  <div className="space-y-3">
                     {itemForm.variants.map((v, idx) => (
                        <div key={idx} className="flex gap-3 items-center bg-surface-900/50 p-2 rounded-xl border border-surface-800 animate-slide-in">
                           <input placeholder="Name (e.g. Large)" className="input flex-1 text-sm py-1.5 bg-surface-950" value={v.name} onChange={e => {
                              const next = [...itemForm.variants];
                              next[idx] = { ...next[idx], name: e.target.value };
                              setItemForm({ ...itemForm, variants: next });
                           }} />
                           <div className="flex items-center gap-2 bg-surface-950 px-3 py-1.5 rounded-lg border border-surface-800" title="Full price for this variant">
                              <span className="text-surface-500 text-xs font-bold">{symbol}</span>
                              <input type="number" min="0" step="any" placeholder="0" className="bg-transparent border-none outline-none w-20 text-sm font-bold text-brand-400" value={v.price ?? ''} onChange={e => {
                                 const next = [...itemForm.variants];
                                 next[idx] = { ...next[idx], price: e.target.value };
                                 setItemForm({ ...itemForm, variants: next });
                              }} />
                           </div>
                           <button type="button" onClick={() => {
                              const next = itemForm.variants.filter((_, i) => i !== idx);
                              setItemForm({ ...itemForm, variants: next });
                           }} className="p-2 text-red-500 hover:bg-red-500/10 rounded-lg transition-colors"><Trash2 className="w-4 h-4"/></button>
                        </div>
                     ))}
                     {itemForm.variants.length === 0 && <p className="text-center py-4 text-xs text-surface-600 font-medium bg-surface-900/30 rounded-xl border border-dashed border-surface-800">Add at least one variant with a price</p>}
                  </div>
               </div>
               )}

               {/* ADDONS */}
               <div className="bg-surface-800/30 rounded-2xl p-5 border border-surface-700/50">
                  <div className="flex justify-between items-center mb-4">
                     <div>
                        <h4 className="font-black text-sm text-white tracking-widest uppercase">Add-on Groups</h4>
                        <p className="text-[10px] text-surface-500 font-bold uppercase mt-1">Priced modifiers — extras, toppings, sides</p>
                     </div>
                     <button type="button" onClick={() => setShowNewGroupForm(p => !p)} className="btn-surface py-1.5 px-3 text-xs border-brand-500/20 text-brand-400">
                        <Plus className="w-3.5 h-3.5 mr-1"/> New Group
                     </button>
                  </div>

                  {/* Inline create-group form */}
                  {showNewGroupForm && (
                     <div className="mb-4 p-3 bg-surface-900/50 rounded-xl border border-brand-500/30 space-y-3 animate-slide-in">
                        <input
                           autoFocus
                           type="text"
                           className="input w-full text-sm"
                           placeholder="Group name, e.g. Extras, Protein Options"
                           value={newGroupForm.name}
                           onChange={e => setNewGroupForm({ ...newGroupForm, name: e.target.value })}
                           onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); if (newGroupForm.name.trim() && !createGroupMutation.isPending) createGroupMutation.mutate({ outlet_id: outletId, name: newGroupForm.name.trim(), is_required: newGroupForm.is_required, max_selection: newGroupForm.max_selection }); } }}
                        />
                        <div className="flex gap-4 items-center">
                           <label className="flex items-center gap-2 cursor-pointer select-none text-sm text-surface-300">
                              <button type="button" onClick={() => setNewGroupForm({ ...newGroupForm, is_required: !newGroupForm.is_required })}>
                                 {newGroupForm.is_required ? <ToggleRight className="w-6 h-6 text-success-500"/> : <ToggleLeft className="w-6 h-6 text-surface-500"/>}
                              </button>
                              Required
                           </label>
                           <label className="flex items-center gap-2 text-sm text-surface-300">
                              Max
                              <input type="number" min="1" max="20" className="input w-14 text-sm py-1 text-center" value={newGroupForm.max_selection} onChange={e => setNewGroupForm({ ...newGroupForm, max_selection: Number(e.target.value) })} />
                              choices
                           </label>
                        </div>
                        <div className="flex gap-2">
                           <button type="button" disabled={!newGroupForm.name.trim() || createGroupMutation.isPending}
                              onClick={() => createGroupMutation.mutate({ outlet_id: outletId, name: newGroupForm.name.trim(), is_required: newGroupForm.is_required, max_selection: newGroupForm.max_selection })}
                              className="btn-primary flex-1 py-2 text-xs">
                              {createGroupMutation.isPending ? 'Creating…' : 'Create Group'}
                           </button>
                           <button type="button" onClick={() => setShowNewGroupForm(false)} className="btn-surface py-2 px-3 text-xs">Cancel</button>
                        </div>
                     </div>
                  )}

                  {/* Empty state — no groups exist yet */}
                  {!(addonGroups?.length) && !showNewGroupForm && (
                     <div className="text-center py-6">
                        <p className="text-sm text-surface-400 mb-1">No addon groups yet</p>
                        <p className="text-[11px] text-surface-500">Create a group (e.g. "Extras") then add priced options like "Extra Cheese +{symbol}2.00".</p>
                     </div>
                  )}

                  {/* Group list */}
                  <div className="space-y-2">
                     {(addonGroups || []).map(group => {
                        const groupOptions = itemForm.addons.filter(a => a.addon_group_id === group.id);
                        const isExpanded = expandedAddonGroups.has(group.id);
                        const toggleExpand = () => setExpandedAddonGroups(prev => {
                           const next = new Set(prev);
                           if (next.has(group.id)) next.delete(group.id); else next.add(group.id);
                           return next;
                        });
                        return (
                           <div key={group.id} className="bg-surface-900/50 rounded-xl border border-surface-800 overflow-hidden">
                              {/* Group header */}
                              <button type="button" onClick={toggleExpand} className="w-full flex items-center justify-between px-3 py-2.5 text-left hover:bg-surface-800/40 transition-colors">
                                 <div className="flex items-center gap-2">
                                    {isExpanded ? <ChevronUp className="w-3.5 h-3.5 text-surface-500"/> : <ChevronDown className="w-3.5 h-3.5 text-surface-500"/>}
                                    <span className="text-sm font-bold text-white">{group.name}</span>
                                    <span className={`text-[10px] px-1.5 py-0.5 rounded-full font-bold ${group.is_required ? 'bg-orange-500/20 text-orange-400' : 'bg-surface-700 text-surface-400'}`}>
                                       {group.is_required ? 'Required' : 'Optional'}
                                    </span>
                                    {group.max_selection && <span className="text-[10px] text-surface-500">max {group.max_selection}</span>}
                                 </div>
                                 <span className="text-xs text-surface-500">{groupOptions.length} option{groupOptions.length !== 1 ? 's' : ''}</span>
                              </button>

                              {/* Expanded: option rows + add-option form */}
                              {isExpanded && (
                                 <div className="px-3 pb-3 pt-1 border-t border-surface-800 space-y-1.5">
                                    {groupOptions.length === 0 && newAddonInput.groupId !== group.id && (
                                       <p className="text-[11px] text-surface-500 py-1 text-center">No options — add the first one below.</p>
                                    )}
                                    {/* Existing option rows */}
                                    {groupOptions.map((opt, idx) => (
                                       <div key={idx} className="flex items-center gap-2 py-1.5 pl-2 pr-1 bg-surface-950 rounded-lg border border-surface-800 animate-slide-in">
                                          <span className="flex-1 text-sm text-surface-200">{opt.name}</span>
                                          <span className="text-sm font-mono font-bold text-brand-400">{symbol}{Number(opt.price || 0).toFixed(2)}</span>
                                          <button type="button" className="p-0.5 text-surface-600 hover:text-red-400 transition-colors rounded"
                                             onClick={() => {
                                                const optsForGroup = itemForm.addons.filter(a => a.addon_group_id === group.id);
                                                const toRemove = optsForGroup[idx];
                                                setItemForm({ ...itemForm, addons: itemForm.addons.filter(a => a !== toRemove) });
                                             }}>
                                             <X className="w-3.5 h-3.5"/>
                                          </button>
                                       </div>
                                    ))}
                                    {/* Add option inline form */}
                                    {newAddonInput.groupId === group.id ? (
                                       <div className="flex gap-2 items-center mt-2 animate-slide-in">
                                          <input
                                             autoFocus
                                             className="input flex-1 text-sm py-1.5 bg-surface-950"
                                             placeholder="e.g. Extra Cheese"
                                             value={newAddonInput.name}
                                             onChange={e => setNewAddonInput({ ...newAddonInput, name: e.target.value })}
                                             onKeyDown={e => {
                                                if (e.key === 'Enter') { e.preventDefault(); if (!newAddonInput.name.trim()) return; setItemForm({ ...itemForm, addons: [...itemForm.addons, { addon_group_id: group.id, name: newAddonInput.name.trim(), price: Number(newAddonInput.price) || 0 }] }); setNewAddonInput({ groupId: group.id, name: '', price: '' }); }
                                                if (e.key === 'Escape') setNewAddonInput({ groupId: null, name: '', price: '' });
                                             }}
                                          />
                                          <div className="flex items-center gap-1 bg-surface-950 px-2 py-1.5 rounded-lg border border-surface-800">
                                             <span className="text-surface-500 text-xs font-bold">{symbol}</span>
                                             <input type="number" min="0" step="0.50" placeholder="0.00"
                                                className="bg-transparent border-none outline-none w-16 text-sm font-bold text-brand-400"
                                                value={newAddonInput.price}
                                                onChange={e => setNewAddonInput({ ...newAddonInput, price: e.target.value })}
                                             />
                                          </div>
                                          <button type="button" className="btn-primary py-1.5 px-3 text-xs"
                                             disabled={!newAddonInput.name.trim()}
                                             onClick={() => {
                                                if (!newAddonInput.name.trim()) return;
                                                setItemForm({ ...itemForm, addons: [...itemForm.addons, { addon_group_id: group.id, name: newAddonInput.name.trim(), price: Number(newAddonInput.price) || 0 }] });
                                                setNewAddonInput({ groupId: group.id, name: '', price: '' });
                                             }}>
                                             Add
                                          </button>
                                          <button type="button" className="text-surface-500 hover:text-surface-300 transition-colors"
                                             onClick={() => setNewAddonInput({ groupId: null, name: '', price: '' })}>
                                             <X className="w-4 h-4"/>
                                          </button>
                                       </div>
                                    ) : (
                                       <button type="button"
                                          className="w-full text-xs text-brand-400 hover:text-brand-300 py-1.5 flex items-center gap-1 justify-center mt-1 hover:bg-brand-500/5 rounded-lg transition-colors"
                                          onClick={() => setNewAddonInput({ groupId: group.id, name: '', price: '' })}>
                                          <Plus className="w-3 h-3"/> Add option
                                       </button>
                                    )}
                                 </div>
                              )}
                           </div>
                        );
                     })}
                  </div>
               </div>

               {/* SCHEDULING */}
               <div className="bg-surface-800/30 rounded-2xl p-5 border border-surface-700/50">
                  <div className="flex justify-between items-center mb-4">
                     <div>
                        <h4 className="font-black text-sm text-white tracking-widest uppercase">Availability Schedule</h4>
                        <p className="text-[10px] text-surface-500 font-bold uppercase mt-1">Restrict item display to specific times</p>
                     </div>
                     <button type="button" onClick={() => setItemForm({
                        ...itemForm,
                        menu_schedules: [...(itemForm.menu_schedules || []), { day_of_week: 1, start_time: '08:00', end_time: '23:00' }]
                     })} className="btn-surface py-1.5 px-3 text-xs border-brand-500/20 text-brand-400">
                        <Plus className="w-3.5 h-3.5 mr-1"/> Add Time Slot
                     </button>
                  </div>
                  <div className="space-y-3">
                     {(itemForm.menu_schedules || []).map((s, idx) => (
                        <div key={idx} className="flex gap-3 items-center bg-surface-900/50 p-3 rounded-xl border border-surface-800">
                           <select className="input flex-1 text-xs py-1.5 bg-surface-950 font-bold" value={s.day_of_week} onChange={e => {
                              const next = [...itemForm.menu_schedules];
                              next[idx].day_of_week = Number(e.target.value);
                              setItemForm({ ...itemForm, menu_schedules: next });
                           }}>
                              <option value={1}>Everyday</option>
                              <option value={2}>Mon - Fri</option>
                              <option value={3}>Sat - Sun</option>
                           </select>
                           <div className="flex items-center gap-2">
                              <input type="time" className="input text-xs py-1.5 bg-surface-950 font-bold" value={s.start_time} onChange={e => {
                                 const next = [...itemForm.menu_schedules];
                                 next[idx].start_time = e.target.value;
                                 setItemForm({ ...itemForm, menu_schedules: next });
                              }} />
                              <span className="text-surface-600 font-black">→</span>
                              <input type="time" className="input text-xs py-1.5 bg-surface-950 font-bold" value={s.end_time} onChange={e => {
                                 const next = [...itemForm.menu_schedules];
                                 next[idx].end_time = e.target.value;
                                 setItemForm({ ...itemForm, menu_schedules: next });
                              }} />
                           </div>
                           <button type="button" onClick={() => {
                              const next = itemForm.menu_schedules.filter((_, i) => i !== idx);
                              setItemForm({ ...itemForm, menu_schedules: next });
                           }} className="p-2 text-red-500 hover:bg-red-500/10 rounded-lg transition-colors"><Trash2 className="w-4 h-4"/></button>
                        </div>
                     ))}
                     {(itemForm.menu_schedules || []).length === 0 && <p className="text-center py-4 text-xs text-surface-600 font-medium bg-surface-900/30 rounded-xl border border-dashed border-surface-800">Available 24/7 (No restrictions)</p>}
                  </div>
               </div>
            </div>

            <div className="mt-8 border-t border-surface-800 pt-6 flex gap-3 justify-end">
               <button type="button" onClick={()=>setIsItemModalOpen(false)} className="btn-surface px-6">Cancel</button>
               <button type="submit" disabled={saveItemMutation.isPending} className="btn-success px-8 text-lg font-bold">
                  {saveItemMutation.isPending ? 'Saving…' : 'Save Item'}
               </button>
            </div>
         </form>
      </Modal>

      {/* Add / Rename Category Modal */}
      <Modal isOpen={isAddCatOpen} onClose={() => { setIsAddCatOpen(false); resetCatForm(); }} title={catForm.id ? 'Rename Category' : 'New Category'} size="sm">
         <form onSubmit={e=>{
             e.preventDefault();
             if (catForm.id) updateCatMutation.mutate({ id: catForm.id, name: catForm.name, description: catForm.description, display_order: catForm.display_order, station: catForm.station });
             else addCatMutation.mutate({ ...catForm, outlet_id: outletId });
           }} className="space-y-4 pt-2">
            <div><label className="block text-xs font-bold text-surface-400 mb-1">Category Name</label><input required type="text" className="input w-full" placeholder="e.g. Main Course" value={catForm.name} onChange={e=>setCatForm({...catForm, name: e.target.value})} /></div>
            <div><label className="block text-xs font-bold text-surface-400 mb-1">Display Order</label><input type="number" min="1" className="input w-full" value={catForm.display_order} onChange={e=>setCatForm({...catForm, display_order: Number(e.target.value)})} /></div>
            <div>
              <label className="block text-xs font-bold text-surface-400 mb-1">Default KDS Station</label>
              <select className="input w-full" value={catForm.station} onChange={e=>setCatForm({...catForm, station: e.target.value})}>
                <option value="KITCHEN">Kitchen (default)</option>
                <option value="BAR">Bar</option>
                <option value="DESSERT">Dessert</option>
                <option value="PACKING">Packing</option>
              </select>
              <p className="text-[10px] text-surface-500 mt-1">New items in this category inherit this station unless overridden.</p>
            </div>
            <button type="submit" disabled={addCatMutation.isPending || updateCatMutation.isPending} className="btn-primary w-full py-3 mt-2">{catForm.id ? 'Save changes' : 'Save Category'}</button>
         </form>
      </Modal>

      {/* Delete Category Confirm */}
      <Modal isOpen={!!catDeleteTarget} onClose={() => setCatDeleteTarget(null)} title="Delete Category" size="sm">
         {catDeleteTarget && (
           <div className="space-y-4 pt-2">
             <p className="text-sm text-surface-300">
               Delete <b className="text-white">{catDeleteTarget.name}</b>? This can’t be undone.
               A category that still contains items can’t be deleted — move or remove its items first.
             </p>
             <div className="flex gap-2">
               <button onClick={() => setCatDeleteTarget(null)} className="flex-1 py-2.5 rounded-lg font-semibold text-surface-300 bg-surface-800 hover:bg-surface-700">Cancel</button>
               <button onClick={() => deleteCatMutation.mutate(catDeleteTarget.id)} disabled={deleteCatMutation.isPending}
                 className="flex-1 py-2.5 rounded-lg font-semibold text-white bg-red-600 hover:bg-red-500 disabled:opacity-60">
                 {deleteCatMutation.isPending ? 'Deleting…' : 'Delete'}
               </button>
             </div>
           </div>
         )}
      </Modal>

      {/* Bulk Price Update Modal */}
      <Modal isOpen={isBulkOpen} onClose={() => setIsBulkOpen(false)} title={`Bulk Update ${selectedItems.size} Items`} size="sm">
         <div className="space-y-4 pt-2">
            <div className="flex bg-surface-900 rounded-lg p-1">
               <button onClick={()=>setBulkForm({...bulkForm, type: 'percentage'})} className={`flex-1 py-1.5 text-sm font-bold rounded ${bulkForm.type==='percentage' ? 'bg-surface-700 text-white':'text-surface-500'}`}>% Percentage</button>
               <button onClick={()=>setBulkForm({...bulkForm, type: 'flat'})} className={`flex-1 py-1.5 text-sm font-bold rounded ${bulkForm.type==='flat' ? 'bg-surface-700 text-white':'text-surface-500'}`}>{symbol} Flat Amount</button>
            </div>
            <div>
               <label className="block text-xs font-bold text-surface-400 mb-1">{bulkForm.type==='percentage' ? 'Percentage Increase (%)' : `Amount to Add (${symbol})`}</label>
               <input type="number" step="0.1" className="input w-full text-2xl font-bold py-2" value={bulkForm.value} onChange={e=>setBulkForm({...bulkForm, value: e.target.value})} />
               <p className="text-xs text-brand-400 mt-2 bg-brand-500/10 p-2 rounded">Use positive numbers to increase, negative to decrease.</p>
            </div>
            <button onClick={()=>bulkUpdateMutation.mutate()} disabled={bulkUpdateMutation.isPending} className="btn-success w-full py-4 text-lg font-bold mt-4">
               {bulkUpdateMutation.isPending ? 'Updating...' : `Apply to ${selectedItems.size} items`}
            </button>
         </div>
      </Modal>

      <ConfirmDialog isOpen={isDeleteOpen} onClose={() => setIsDeleteOpen(false)} onConfirm={() => deleteItemMutation.mutate(selectedItem?.id)} title="Delete Menu Item" message={`Delete ${selectedItem?.name}? This will remove it from the menu. (Cannot be undone)`} isLoading={deleteItemMutation.isPending} />
      
      <AIMenuSyncModal
        isOpen={isAISyncOpen}
        onClose={() => setIsAISyncOpen(false)}
        outletId={outletId}
      />

    </div>
  );
}
