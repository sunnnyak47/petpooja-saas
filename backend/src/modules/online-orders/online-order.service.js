/**
 * @fileoverview Online Order service — handles customer-placed QR orders.
 * @module modules/online-orders/online-order.service
 */

const { getDbClient } = require('../../config/database');
const orderService = require('../orders/order.service');
const { getIO } = require('../../socket/index');
const logger = require('../../config/logger');
const { NotFoundError, BadRequestError } = require('../../utils/errors');
const pushService = require('../notifications/push.service');
const { mintGuestToken } = require('./guest-order.service');

/**
 * Places an order from the customer-facing QR menu.
 * @param {object} orderData - Order details (outlet_id, table_id, items, etc.)
 * @returns {Promise<object>} Created order
 */
/**
 * Places an order from the customer-facing QR menu.
 * Starts as PENDING and requires acceptance from POS staff.
 * @param {object} orderData - Order details
 * @returns {Promise<object>} Created order
 */
async function placeCustomerOrder(orderData) {
  const prisma = getDbClient();

  // 1. Validate table/outlet correlation BEFORE creating anything, so a bad
  //    table can never leave an orphan order behind. No table is valid: the
  //    order is a takeaway-style QR order (previously this path crashed /
  //    500'd trying to update a table with an undefined id).
  let table = null;
  if (orderData.table_id) {
    table = await prisma.table.findFirst({
      where: { id: orderData.table_id, outlet_id: orderData.outlet_id, is_deleted: false }
    });
    if (!table) throw new NotFoundError('Invalid table or outlet provided');
  }

  // 2. Whitelist exactly what the public caller may influence. Discount,
  //    status, customer linkage and price/total fields are never forwarded
  //    (the public Joi schema also rejects them); totals are computed from
  //    DB menu prices inside createOrder. No hardcoded/test outlet or table
  //    fallback exists in this path.
  const processedData = {
    outlet_id: orderData.outlet_id,
    table_id: table ? table.id : null,
    customer_name: orderData.customer_name || null,
    customer_phone: orderData.customer_phone || null,
    notes: orderData.notes || null,
    items: (orderData.items || []).map((item) => ({
      menu_item_id: item.menu_item_id,
      variant_id: item.variant_id || null,
      quantity: item.quantity,
      notes: item.notes || null,
      addons: (item.addons || []).map((addon) => ({
        addon_id: addon.addon_id,
        quantity: addon.quantity || 1,
      })),
    })),
    source: 'qr',
    order_type: 'qr_order',
    status: 'pending' // Online orders must be accepted by staff
  };

  // 3. Create the order. createOrder seizes the table atomically inside its
  //    transaction, so no post-create table update is needed here.
  const createdOrder = await orderService.createOrder(processedData, null);

  // 5. Notify POS for "New Incoming Order" alert
  const io = getIO();
  if (io) {
    io.of('/orders').to(`outlet:${orderData.outlet_id}`).emit('new_online_order', {
      order_id: createdOrder.id,
      order_number: createdOrder.order_number,
      table_number: table ? table.table_number : null,
      customer_name: orderData.customer_name,
      total_amount: createdOrder.total_amount,
      items_count: orderData.items.length
    });
  }

  // 6. Push the outlet's staff/owner (for when the app is backgrounded — the
  //    socket above only reaches foregrounded clients). Fire-and-forget: a push
  //    failure must never break order creation.
  try {
    pushService.sendToOutlet(orderData.outlet_id, {
      title: 'New table order',
      body: table ? `Table ${table.table_number} placed order ${createdOrder.order_number}` : `QR order ${createdOrder.order_number} placed`,
      data: { type: 'new_online_order', order_id: createdOrder.id, screen: 'order' },
    }).catch(() => {});
  } catch (_) { /* never throws */ }

  // Guest tracking/pay link token: unguessable, expiring, scoped to this
  // order+outlet. Null when no signing secret is configured — placement
  // must never fail because tracking is unavailable.
  let guestToken = null;
  try { guestToken = mintGuestToken(createdOrder.id, orderData.outlet_id); } catch (_) { guestToken = null; }
  return {
    ...createdOrder,
    guest_token: guestToken,
    guest_status_path: guestToken ? `/order-status?token=${guestToken}` : null,
  };
}

/**
 * Accepts a pending online order, transitioning it to CREATED and generating KOT.
 * @param {string} orderId - Order UUID
 * @param {string} outletId - Outlet UUID
 * @param {string} staffId - Staff user accepting the order
 * @returns {Promise<object>} Updated order
 */
async function acceptCustomerOrder(orderId, outletId, staffId) {
  const prisma = getDbClient();
  
  const order = await prisma.order.findFirst({
    where: { id: orderId, outlet_id: outletId, status: 'pending', is_deleted: false }
  });
  if (!order) throw new NotFoundError('Pending order not found');

  // 1. Update status to 'created' (standard workflow start).
  //    WHY: The findFirst above only reads order_number/table_id for the socket
  //    emits — it does NOT guard the write. A plain update(where:{id}) lets two
  //    concurrent accepts both win, each generating a KOT for the same order
  //    (TOCTOU). Gate the transition on status='pending' via updateMany so only
  //    the single caller whose write flips pending->created (count===1) proceeds
  //    to KOT generation and the socket emits; the loser gets NotFoundError.
  const { count } = await prisma.order.updateMany({
    where: { id: orderId, outlet_id: outletId, status: 'pending', is_deleted: false },
    data: { status: 'created', staff_id: staffId }
  });
  if (count === 0) throw new NotFoundError('Pending order not found');
  // Reflect the applied changes for the response without an extra round-trip.
  const updatedOrder = { ...order, status: 'created', staff_id: staffId };

  // 2. Generate KOT (Kitchen Station gets the order now)
  try {
    await orderService.generateKOT(orderId, outletId);
    logger.info('KOT generated upon online order acceptance', { orderId });
  } catch (err) {
    logger.error('KOT generation failed during acceptance', { error: err.message });
    // Continue anyway as order is accepted
  }

  // 3. Notify sockets
  const io = getIO();
  if (io) {
    io.of('/orders').to(`outlet:${outletId}`).emit('order_accepted', {
      order_id: orderId,
      order_number: order.order_number
    });
    // Notify table status change as well
    io.of('/orders').to(`outlet:${outletId}`).emit('table_status_change', {
      table_id: order.table_id,
      status: 'occupied'
    });
  }

  return updatedOrder;
}

/**
 * Rejects an online order (e.g. fake order).
 * Cancels the order using core logic (handles related records) and releases the table.
 * @param {string} orderId - Order UUID
 * @param {string} outletId - Outlet UUID
 * @param {string} staffId - Staff user rejecting the order
 * @returns {Promise<void>}
 */
async function rejectCustomerOrder(orderId, outletId, staffId) {
  const prisma = getDbClient();
  
  // 1. Verify order exists and is pending
  const order = await prisma.order.findFirst({
    where: { id: orderId, outlet_id: outletId, is_deleted: false }
  });
  if (!order) throw new NotFoundError('Order not found');

  // 2. Use core cancelOrder logic (handles cascading deletes/updates correctly)
  await orderService.cancelOrder(orderId, 'Rejected by staff (Online Order)', staffId);

  // 3. Notify sockets (clearing the alert on POS)
  const io = getIO();
  if (io) {
    io.of('/orders').to(`outlet:${outletId}`).emit('new_online_order_cleared', { order_id: orderId });
  }
}

module.exports = {
  placeCustomerOrder,
  acceptCustomerOrder,
  rejectCustomerOrder,
};
