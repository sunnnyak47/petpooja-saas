/**
 * @fileoverview Expense routes — CRUD for outlet-level expense tracking.
 * Mounted at /api by app.js, so paths are /api/expenses and /api/expenses/:id
 */

const express = require('express');
const router = express.Router();
const { getDbClient } = require('../../config/database');
const { authenticate } = require('../../middleware/auth.middleware');
const { hasPermission, enforceOutletScope } = require('../../middleware/rbac.middleware');
const { sendSuccess, sendCreated } = require('../../utils/response');
const logger = require('../../config/logger');
const { isOwned } = require('../../utils/tenant-scope');

const VIEW   = hasPermission('VIEW_REPORTS');
const MANAGE = hasPermission('MANAGE_INVENTORY');   // closest existing permission

/** GET /api/expenses?outlet_id=&month=&year=&limit= */
// enforceOutletScope: prevents a non-owner user from reading another outlet's
// expenses/totals by passing an arbitrary ?outlet_id (cross-tenant data leak).
router.get('/expenses', authenticate, VIEW, enforceOutletScope, async (req, res, next) => {
  try {
    const prisma = getDbClient();
    const { outlet_id, month, year, limit = '100', page = '1', category, search, payment_method, from, to, sort } = req.query;
    const outletId = outlet_id || req.user.outlet_id;
    if (!outletId) return res.status(400).json({ success: false, message: 'outlet_id required' });

    const where = { outlet_id: outletId, is_deleted: false };

    if (category) where.category = category;
    if (payment_method) where.payment_method = payment_method;
    if (search) where.OR = [
      { title: { contains: search, mode: 'insensitive' } },
      { description: { contains: search, mode: 'insensitive' } },
      { category: { contains: search, mode: 'insensitive' } },
    ];
    if (from || to) {
      where.expense_date = {};
      if (from) where.expense_date.gte = new Date(from);
      if (to) { const d = new Date(to); d.setHours(23,59,59,999); where.expense_date.lte = d; }
    }
    if (month && year) {
      const m = parseInt(month, 10);   // 1-12
      const y = parseInt(year, 10);
      where.expense_date = {
        gte: new Date(y, m - 1, 1),
        lte: new Date(y, m, 0, 23, 59, 59),
      };
    }

    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500);
    const orderBy = sort === 'amount_desc' ? { amount: 'desc' }
      : sort === 'amount_asc' ? { amount: 'asc' }
      : sort === 'oldest' ? { expense_date: 'asc' } : { expense_date: 'desc' };
    const [items, agg] = await Promise.all([
      prisma.expense.findMany({
        where,
        orderBy,
        skip: (pageNum - 1) * limitNum,
        take: limitNum,
      }),
      prisma.expense.aggregate({
        where,
        _sum: { amount: true },
        _count: { id: true },
      }),
    ]);

    sendSuccess(res, {
      items,
      total_amount:  parseFloat(agg._sum.amount ?? 0),
      total_count:   agg._count.id,
      page: pageNum, limit: limitNum,
    });
  } catch (e) { next(e); }
});

/** POST /api/expenses */
// enforceOutletScope: stops an outlet-scoped manager from writing an expense +
// ledger entry to an arbitrary outlet via body.outlet_id (cross-tenant write).
router.post('/expenses', authenticate, MANAGE, enforceOutletScope, async (req, res, next) => {
  try {
    const prisma = getDbClient();
    const {
      outlet_id, title, description,
      amount, category, expense_date,
      payment_method, notes,
    } = req.body;
    const outletId = outlet_id || req.user.outlet_id;

    if (!title || amount == null) {
      return res.status(400).json({ success: false, message: 'title and amount are required' });
    }

    // Reject non-numeric / negative amounts before they poison the ledger
    // (NaN -> 500 on create; negative amounts -> corrupt Dr/Cr entries).
    const amt = parseFloat(amount);
    if (!Number.isFinite(amt) || amt <= 0) {
      return res.status(400).json({ success: false, message: 'amount must be a positive number' });
    }

    const expense = await prisma.expense.create({
      data: {
        outlet_id:      outletId,
        title:          title.trim(),
        description:    description?.trim() || null,
        amount:         amt,
        category:       category || 'Misc',
        expense_date:   expense_date ? new Date(expense_date) : new Date(),
        payment_method: payment_method || 'Cash',
        notes:          notes?.trim() || null,
        created_by:     req.user.id,
      },
    });

    logger.info('Expense created', { id: expense.id, outlet_id: outletId, amount });

    // Post to the native ledger synchronously so a fast edit/delete cannot
    // race the journal creation and double-reverse.
    try {
      await require('../accounting/accounting.posting.service').postExpense(expense);
    } catch (err) { logger.warn('Ledger postExpense failed', { error: err.message }); }

    sendCreated(res, expense, 'Expense recorded');
  } catch (e) { next(e); }
});

