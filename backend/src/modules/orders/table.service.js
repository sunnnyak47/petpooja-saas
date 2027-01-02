/**
 * @fileoverview Table service — CRUD, status management, and floor plan layout for restaurant tables.
 * @module modules/orders/table.service
 */

const { getDbClient } = require('../../config/database');
const { getIO } = require('../../socket/index');
const logger = require('../../config/logger');
const { NotFoundError, BadRequestError } = require('../../utils/errors');
const { assertOwned, isOwned } = require('../../utils/tenant-scope');

/**
 * Multi-tenant ownership guard for single-table :id mutations. Loads the table
 * and, for a non-owner/non-super_admin caller, requires it to belong to that
 * caller's outlet — otherwise throws NotFoundError (the SAME 404 as a missing
 * row, so a table id in another outlet is indistinguishable from a non-existent
 * one). owner/super_admin keep legitimate cross-outlet management. A null caller
 * is the trusted/legacy internal path (e.g. the assistant/cron) and skips the
 * check, preserving backward compatibility with existing callers.
 * @param {object} prisma - Prisma client
 * @param {string} tableId - Table UUID
 * @param {?{role?: string, outlet_id?: string}} caller - Requesting user, or null
 * @returns {Promise<object>} The fetched table row (reused by callers)
 */
async function assertTableAccess(prisma, tableId, caller) {
  const table = await prisma.table.findFirst({ where: { id: tableId, is_deleted: false } });
  // Owner = own head office only (Batch 3A); null caller = trusted internal.
  await assertOwned(table, caller, { label: 'Table' });
  return table;
}

/**
 * Lists all tables for an outlet with current order status.
 */
async function listTables(outletId, query = {}) {
  const prisma = getDbClient();
  try {
    const where = { outlet_id: outletId, is_deleted: false };
    if (query.area_id) where.area_id = query.area_id;
    if (query.status) where.status = query.status;

    return await prisma.table.findMany({
      where,
      orderBy: [{ area_id: 'asc' }, { display_order: 'asc' }, { table_number: 'asc' }],
      include: {
        area: { select: { id: true, name: true, color: true } },
        orders: {
          where: { status: { notIn: ['paid', 'cancelled', 'voided'] }, is_deleted: false },
          select: { id: true, order_number: true, grand_total: true, status: true, created_at: true },
          take: 1,
          orderBy: { created_at: 'desc' },
        },
      },
    });
  } catch (error) {
    logger.error('List tables failed', { error: error.message });
    throw error;
  }
}

/**
 * Creates a new table.
 */
async function createTable(data) {
  const prisma = getDbClient();
  try {
    // Auto-position: find the furthest right table and place next to it
    const existing = await prisma.table.findMany({
      where: { outlet_id: data.outlet_id, is_deleted: false },
      select: { pos_x: true, pos_y: true },
      orderBy: { pos_x: 'desc' },
      take: 1,
    });
    const autoX = existing.length > 0 ? (existing[0].pos_x + 100) : 20;
    const autoY = existing.length > 0 ? existing[0].pos_y : 20;

    return await prisma.table.create({
      data: {
        outlet_id: data.outlet_id,
        table_number: data.table_number,
        seating_capacity: data.capacity || data.seating_capacity || 4,
        area_id: data.area_id || null,
        status: 'available',
        pos_x: data.pos_x !== undefined ? data.pos_x : autoX,
        pos_y: data.pos_y !== undefined ? data.pos_y : autoY,
        width: data.width || 80,
        height: data.height || 80,
        shape: data.shape || 'square',
        rotation: data.rotation || 0,
      },
    });
  } catch (error) {
    logger.error('Create table failed', { error: error.message });
    throw error;
  }
}

/**
 * Updates a single table's properties (number, capacity, shape, position, etc.).
 */
