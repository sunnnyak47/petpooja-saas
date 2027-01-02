// Central site config — nav, features, pricing, region content. Edit here, not in pages.

export const SITE = {
  name: 'MSRM',
  tagline: 'Run your whole restaurant on one platform',
  // Restaurant POS app login (hash-routed frontend). NOT the superadmin
  // deployment (petpooja-admin.vercel.app) — that is platform-owner only.
  appUrl: 'https://petpooja-saas.vercel.app/#/login',
  email: 'hello@getmsrm.com.au',
  // Where the demo form POSTs leads. Override per-env with PUBLIC_LEADS_ENDPOINT
  // (e.g. http://localhost:5001/api/leads for local dev).
  leadsEndpoint: import.meta.env.PUBLIC_LEADS_ENDPOINT || 'https://petpooja-saas.onrender.com/api/leads',
};

export const NAV = [
  { label: 'Features', href: '/features' },
  { label: 'Why MSRM', href: '/why-msrm' },
  { label: 'How it works', href: '/how-it-works' },
  { label: 'Solutions', href: '/solutions' },
  { label: 'Pricing', href: '/pricing' },
  { label: 'Integrations', href: '/integrations' },
];

export const FEATURES = [
  { slug: 'pos', name: 'POS Terminal', icon: 'pos', group: 'Front of house',
    blurb: 'Touch-fast billing with split-bill, multi-tender, modifiers, KOT routing and full offline mode.' },
  { slug: 'kds', name: 'Kitchen Display', icon: 'kds', group: 'Kitchen',
    blurb: 'Station routing, bump timers, cook-time SLAs and automatic 86 when stock runs out.' },
  { slug: 'inventory', name: 'Inventory & Purchasing', icon: 'box', group: 'Back office',
    blurb: 'Recipe-based auto-deduction, reorder alerts, purchase orders and central kitchen transfers.' },
  { slug: 'online-orders', name: 'Online Orders & Aggregators', icon: 'bag', group: 'Growth',
    blurb: 'Uber Eats, DoorDash & Menulog in one screen — plus your own commission-free QR ordering.' },
  { slug: 'accounting', name: 'Accounting & Compliance', icon: 'ledger', group: 'Back office',
    blurb: 'GST & BAS lodgement, Xero and MYOB sync, and Single Touch Payroll — automatic and ATO-ready.' },
  { slug: 'analytics', name: 'Analytics & Reports', icon: 'chart', group: 'Growth',
    blurb: 'Live sales, menu performance, per-channel analytics and one-click end-of-day.' },
  { slug: 'multi-outlet', name: 'Multi-Outlet & Chains', icon: 'building', group: 'Front of house',
    blurb: 'Central menu, per-outlet pricing, chain-wide reporting and granular staff roles.' },
];

export const PLANS = [
  { name: 'Starter', tag: 'Single outlet', inr: 999, aud: 39,
    features: ['POS + KDS', 'Menu & tables', 'Basic reports', '1 outlet', 'Email support'] },
  { name: 'Growth', popular: true, tag: 'Most popular', inr: 1999, aud: 79,
    features: ['Everything in Starter', 'Inventory & purchasing', 'Online orders & aggregators', 'Loyalty & CRM', 'Priority support'] },
  { name: 'Chain', tag: 'Multi-outlet', inr: 0, aud: 0, custom: true,
    features: ['Everything in Growth', 'Multi-outlet & central kitchen', 'Accounting & payroll', 'Advanced analytics', 'Dedicated manager'] },
];

