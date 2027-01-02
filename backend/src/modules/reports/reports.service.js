/**
 * @fileoverview Reports service — sales, revenue, item-wise, payment, tax, and dashboard analytics.
 * @module modules/reports/reports.service
 */

const { dropMirroredRefunds } = require('../orders/payment-totals');
const { getDbClient } = require('../../config/database');
const logger = require('../../config/logger');
const {
  round2, classifyPaymentMethod, getDateRange, validOrderWhere,
  DEFAULT_TZ, safeTz, dayKeyInTz, hourInTz, weekdayInTz,
} = require('./report-helpers');
const { cached, getPersisted, setPersisted } = require('../../utils/reportCache');
const { BadRequestError } = require('../../utils/errors');
const { resolveOutletTaxConfig } = require('../../utils/outlet');

/**
 * Resolve the bucketing timezone for an outlet's reports.
 * Prefers the Outlet.timezone column (schema default "Asia/Kolkata"); falls back
 * to DEFAULT_TZ (REPORT_TZ env or Asia/Kolkata) on any lookup failure so reports
 * never break on a missing/unseeded outlet. Result is validated via safeTz.
 * @param {object} prisma - Prisma client.
 * @param {string} outletId
 * @param {string} [tz] - Explicit override; if provided, skips the DB lookup.
 * @returns {Promise<string>} A safe IANA timezone name.
 */
async function resolveOutletTz(prisma, outletId, tz) {
  if (tz) return safeTz(tz);
  try {
    const outlet = await prisma.outlet.findUnique({
      where: { id: outletId }, select: { timezone: true },
    });
    return safeTz(outlet?.timezone);
  } catch (_) {
    return DEFAULT_TZ;
  }
}

/** Cache TTLs (seconds) tuned per report volatility. */
/**
 * Net collected for a set of payments (EOD definition): success/completed
 * tenders minus refunds, split payments bucketed by split leg, refunded
 * reversing rows netted into their method bucket, 'due' excluded.
 * Returns {cash,card,upi,other,total,gross,refunds} in major units.
 */
function netCollectedFromPayments(payments) {
  const buckets = { cash: 0, card: 0, upi: 0, other: 0 };
  let gross = 0; let refunds = 0;
  const add = (method, amt) => { buckets[classifyPaymentMethod(method)] += amt; };
  for (const pay of payments || []) {
    const amount = Number(pay.amount) || 0;
    const refund = Number(pay.refund_amount) || 0;
    if (pay.status === 'pending') continue; // due / uncollected
    if (pay.status === 'refunded') {
      const magnitude = refund > 0 ? refund : -amount;
      if (magnitude > 0) refunds += magnitude;
      add(pay.method, amount < 0 ? amount : -magnitude);
      continue;
    }
    if (pay.status !== 'success' && pay.status !== 'completed') continue;
    gross += amount;
    if (refund > 0) refunds += refund;
    const splits = (pay.splits || []).filter((x) => !x.is_deleted && x.status !== 'failed');
    if (String(pay.method || '').toLowerCase() === 'split' && splits.length) {
      const splitTotal = splits.reduce((a, x) => a + (Number(x.amount) || 0), 0);
      let remaining = refund;
      splits.forEach((sp, idx) => {
        const raw = Number(sp.amount) || 0;
        const share = idx === splits.length - 1 ? remaining
          : (splitTotal > 0 ? Math.round((raw / splitTotal) * refund * 100) / 100 : 0);
        remaining = Math.round((remaining - share) * 100) / 100;
        add(sp.method, raw - share);
      });
    } else {
      add(pay.method, amount - refund);
    }
  }
  const total = buckets.cash + buckets.card + buckets.upi + buckets.other;
  return {
    cash: round2(buckets.cash), card: round2(buckets.card),
    upi: round2(buckets.upi), other: round2(buckets.other),
    total: round2(total), gross: round2(gross), refunds: round2(refunds),
  };
}

/** Food/waste cost from the real stock ledger (consumption net of restock). */
async function stockLedgerCosts(prisma, outletId, from, to) {
  let foodCost = 0; let wasteValue = 0;
  try {
    const txns = await prisma.stockTransaction.findMany({
      where: {
        outlet_id: outletId, is_deleted: false,
        transaction_type: { in: ['consumption', 'restock', 'wastage'] },
        created_at: { gte: from, lt: to },
      },
      include: { inventory_item: { select: { cost_per_unit: true } } },
    });
    for (const t of txns) {
      const value = Number(t.quantity) * Number(t.inventory_item?.cost_per_unit || 0);
      if (t.transaction_type === 'wastage') wasteValue += -value;
      else foodCost += -value; // consumption qty<0 adds, restock qty>0 subtracts
    }
  } catch (_) { /* inventory ledger unavailable */ }
  return { foodCost: round2(foodCost), wasteValue: round2(wasteValue) };
}

const TTL = {
  SHORT: 5 * 60,   // live-ish reports (daily, hourly, dashboard-adjacent)
  MEDIUM: 10 * 60, // item/category/staff/franchise breakdowns
  LONG: 15 * 60,   // heavy historical reports (GST detailed, advanced)
};

/**
 * Generates a daily sales summary for an outlet.
 * @param {string} outletId - Outlet UUID
 * @param {string} date - Date string (YYYY-MM-DD)
 * @param {string} [tz] - Optional IANA timezone for day boundaries (defaults to the
 *   outlet's timezone, then DEFAULT_TZ). The `date` is interpreted as a local day.
 * @returns {Promise<object>} Daily sales summary
 */
async function getDailySales(outletId, date, tz) {
  const prisma = getDbClient();
  try {
    const outletTz = await resolveOutletTz(prisma, outletId, tz);
    const { start, end } = getDateRange(date, date, outletTz);
    // "Created in range" valid orders — drives counts, type/source splits, tax and
    // discount totals, and the "gross ordered" figure (unchanged report shape).
    const baseWhere = {
      outlet_id: outletId,
      is_deleted: false,
      created_at: { gte: start, lt: end },
      status: { notIn: ['cancelled', 'voided'] },
    };
    // M15: headline revenue must reconcile with EOD. EOD counts only PAID orders
    // by paid_at within the day, then subtracts refunds. Mirror that exactly here so
    // the owner sees ONE "today's revenue". (EOD: eod.service.js generateSnapshot.)
    const paidWhere = {
      outlet_id: outletId,
      is_deleted: false,
      is_paid: true,
      paid_at: { gte: start, lt: end },
    };

    return await cached(`daily-sales:${outletId}:${date}`, TTL.SHORT, async () => {
      const summary = {
        date,
        total_orders: 0,
        total_revenue: 0,
        gross_ordered_revenue: 0,
        total_tax: 0,
        total_discount: 0,
        by_type: { dine_in: 0, takeaway: 0, delivery: 0, online: 0, qr_order: 0 },
        by_source: { pos: 0, qr: 0, online: 0, kiosk: 0, app: 0 },
        by_payment: { cash: 0, card: 0, upi: 0, other: 0 },
        paid_orders: 0,
        unpaid_orders: 0,
        avg_order_value: 0,
      };

      // Aggregate order totals, type/source counts, and paid/unpaid splits in DB.
      const [totals, paidTotals, refundAgg, byType, bySource, paidGroups, paymentRows] = await Promise.all([
        prisma.order.aggregate({
          where: baseWhere,
          _count: { id: true },
          _sum: { grand_total: true, total_tax: true, discount_amount: true },
        }),
        // Collected revenue: paid orders by paid_at (EOD definition).
        prisma.order.aggregate({
          where: paidWhere,
          _count: { id: true },
          _sum: { grand_total: true, loyalty_discount: true },
        }),
        // Refunds in range (EOD nets these out of total_revenue): payments with a
        // positive refund. M6: net refunds by created_at — the SAME timestamp basis
        // EOD uses (eod.service.js) — so headline revenue reconciles with EOD
        // rather than drifting on payment.updated_at.
        prisma.payment.aggregate({
          where: {
            outlet_id: outletId,
            is_deleted: false,
            refund_amount: { gt: 0 },
            created_at: { gte: start, lt: end },
          },
          _sum: { refund_amount: true },
        }),
        prisma.order.groupBy({ by: ['order_type'], where: baseWhere, _count: { id: true } }),
        prisma.order.groupBy({ by: ['source'], where: baseWhere, _count: { id: true } }),
        prisma.order.groupBy({ by: ['is_paid'], where: baseWhere, _count: { id: true } }),
        // Money actually collected this day (payment-date basis, EOD
        // definition): split legs bucketed, refunds netted, due excluded.
        prisma.payment.findMany({
          where: {
            outlet_id: outletId,
            is_deleted: false,
            created_at: { gte: start, lt: end },
            status: { in: ['success', 'completed', 'refunded', 'pending'] },
          },
          include: { splits: { where: { is_deleted: false } } },
        }),
      ]);

      summary.total_orders = totals._count.id;
      // Headline revenue = net money collected (EOD definition). Paid-order
      // grand totals overstate it by loyalty discounts (never tendered) and
      // refunds, so derive it from the payment rows themselves.
      const net = netCollectedFromPayments(await dropMirroredRefunds(prisma, paymentRows));
      summary.total_revenue = net.total;
      summary.by_payment = { cash: net.cash, card: net.card, upi: net.upi, other: net.other };
      summary.refunds = net.refunds;
      summary.gross_collected = net.gross;
      // Gross ordered (formerly the headline) kept as a clearly separate field so
      // "ordered" vs "collected" stay distinguishable for the frontend.
      summary.gross_ordered_revenue = Number(totals._sum.grand_total || 0);
      summary.total_tax = Number(totals._sum.total_tax || 0);
      summary.total_discount = Number(totals._sum.discount_amount || 0);

      for (const g of byType) {
        summary.by_type[g.order_type] = (summary.by_type[g.order_type] || 0) + g._count.id;
      }
      for (const g of bySource) {
        summary.by_source[g.source] = (summary.by_source[g.source] || 0) + g._count.id;
      }
      for (const g of paidGroups) {
        if (g.is_paid) summary.paid_orders += g._count.id;
        else summary.unpaid_orders += g._count.id;
      }
      // AOV denominator = orders PAID this day (same basis as revenue),
      // not orders created this day that happen to be paid.
      const paidToday = paidTotals._count?.id || 0;
      summary.avg_order_value = paidToday > 0 ? round2(summary.total_revenue / paidToday) : 0;
      summary.total_revenue = round2(summary.total_revenue);
      summary.gross_ordered_revenue = round2(summary.gross_ordered_revenue);
      summary.total_tax = round2(summary.total_tax);

      return summary;
    });
  } catch (error) {
    logger.error('Get daily sales failed', { error: error.message });
    throw error;
  }
}