async function updateTable(tableId, data, caller = null) {
  const prisma = getDbClient();
  try {
    // Tenant guard: a restricted caller may only mutate its own outlet's tables.
    const table = await assertTableAccess(prisma, tableId, caller);

    const updateData = {};
    if (data.table_number !== undefined) updateData.table_number = data.table_number;
    if (data.seating_capacity !== undefined) updateData.seating_capacity = data.seating_capacity;
    if (data.area_id !== undefined) updateData.area_id = data.area_id || null;
    if (data.pos_x !== undefined) updateData.pos_x = data.pos_x;
    if (data.pos_y !== undefined) updateData.pos_y = data.pos_y;
    if (data.width !== undefined) updateData.width = data.width;
    if (data.height !== undefined) updateData.height = data.height;
    if (data.shape !== undefined) updateData.shape = data.shape;
    if (data.rotation !== undefined) updateData.rotation = data.rotation;
    if (data.display_order !== undefined) updateData.display_order = data.display_order;

    return await prisma.table.update({ where: { id: tableId }, data: updateData });
  } catch (error) {
    if (error instanceof NotFoundError) throw error;
    logger.error('Update table failed', { error: error.message });
    throw error;
  }
}

/**
 * Updates table status and emits socket event.
 */
async function updateTableStatus(tableId, status, caller = null) {
  const prisma = getDbClient();
  try {
    // Tenant guard: a restricted caller may only mutate its own outlet's tables.
    const table = await assertTableAccess(prisma, tableId, caller);

    const updated = await prisma.table.update({
      where: { id: tableId },
      data: {
        status,
        current_order_id: status === 'available' ? null : table.current_order_id,
        // Freeing a table also clears any cleaning-reminder schedule so the
        // dirty/cleaning loop can't re-fire against a now-free table.
        ...(status === 'available' ? { auto_free_at: null, cleaning_started_at: null, reminder_count: 0 } : {}),
      },
    });

    const io = getIO();
    if (io) {
      io.of('/orders').to(`outlet:${table.outlet_id}`).emit('table_status_change', {
        table_id: tableId, status, table_number: table.table_number,
      });
    }

    return updated;
  } catch (error) {
    if (error instanceof NotFoundError) throw error;
    throw error;
  }
}

/**
 * Bulk-creates multiple tables in one call, each with its own configuration
 * (number, capacity, shape, area). Auto-positions each table progressively so
 * they don't overlap on the floor plan. Skips rows with a blank table_number.
 * Resilient to duplicates: existing table_numbers (including soft-deleted rows,
 * which still hold the unique [outlet_id, table_number] constraint) are skipped
 * and reported rather than aborting the whole batch.
 * @param {string} outletId
 * @param {Array<{table_number,capacity,shape,area_id}>} rows
 * @returns {Promise<{ created: number, skipped: number, skipped_numbers: string[], tables: object[] }>}
 */
async function bulkCreateTables(outletId, rows) {
  const prisma = getDbClient();
  const clean = (rows || []).filter((r) => r && String(r.table_number || '').trim() !== '');
  if (clean.length === 0) throw new BadRequestError('Provide at least one table with a number');

  // Pre-filter against numbers that already exist for this outlet. The unique
  // constraint [outlet_id, table_number] is enforced regardless of is_deleted,
  // so we must consider soft-deleted rows too.
  const existingRows = await prisma.table.findMany({
    where: { outlet_id: outletId },
    select: { table_number: true },
  });
  const existingNumbers = new Set(existingRows.map((t) => t.table_number));

  // De-dupe within the incoming batch as well, and skip any that already exist.
  const seen = new Set();
  const skipped = [];
  const toCreate = [];
  for (const r of clean) {
    const num = String(r.table_number).trim();
    if (existingNumbers.has(num) || seen.has(num)) {
      skipped.push(num);
      continue;
    }
    seen.add(num);
    toCreate.push(r);
  }

  if (toCreate.length === 0) {
    return { created: 0, skipped: skipped.length, skipped_numbers: skipped, tables: [] };
  }

  // Start positioning from the furthest-right existing table.
  const existing = await prisma.table.findMany({
    where: { outlet_id: outletId, is_deleted: false },
    select: { pos_x: true, pos_y: true },
    orderBy: { pos_x: 'desc' },
    take: 1,
  });
  let x = existing.length > 0 ? existing[0].pos_x + 100 : 20;
  const y = existing.length > 0 ? existing[0].pos_y : 20;

  const data = toCreate.map((r) => {
    const row = {
      outlet_id: outletId,
      table_number: String(r.table_number).trim(),
      seating_capacity: Number(r.capacity || r.seating_capacity) || 4,
      area_id: r.area_id || null,
      status: 'available',
      pos_x: x,
      pos_y: y,
      width: 80,
      height: 80,
      shape: r.shape || 'square',
      rotation: 0,
    };
    x += 100; // next table to the right
    return row;
  });

  // skipDuplicates guards against a race where a number is created between the
  // pre-filter read and this write; pre-filtering already handles soft-deleted rows.
  await prisma.table.createMany({ data, skipDuplicates: true });
  const created = await prisma.table.findMany({
    where: { outlet_id: outletId, table_number: { in: data.map((d) => d.table_number) }, is_deleted: false },
  });

  const io = getIO();
  if (io) io.of('/orders').to(`outlet:${outletId}`).emit('tables_changed', { outlet_id: outletId });

  return {
    created: created.length,
    skipped: skipped.length,
    skipped_numbers: skipped,
    tables: created,
  };
}

