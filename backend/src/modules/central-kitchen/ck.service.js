/**
 * Central Kitchen Service
 * Handles raw material requisitions from branch → central kitchen → dispatch tracking
 */
const { getDbClient } = require('../../config/database');
const logger = require('../../config/logger');
const { ForbiddenError, NotFoundError } = require('../../utils/errors');

/* ── Tenant scoping (T-P0-4) ─────────────────────────────────────────────
 * Central kitchen operates WITHIN one chain: every outlet touched must
 * belong to the caller's head office. Previously any staff login could list
 * every outlet on the platform and approve/dispatch/receive another
 * tenant's indents (moving their stock). super_admin bypasses. */

async function callerHeadOfficeId(prisma, user) {
  if (!user) return null;
  if (user.head_office_id) return user.head_office_id;
  if (user.outlet_id) {
    const outlet = await prisma.outlet.findFirst({
      where: { id: user.outlet_id, is_deleted: false },
      select: { head_office_id: true },
    });
    return outlet?.head_office_id || null;
  }
  return null;
}

/** Throws unless the outlet belongs to the caller's head office. */
async function assertOutletInChain(prisma, outletId, user) {
  if (user?.role === 'super_admin') return;
  if (!outletId) throw new ForbiddenError('Outlet is required');
  if (outletId === user?.outlet_id) return;
  const [headOfficeId, outlet] = await Promise.all([
    callerHeadOfficeId(prisma, user),
    prisma.outlet.findFirst({
      where: { id: outletId, is_deleted: false },
      select: { head_office_id: true },
    }),
  ]);
  if (!headOfficeId || !outlet || outlet.head_office_id !== headOfficeId) {
    throw new ForbiddenError('Access denied: outlet belongs to a different chain');
  }
}

/**
 * Loads an indent and asserts the caller may act on it from the given side:
 * 'ck' (approve/dispatch/reject — caller must be owner/manager of the chain
 * and, unless owner, stationed at the CK outlet) or 'branch' (receive —
 * caller stationed at the requesting outlet, or chain owner/manager).
 */
async function loadIndentScoped(prisma, id, user, side) {
  const indent = await prisma.centralKitchenIndent.findFirst({
    where: { id, is_deleted: false },
    include: side === 'ck' ? { items: true } : undefined,
  });
  if (!indent) throw new NotFoundError('Indent not found');
  if (user?.role === 'super_admin') return indent;
  await assertOutletInChain(prisma, indent.requesting_outlet_id, user);
  await assertOutletInChain(prisma, indent.ck_outlet_id, user);
  if (side === 'ck') {
    if (!['owner', 'manager'].includes(user?.role)) {
      throw new ForbiddenError('Only an owner or manager can approve, dispatch or reject indents');
    }
    if (user.role !== 'owner' && user.outlet_id !== indent.ck_outlet_id) {
      throw new ForbiddenError('Access denied: indent is directed to a different central kitchen');
    }
  } else if (user?.role !== 'owner' && user?.outlet_id !== indent.requesting_outlet_id) {
    throw new ForbiddenError('Access denied: indent belongs to a different branch');
  }
  return indent;
}


// Status flow: pending → approved → dispatched → received | rejected

/**
 * List indents with filters
 */