/**
 * Gets item-wise sales report (top sellers, revenue by item).
 * @param {string} outletId - Outlet UUID
 * @param {string} from - Start date
 * @param {string} to - End date
 * @param {number} [topN=20] - Number of top items
 * @returns {Promise<object>} Item-wise sales data
 */
async function getItemWiseSales(outletId, from, to, topN = 20) {
  const prisma = getDbClient();
  try {
    // H8: use centralized half-open [start, end) day boundaries (outlet tz) so a
    // single-day query (from == to) actually covers the whole local day instead of
    // matching only orders at exactly 00:00:00Z. Mirrors getDailySales.
    const outletTz = await resolveOutletTz(prisma, outletId);
    const { start, end } = getDateRange(from, to, outletTz);
    const orderWhere = {
      outlet_id: outletId,
      is_deleted: false,
      status: { notIn: ['cancelled', 'voided'] },
      created_at: { gte: start, lt: end },
    };

    return await cached(`item-wise:${outletId}:${from}:${to}:${topN}`, TTL.MEDIUM, async () => {
      // Push the per-item reduction into the DB. group by (menu_item_id, name) to
      // keep the original behaviour where differing names share a menu_item_id
      // would produce separate rows — matching the legacy Map keyed by menu_item_id
      // requires re-merging by id below.
      const grouped = await prisma.orderItem.groupBy({
        by: ['menu_item_id', 'name'],
        where: { is_deleted: false, order: orderWhere },
        _sum: { quantity: true, item_total: true, item_tax: true },
        _count: { id: true },
      });

      // Re-merge by menu_item_id (legacy keyed the Map on menu_item_id alone, taking
      // the first-seen name).
      const itemMap = new Map();
      let totalItemsSold = 0;
      let totalRevenue = 0;
      for (const g of grouped) {
        const qty = g._sum.quantity || 0;
        const rev = Number(g._sum.item_total || 0);
        const tax = Number(g._sum.item_tax || 0);
        totalItemsSold += qty;
        totalRevenue += rev;
        const existing = itemMap.get(g.menu_item_id) || {
          menu_item_id: g.menu_item_id, name: g.name,
          total_quantity: 0, total_revenue: 0, total_tax: 0, order_count: 0,
        };
        existing.total_quantity += qty;
        existing.total_revenue += rev;
        existing.total_tax += tax;
        existing.order_count += g._count.id;
        itemMap.set(g.menu_item_id, existing);
      }

      const items = Array.from(itemMap.values())
        .sort((a, b) => b.total_revenue - a.total_revenue)
        .slice(0, topN)
        .map((item) => ({
          ...item,
          total_revenue: round2(item.total_revenue),
          total_tax: round2(item.total_tax),
          avg_price: item.total_quantity > 0 ? round2(item.total_revenue / item.total_quantity) : 0,
        }));

      return {
        period: { from, to },
        total_items_sold: totalItemsSold,
        total_revenue: round2(totalRevenue),
        items,
      };
    });
  } catch (error) {
    logger.error('Get item-wise sales failed', { error: error.message });
    throw error;
  }
}

/**
 * Gets revenue trend report (daily/weekly/monthly).
 * @param {string} outletId - Outlet UUID
 * @param {string} from - Start date
 * @param {string} to - End date
 * @returns {Promise<object[]>} Array of daily revenue data points
 */
async function getRevenueTrend(outletId, from, to) {
  const prisma = getDbClient();
  try {
    // Guard: coerce/validate the range up front. Without this, an omitted from/to
    // made new Date(undefined).toISOString() throw a RangeError in the cache key,
    // which the global handler surfaced as HTTP 500 (and Prisma would then reject
    // the Invalid Date). Return a clean 400 instead.
    const fromDate = new Date(from);
    const toDate = new Date(to);
    if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
      throw new BadRequestError('from and to are required (YYYY-MM-DD)');
    }
    return await cached(`revenue-trend:${outletId}:${fromDate.toISOString()}:${toDate.toISOString()}`, TTL.SHORT, async () => {
    const summaries = await prisma.dailySummary.findMany({
      where: {
        outlet_id: outletId,
        summary_date: { gte: fromDate, lte: toDate },
      },
      orderBy: { summary_date: 'asc' },
    });

    return summaries.map((s) => ({
      date: s.summary_date,
      orders: s.total_orders,
      revenue: Number(s.total_revenue),
      tax: Number(s.total_tax),
      discount: Number(s.total_discount),
      dine_in: s.dine_in_orders,
      takeaway: s.takeaway_orders,
      delivery: s.delivery_orders,
      online: s.online_orders,
      avg_order_value: Number(s.avg_order_value) || (s.total_orders > 0 ? round2(Number(s.total_revenue) / s.total_orders) : 0),
    }));
    });
  } catch (error) {
    logger.error('Get revenue trend failed', { error: error.message });
    throw error;
  }
}

/**
 * Gets a dashboard summary with key KPIs for today.
 * @param {string} outletId - Outlet UUID
 * @returns {Promise<object>} Dashboard data
 */