/**
 * Bulk-updates the status of multiple tables at once (tick-select → mark free /
 * change status). Emits a socket event per table so all devices stay in sync.
 * @param {string[]} tableIds
 * @param {string} status
 * @returns {Promise<{ updated: number, table_ids: string[] }>}
 */
async function bulkUpdateTableStatus(tableIds, status, caller = null) {
  const prisma = getDbClient();
  let tables = await prisma.table.findMany({
    where: { id: { in: tableIds }, is_deleted: false },
    select: { id: true, outlet_id: true, table_number: true },
  });
  // Tenant guard: a restricted caller may only touch its own outlet's tables —
  // silently drop any out-of-scope ids before the updateMany (owner/super_admin
  // and the trusted null-caller path keep full cross-outlet reach).
  if (caller) {
    const owned = [];
    for (const t of tables) if (await isOwned(t, caller)) owned.push(t);
    tables = owned;
  }
  if (tables.length === 0) throw new NotFoundError('No matching tables found');

  // When freeing tables, also clear their current order link and any cleaning
  // reminder schedule (stops the dirty/cleaning loop for those tables).
  await prisma.table.updateMany({
    where: { id: { in: tables.map((t) => t.id) } },
    data: {
      status,
      ...(status === 'available'
        ? { current_order_id: null, auto_free_at: null, cleaning_started_at: null, reminder_count: 0 }
        : {}),
    },
  });

  const io = getIO();
  if (io) {
    for (const t of tables) {
      io.of('/orders').to(`outlet:${t.outlet_id}`).emit('table_status_change', {
        table_id: t.id, status, table_number: t.table_number,
      });
    }
  }

  return { updated: tables.length, table_ids: tables.map((t) => t.id) };
}

/**
 * Soft deletes a table.
 */
async function deleteTable(tableId, caller = null) {
  const prisma = getDbClient();
  try {
    // Tenant guard: a restricted caller may only delete its own outlet's tables
    // (the delete routes gate on enforceOutletScope, which never validates :id).
    await assertTableAccess(prisma, tableId, caller);
    return await prisma.table.update({ where: { id: tableId }, data: { is_deleted: true } });
  } catch (error) {
    if (error instanceof NotFoundError) throw error;
    logger.error('Delete table failed', { error: error.message });
    throw error;
  }
}

/**
 * Bulk saves the entire floor plan layout (positions + area positions) in one transaction.
 */
async function saveFloorPlan(outletId, tables, areas) {
  const prisma = getDbClient();
  try {
    await prisma.$transaction(async (tx) => {
      // Update each table's position, shape, size, area
      for (const t of tables) {
        const updateData = {
          pos_x: t.pos_x,
          pos_y: t.pos_y,
          width: t.width,
          height: t.height,
          shape: t.shape,
          rotation: t.rotation || 0,
        };
        if (t.area_id !== undefined) updateData.area_id = t.area_id || null;
        if (t.table_number !== undefined) updateData.table_number = t.table_number;
        if (t.seating_capacity !== undefined) updateData.seating_capacity = t.seating_capacity;

        await tx.table.updateMany({
          where: { id: t.id, outlet_id: outletId, is_deleted: false },
          data: updateData,
        });
      }

      // Update each area's position and size
      for (const a of (areas || [])) {
        const areaUpdate = {};
        if (a.pos_x !== undefined) areaUpdate.pos_x = a.pos_x;
        if (a.pos_y !== undefined) areaUpdate.pos_y = a.pos_y;
        if (a.width !== undefined) areaUpdate.width = a.width;
        if (a.height !== undefined) areaUpdate.height = a.height;
        if (a.color !== undefined) areaUpdate.color = a.color;
        if (a.name !== undefined) areaUpdate.name = a.name;

        if (Object.keys(areaUpdate).length > 0) {
          await tx.tableArea.updateMany({
            where: { id: a.id, outlet_id: outletId, is_deleted: false },
            data: areaUpdate,
          });
        }
      }
    });

    // Return fresh full layout
    return await listTables(outletId);
  } catch (error) {
    logger.error('Save floor plan failed', { error: error.message });
    throw error;
  }
}