/** PATCH /api/expenses/:id */
router.patch('/expenses/:id', authenticate, enforceOutletScope, MANAGE, async (req, res, next) => {
  try {
    const prisma = getDbClient();
    const { title, description, amount, category, expense_date, payment_method, notes } = req.body;

    // Cross-tenant IDOR guard: load the row and confirm the caller owns its outlet
    // before editing, so a manager at outlet A cannot patch outlet B's expense.
    // Owners/super_admins keep cross-outlet access.
    const existing = await prisma.expense.findFirst({
      where: { id: req.params.id, is_deleted: false },
    });
    if (!(await isOwned(existing, req.user))) {
      return res.status(404).json({ success: false, message: 'Expense not found' });
    }

    // Reject non-numeric / negative amount updates that would corrupt the ledger.
    let amt;
    if (amount !== undefined) {
      amt = parseFloat(amount);
      if (!Number.isFinite(amt) || amt <= 0) {
        return res.status(400).json({ success: false, message: 'amount must be a positive number' });
      }
    }

    const updated = await prisma.expense.update({
      where: { id: req.params.id },
      data: {
        ...(title          !== undefined && { title:          title.trim() }),
        ...(description    !== undefined && { description:    description?.trim() || null }),
        ...(amount         !== undefined && { amount:         amt }),
        ...(category       !== undefined && { category }),
        ...(expense_date   !== undefined && { expense_date:   new Date(expense_date) }),
        ...(payment_method !== undefined && { payment_method }),
        ...(notes          !== undefined && { notes:          notes?.trim() || null }),
      },
    });
    // Ledger: reverse the old journal and post the corrected one (awaited:
    // fire-and-forget raced a following delete into a double reversal).
    try {
      const posting = require('../accounting/accounting.posting.service');
      await posting.reverseExpenseJournal(existing);
      await posting.postExpense(updated, { allowDuplicate: true });
    } catch (err) { logger.warn('Ledger expense edit repost failed', { error: err.message }); }
    sendSuccess(res, updated, 'Expense updated');
  } catch (e) { next(e); }
});

/** DELETE /api/expenses/:id */
router.delete('/expenses/:id', authenticate, enforceOutletScope, MANAGE, async (req, res, next) => {
  try {
    const prisma = getDbClient();

    // Cross-tenant IDOR guard: confirm the caller owns the expense's outlet before
    // soft-deleting, so a manager/cashier at outlet A cannot delete outlet B's expense.
    // Owners/super_admins keep cross-outlet access; a mismatch looks like "not found".
    const existing = await prisma.expense.findFirst({
      where: { id: req.params.id, is_deleted: false },
    });
    // Owner = own head office only (Batch 3A); cross-chain id 404s like missing.
    if (!(await isOwned(existing, req.user))) {
      return res.status(404).json({ success: false, message: 'Expense not found' });
    }

    await prisma.expense.update({
      where: { id: req.params.id },
      data: { is_deleted: true },
    });
    try {
      await require('../accounting/accounting.posting.service').reverseExpenseJournal(existing);
    } catch (err) { logger.warn('Ledger expense delete reversal failed', { error: err.message }); }
    logger.info('Expense deleted', { id: req.params.id });
    sendSuccess(res, { deleted: true }, 'Expense deleted');
  } catch (e) { next(e); }
});

module.exports = router;