async function getDashboard(outletId) {
  const prisma = getDbClient();
  try {
    // Outlet-local day windows (was server-local: on a UTC server an IST
    // outlet's dashboard dropped 00:00-05:30 orders into "yesterday").
    const outletTz = await resolveOutletTz(prisma, outletId);
    const todayKey = dayKeyInTz(new Date(), outletTz);
    const yKey = dayKeyInTz(new Date(Date.now() - 86400000), outletTz);
    const { start: today, end: tomorrow } = getDateRange(todayKey, todayKey, outletTz);
    const { start: yesterday } = getDateRange(yKey, yKey, outletTz);

    const [todayOrders, yesterdayOrders, activeTables, pendingKots, runningActive, openBills, todayPayments, yesterdayPayments] = await Promise.all([
      prisma.order.findMany({
        where: {
          outlet_id: outletId, is_deleted: false,
          created_at: { gte: today, lt: tomorrow },
          status: { notIn: ['cancelled', 'voided', 'pending'] },
        },
      }),
      prisma.order.findMany({
        where: {
          outlet_id: outletId, is_deleted: false,
          created_at: { gte: yesterday, lt: today },
          status: { notIn: ['cancelled', 'voided', 'pending'] },
        },
      }),
      prisma.table.count({
        where: { outlet_id: outletId, status: 'occupied', is_deleted: false },
      }),
      prisma.kOT.count({
        where: { outlet_id: outletId, status: { in: ['pending', 'preparing'] }, is_deleted: false },
      }),
      // All ACTIVE orders (matches the Live Orders screen). Keep this in sync with the
      // running=true rule in orders/order.service.js listOrders:
      //   • terminal states (completed/refunded/cancelled/voided) are excluded up front
      //   • takeaway/delivery → active until the kitchen serves/picks up (payment-independent)
      //   • dine-in & other   → active until paid AND kitchen-served
      prisma.order.count({
        where: {
          outlet_id: outletId, is_deleted: false,
          status: { notIn: ['cancelled', 'voided', 'completed', 'refunded'] },
          OR: [
            {
              order_type: { in: ['takeaway', 'delivery'] },
              OR: [
                { kots: { some: { is_deleted: false, status: { notIn: ['served', 'completed'] } } } },
                { AND: [{ is_paid: false }, { kots: { none: { is_deleted: false } } }] },
              ],
            },
            {
              order_type: { notIn: ['takeaway', 'delivery'] },
              OR: [
                { is_paid: false },
                { kots: { some: { is_deleted: false, status: { notIn: ['served', 'completed'] } } } },
              ],
            },
          ],
        },
      }),
      // UNPAID open bills (matches the Collect Payments popup) — what's collectable.
      prisma.order.count({
        where: {
          outlet_id: outletId, is_deleted: false, is_paid: false,
          status: { in: ['created', 'confirmed', 'held', 'billed', 'ready'] },
        },
      }),
      // Net collected (EOD definition) for today / yesterday.
      prisma.payment.findMany({
        where: { outlet_id: outletId, is_deleted: false, created_at: { gte: today, lt: tomorrow }, status: { in: ['success', 'completed', 'refunded', 'pending'] } },
        include: { splits: { where: { is_deleted: false } } },
      }),
      prisma.payment.findMany({
        where: { outlet_id: outletId, is_deleted: false, created_at: { gte: yesterday, lt: today }, status: { in: ['success', 'completed', 'refunded', 'pending'] } },
        include: { splits: { where: { is_deleted: false } } },
      }),
    ]);

    // Revenue = net money collected today (EOD definition: tenders minus
    // refunds, loyalty discounts never tendered). Paid-order grand totals
    // overstated it and disagreed with EOD/daily-sales.
    const todayPaid = todayOrders.filter((o) => o.is_paid);
    const todayRevenue = netCollectedFromPayments(await dropMirroredRefunds(prisma, todayPayments)).total;
    // Open tabs value = sum of grand_total for unpaid running orders.
    // Lets the dashboard explain "$0 revenue but 3 orders" → "$220 pending in 3 open tabs".
    const todayOpenTabs = todayOrders.filter((o) => !o.is_paid && o.status !== 'cancelled' && o.status !== 'voided');
    const todayOpenTabsValue = todayOpenTabs.reduce((sum, o) => sum + Number(o.grand_total), 0);
    // Gross = paid + open. Useful for projecting end-of-day cash position.
    const todayGrossRevenue = todayRevenue + todayOpenTabsValue;
    const yesterdayRevenue = netCollectedFromPayments(await dropMirroredRefunds(prisma, yesterdayPayments)).total;
    const revenueGrowth = yesterdayRevenue > 0
      ? Math.round(((todayRevenue - yesterdayRevenue) / yesterdayRevenue) * 10000) / 100
      : 0;

    const totalTables = await prisma.table.count({
      where: { outlet_id: outletId, is_deleted: false },
    });

    return {
      today: {
        orders: todayOrders.length,
        revenue: Math.round(todayRevenue * 100) / 100,
        avg_order_value: todayPaid.length > 0
          ? Math.round((todayRevenue / todayPaid.length) * 100) / 100
          : 0,
        paid_orders: todayPaid.length,
        // Match the Live Orders page exactly (status in created/confirmed/held/billed).
        // The old "!is_paid && status !== 'cancelled'" also counted voided orders (voided
        // is not 'cancelled') and online 'pending' tickets, so the dashboard read one (or
        // more) higher than the Live Orders list.
        running_orders: runningActive,   // Live Orders count (active, any type/payment)
        open_bills: openBills,            // Collect Payments count (unpaid, collectable)
        // New fields — explain the "orders > 0 but revenue = 0" case clearly:
        open_tabs_value: Math.round(todayOpenTabsValue * 100) / 100,
        gross_revenue:   Math.round(todayGrossRevenue * 100) / 100,
      },
      comparison: {
        yesterday_revenue: Math.round(yesterdayRevenue * 100) / 100,
        yesterday_orders: yesterdayOrders.length,
        revenue_growth_pct: revenueGrowth,
      },
      live: {
        active_tables: activeTables,
        total_tables: totalTables,
        occupancy_pct: totalTables > 0 ? Math.round((activeTables / totalTables) * 100) : 0,
        pending_kots: pendingKots,
      },
    };
  } catch (error) {
    logger.error('Get dashboard failed', { error: error.message });
    throw error;
  }
}

/**
 * Gets hourly revenue breakdown for a date.
 * @param {string} outletId - Outlet UUID
 * @param {string} date - Date string
 * @param {string} [tz] - Optional IANA timezone (defaults to the outlet's timezone,
 *   then DEFAULT_TZ). Both the day window and the hour buckets use this zone.
 * @returns {Promise<object[]>}
 */
async function getHourlyBreakdown(outletId, date, tz) {
  const prisma = getDbClient();
  const outletTz = await resolveOutletTz(prisma, outletId, tz);
  const { start, end } = getDateRange(date, date, outletTz);

  return await cached(`hourly:${outletId}:${date}:${outletTz}`, TTL.SHORT, async () => {
    // Hour buckets are computed in the outlet timezone (`outletTz`) so an order at
    // 00:15 IST lands in hour 0 of the correct local day, not shifted by the
    // server/UTC clock. We select only created_at + grand_total (no nested
    // includes) and bucket in JS via hourInTz, which is DST-aware.
    const orders = await prisma.order.findMany({
      where: {
        outlet_id: outletId, is_deleted: false,
        created_at: { gte: start, lt: end },
        status: { notIn: ['cancelled', 'voided'] },
      },
      select: { created_at: true, grand_total: true },
    });

    const hourly = Array.from({ length: 24 }, (_, i) => ({
      hour: i, orders: 0, revenue: 0,
    }));

    for (const order of orders) {
      const hour = hourInTz(order.created_at, outletTz);
      if (hour === null) continue; // skip rows with invalid timestamps
      hourly[hour].orders++;
      hourly[hour].revenue += Number(order.grand_total);
    }

    return hourly.map((h) => ({ ...h, revenue: round2(h.revenue) }));
  });
}

async function getCategoryWiseSales(outletId, from, to) {
  const prisma = getDbClient();
  // M14: centralized half-open [start, end) day boundaries (outlet tz) fix the
  // single-day off-by-one; defaults to today when bounds are omitted.
  const outletTz = await resolveOutletTz(prisma, outletId);
  const { start, end } = getDateRange(from, to, outletTz);

  return await cached(`category-wise:${outletId}:${from || 'd'}:${to || 'd'}`, TTL.MEDIUM, async () => {
    // Push the per-item revenue sum to the DB, then roll up to category in JS
    // using a single id→category lookup. M14: exclude voided/cancelled and
    // soft-deleted orders/items so the totals match getDailySales' valid-order set.
    const grouped = await prisma.orderItem.groupBy({
      by: ['menu_item_id'],
      where: {
        is_deleted: false,
        order: {
          outlet_id: outletId,
          is_deleted: false,
          status: { notIn: ['cancelled', 'voided'] },
          created_at: { gte: start, lt: end },
        },
      },
      _sum: { item_total: true },
    });

    const ids = grouped.map((g) => g.menu_item_id);
    const menuItems = ids.length
      ? await prisma.menuItem.findMany({
          where: { id: { in: ids } },
          select: { id: true, category: { select: { name: true } } },
        })
      : [];
    const catById = {};
    for (const m of menuItems) catById[m.id] = m.category?.name || 'Uncategorised';

    const categories = {};
    for (const g of grouped) {
      const cat = catById[g.menu_item_id] || 'Uncategorised';
      if (!categories[cat]) categories[cat] = 0;
      categories[cat] += Number(g._sum.item_total || 0);
    }
    return Object.keys(categories).map(k => ({ category: k, revenue: round2(categories[k]) })).sort((a, b) => b.revenue - a.revenue);
  });
}