async function listIndents(query, user) {
  const prisma = getDbClient();
  const { outlet_id, status, role } = query;

  const where = { is_deleted: false };

  if (status) where.status = status;

  // Chain scope: only indents whose outlets belong to the caller's head
  // office (super_admin sees all). An explicit outlet filter must also be
  // in-chain — it can never widen the scope.
  if (user?.role !== 'super_admin') {
    const headOfficeId = await callerHeadOfficeId(prisma, user);
    if (!headOfficeId && !user?.outlet_id) {
      throw new ForbiddenError('Access denied: session has no chain scope');
    }
    where.OR = headOfficeId
      ? [
          { requesting_outlet: { head_office_id: headOfficeId } },
          { ck_outlet: { head_office_id: headOfficeId } },
        ]
      : [
          { requesting_outlet_id: user.outlet_id },
          { ck_outlet_id: user.outlet_id },
        ];
    if (outlet_id) await assertOutletInChain(prisma, outlet_id, user);
  }

  if (role === 'ck') {
    // Central kitchen view — show indents directed to this outlet
    where.ck_outlet_id = outlet_id || user.outlet_id;
  } else if (outlet_id) {
    where.requesting_outlet_id = outlet_id;
  } else if (user.outlet_id) {
    // Default: show indents from user's outlet
    where.requesting_outlet_id = user.outlet_id;
  }

  const indents = await prisma.centralKitchenIndent.findMany({
    where,
    include: {
      requesting_outlet: { select: { id: true, name: true } },
      ck_outlet: { select: { id: true, name: true } },
      items: {
        include: {
          inventory_item: { select: { id: true, name: true, unit: true } },
        },
      },
    },
    orderBy: { created_at: 'desc' },
    take: 100,
  });

  return indents;
}

/**
 * Get single indent
 */
async function getIndent(id, user = null) {
  const prisma = getDbClient();
  // Scope the lookup to the caller's outlet (as requester or CK), mirroring
  // listIndents. Without this, any authenticated user could read another
  // tenant's indent by id (the route has only authenticate, no outlet guard).
  const where = { id, is_deleted: false };
  if (user && user.role !== 'super_admin') {
    const headOfficeId = await callerHeadOfficeId(prisma, user);
    if (headOfficeId) {
      where.OR = [
        { requesting_outlet: { head_office_id: headOfficeId } },
        { ck_outlet: { head_office_id: headOfficeId } },
      ];
    } else if (user.outlet_id) {
      where.OR = [
        { requesting_outlet_id: user.outlet_id },
        { ck_outlet_id: user.outlet_id },
      ];
    } else {
      throw new ForbiddenError('Access denied: session has no chain scope');
    }
  }
  const indent = await prisma.centralKitchenIndent.findFirst({
    where,
    include: {
      requesting_outlet: { select: { id: true, name: true, address: true } },
      ck_outlet: { select: { id: true, name: true } },
      items: {
        include: {
          inventory_item: { select: { id: true, name: true, unit: true, category: true } },
        },
      },
    },
  });
  if (!indent) throw new NotFoundError('Indent not found');
  return indent;
}

/**
 * Branch creates a requisition
 * body: { requesting_outlet_id, ck_outlet_id, notes, items: [{inventory_item_id, requested_quantity, unit, notes}] }
 */
async function createIndent(body, user) {
  const prisma = getDbClient();
  const { requesting_outlet_id, ck_outlet_id, notes, items } = body;

  if (!items || items.length === 0) throw new Error('At least one item is required');

  const requestingOutletId = requesting_outlet_id || user.outlet_id;
  if (user?.role !== 'super_admin' && user?.role !== 'owner'
      && requestingOutletId !== user?.outlet_id) {
    throw new ForbiddenError('Access denied: cannot create indents for another outlet');
  }
  await assertOutletInChain(prisma, requestingOutletId, user);
  await assertOutletInChain(prisma, ck_outlet_id, user);

  const indentNumber = `IND-${Date.now().toString(36).toUpperCase()}`;

  const indent = await prisma.centralKitchenIndent.create({
    data: {
      requesting_outlet_id: requestingOutletId,
      ck_outlet_id,
      indent_number: indentNumber,
      status: 'pending',
      total_items: items.length,
      notes,
      requested_by: user.id,
      items: {
        create: items.map((item) => ({
          inventory_item_id: item.inventory_item_id,
          requested_quantity: parseFloat(item.requested_quantity),
          unit: item.unit,
          notes: item.notes || null,
        })),
      },
    },
    include: {
      requesting_outlet: { select: { id: true, name: true } },
      ck_outlet: { select: { id: true, name: true } },
      items: { include: { inventory_item: { select: { id: true, name: true, unit: true } } } },
    },
  });

  logger.info('CK indent created', { indent_number: indentNumber, user: user.id });
  return indent;
}