// ── Solutions (by restaurant type) → deep-link to the features that matter ──
export const SOLUTIONS = [
  { slug: 'qsr', name: 'QSR & Fast Food', need: 'Speed & throughput',
    intro: 'Move queues fast: rapid order entry, instant kitchen tickets and every delivery app in one screen.',
    challenges: ['Long queues at peak', 'Orders scattered across aggregator tablets', 'Slow kitchen handoff'],
    features: ['pos', 'kds', 'online-orders'] },
  { slug: 'fine-dine', name: 'Fine Dine', need: 'Table service & experience',
    intro: 'Run the floor with confidence — table plans, course-paced KOTs, split bills and a calm back office.',
    challenges: ['Complex table service', 'Split bills & multi-tender', 'Owner needs clear numbers'],
    features: ['pos', 'multi-outlet', 'analytics'] },
  { slug: 'cloud-kitchen', name: 'Cloud Kitchen', need: 'Delivery-only, many brands',
    intro: 'Built for delivery: every aggregator unified, per-brand menus and stock that deducts itself.',
    challenges: ['Many brands & channels', 'Tablet chaos', 'Stock & cost control'],
    features: ['online-orders', 'kds', 'inventory'] },
  { slug: 'cafe', name: 'Café & Bakery', need: 'Quick counter + stock',
    intro: 'Fast counter service, modifiers, and recipe-based stock so you always know what to reorder.',
    challenges: ['Fast counter turnover', 'Wastage & stock', 'Knowing best-sellers'],
    features: ['pos', 'inventory', 'analytics'] },
  { slug: 'chains', name: 'Chains & Franchises', need: 'Central control',
    intro: 'One central menu, per-outlet pricing, chain-wide reporting and clean accounting across every store.',
    challenges: ['Consistency across outlets', 'Central vs local pricing', 'Roll-up reporting & compliance'],
    features: ['multi-outlet', 'accounting', 'analytics'] },
];

// ── Case studies (ILLUSTRATIVE — replace with real customers before launch) ──
export const CASE_STUDIES = [
  { region: 'au', name: 'Harbour & Vine', type: 'Multi-outlet · Melbourne',
    summary: 'Consolidated POS, Uber Eats & DoorDash and books into one system across 3 venues.',
    metrics: [{ v: '4→1', l: 'tools replaced' }, { v: '12 hrs/wk', l: 'saved on reconciliation' }, { v: '99.9%', l: 'uptime' }],
    quote: 'Orders, kitchen, stock and our books finally talk to each other.' },
  { region: 'au', name: 'Coastal Kitchen', type: 'Café · Bondi, Sydney',
    summary: 'Unified Uber Eats, DoorDash & Menulog with EFTPOS and Xero for BAS.',
    metrics: [{ v: '5', l: 'channels in one screen' }, { v: '1 day', l: 'to go live' }, { v: 'A$0', l: 'missed-order downtime' }],
    quote: 'We see every channel’s real margin after commission — finally.' },
  { region: 'au', name: 'Rapid Roll', type: 'QSR · Brisbane',
    summary: 'Cut queue times with fast POS + KDS and auto-86 across delivery apps.',
    metrics: [{ v: '30%', l: 'faster order-to-kitchen' }, { v: '0', l: 'oversells after auto-86' }, { v: '2 days', l: 'staff onboarded' }],
    quote: 'New staff are productive on day one — no training manual needed.' },
];