async function getGstReport(outletId, from, to, tz) {
  const prisma = getDbClient();
  const outletTz = await resolveOutletTz(prisma, outletId, tz);
  // H6: use the shared half-open [start, end) day boundaries in the outlet tz
  // (mirrors getDailySales/getItemWiseSales). The old manual fromDate/toDate UTC
  // math truncated the last LOCAL day, so "Today" was empty for IST/AU outlets.
  const { start, end } = getDateRange(from, to, outletTz);

  return await cached(`gst-report:${outletId}:${from || 'd'}:${to || 'd'}:${outletTz}`, TTL.MEDIUM, async () => {
    // Aggregate subtotal/total_tax per LOCAL calendar day directly in Postgres.
    // created_at is timestamptz; `AT TIME ZONE 'UTC' AT TIME ZONE $tz` yields the
    // outlet's local wall-clock time, so day keys match the outlet's day cut-offs
    // (e.g. IST midnight) rather than UTC. tz is bound as a parameter (no string
    // interpolation) and resolveOutletTz/safeTz validate it.
    const rows = await prisma.$queryRaw`
      SELECT to_char((created_at AT TIME ZONE ${outletTz})::date, 'YYYY-MM-DD') AS date,
             COALESCE(SUM(subtotal - COALESCE(discount_amount, 0)), 0)  AS taxable,
             COALESCE(SUM(cgst), 0) AS cgst,
             COALESCE(SUM(sgst), 0) AS sgst,
             COALESCE(SUM(igst), 0) AS igst,
             COALESCE(SUM(total_tax), 0) AS total_tax
      FROM orders
      WHERE outlet_id = ${outletId}::uuid
        AND is_deleted = false
        AND status NOT IN ('cancelled', 'voided')
        AND created_at >= ${start}
        AND created_at < ${end}
      GROUP BY 1
      ORDER BY 1
    `;

    return rows.map((r) => ({
      date: r.date,
      taxable: round2(Number(r.taxable)),
      cgst: round2(Number(r.cgst)),
      sgst: round2(Number(r.sgst)),
      igst: round2(Number(r.igst)),
      total_tax: round2(Number(r.total_tax)),
    }));
  });
}

async function getStaffPerformance(outletId, from, to, tz) {
  const prisma = getDbClient();
  // Use the shared half-open [start, end) day boundaries in the outlet tz. The old
  // `lte: toDate` where an explicit YYYY-MM-DD `to` parsed to 00:00:00Z excluded the
  // ENTIRE final day, so single-day / last-day queries returned near-zero rows.
  // Mirrors getGstReport/getItemWiseSales.
  const outletTz = await resolveOutletTz(prisma, outletId, tz);
  const { start, end } = getDateRange(from, to, outletTz);

  return await cached(`staff-perf:${outletId}:${from || 'd'}:${to || 'd'}:${outletTz}`, TTL.MEDIUM, async () => {
    const where = { outlet_id: outletId, is_deleted: false, status: { notIn: ['cancelled', 'voided'] }, created_at: { gte: start, lt: end } };

    // Aggregate orders/revenue/discounts per staff_id in the DB.
    // (status excludes 'voided', so the legacy void branch was dead → voids = 0,
    // preserved below.)
    const grouped = await prisma.order.groupBy({
      by: ['staff_id'],
      where,
      _count: { id: true },
      _sum: { grand_total: true, discount_amount: true },
    });

    // Resolve staff names for the grouped ids.
    const ids = grouped.map((g) => g.staff_id).filter(Boolean);
    const users = ids.length
      ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, full_name: true } })
      : [];
    const nameById = {};
    for (const u of users) nameById[u.id] = u.full_name;

    // Merge by resolved staff name (null staff_id → 'Self Order / POS'); names can
    // collapse multiple ids, matching the original Map keyed on full_name.
    const staffMap = {};
    for (const g of grouped) {
      const staffName = (g.staff_id && nameById[g.staff_id]) || 'Self Order / POS';
      if (!staffMap[staffName]) staffMap[staffName] = { name: staffName, orders: 0, revenue: 0, discounts: 0, voids: 0 };
      staffMap[staffName].orders += g._count.id;
      staffMap[staffName].revenue += Number(g._sum.grand_total || 0);
      staffMap[staffName].discounts += Number(g._sum.discount_amount || 0);
    }
    return Object.values(staffMap).sort((a,b)=>b.revenue - a.revenue);
  });
}

async function getTopSellingItems(outletId, limit = 5) {
  const prisma = getDbClient();
  try {
    const outletTz = await resolveOutletTz(prisma, outletId);
    const todayKey = dayKeyInTz(new Date(), outletTz);
    const monthKey = todayKey.slice(0, 7);
    const { start: firstDay } = getDateRange(`${monthKey}-01`, `${monthKey}-01`, outletTz);

    return await cached(`top-selling:${outletId}:${limit}:${monthKey}`, TTL.SHORT, async () => {
    const items = await prisma.orderItem.groupBy({
      by: ['menu_item_id', 'name'],
      where: {
        is_deleted: false,
        order: { 
          outlet_id: outletId, 
          is_deleted: false, 
          created_at: { gte: firstDay }, 
          status: { notIn: ['cancelled', 'voided'] } 
        }
      },
      _sum: { quantity: true, item_total: true },
      orderBy: { _sum: { quantity: 'desc' } },
      take: limit
    });

    const menuRows = items.length ? await prisma.menuItem.findMany({
      where: { id: { in: items.map((i) => i.menu_item_id) } },
      select: { id: true, category: { select: { name: true } } },
    }) : [];
    const catById = {};
    for (const m of menuRows) catById[m.id] = m.category?.name || 'Uncategorised';
    return items.map(i => ({
      menu_item_id: i.menu_item_id,
      name: i.name,
      count: i._sum.quantity || 0,
      revenue: round2(Number(i._sum.item_total || 0)),
      category: catById[i.menu_item_id] || 'Uncategorised'
    }));
    });
  } catch (error) {
    logger.error('Get top selling items failed', { error: error.message });
    throw error;
  }
}

/**
 * Detailed GST report with rate-wise, daily, and HSN breakdown.
 * @param {string} outletId
 * @param {string} from
 * @param {string} to
 */
