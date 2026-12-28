/**
 * growth — pure helpers for Batch 8 Track C (announcements inbox, support
 * tickets, feature access, AU integration status). No React, no network.
 * Shapes verified against backend:
 *  - announcements.service: {id,title,message,type,target_chain_ids,expires_at,created_at,is_active}
 *    (broadcasts also create one with type possibly 'success')
 *  - tickets.service: {id,chain_id,subject,body,priority,status,created_at,updated_at,replies:[{id,from,body,created_at}]}
 *  - au-integrations /au-status: {xero|square|myob|google_reviews|pronto:{connected,name,description,color,...}}
 *  - tyro /config: {mid,tid,merchant_name,environment,paired,has_api_key,...} (secrets masked)
 *  - login user.features = head_office.metadata.features (object of booleans);
 *    /ho/my-subscription limits.features = plan feature list.
 */

export function unwrapList(body) {
  const d = body?.data ?? body;
  if (Array.isArray(d)) return d;
  if (Array.isArray(d?.items)) return d.items;
  if (Array.isArray(d?.tickets)) return d.tickets;
  if (Array.isArray(d?.announcements)) return d.announcements;
  return [];
}

export const ANNOUNCEMENT_TYPES = {
  info: { label: 'Info', icon: 'information-circle', color: '#2563eb' },
  warning: { label: 'Warning', icon: 'warning', color: '#d97706' },
  maintenance: { label: 'Maintenance', icon: 'construct', color: '#dc2626' },
  feature: { label: 'New feature', icon: 'sparkles', color: '#7c3aed' },
  update: { label: 'Update', icon: 'refresh-circle', color: '#0891b2' },
  success: { label: 'Offer', icon: 'pricetag', color: '#16a34a' },
};

export function announcementMeta(type) {
  return ANNOUNCEMENT_TYPES[type] || ANNOUNCEMENT_TYPES.info;
}

/** Active + unexpired, newest first. Server already filters for-chain; this
 *  guards against stale cached rows and orders for display. */
export function sortAnnouncements(list = [], now = Date.now()) {
  return (Array.isArray(list) ? list : [])
    .filter((a) => a && a.is_active !== false && (!a.expires_at || new Date(a.expires_at).getTime() > now))
    .slice()
    .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
}

/** Head-office id for the announcements for-chain endpoint. Login user may
 *  carry it directly, on the outlet, or only via the selected outlet row. */
export function resolveHeadOfficeId(user, currentOutlet) {
  return (
    user?.head_office_id ||
    user?.head_office?.id ||
    user?.outlet?.head_office_id ||
    currentOutlet?.head_office_id ||
    currentOutlet?.head_office?.id ||
    null
  );
}

export const TICKET_PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'];
export const TICKET_STATUSES = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'];

export function ticketStatusMeta(status) {
  switch (String(status || '').toUpperCase()) {
    case 'OPEN': return { label: 'Open', color: '#dc2626' };
    case 'IN_PROGRESS': return { label: 'In progress', color: '#d97706' };
    case 'RESOLVED': return { label: 'Resolved', color: '#16a34a' };
    case 'CLOSED': return { label: 'Closed', color: '#64748b' };
    default: return { label: status || 'Unknown', color: '#64748b' };
  }
}

export function sortTickets(list = []) {
  const rank = { OPEN: 0, IN_PROGRESS: 1, RESOLVED: 2, CLOSED: 3 };
  return (Array.isArray(list) ? list : []).slice().sort((a, b) => {
    const r = (rank[a?.status] ?? 4) - (rank[b?.status] ?? 4);
    if (r !== 0) return r;
    return new Date(b?.updated_at || b?.created_at || 0) - new Date(a?.updated_at || a?.created_at || 0);
  });
}

/** Validate against support.validation createTicketSchema (subject 3–150,
 *  body 5–4000, priority enum). Returns {ok,error,payload}. */
export function buildTicketPayload({ subject = '', body = '', priority = 'MEDIUM' } = {}) {
  const s = String(subject).trim();
  const b = String(body).trim();
  if (s.length < 3 || s.length > 150) return { ok: false, error: 'Subject must be 3–150 characters.' };
  if (b.length < 5 || b.length > 4000) return { ok: false, error: 'Message must be 5–4000 characters.' };
  if (!TICKET_PRIORITIES.includes(priority)) return { ok: false, error: 'Pick a valid priority.' };
  return { ok: true, payload: { subject: s, body: b, priority } };
}

export function buildReplyPayload(body = '') {
  const b = String(body).trim();
  if (!b || b.length > 4000) return { ok: false, error: 'Reply must be 1–4000 characters.' };
  return { ok: true, payload: { body: b } };
}

/**
 * Owner feature-access read model. `features` = login user.features
 * (per-chain flags set by platform FeatureAccess page); `planFeatures` =
 * /ho/my-subscription limits.features. A feature is enabled when the chain
 * flag is explicitly true, or (no chain flag) the plan includes it / 'all'.
 * Explicit chain false wins over plan — that is how platform disables work.
 */