// ── Blog (real, useful SEO posts) ──
export const POSTS = [
  {
    slug: 'cut-restaurant-food-cost', title: 'Cut your restaurant food cost in 5 steps', tag: 'Operations', date: '2026-06-01',
    excerpt: 'Food cost quietly eats your margin. Here’s a practical, no-nonsense way to bring it under control.',
    body: `<p>Food cost is the single biggest controllable expense in most restaurants. Get it 3–4 points lower and you’ve added real profit without selling a single extra plate.</p>
<h2>1. Cost every recipe</h2><p>You can’t manage what you don’t measure. Build a recipe for each menu item with exact ingredient quantities, then let the system deduct stock on every sale — so theoretical usage and actual usage can be compared.</p>
<h2>2. Watch variance, not just stock</h2><p>The gap between what <em>should</em> have been used (recipe × sales) and what <em>was</em> used is where waste, theft and over-portioning hide. Review variance weekly.</p>
<h2>3. Reorder on data, not gut</h2><p>Set par levels and let low-stock alerts trigger purchase orders. You stop both stockouts and over-ordering.</p>
<h2>4. Kill the dead menu items</h2><p>Use menu analytics to find low-margin, low-selling “dogs” and either re-engineer or remove them.</p>
<h2>5. Reconcile daily</h2><p>An end-of-day close that ties sales, payments and stock together catches problems while they’re small.</p>
<p>MSRM does steps 1–5 automatically — recipes, variance, reorder alerts, menu analytics and one-click EOD.</p>` },
  {
    slug: 'aggregator-commissions-australia', title: 'Uber Eats vs DoorDash: the delivery numbers to actually track', tag: 'Delivery', date: '2026-05-20',
    excerpt: 'Aggregators bring volume but take a big cut. Track net-per-channel, not gross, to know what’s really working.',
    body: `<p>Delivery aggregators can run 30–35% in commission once you add packaging and promoted listings. The mistake most owners make is celebrating gross delivery sales while ignoring what lands in the bank.</p>
<h2>Track net, per channel</h2><p>The number that matters is <strong>net revenue after commission</strong> for each platform. A channel doing high gross at 35% commission may make you less than a smaller one at 20%.</p>
<h2>Price per channel</h2><p>Many restaurants set delivery menu prices higher to absorb commission. Per-channel pricing lets you do this cleanly instead of eating the cut.</p>
<h2>Stop overselling</h2><p>When an item runs out, it should 86 across <em>every</em> channel instantly — or you’ll get cancellations and bad ratings.</p>
<p>MSRM’s channel analytics shows gross, commission and net side by side, supports per-channel pricing, and auto-86s items everywhere at once.</p>` },
  {
    slug: 'switch-pos-without-losing-orders', title: 'How to switch POS without losing your online orders', tag: 'Migration', date: '2026-05-05',
    excerpt: 'Changing POS feels risky when Uber Eats, DoorDash or Menulog run through it. Here’s how to switch with zero downtime.',
    body: `<p>The number-one fear when changing POS is: “what happens to my delivery orders during the switch?” Done right, the answer is: nothing — they keep flowing.</p>
<h2>Run in parallel</h2><p>Don’t flip a switch overnight. Bring your menu, tables and staff into the new system and run it alongside the old one until you’re confident.</p>
<h2>Keep aggregators live through cutover</h2><p>Your Uber Eats, DoorDash and Menulog links should stay active and only move at cutover, outlet by outlet.</p>
<h2>Import, don’t re-type</h2><p>Your menu, tables, staff and exportable customer data should be migrated for you — not re-entered by hand.</p>
<p>That’s exactly how MSRM migrations work. <a href="/migration">See the migration process →</a></p>` },
];

export const REGIONS = {
  au: { code: 'au', flag: '🇦🇺', label: 'Australia', cur: 'A$', per: '/outlet / mo',
        aggregators: ['Uber Eats', 'DoorDash', 'Menulog'], tax: 'GST, BAS & Xero', pay: 'EFTPOS · Square · Stripe · Tyro' },
};

// ── Support / company details ───────────────────────────────────────────────
// TODO(owner): replace the phone + ABN placeholders with your real details
// before launch. Email + demo are live; phone/ABN are intentionally blank so we
// never show a fake number.
export const SUPPORT = {
  phone: '',            // e.g. '1300 123 456' — leave '' to hide the call CTA
  abn: '',              // e.g. '12 345 678 901' — shown in the footer when set
  onboarding: 'Australian-based onboarding — we migrate you over and stay on through go-live.',
  hours: 'Real people, not a ticket queue.',
};