/**
 * Lists table areas for an outlet.
 */
async function listTableAreas(outletId) {
  const prisma = getDbClient();
  return await prisma.tableArea.findMany({
    where: { outlet_id: outletId, is_deleted: false },
    orderBy: { display_order: 'asc' },
    include: { _count: { select: { tables: { where: { is_deleted: false } } } } },
  });
}

/**
 * Creates a new table area (zone).
 */
async function createTableArea(data) {
  const prisma = getDbClient();
  try {
    return await prisma.tableArea.create({
      data: {
        outlet_id: data.outlet_id,
        name: data.name,
        display_order: data.display_order || 0,
        color: data.color || '#1e293b',
        pos_x: data.pos_x || 0,
        pos_y: data.pos_y || 0,
        width: data.width || 400,
        height: data.height || 300,
      },
    });
  } catch (error) {
    logger.error('Create table area failed', { error: error.message });
    throw error;
  }
}

/**
 * Updates a table area.
 */
async function updateTableArea(areaId, data, caller = null) {
  const prisma = getDbClient();
  try {
    const area = await prisma.tableArea.findFirst({ where: { id: areaId, is_deleted: false } });
    await assertOwned(area, caller, { label: 'Table area' });

    const updateData = {};
    if (data.name !== undefined) updateData.name = data.name;
    if (data.display_order !== undefined) updateData.display_order = data.display_order;
    if (data.color !== undefined) updateData.color = data.color;
    if (data.pos_x !== undefined) updateData.pos_x = data.pos_x;
    if (data.pos_y !== undefined) updateData.pos_y = data.pos_y;
    if (data.width !== undefined) updateData.width = data.width;
    if (data.height !== undefined) updateData.height = data.height;

    return await prisma.tableArea.update({ where: { id: areaId }, data: updateData });
  } catch (error) {
    if (error instanceof NotFoundError) throw error;
    logger.error('Update table area failed', { error: error.message });
    throw error;
  }
}

/**
 * Soft deletes a table area. Unlinks tables from the area.
 */
async function deleteTableArea(areaId, caller = null) {
  const prisma = getDbClient();
  try {
    const area = await prisma.tableArea.findFirst({ where: { id: areaId, is_deleted: false } });
    await assertOwned(area, caller, { label: 'Table area' });
    await prisma.$transaction([
      prisma.table.updateMany({ where: { area_id: areaId, is_deleted: false }, data: { area_id: null } }),
      prisma.tableArea.update({ where: { id: areaId }, data: { is_deleted: true } }),
    ]);
  } catch (error) {
    logger.error('Delete table area failed', { error: error.message });
    throw error;
  }
}

/**
 * Generates the QR ordering URL for a table.
 *
 * Points at the main frontend's hash-routed diner page (/#/order) — the
 * maintained, currency-aware CustomerOrderPage — matching exactly how
 * frontend/src/pages/QRCodesPage.jsx builds its links. The old standalone
 * customer-ui app (petpooja-menu.vercel.app) is stale, undeployed, and
 * hardcodes ₹, so it must never be the QR target. FRONTEND_URL overrides
 * the base (same env var the OAuth redirects already use).
 */
async function getTableQR(tableId, caller = null) {
  const prisma = getDbClient();
  const table = await prisma.table.findUnique({ where: { id: tableId } });
  await assertOwned(table, caller, { label: 'Table' });
  const baseUrl = (process.env.FRONTEND_URL || 'https://petpooja-saas.vercel.app')
    .trim().replace(/\/+$/, '');
  return `${baseUrl}/#/order?outlet=${table.outlet_id}&table=${table.id}`;
}