async function getGstDetailedReport(outletId, from, to, tz) {
  const prisma = getDbClient();
  try {
    const outletTz = await resolveOutletTz(prisma, outletId, tz);
    // Outlet-local half-open day range (was UTC-midnight `from`, which
    // dropped 00:00-05:30 IST orders from GST/GSTR reports).
    const { start: fromDate, end: toExclusive } = getDateRange(from, to, outletTz);

    return await cached(`gst-detailed:${outletId}:${from || 'd'}:${to || 'd'}:${outletTz}`, TTL.LONG, async () => {
    const orders = await prisma.order.findMany({
      where: {
        outlet_id: outletId,
        is_deleted: false,
        status: { notIn: ['cancelled', 'voided'] },
        created_at: { gte: fromDate, lt: toExclusive },
      },
      include: {
        order_items: {
          where: { is_deleted: false },
          select: {
            quantity: true,
            item_total: true,
            item_tax: true,
            gst_rate: true,
            name: true,
            menu_item: { select: { hsn_code: true, name: true } },
          },
        },
      },
    });

    // Daily register
    const dailyMap = {};
    // Rate-wise map
    const rateMap = {};
    // HSN map
    const hsnMap = {};

    let totalTaxable = 0, totalCgst = 0, totalSgst = 0, totalIgst = 0, totalTax = 0;
    // B2B (buyer GSTIN captured) vs B2C split for GSTR-1: B2B supplies must
    // not be reported as B2C Small.
    const b2b = { order_count: 0, taxable: 0, cgst: 0, sgst: 0, igst: 0, total_tax: 0, grand_total: 0 };
    const b2csRateMap = {};

    for (const order of orders) {
      // Bucket on the outlet-local day (was UTC via toISOString) so the daily
      // register matches the outlet's calendar day cut-offs.
      const dateStr = dayKeyInTz(order.created_at, outletTz);
      if (!dateStr) continue; // skip invalid timestamps
      if (!dailyMap[dateStr]) {
        dailyMap[dateStr] = { date: dateStr, order_count: 0, gross_revenue: 0, discount: 0, taxable: 0, cgst: 0, sgst: 0, igst: 0, total_tax: 0, grand_total: 0 };
      }

      const gross = Number(order.subtotal || 0);
      const discount = Number(order.discount_amount || 0);
      const tax = Number(order.total_tax || 0);
      const cgst = Number(order.cgst || tax / 2);
      const sgst = Number(order.sgst || tax / 2);
      const igst = Number(order.igst || 0);
      const taxable = gross - discount;
      const grand = Number(order.grand_total || 0);

      dailyMap[dateStr].order_count++;
      dailyMap[dateStr].gross_revenue += gross;
      dailyMap[dateStr].discount += discount;
      dailyMap[dateStr].taxable += taxable;
      dailyMap[dateStr].cgst += cgst;
      dailyMap[dateStr].sgst += sgst;
      dailyMap[dateStr].igst += igst;
      dailyMap[dateStr].total_tax += tax;
      dailyMap[dateStr].grand_total += grand;

      totalTaxable += taxable;
      totalCgst += cgst;
      totalSgst += sgst;
      totalIgst += igst;
      totalTax += tax;
      const isB2b = !!(order.buyer_gstin && String(order.buyer_gstin).trim());
      if (isB2b) {
        b2b.order_count += 1; b2b.taxable += taxable; b2b.cgst += cgst;
        b2b.sgst += sgst; b2b.igst += igst; b2b.total_tax += tax; b2b.grand_total += grand;
      }

      // M43: interstate orders carry the whole GST as IGST (cgst=sgst=0 on the
      // order). Attribute this order's item_tax to the igst bucket per rate/HSN
      // instead of splitting it 50/50 into cgst/sgst, so the rate-wise/HSN tables
      // reflect interstate tax correctly.
      const isInterstate = igst > 0;

      // Rate-wise from items. Item rows are pre-discount; allocate the
      // order discount (and the resulting tax) pro-rata so rate/HSN totals
      // foot to the order totals instead of overstating taxable by the
      // discount amount.
      const itemGrossSum = order.order_items.reduce((a, i) => a + (Number(i.item_total) || 0), 0);
      const itemTaxSum = order.order_items.reduce((a, i) => a + (Number(i.item_tax) || 0), 0);
      const taxableRatio = itemGrossSum > 0 ? taxable / itemGrossSum : 1;
      const taxRatio = itemTaxSum > 0 ? tax / itemTaxSum : 1;
      for (const item of order.order_items) {
        const rate = Number(item.gst_rate || 0);
        const itemTax = (Number(item.item_tax || 0)) * taxRatio;
        const itemTaxable = (Number(item.item_total || 0)) * taxableRatio;
        const itemCgst = isInterstate ? 0 : itemTax / 2;
        const itemSgst = isInterstate ? 0 : itemTax / 2;
        const itemIgst = isInterstate ? itemTax : 0;

        if (!rateMap[rate]) {
          // M42: order_count was incremented per line item (inflated). Track a Set
          // of order ids and emit its size as order_count below.
          rateMap[rate] = { rate, order_count: 0, taxable: 0, cgst: 0, sgst: 0, igst: 0, total_tax: 0, _orderIds: new Set() };
        }
        rateMap[rate]._orderIds.add(order.id);
        rateMap[rate].taxable += itemTaxable;
        rateMap[rate].cgst += itemCgst;
        rateMap[rate].sgst += itemSgst;
        rateMap[rate].igst += itemIgst;
        rateMap[rate].total_tax += itemTax;
        if (!isB2b) {
          if (!b2csRateMap[rate]) b2csRateMap[rate] = { rate, taxable: 0, cgst: 0, sgst: 0, igst: 0, total_tax: 0 };
          b2csRateMap[rate].taxable += itemTaxable;
          b2csRateMap[rate].cgst += itemCgst;
          b2csRateMap[rate].sgst += itemSgst;
          b2csRateMap[rate].igst += itemIgst;
          b2csRateMap[rate].total_tax += itemTax;
        }

        // HSN
        const hsnCode = item.menu_item?.hsn_code || null;
        const hsnKey = hsnCode || `NO_HSN_${rate}`;
        if (!hsnMap[hsnKey]) {
          hsnMap[hsnKey] = {
            hsn_code: hsnCode,
            description: item.menu_item?.name || item.name,
            _names: new Set([item.menu_item?.name || item.name]),
            gst_rate: rate,
            total_qty: 0,
            taxable: 0,
            cgst: 0,
            sgst: 0,
            igst: 0,
            total_tax: 0,
          };
        }
        hsnMap[hsnKey]._names.add(item.menu_item?.name || item.name);
        hsnMap[hsnKey].total_qty += item.quantity;
        hsnMap[hsnKey].taxable += itemTaxable;
        hsnMap[hsnKey].cgst += itemCgst;
        hsnMap[hsnKey].sgst += itemSgst;
        hsnMap[hsnKey].igst += itemIgst;
        hsnMap[hsnKey].total_tax += itemTax;
      }
    }

    const round2 = (n) => Math.round(n * 100) / 100;

    const daily = Object.values(dailyMap)
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((d) => ({
        ...d,
        gross_revenue: round2(d.gross_revenue),
        discount: round2(d.discount),
        taxable: round2(d.taxable),
        cgst: round2(d.cgst),
        sgst: round2(d.sgst),
        igst: round2(d.igst),
        total_tax: round2(d.total_tax),
        grand_total: round2(d.grand_total),
      }));

    const by_rate = Object.values(rateMap)
      .sort((a, b) => a.rate - b.rate)
      .map(({ _orderIds, ...r }) => ({
        ...r,
        order_count: _orderIds.size, // M42: distinct orders, not line items
        taxable: round2(r.taxable),
        cgst: round2(r.cgst),
        sgst: round2(r.sgst),
        igst: round2(r.igst),
        total_tax: round2(r.total_tax),
      }));

    const hsn = Object.values(hsnMap)
      .sort((a, b) => b.taxable - a.taxable)
      .map(({ _names, ...h }) => ({
        ...h,
        description: _names.size > 1 ? 'Restaurant services (multiple items)' : h.description,
        taxable: round2(h.taxable),
        cgst: round2(h.cgst),
        sgst: round2(h.sgst),
        igst: round2(h.igst),
        total_tax: round2(h.total_tax),
      }));

    return {
      period: { from, to },
      totals: {
        order_count: orders.length,
        taxable: round2(totalTaxable),
        cgst: round2(totalCgst),
        sgst: round2(totalSgst),
        igst: round2(totalIgst),
        total_tax: round2(totalTax),
      },
      daily,
      by_rate,
      hsn,
      b2b: {
        order_count: b2b.order_count,
        taxable: round2(b2b.taxable), cgst: round2(b2b.cgst), sgst: round2(b2b.sgst),
        igst: round2(b2b.igst), total_tax: round2(b2b.total_tax),
        grand_total: round2(b2b.grand_total),
      },
      b2cs_by_rate: Object.values(b2csRateMap).sort((a, b) => a.rate - b.rate).map((r) => ({
        rate: r.rate, taxable: round2(r.taxable), cgst: round2(r.cgst),
        sgst: round2(r.sgst), igst: round2(r.igst), total_tax: round2(r.total_tax),
      })),
    };
    });
  } catch (error) {
    logger.error('Get GST detailed report failed', { error: error.message });
    throw error;
  }
}

/**
 * Generate GST export CSV (GSTR-1, GSTR-3B summary, HSN, rate-wise).
 */