/**
 * CK approves indent — sets approved quantities per item
 * body: { items: [{id, approved_quantity}] }
 */
async function approveIndent(id, body, user) {
  const prisma = getDbClient();

  const indent = await loadIndentScoped(prisma, id, user, 'ck');
  if (indent.status !== 'pending') throw new Error(`Cannot approve indent in status: ${indent.status}`);

  // Update approved quantities per item
  if (body.items && body.items.length > 0) {
    await Promise.all(
      body.items.map((item) =>
        prisma.centralKitchenIndentItem.updateMany({
          where: { id: item.id, indent_id: id },
          data: { approved_quantity: parseFloat(item.approved_quantity) },
        })
      )
    );
  }

  const updated = await prisma.centralKitchenIndent.update({
    where: { id },
    data: {
      status: 'approved',
      approved_by: user.id,
      approved_at: new Date(),
    },
    include: {
      requesting_outlet: { select: { id: true, name: true } },
      ck_outlet: { select: { id: true, name: true } },
      items: { include: { inventory_item: { select: { id: true, name: true, unit: true } } } },
    },
  });

  logger.info('CK indent approved', { id, user: user.id });
  return updated;
}

/**
 * CK dispatches goods — deducts stock from CK outlet, sets dispatched quantities
 * body: { items: [{id, dispatched_quantity}] }
 */
async function dispatchIndent(id, body, user) {
  const prisma = getDbClient();

  const indent = await loadIndentScoped(prisma, id, user, 'ck');
  if (!['approved', 'pending'].includes(indent.status)) {
    throw new Error(`Cannot dispatch indent in status: ${indent.status}`);
  }

  const itemUpdates = body.items || indent.items.map((i) => ({
    id: i.id,
    dispatched_quantity: i.approved_quantity || i.requested_quantity,
  }));

  await prisma.$transaction(async (tx) => {
    // Atomically claim the dispatch first: only the request that flips
    // pending/approved → dispatched proceeds. Serializes concurrent dispatch
    // calls so stock is transferred (and stock transactions written) exactly
    // once instead of double-applying on a race.
    const flip = await tx.centralKitchenIndent.updateMany({
      where: { id, is_deleted: false, status: { in: ['approved', 'pending'] } },
      data: { status: 'dispatched' },
    });
    if (flip.count === 0) throw new Error('Indent already dispatched or not dispatchable');

    // Update dispatched quantities
    await Promise.all(
      itemUpdates.map((item) =>
        tx.centralKitchenIndentItem.updateMany({
          where: { id: item.id, indent_id: id },
          data: { dispatched_quantity: parseFloat(item.dispatched_quantity) },
        })
      )
    );

    // Deduct stock from CK outlet for each item
    for (const item of itemUpdates) {
      const indentItem = indent.items.find((i) => i.id === item.id);
      if (!indentItem) continue;
      const qty = parseFloat(item.dispatched_quantity);

      // Upsert stock record deduction
      await tx.inventoryStock.upsert({
        where: {
          outlet_id_inventory_item_id: {
            outlet_id: indent.ck_outlet_id,
            inventory_item_id: indentItem.inventory_item_id,
          },
        },
        update: { current_stock: { decrement: qty } },
        create: {
          outlet_id: indent.ck_outlet_id,
          inventory_item_id: indentItem.inventory_item_id,
          current_stock: -qty,
        },
      });

      // Add to requesting branch stock
      await tx.inventoryStock.upsert({
        where: {
          outlet_id_inventory_item_id: {
            outlet_id: indent.requesting_outlet_id,
            inventory_item_id: indentItem.inventory_item_id,
          },
        },
        update: { current_stock: { increment: qty } },
        create: {
          outlet_id: indent.requesting_outlet_id,
          inventory_item_id: indentItem.inventory_item_id,
          current_stock: qty,
        },
      });

      // Stock transaction records
      await tx.stockTransaction.create({
        data: {
          outlet_id: indent.ck_outlet_id,
          inventory_item_id: indentItem.inventory_item_id,
          transaction_type: 'transfer_out',
          quantity: qty,
          reference_type: 'ck_indent',
          reference_id: id,
          reason: `Dispatched to branch indent ${indent.indent_number}`,
          performed_by: user.id,
        },
      });

      await tx.stockTransaction.create({
        data: {
          outlet_id: indent.requesting_outlet_id,
          inventory_item_id: indentItem.inventory_item_id,
          transaction_type: 'transfer_in',
          quantity: qty,
          reference_type: 'ck_indent',
          reference_id: id,
          reason: `Received from CK indent ${indent.indent_number}`,
          performed_by: user.id,
        },
      });
    }
    // Status was already flipped atomically at the top of the transaction.
  });

  logger.info('CK indent dispatched', { id, user: user.id });
  return getIndent(id, user);
}