/**
 * Auto-free popup actions, driven by the global client manager:
 *   - 'free':       free the table now (grace expired or staff confirmed)
 *   - 'cancel':     drop the schedule, keep the table occupied (staff will free manually)
 *   - 'reschedule': push the reminder out by `minutes` (snooze — customer still seated)
 */
async function autoFreeAction(tableId, action, minutes, caller = null) {
  const prisma = getDbClient();
  // Tenant guard: a restricted caller may only act on its own outlet's tables.
  const table = await assertTableAccess(prisma, tableId, caller);

  const io = getIO();
  const room = io ? io.of('/orders').to(`outlet:${table.outlet_id}`) : null;

  if (action === 'free') {
    await prisma.table.update({
      where: { id: tableId },
      data: { status: 'available', current_order_id: null, auto_free_at: null },
    });
    if (room) room.emit('table_status_change', { table_id: tableId, status: 'available', table_number: table.table_number });
    return { table_id: tableId, status: 'available' };
  }

  if (action === 'cancel') {
    await prisma.table.update({ where: { id: tableId }, data: { auto_free_at: null } });
    if (room) room.emit('table:auto_free_updated', { table_id: tableId, auto_free_at: null, cancelled: true });
    return { table_id: tableId, auto_free_at: null };
  }

  // reschedule
  const mins = Math.min(240, Math.max(1, Number(minutes) || 15));
  const autoFreeAt = new Date(Date.now() + mins * 60_000);
  await prisma.table.update({ where: { id: tableId }, data: { auto_free_at: autoFreeAt } });
  if (room) {
    room.emit('table:auto_free_updated', {
      table_id: tableId, table_number: table.table_number,
      auto_free_at: autoFreeAt.toISOString(), predicted_minutes: mins,
    });
  }
  return { table_id: tableId, auto_free_at: autoFreeAt.toISOString() };
}

/* ══════════════════════════════════════════════════════
   DIRTY / CLEANING LIFECYCLE
   On payment a dine-in table goes 'dirty' (cleaning) instead of free. The floor
   operator then either sets a timed reminder (autofree.scheduleCleaningReminder),
   marks it free, stops the reminder loop, or hands the still-dirty table to the
   next customer if cleaning finishes within CLEANING_WINDOW_MINUTES.
══════════════════════════════════════════════════════ */

/** Emits a table_status_change to the outlet floor. */
function emitTableStatus(outletId, tableId, status, tableNumber) {
  const io = getIO();
  if (io) {
    io.of('/orders').to(`outlet:${outletId}`).emit('table_status_change', {
      table_id: tableId, status, table_number: tableNumber,
    });
  }
}

/**
 * Hard "Mark as Free": frees the table immediately AND stops the auto-reminder
 * loop (clears the reminder schedule + cleaning anchor + count).
 */
async function markTableFree(tableId, caller = null) {
  const prisma = getDbClient();
  // Tenant guard: a restricted caller may only free its own outlet's tables.
  const table = await assertTableAccess(prisma, tableId, caller);

  // A "free" tapped offline can arrive after the table was seated again: an
  // open, unpaid order on the table always wins.
  const seated = await prisma.order.findFirst({
    where: {
      table_id: tableId, outlet_id: table.outlet_id, is_deleted: false, is_paid: false,
      status: { notIn: ['cancelled', 'voided', 'completed', 'refunded', 'paid'] },
    },
    select: { id: true },
  });
  if (seated) return table;

  const updated = await prisma.table.update({
    where: { id: tableId },
    data: {
      status: 'available',
      current_order_id: null,
      auto_free_at: null,
      cleaning_started_at: null,
      reminder_count: 0,
    },
  });
  emitTableStatus(table.outlet_id, tableId, 'available', table.table_number);
  return updated;
}

/**
 * "No more reminders": keep the table 'dirty' (still visibly needs cleaning) but
 * drop the reminder schedule so the loop stops nagging. A fresh timer can still
 * be started later via scheduleCleaningReminder.
 */