export const KNOWN_FEATURES = [
  'pos', 'menu', 'orders', 'tables', 'payments', 'reports', 'crm', 'inventory',
  'kitchen', 'online_orders', 'staff', 'rostering', 'dynamic_pricing',
  'festival_mode', 'fraud', 'integrations', 'discounts', 'audit_log', 'prep_analytics',
];

export function buildFeatureAccess(features = {}, planFeatures = []) {
  const flags = features && typeof features === 'object' ? features : {};
  const plan = Array.isArray(planFeatures) ? planFeatures : [];
  const keys = Array.from(new Set([...KNOWN_FEATURES, ...Object.keys(flags), ...plan.filter((f) => f !== 'all')]));
  return keys.map((key) => {
    const flag = flags[key];
    const inPlan = plan.includes('all') || plan.includes(key);
    const enabled = flag === true ? true : flag === false ? false : inPlan;
    return {
      key,
      label: key.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
      enabled,
      source: flag === true || flag === false ? 'chain' : inPlan ? 'plan' : 'none',
    };
  }).sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.label.localeCompare(b.label));
}

/**
 * AU integration status cards from GET /integrations/au/au-status.
 * Honest semantics: connected only when server says connected===true.
 * google_reviews is explicitly not-live server-side (connected:false,
 * config_saved may be true) — surface that, never "Connected".
 */
const AU_META = {
  xero: { icon: 'calculator', type: 'accounting' },
  myob: { icon: 'business', type: 'accounting' },
  square: { icon: 'card', type: 'payments' },
  pronto: { icon: 'sync', type: 'pos' },
  google_reviews: { icon: 'star', type: 'reviews' },
};

export function buildAuStatusCards(status = {}) {
  const d = status?.data ?? status ?? {};
  return Object.keys(AU_META)
    .filter((id) => d[id] && typeof d[id] === 'object')
    .map((id) => {
      const row = d[id];
      const notLive = id === 'google_reviews';
      return {
        id,
        name: row.name || id,
        description: row.description || '',
        color: row.color || '#64748b',
        icon: AU_META[id].icon,
        type: AU_META[id].type,
        region: 'AU',
        connected: !notLive && row.connected === true,
        configured: row.connected === true || row.config_saved === true,
        configSaved: row.config_saved === true,
        notLive,
        webConfigured: true,
        canSync: false,
        statusMessage: notLive
          ? (row.config_saved ? 'Details saved — integration not live yet' : 'Integration not live yet')
          : null,
      };
    });
}

/** Tyro card from GET /integrations/tyro/config (masked secrets).
 *  paired (integration_key present) = connected; mid/tid saved = configured. */
export function buildTyroCard(cfg = {}) {
  const d = cfg?.data ?? cfg ?? {};
  const configured = !!(d.mid || d.tid);
  return {
    id: 'tyro',
    name: 'Tyro EFTPOS',
    description: 'Card terminal payments (AU)',
    color: '#00A9A5',
    icon: 'card',
    type: 'payments',
    region: 'AU',
    connected: d.paired === true,
    configured,
    webConfigured: true,
    canSync: false,
    statusMessage: d.paired
      ? `Paired${d.environment ? ` · ${d.environment}` : ''}`
      : configured
        ? 'Saved — terminal not paired yet'
        : null,
    merchantName: d.merchant_name || null,
  };
}

/** Settings payload builder for /ho/settings. Only include keys the user
 *  actually edited (non-empty strings / explicit booleans) so a save never
 *  wipes web-set values with blanks. Validates service charge + tax ids lightly. */
export function buildSettingsPayload(form = {}, isAU = false) {
  const settings = {};
  const textKeys = [
    'outlet_name', 'phone', 'address_line1', 'address_line2', 'city', 'state',
    'pincode', 'footer_text', 'paper_width',
    ...(isAU ? ['abn'] : ['gstin', 'fssai_number']),
  ];
  for (const k of textKeys) {
    if (form[k] != null && String(form[k]).trim() !== '') settings[k] = String(form[k]).trim();
  }
  if (form.service_charge_pct != null && String(form.service_charge_pct).trim() !== '') {
    const pct = parseFloat(form.service_charge_pct);
    if (Number.isNaN(pct) || pct < 0 || pct > 20) {
      return { ok: false, error: 'Service charge must be between 0 and 20%.' };
    }
    settings.service_charge_pct = String(pct);
  }
  for (const k of ['gst_inclusive', 'accept_cash', 'accept_card', 'accept_upi', 'accept_eftpos', 'print_logo', 'print_address']) {
    if (typeof form[k] === 'boolean') settings[k] = form[k] ? 'true' : 'false';
  }
  if (Object.keys(settings).length === 0) return { ok: false, error: 'Nothing to save.' };
  return { ok: true, settings };
}

/** Read a boolean outlet setting stored as string/bool; null when unset. */
export function settingBool(settings, key) {
  const v = settings?.[key];
  if (v === true || v === 'true') return true;
  if (v === false || v === 'false') return false;
  return null;
}