async function exportGstCsv(outletId, from, to, type = 'gstr1', tz) {
  const data = await getGstDetailedReport(outletId, from, to, tz);

  let csv = '';
  const fmt = (n) => Number(n || 0).toFixed(2);

  if (type === 'gstr1') {
    csv += 'GSTR-1 - Daily GST Register\n';
    csv += `Period: ${from} to ${to}\n\n`;
    csv += 'Date,Orders,Gross Revenue,Discount,Taxable Value,CGST,SGST,IGST,Total Tax,Grand Total\n';
    for (const row of data.daily) {
      csv += `${row.date},${row.order_count},${fmt(row.gross_revenue)},${fmt(row.discount)},${fmt(row.taxable)},${fmt(row.cgst)},${fmt(row.sgst)},${fmt(row.igst)},${fmt(row.total_tax)},${fmt(row.grand_total)}\n`;
    }
    csv += `\nTOTAL,${data.totals.order_count},,,"${fmt(data.totals.taxable)}","${fmt(data.totals.cgst)}","${fmt(data.totals.sgst)}","${fmt(data.totals.igst)}","${fmt(data.totals.total_tax)}"\n`;
  } else if (type === 'gstr3b') {
    csv += 'GSTR-3B Summary\n';
    csv += `Period: ${from} to ${to}\n\n`;
    csv += 'GST Rate (%),Total Orders,Taxable Amount,CGST,SGST,IGST,Total Tax\n';
    for (const row of data.by_rate) {
      csv += `${row.rate},${row.order_count},${fmt(row.taxable)},${fmt(row.cgst)},${fmt(row.sgst)},${fmt(row.igst)},${fmt(row.total_tax)}\n`;
    }
    csv += `\nGrand Total,${data.totals.order_count},${fmt(data.totals.taxable)},${fmt(data.totals.cgst)},${fmt(data.totals.sgst)},${fmt(data.totals.igst)},${fmt(data.totals.total_tax)}\n`;
  } else if (type === 'hsn') {
    csv += 'HSN-wise Summary (GSTR-1 Table 12)\n';
    csv += `Period: ${from} to ${to}\n\n`;
    csv += 'HSN Code,Description,UOM,Total Qty,GST Rate (%),Taxable Value,CGST,SGST,IGST,Total Tax\n';
    for (const row of data.hsn) {
      csv += `"${row.hsn_code || 'N/A'}","${(row.description || '').replace(/"/g, '""')}",NOS,${row.total_qty},${row.gst_rate},${fmt(row.taxable)},${fmt(row.cgst)},${fmt(row.sgst)},${fmt(row.igst)},${fmt(row.total_tax)}\n`;
    }
  } else if (type === 'rate_wise') {
    csv += 'Rate-wise GST Summary\n';
    csv += `Period: ${from} to ${to}\n\n`;
    csv += 'GST Rate (%),Orders,Taxable Amount,CGST,SGST,IGST,Total Tax\n';
    for (const row of data.by_rate) {
      csv += `${row.rate},${row.order_count},${fmt(row.taxable)},${fmt(row.cgst)},${fmt(row.sgst)},${fmt(row.igst)},${fmt(row.total_tax)}\n`;
    }
  }

  return csv;
}

/**
 * Franchise KPIs — revenue, covers, avg check, with WoW/MoM growth.
 * @param {string} outletId
 * @param {string} from - YYYY-MM-DD
 * @param {string} to - YYYY-MM-DD
 */
async function getFranchiseKPIs(outletId, from, to) {
  const prisma = getDbClient();
  const outletTz = await resolveOutletTz(prisma, outletId);
  const { start: fromDate, end: toExclusive } = getDateRange(from, to, outletTz);
  const toDate = new Date(toExclusive.getTime() - 1);

  return await cached(`franchise-kpis:${outletId}:${from || 'd'}:${to || 'd'}`, TTL.MEDIUM, async () => {
  // Current period — only paid orders for revenue
  const orders = await prisma.order.findMany({
    where: { outlet_id: outletId, is_deleted: false, is_paid: true, status: { notIn: ['cancelled', 'voided'] }, created_at: { gte: fromDate, lte: toDate } },
    include: { order_items: true },
  });

  // Net collected basis: grand totals minus loyalty (never tendered) minus
  // refunds recorded in the period.
  const periodPayments = await prisma.payment.findMany({
    where: { outlet_id: outletId, is_deleted: false, created_at: { gte: fromDate, lt: toExclusive }, status: { in: ['success', 'completed', 'refunded', 'pending'] } },
    include: { splits: { where: { is_deleted: false } } },
  });
  const revenue = netCollectedFromPayments(await dropMirroredRefunds(prisma, periodPayments)).total;
  const covers = orders.reduce((s, o) => s + (o.covers || 1), 0);
  const total_orders = orders.length;
  const avg_check = total_orders > 0 ? revenue / total_orders : 0;
  const total_items_sold = orders.reduce((s, o) => s + o.order_items.reduce((ss, i) => ss + i.quantity, 0), 0);

  // Previous period (same duration)
  const duration = toDate - fromDate;
  const prevTo = new Date(fromDate - 1);
  const prevFrom = new Date(prevTo - duration);
  const prevOrders = await prisma.order.findMany({
    where: { outlet_id: outletId, is_deleted: false, is_paid: true, status: { notIn: ['cancelled', 'voided'] }, created_at: { gte: prevFrom, lte: prevTo } },
  });
  const prevRevenue = prevOrders.reduce((s, o) => s + Number(o.grand_total), 0);
  const prevOrderCount = prevOrders.length;

  const revenueGrowth = prevRevenue > 0 ? ((revenue - prevRevenue) / prevRevenue) * 100 : null;
  const ordersGrowth = prevOrderCount > 0 ? ((total_orders - prevOrderCount) / prevOrderCount) * 100 : null;

  // Inventory cost data for food cost %
  const { foodCost: food_cost, wasteValue: waste_value } =
    await stockLedgerCosts(prisma, outletId, fromDate, toExclusive);

  const food_cost_pct = revenue > 0 ? (food_cost / revenue) * 100 : 0;
  const waste_pct = revenue > 0 ? (waste_value / revenue) * 100 : 0;
  const gross_margin_pct = revenue > 0 ? ((revenue - food_cost) / revenue) * 100 : 0;

  return {
    revenue: Math.round(revenue * 100) / 100,
    total_orders,
    covers,
    avg_check: Math.round(avg_check * 100) / 100,
    total_items_sold,
    revenue_growth: revenueGrowth !== null ? Math.round(revenueGrowth * 10) / 10 : null,
    orders_growth: ordersGrowth !== null ? Math.round(ordersGrowth * 10) / 10 : null,
    food_cost: Math.round(food_cost * 100) / 100,
    food_cost_pct: Math.round(food_cost_pct * 10) / 10,
    waste_value: Math.round(waste_value * 100) / 100,
    waste_pct: Math.round(waste_pct * 10) / 10,
    gross_margin_pct: Math.round(gross_margin_pct * 10) / 10,
  };
  });
}

/**
 * Inventory valuation — total stock value by category.
 * @param {string} outletId
 */
async function getInventoryValuation(outletId) {
  const prisma = getDbClient();
  try {
    return await cached(`inventory-valuation:${outletId}`, TTL.SHORT, async () => {
    const items = await prisma.inventoryItem.findMany({
      where: { outlet_id: outletId, is_deleted: false },
      select: {
        id: true, name: true, category: true, cost_per_unit: true, unit: true,
        // current_stock lives on the related InventoryStock row, not on the item.
        stock: { where: { is_deleted: false }, select: { current_stock: true } },
      },
    });

    const byCategory = {};
    let totalValue = 0;
    for (const item of items) {
      const currentStock = (item.stock || []).reduce((s, st) => s + Number(st.current_stock), 0);
      const value = currentStock * Number(item.cost_per_unit);
      totalValue += value;
      if (!byCategory[item.category]) byCategory[item.category] = { category: item.category, value: 0, count: 0 };
      byCategory[item.category].value += value;
      byCategory[item.category].count++;
    }

    return {
      total_value: Math.round(totalValue * 100) / 100,
      total_items: items.length,
      by_category: Object.values(byCategory).map(c => ({ ...c, value: Math.round(c.value * 100) / 100 })),
    };
    });
  } catch (_) {
    return { total_value: 0, total_items: 0, by_category: [] };
  }
}

/**
 * Revenue trend — daily revenue for date range.
 * @param {string} outletId
 * @param {string} from
 * @param {string} to
 */