/**
 * Branch confirms receipt
 */
async function receiveIndent(id, user) {
  const prisma = getDbClient();

  const indent = await loadIndentScoped(prisma, id, user, 'branch');
  if (indent.status !== 'dispatched') throw new Error('Indent must be dispatched before receiving');

  const updated = await prisma.centralKitchenIndent.update({
    where: { id },
    data: { status: 'received' },
    include: {
      requesting_outlet: { select: { id: true, name: true } },
      ck_outlet: { select: { id: true, name: true } },
      items: { include: { inventory_item: { select: { id: true, name: true, unit: true } } } },
    },
  });

  logger.info('CK indent received', { id, user: user.id });
  return updated;
}

/**
 * CK rejects indent
 */
async function rejectIndent(id, body, user) {
  const prisma = getDbClient();

  const indent = await loadIndentScoped(prisma, id, user, 'ck');
  if (!['pending', 'approved'].includes(indent.status)) {
    throw new Error(`Cannot reject indent in status: ${indent.status}`);
  }

  const updated = await prisma.centralKitchenIndent.update({
    where: { id },
    data: {
      status: 'rejected',
      notes: body.reason ? `${indent.notes || ''}\nRejected: ${body.reason}`.trim() : indent.notes,
    },
    include: {
      requesting_outlet: { select: { id: true, name: true } },
      ck_outlet: { select: { id: true, name: true } },
      items: { include: { inventory_item: { select: { id: true, name: true, unit: true } } } },
    },
  });

  logger.info('CK indent rejected', { id, user: user.id });
  return updated;
}

/**
 * Get outlets for selectors
 */
async function getOutlets(user) {
  const prisma = getDbClient();
  // Only the caller's own chain outlets — never every outlet on the platform
  // (this list was the UUID enumeration source for cross-tenant attacks).
  const where = { is_deleted: false };
  if (user?.role !== 'super_admin') {
    const headOfficeId = await callerHeadOfficeId(prisma, user);
    if (headOfficeId) where.head_office_id = headOfficeId;
    else if (user?.outlet_id) where.id = user.outlet_id;
    else throw new ForbiddenError('Access denied: session has no chain scope');
  }
  return prisma.outlet.findMany({
    where,
    select: { id: true, name: true, address_line1: true, city: true },
    orderBy: { name: 'asc' },
  });
}

/**
 * Get inventory items for an outlet
 */
async function getInventoryItems(outlet_id, user) {
  const prisma = getDbClient();
  await assertOutletInChain(prisma, outlet_id, user);
  return prisma.inventoryItem.findMany({
    where: { outlet_id, is_active: true, is_deleted: false },
    select: { id: true, name: true, unit: true, category: true, cost_per_unit: true },
    orderBy: { name: 'asc' },
  });
}

module.exports = {
  listIndents,
  getIndent,
  createIndent,
  approveIndent,
  dispatchIndent,
  receiveIndent,
  rejectIndent,
  getOutlets,
  getInventoryItems,
};