async function stopCleaningReminders(tableId, caller = null) {
  const prisma = getDbClient();
  // Tenant guard: a restricted caller may only act on its own outlet's tables.
  const table = await assertTableAccess(prisma, tableId, caller);

  const updated = await prisma.table.update({
    where: { id: tableId },
    data: { auto_free_at: null },
  });
  const io = getIO();
  if (io) {
    io.of('/orders').to(`outlet:${table.outlet_id}`).emit('table:cleaning_reminder_set', {
      table_id: tableId, table_number: table.table_number, status: 'dirty',
      auto_free_at: null, reminder_count: updated.reminder_count, stopped: true,
    });
  }
  return updated;
}

/**
 * Assign-during-cleaning: a still-'dirty' table may be handed to the next
 * customer if cleaning finishes within CLEANING_WINDOW_MINUTES of going dirty.
 * Clears the dirty/cleaning state so the table is immediately assignable in POS
 * (this is what lets the within-window reuse bypass the "dirty blocks reuse" UI
 * rule). Returns the freed table; the caller opens POS with it pre-selected.
 */
async function assignTableDuringCleaning(tableId, caller = null) {
  const prisma = getDbClient();
  const { CLEANING_WINDOW_MINUTES } = require('./autofree.service');
  // Tenant guard: a restricted caller may only reassign its own outlet's tables.
  const table = await assertTableAccess(prisma, tableId, caller);
  if (table.status !== 'dirty') {
    throw new BadRequestError('Table is not in a cleaning state');
  }
  if (table.cleaning_started_at) {
    const ageMs = Date.now() - new Date(table.cleaning_started_at).getTime();
    if (ageMs > CLEANING_WINDOW_MINUTES * 60_000) {
      throw new BadRequestError('Cleaning window has passed — mark the table free before reassigning');
    }
  }

  const updated = await prisma.table.update({
    where: { id: tableId },
    data: {
      status: 'available',
      current_order_id: null,
      auto_free_at: null,
      cleaning_started_at: null,
      reminder_count: 0,
    },
  });
  emitTableStatus(table.outlet_id, tableId, 'available', table.table_number);
  return updated;
}

/** Sets guest covers on a table and its live order (Batch 2: was device-only in mobile). */
async function updateCovers(tableId, covers, caller = null) {
  const prisma = getDbClient();
  const table = await assertTableAccess(prisma, tableId, caller);
  const value = Math.max(parseInt(covers, 10) || 0, 0);
  if (value > 50) throw new BadRequestError('Covers cannot exceed 50');
  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.table.update({ where: { id: tableId }, data: { covers: value } });
    if (table.current_order_id) {
      await tx.order.update({ where: { id: table.current_order_id }, data: { covers: value } });
    }
    await tx.auditLog.create({
      data: {
        user_id: caller?.id || null, outlet_id: table.outlet_id,
        action: 'TABLE_COVERS_UPDATED', entity_type: 'table', entity_id: tableId,
        new_values: { covers: value, order_id: table.current_order_id },
      },
    });
    return row;
  });
  emitTableStatus(table.outlet_id, tableId, updated.status, table.table_number);
  return updated;
}

/** Assigns (or clears) the waiter for a table + its live order. */
async function assignWaiter(tableId, waiterId, caller = null) {
  const prisma = getDbClient();
  const table = await assertTableAccess(prisma, tableId, caller);
  if (waiterId) {
    const staff = await prisma.staffProfile.findFirst({
      where: { outlet_id: table.outlet_id, is_deleted: false, OR: [{ user_id: waiterId }, { id: waiterId }] },
      select: { user_id: true },
    });
    if (!staff) throw new NotFoundError('Staff member not found in this outlet');
    waiterId = staff.user_id;
  }
  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.table.update({
      where: { id: tableId }, data: { waiter_id: waiterId || null },
    });
    if (table.current_order_id && waiterId) {
      await tx.order.update({
        where: { id: table.current_order_id }, data: { staff_id: waiterId },
      });
    }
    await tx.auditLog.create({
      data: {
        user_id: caller?.id || null, outlet_id: table.outlet_id,
        action: 'TABLE_WAITER_ASSIGNED', entity_type: 'table', entity_id: tableId,
        new_values: { waiter_id: waiterId || null, order_id: table.current_order_id },
      },
    });
    return row;
  });
  emitTableStatus(table.outlet_id, tableId, updated.status, table.table_number);
  return updated;
}