async function getRevenueTrendRange(outletId, from, to, tz) {
  const prisma = getDbClient();
  const outletTz = await resolveOutletTz(prisma, outletId, tz);
  const { start: fromDate, end: toExclusive } = getDateRange(from, to, outletTz);

  return await cached(`revenue-trend-range:${outletId}:${from}:${to}:${outletTz}`, TTL.SHORT, async () => {
    // Net collected per outlet-local day (payment-date basis, EOD definition)
    // so the trend foots to EOD/daily-sales instead of gross grand totals.
    const payments = await prisma.payment.findMany({
      where: { outlet_id: outletId, is_deleted: false, created_at: { gte: fromDate, lt: toExclusive }, status: { in: ['success', 'completed', 'refunded', 'pending'] } },
      include: { splits: { where: { is_deleted: false } } },
    });
    const paidOrders = await prisma.order.findMany({
      where: { outlet_id: outletId, is_deleted: false, is_paid: true, status: { notIn: ['cancelled', 'voided'] }, paid_at: { gte: fromDate, lt: toExclusive } },
      select: { paid_at: true },
    });
    const dailyMap = {};
    const byDayPayments = {};
    for (const pay of await dropMirroredRefunds(prisma, payments)) {
      const day = dayKeyInTz(pay.created_at, outletTz);
      if (!day) continue;
      (byDayPayments[day] = byDayPayments[day] || []).push(pay);
    }
    for (const [day, rows] of Object.entries(byDayPayments)) {
      dailyMap[day] = { date: day, revenue: netCollectedFromPayments(rows).total, orders: 0 };
    }
    for (const order of paidOrders) {
      const day = dayKeyInTz(order.paid_at, outletTz);
      if (!day) continue;
      if (!dailyMap[day]) dailyMap[day] = { date: day, revenue: 0, orders: 0 };
      dailyMap[day].orders++;
    }

    return Object.values(dailyMap).sort((a, b) => a.date.localeCompare(b.date)).map(d => ({
      ...d, revenue: Math.round(d.revenue * 100) / 100,
    }));
  });
}

/**
 * Returns financial year date range for a given date and region.
 * AU: July 1 – June 30. IN: April 1 – March 31.
 */
function getFinancialYearRange(date = new Date(), region = 'IN') {
  const d = new Date(date);
  const month = d.getMonth(); // 0-indexed
  const year = d.getFullYear();
  if (region === 'AU') {
    const fyStart = month >= 6 ? year : year - 1;
    return {
      start: new Date(fyStart, 6, 1),
      end: new Date(fyStart + 1, 5, 30),
      label: `FY${fyStart}-${fyStart + 1}`,
    };
  }
  // India
  const fyStart = month >= 3 ? year : year - 1;
  return {
    start: new Date(fyStart, 3, 1),
    end: new Date(fyStart + 1, 2, 31),
    label: `FY${fyStart}-${String(fyStart + 1).slice(2)}`,
  };
}

/**
 * BAS (Business Activity Statement) report for Australian outlets.
 * Returns GST collected, GST on purchases, and net GST payable.
 */
async function getBASReport(outletId, from, to) {
  const prisma = getDbClient();

  return await cached(`bas-report:${outletId}:${from}:${to}`, TTL.LONG, async () => {
    const orders = await prisma.order.findMany({
      where: {
        outlet_id: outletId,
        created_at: { gte: new Date(from), lte: new Date(to) },
        is_deleted: false,
        // Exclude cancelled/voided orders — they persist with total_amount and
        // would otherwise inflate G1 sales and GST collected. Matches every other
        // order aggregation in this file.
        status: { notIn: ['cancelled', 'voided'] },
      },
      select: { total_amount: true, total_tax: true },
    });

    const totalSalesInclGST = orders.reduce((s, o) => s + Number(o.total_amount || 0), 0);
    const gstCollected = Math.round(totalSalesInclGST * 10 / 110 * 100) / 100;

    // GST paid on purchases (from purchase orders)
    const pos = await prisma.purchaseOrder.findMany({
      where: {
        outlet_id: outletId,
        created_at: { gte: new Date(from), lte: new Date(to) },
        is_deleted: false,
      },
      select: { total_amount: true, tax_amount: true },
    }).catch(() => []);

    const gstPaid = pos.reduce((s, p) => s + Number(p.tax_amount || 0), 0);
    const netGSTPayable = Math.round((gstCollected - gstPaid) * 100) / 100;

    return {
      period: { from, to },
      g1_total_sales_incl_gst: totalSalesInclGST,
      g1_label: 'G1 Total Sales',
      gst_collected: gstCollected,
      gst_paid_on_purchases: gstPaid,
      net_gst_payable: netGSTPayable,
      net_sales_excl_gst: Math.round((totalSalesInclGST - gstCollected) * 100) / 100,
      order_count: orders.length,
    };
  });
}

/**
 * Advanced Reports — comprehensive analytics with hourly heatmap,
 * category breakdown, P&L statement, and daily revenue trend.
 * @param {string} outletId
 * @param {string} range - 'today' | 'week' | 'month' | 'quarter'
 * @param {string} [tz] - Optional IANA timezone (defaults to the outlet's timezone,
 *   then DEFAULT_TZ). Used for the heatmap and daily-revenue day/hour buckets.
 */