// ── Competitor comparisons (facts sourced from public pricing/review pages) ──
// Honest, defensible positioning — verify against current competitor pages
// before launch, as their plans change.
export const COMPARISONS = [
  {
    slug: 'square', them: 'Square for Restaurants',
    tagline: 'Great to start on — but you outgrow it.',
    intro: 'Square is the easiest way for a small café to get going: a free tier and simple pricing. The catch comes as you grow — payments are locked to Square, and the deeper hospitality, multi-outlet and local-accounting pieces aren’t there.',
    rows: [
      ['Monthly pricing', 'Free / A$129+ per location', 'Transparent A$ per outlet, no lock-in'],
      ['Payments', 'Locked to Square’s rates', 'Your choice — EFTPOS, Tyro, Square or Stripe'],
      ['Online orders & aggregators', 'Limited / via add-ons', 'Uber Eats, DoorDash & Menulog in one screen'],
      ['Inventory & recipes', 'Basic', 'Recipe-based auto-deduction + purchasing'],
      ['Accounting', 'Export only', 'GST/BAS, Xero & MYOB, Single Touch Payroll'],
      ['Multi-outlet & central kitchen', 'Limited', 'Central menu, per-outlet pricing, transfers'],
      ['Offline mode', 'Limited', 'Full offline — keeps selling when the net drops'],
    ],
  },
  {
    slug: 'lightspeed', them: 'Lightspeed Restaurant',
    tagline: 'Powerful — but pricey, with fees you find later.',
    intro: 'Lightspeed is a capable full-service POS. But pricing starts around A$119/location, the best rates need an annual lock-in, and hardware/processing/add-on fees aren’t shown up front — you have to call sales. MSRM gives you the same breadth at a transparent price.',
    rows: [
      ['Monthly pricing', 'From ~A$119/location', 'Transparent A$ per outlet'],
      ['Contract', 'Annual lock-in for best price', 'No lock-in — cancel anytime'],
      ['Fees up front', 'Hardware & processing quoted by phone', 'Priced on the site, no surprises'],
      ['Aggregators + accounting', 'Often paid add-ons', 'Included — one platform, one price'],
      ['Online ordering (own QR)', 'Add-on', 'Commission-free QR ordering built in'],
      ['Setup & migration', 'Self-serve / partner', 'We migrate you over with zero downtime'],
      ['Offline mode', 'Yes', 'Yes — full offline'],
    ],
  },
];

// ── Homepage hero — the 5 modules that "assemble into one platform" ──────────
// Drives BOTH the Three.js hero (exploded → docked) and the static CSS
// ModulesTurn echo. `offset` = exploded position (three.js world units, x,y,z);
// `shot` = the AU screenshot mapped onto the module face; `color` = edge glow.
export const HERO_MODULES = [
  { key: 'pos',        label: 'POS',        color: '#2563eb', shot: 'pos',         offset: [-2.7,  1.5,  0.8] },
  { key: 'kds',        label: 'Kitchen',    color: '#f59e0b', shot: 'kds',         offset: [ 2.7,  1.3, -0.6] },
  { key: 'inventory',  label: 'Inventory',  color: '#16a34a', shot: 'inventory',   offset: [-2.9, -1.5, -0.4] },
  { key: 'delivery',   label: 'Delivery',   color: '#7c3aed', shot: 'aggregators', offset: [ 2.9, -1.4,  0.7] },
  { key: 'accounting', label: 'Accounting', color: '#0891b2', shot: 'accounting',  offset: [ 0.0,  2.4, -1.3] },
] as const;

// ── Pain points (problem → answer) — lifted & expanded from why-msrm ─────────
export const PAINS = [
  { title: 'Add-on creep', icon: 'spark',
    before: 'You pay for the POS — then again for delivery, accounting, loyalty and payroll. The bill balloons every quarter.',
    after:  'One platform, one per-outlet price. POS, delivery, stock, accounting and payroll included — no add-on surprises.' },
  { title: 'Aggregator tablet chaos', icon: 'bag',
    before: 'A separate tablet per delivery app, each re-keyed into the till. Missed orders, wrong items, angry reviews.',
    after:  'Uber Eats, DoorDash & Menulog land on one screen beside your dine-in orders — nothing re-typed.' },
  { title: 'No real margin view', icon: 'chart',
    before: 'You see gross delivery sales, never the net after 20–30% commission — so you can’t tell what actually pays.',
    after:  'Every channel side by side: gross, commission and the net that actually hits your account.' },
];

// ── Offline-first spotlight (the differentiator) ─────────────────────────────
export const OFFLINE = {
  eyebrow: 'Never stops selling',
  title: 'The Wi-Fi drops at 7pm Friday. Your POS doesn’t.',
  body: 'MSRM is offline-first. Keep taking orders, printing KOTs and settling bills with no internet — everything syncs automatically the moment you’re back online.',
  points: [
    'Orders & KOTs keep flowing',
    'Card + cash still settle',
    'Auto-syncs on reconnect',
    'No lost sales, no manual re-entry',
  ],
};