/**
 * Merges one table into another (Batch 2: mobile merge was local-only and
 * dangerous). Both tables must share an outlet. When both carry live
 * orders the source order's items merge into the target order (mergeOrder
 * guards paid/tendered bills); when the target is free the source order
 * transfers. Covers add up on the target; the source table is freed and
 * marked merged_into for the floor view.
 */
async function mergeTables(sourceTableId, targetTableId, caller = null) {
  const prisma = getDbClient();
  if (sourceTableId === targetTableId) throw new BadRequestError('Cannot merge a table into itself');
  const source = await assertTableAccess(prisma, sourceTableId, caller);
  const target = await assertTableAccess(prisma, targetTableId, caller);
  if (source.outlet_id !== target.outlet_id) throw new NotFoundError('Table not found');
  if (!source.current_order_id) throw new BadRequestError('Source table has no live order to merge');

  const orderService = require('./order.service');
  let mergedOrderId = target.current_order_id;
  if (target.current_order_id) {
    await orderService.mergeOrder(
      source.current_order_id, target.current_order_id, caller?.id, source.outlet_id,
    );
  } else {
    await orderService.transferTable(source.current_order_id, targetTableId, caller?.id);
    mergedOrderId = source.current_order_id;
  }

  const covers = (Number(source.covers) || 0) + (Number(target.covers) || 0);
  const mergedIds = Array.isArray(target.merged_table_ids) ? target.merged_table_ids : [];
  const updatedTarget = await prisma.$transaction(async (tx) => {
    const row = await tx.table.update({
      where: { id: targetTableId },
      data: {
        covers,
        merged_table_ids: [...new Set([...mergedIds, sourceTableId])],
        ...(source.waiter_id && !target.waiter_id ? { waiter_id: source.waiter_id } : {}),
      },
    });
    await tx.table.update({
      where: { id: sourceTableId },
      data: {
        status: 'available', current_order_id: null, covers: 0,
        merged_into_table_id: targetTableId,
      },
    });
    if (mergedOrderId) {
      await tx.order.update({ where: { id: mergedOrderId }, data: { covers } });
    }
    await tx.auditLog.create({
      data: {
        user_id: caller?.id || null, outlet_id: source.outlet_id,
        action: 'TABLES_MERGED', entity_type: 'table', entity_id: targetTableId,
        new_values: { source_table_id: sourceTableId, order_id: mergedOrderId, covers },
      },
    });
    return row;
  });
  emitTableStatus(source.outlet_id, targetTableId, updatedTarget.status, target.table_number);
  emitTableStatus(source.outlet_id, sourceTableId, 'available', source.table_number);
  return { target: updatedTarget, order_id: mergedOrderId, covers };
}

/** Clears merge markers (merged orders themselves cannot be un-merged). */
async function unmergeTable(tableId, caller = null) {
  const prisma = getDbClient();
  const table = await assertTableAccess(prisma, tableId, caller);
  const mergedIds = Array.isArray(table.merged_table_ids) ? table.merged_table_ids : [];
  await prisma.$transaction(async (tx) => {
    await tx.table.update({ where: { id: tableId }, data: { merged_table_ids: [] } });
    if (mergedIds.length) {
      await tx.table.updateMany({
        where: { id: { in: mergedIds }, merged_into_table_id: tableId },
        data: { merged_into_table_id: null },
      });
    }
    await tx.auditLog.create({
      data: {
        user_id: caller?.id || null, outlet_id: table.outlet_id,
        action: 'TABLE_UNMERGED', entity_type: 'table', entity_id: tableId,
        new_values: { cleared: mergedIds },
      },
    });
  });
  return prisma.table.findFirst({ where: { id: tableId } });
}

module.exports = {
  listTables,
  createTable,
  updateTable,
  updateTableStatus,
  bulkUpdateTableStatus,
  bulkCreateTables,
  deleteTable,
  saveFloorPlan,
  listTableAreas,
  createTableArea,
  updateTableArea,
  deleteTableArea,
  getTableQR,
  autoFreeAction,
  markTableFree,
  stopCleaningReminders,
  assignTableDuringCleaning,
  updateCovers,
  assignWaiter,
  mergeTables,
  unmergeTable,
};