async function getAdvancedReport(outletId, range = 'week', tz) {
  const prisma = getDbClient();
  try {
    const outletTz = await resolveOutletTz(prisma, outletId, tz);
    return await cached(`advanced:${outletId}:${range}:${outletTz}`, TTL.LONG, async () => {
    const round2 = (n) => Math.round(n * 100) / 100;

    // Outlet-local day range (was server-local: IST mornings fell into
    // "yesterday" on a UTC server, so Advanced disagreed with EOD).
    const now = new Date();
    const todayKey = dayKeyInTz(now, outletTz);
    const daysBack = { today: 0, week: 7, month: 30, quarter: 90 }[range] ?? 7;
    const fromKey = dayKeyInTz(new Date(now.getTime() - daysBack * 86400000), outletTz);
    const { start: from, end: toExclusive } = getDateRange(fromKey, todayKey, outletTz);
    const to = new Date(toExclusive.getTime() - 1);

    // 1. Fetch all valid PAID orders in the range with items and payments
    const orders = await prisma.order.findMany({
      where: {
        outlet_id: outletId,
        is_deleted: false,
        is_paid: true,
        status: { notIn: ['cancelled', 'voided'] },
        created_at: { gte: from, lte: to },
      },
      include: {
        order_items: {
          where: { is_deleted: false },
          select: {
            quantity: true,
            item_total: true,
            item_tax: true,
            name: true,
            menu_item: { select: { category: { select: { name: true } } } },
          },
        },
        payments: {
          where: { is_deleted: false, status: { not: 'failed' } },
          select: { amount: true, refund_amount: true },
        },
      },
    });

    // 2. Cancelled/voided orders for refund/void stats
    const voidedOrders = await prisma.order.findMany({
      where: {
        outlet_id: outletId,
        is_deleted: false,
        status: { in: ['cancelled', 'voided'] },
        created_at: { gte: from, lte: to },
      },
      select: { grand_total: true },
    });

    // ── HOURLY HEATMAP (24h × 7 days) ──
    // Build a grid of {hour: 0-23, day: 0-6 (Sun-Sat), count}
    const heatmap = [];
    const heatmapGrid = {};
    for (const order of orders) {
      // Hour-of-day and weekday in the outlet timezone (was server-local
      // getHours()/getDay()), so the heatmap isn't shifted for non-UTC markets.
      const hour = hourInTz(order.created_at, outletTz);
      const day = weekdayInTz(order.created_at, outletTz); // 0=Sun, 6=Sat
      if (hour === null || day === null) continue; // skip invalid timestamps
      const key = `${hour}-${day}`;
      heatmapGrid[key] = (heatmapGrid[key] || 0) + 1;
    }
    for (let day = 0; day < 7; day++) {
      for (let hour = 0; hour < 24; hour++) {
        heatmap.push({ hour, day, count: heatmapGrid[`${hour}-${day}`] || 0 });
      }
    }

    // ── CATEGORY BREAKDOWN ──
    const categoryMap = {};
    let totalItemRevenue = 0;
    for (const order of orders) {
      for (const oi of order.order_items) {
        const catName = oi.menu_item?.category?.name || 'Uncategorised';
        if (!categoryMap[catName]) {
          categoryMap[catName] = { name: catName, revenue: 0, orders: 0 };
        }
        categoryMap[catName].revenue += Number(oi.item_total);
        categoryMap[catName].orders += oi.quantity;
        totalItemRevenue += Number(oi.item_total);
      }
    }
    const category_breakdown = Object.values(categoryMap)
      .sort((a, b) => b.revenue - a.revenue)
      .map((c) => ({
        ...c,
        revenue: round2(c.revenue),
        pct: totalItemRevenue > 0 ? round2((c.revenue / totalItemRevenue) * 100) : 0,
      }));

    // ── P&L STATEMENT ──
    let grossRevenue = 0;
    let totalDiscounts = 0;
    let totalRefunds = 0;
    let totalTax = 0;

    for (const order of orders) {
      grossRevenue += Number(order.subtotal || 0);
      totalDiscounts += Number(order.discount_amount || 0) + Number(order.loyalty_discount || 0);
      totalTax += Number(order.total_tax || 0);
      // The same refund can be on the payment and as a negative row: take the
      // larger record, never both.
      const onPayments = order.payments.reduce((sum, p) => sum + Number(p.refund_amount || 0), 0);
      const reversals = order.payments.reduce((sum, p) => sum + Math.max(-Number(p.amount || 0), 0), 0);
      totalRefunds += Math.max(onPayments, reversals);
    }
    // Cancelled/voided orders were never collected, so they are NOT refunds.
    // (Previously added here, understating net revenue by every void.)
    const voidedAmount = voidedOrders.reduce((s, o) => s + Number(o.grand_total || 0), 0);

    const netRevenue = grossRevenue - totalDiscounts - totalRefunds;

    // Food cost from the real stock ledger (consumption net of restock).
    // The old code queried a non-existent `stockAdjustment` delegate inside
    // a swallowed try/catch, so food cost was always 0.
    const { foodCost, wasteValue } = await stockLedgerCosts(prisma, outletId, from, toExclusive);
    let staffCost = 0;

    // Staff cost estimate from StaffProfile.monthly_salary
    try {
      const staffProfiles = await prisma.staffProfile.findMany({
        where: { outlet_id: outletId },
        select: { monthly_salary: true },
      });
      const totalMonthlySalary = staffProfiles.reduce((s, sp) => s + Number(sp.monthly_salary || 0), 0);
      // Prorate based on range
      const rangeDays = Math.max(1, Math.ceil((to - from) / (1000 * 60 * 60 * 24)));
      staffCost = round2((totalMonthlySalary / 30) * rangeDays);
    } catch (_) { /* staff profile may not exist */ }

    // Overheads = actual recorded expenses in the period (was a fabricated
    // 15%-of-revenue estimate that ignored the expenses table entirely).
    let actualExpenses = 0;
    try {
      const expAgg = await prisma.expense.aggregate({
        where: { outlet_id: outletId, is_deleted: false, expense_date: { gte: new Date(fromKey), lte: new Date(todayKey) } }, // expense_date is @db.Date
        _sum: { amount: true },
      });
      actualExpenses = round2(Number(expAgg._sum.amount || 0));
    } catch (_) { /* expenses table unavailable */ }
    const overheads = actualExpenses;
    const totalExpenses = round2(foodCost + staffCost + overheads);
    const grossProfit = round2(netRevenue - foodCost);
    // Tax convention: for exclusive-tax markets (India, the default) `subtotal` is
    // pre-tax, so netRevenue is already tax-exclusive and subtracting totalTax again
    // double-counts and understates net_profit. Only strip tax for inclusive-tax
    // markets (AU), where subtotal includes GST. resolveOutletTaxConfig mirrors the
    // order write path (fetch outlet WITH head_office for every AU/IN signal).
    const outletRow = await prisma.outlet.findUnique({
      where: { id: outletId },
      include: { head_office: true },
    });
    const { gst_inclusive: gstInclusive } = resolveOutletTaxConfig(outletRow || {});
    const netProfit = round2(netRevenue - totalExpenses - (gstInclusive ? totalTax : 0));

    const profit_loss = {
      gross_revenue: round2(grossRevenue),
      discounts: round2(totalDiscounts),
      refunds: round2(totalRefunds),
      net_revenue: round2(netRevenue),
      food_cost: round2(foodCost),
      staff_cost: round2(staffCost),
      overheads,
      total_expenses: totalExpenses,
      gross_profit: grossProfit,
      tax: round2(totalTax),
      net_profit: netProfit,
      voided_amount: round2(voidedAmount),
      waste_value: wasteValue,
      expenses_actual: actualExpenses,
      staff_cost_estimated: true,
    };

    // ── DAILY REVENUE (last 7 days, day-of-week labels) ──
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const dailyMap = {};

    // Initialize last 7 days, keyed + labelled in the outlet timezone so the keys
    // line up with the order day-keys below (was UTC toISOString + local getDay()).
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      const key = dayKeyInTz(d, outletTz);
      if (!key) continue;
      const wd = weekdayInTz(d, outletTz);
      dailyMap[key] = { day: wd === null ? '' : dayNames[wd], v: 0 };
    }

    for (const order of orders) {
      const key = dayKeyInTz(order.created_at, outletTz);
      if (key && dailyMap[key]) {
        dailyMap[key].v += Number(order.grand_total || 0);
      }
    }
    const daily_revenue = Object.values(dailyMap).map((d) => ({
      day: d.day,
      v: round2(d.v),
    }));

    return {
      hourly_heatmap: heatmap,
      category_breakdown,
      profit_loss,
      daily_revenue,
      total_orders: orders.length,
      period: { from: from.toISOString().split('T')[0], to: to.toISOString().split('T')[0], range },
    };
    });
  } catch (error) {
    logger.error('Get advanced report failed', { error: error.message });
    throw error;
  }
}

/**
 * Payment breakdown by method (cash, card, upi, other) for a date range.
 * Primary source: DailySummary (pre-aggregated). Fallback: Payment/PaymentSplit tables.
 * @param {string} outletId
 * @param {string} from - YYYY-MM-DD
 * @param {string} to - YYYY-MM-DD
 * @returns {Promise<{breakdown: object[], total: number}>}
 */
async function getPaymentBreakdown(outletId, from, to) {
  const prisma = getDbClient();
  try {
    const outletTz = await resolveOutletTz(prisma, outletId);
    const { start: fromDate, end: toExclusive } = getDateRange(from, to, outletTz);
    const toDate = new Date(toExclusive.getTime() - 1);

    return await cached(`payment-breakdown:${outletId}:${from}:${to}`, TTL.SHORT, async () => {
    // Payments are the source of truth (net of refunds, split legs bucketed).
    // DailySummary is only a fallback for ranges with no payment rows (e.g.
    // migrated history) — preferring it made the breakdown change the moment
    // an EOD draft was saved, and stale summaries hid live collections.
    const payments = await prisma.payment.findMany({
      where: {
        outlet_id: outletId,
        is_deleted: false,
        status: { in: ['success', 'completed', 'refunded', 'pending'] },
        created_at: { gte: fromDate, lt: toExclusive },
      },
      include: { splits: { where: { is_deleted: false } } },
    });
    let cash = 0, card = 0, upi = 0, other = 0;
    if (payments.length > 0) {
      const net = netCollectedFromPayments(await dropMirroredRefunds(prisma, payments));
      cash = net.cash; card = net.card; upi = net.upi; other = net.other;
    } else {
      const summaries = await prisma.dailySummary.findMany({
        where: {
          outlet_id: outletId,
          summary_date: { gte: fromDate, lte: toDate },
          is_deleted: false,
        },
      });
      for (const sm of summaries) {
        cash += Number(sm.cash_collected);
        card += Number(sm.card_collected);
        upi += Number(sm.upi_collected);
        other += Number(sm.other_collected);
      }
    }

    const total = Math.round((cash + card + upi + other) * 100) / 100;

    const breakdown = [
      { method: 'Cash', amount: Math.round(cash * 100) / 100, percentage: total > 0 ? Math.round((cash / total) * 100) : 0 },
      { method: 'Card', amount: Math.round(card * 100) / 100, percentage: total > 0 ? Math.round((card / total) * 100) : 0 },
      { method: 'UPI', amount: Math.round(upi * 100) / 100, percentage: total > 0 ? Math.round((upi / total) * 100) : 0 },
      { method: 'Other', amount: Math.round(other * 100) / 100, percentage: total > 0 ? Math.round((other / total) * 100) : 0 },
    ];

    return { breakdown, total };
    });
  } catch (error) {
    logger.error('Get payment breakdown failed', { error: error.message });
    throw error;
  }
}

module.exports = {
  getDailySales, getItemWiseSales, getRevenueTrend,
  getDashboard, getHourlyBreakdown, getCategoryWiseSales, getGstReport, getStaffPerformance,
  getTopSellingItems, getGstDetailedReport, exportGstCsv,
  getFranchiseKPIs, getInventoryValuation, getRevenueTrendRange,
  getFinancialYearRange, getBASReport, getAdvancedReport, getPaymentBreakdown,
  netCollectedFromPayments, stockLedgerCosts,
};
