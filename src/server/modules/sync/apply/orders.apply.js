const { getInitialsFromName, newUuid } = require('../../../../shared/utils/string');
const { CAIRO_DATE_SQL, CAIRO_NOW_SQL } = require('../../../../shared/constants/system');
const { parsePositiveInt, roundCurrency } = require('../../../../shared/utils/numbers');
const { logActivity } = require('../../../database/sync.helpers');
const { normalizePaymentMethod } = require('../../reports/reports.helpers');
const { adjustInventoryStock, generateUniqueBarcode, normalizeBarcodeInput } = require('../../inventory/inventory.helpers');
const {
  parseSyncBool,
  toPositiveIntOrNull,
  getOrCreateSalesInventoryForRental,
  normalizeSummarySizeCut,
  resolveSizeId,
  resolveColorId,
  resolveInventoryIdForSync,
  resolveSupplierId,
  findSupplierByIdentity,
  resolveSupplierForSync,
  resolveUserId,
  resolveEmployeeForSync,
  resolveBranchIdForSync,
} = require('../sync.utils');

async function applyOrderOperation(tx, operation, payload) {
    if (operation.entity_type === 'order' || operation.entity_type === 'sale') {
      const orderData = payload.order || payload;
      const orderOfflineUuid = payload.offline_uuid || orderData.offline_uuid;
      let exists = { rows: [] };
      if (orderOfflineUuid) {
        exists = await tx.query('SELECT * FROM orders WHERE offline_uuid = $1', [orderOfflineUuid]);
      }
      if (!exists.rows.length && operation.action !== 'create' && (orderData.id || operation.entity_id)) {
        exists = await tx.query('SELECT * FROM orders WHERE id = $1', [orderData.id || operation.entity_id]);
      }
      if (exists.rows.length) {
        const centralOrder = exists.rows[0];
        const centralOrderId = centralOrder.id;
        const centralBranchId = centralOrder.branch_id || orderData.branch_id || operation.branch_id || 1;

        if (operation.action === 'edit_order' || (operation.action === 'update' && Array.isArray(orderData.items) && orderData.items.length > 0)) {
          // 1. Compute stock deltas between existing order_items on Central and new items
          const { rows: oldItems } = await tx.query('SELECT * FROM order_items WHERE order_id = $1', [centralOrderId]);
          const makeVariantKey = (id, size, color) => `${id}::${(size || '').trim().toLowerCase()}::${(color || '').trim().toLowerCase()}`;
          const variantMap = new Map();
          for (const oi of oldItems) {
            const iId = Number(oi.inventory_id);
            const vKey = makeVariantKey(iId, oi.size, oi.color);
            const entry = variantMap.get(vKey) || { itemId: iId, size: oi.size || null, color: oi.color || null, oldQ: 0, newQ: 0 };
            entry.oldQ += Number(oi.quantity || 0);
            variantMap.set(vKey, entry);
          }
          const resolvedNewItems = [];
          for (const ni of (orderData.items || [])) {
            const resolvedInvId = await resolveInventoryIdForSync(tx, ni.inventory_id ?? ni.id, ni.barcode, ni.name);
            const iId = Number(resolvedInvId || ni.inventory_id || ni.id);
            resolvedNewItems.push({ ...ni, resolved_inventory_id: iId });
            const vKey = makeVariantKey(iId, ni.size, ni.color);
            const entry = variantMap.get(vKey) || { itemId: iId, size: ni.size || null, color: ni.color || null, oldQ: 0, newQ: 0 };
            entry.newQ += Number(ni.quantity || 0);
            variantMap.set(vKey, entry);
          }

          const variantEntries = Array.from(variantMap.values()).sort((a, b) => a.itemId - b.itemId);
          for (const v of variantEntries) {
            const diff = v.newQ - v.oldQ;
            if (diff !== 0) {
              await adjustInventoryStock(tx, {
                inventoryId: v.itemId,
                branchId: centralBranchId,
                quantityDelta: -diff,
                size: v.size,
                color: v.color,
              });
            }
          }

          // 2. Adjust customer total_spent if total_amount changed
          const newTotal = Number(orderData.total_amount ?? centralOrder.total_amount ?? 0);
          const oldTotal = Number(centralOrder.total_amount || 0);
          const totalDiff = Math.round((newTotal - oldTotal) * 100) / 100;
          if (centralOrder.customer_id && totalDiff !== 0) {
            await tx.query(
              'UPDATE customers SET total_spent = GREATEST(0, COALESCE(total_spent, 0) + $1) WHERE id = $2',
              [totalDiff, centralOrder.customer_id]
            );
          }

          const splitsToSave = orderData.payment_splits
            ? (typeof orderData.payment_splits === 'object' ? JSON.stringify(orderData.payment_splits) : orderData.payment_splits)
            : null;
          const normOrderMethod = normalizePaymentMethod(orderData.payment_method || centralOrder.payment_method || 'cash');

          await tx.query(
            `UPDATE orders
             SET total_amount = $1,
                 invoice_discount = $2,
                 invoice_discount_type = $3,
                 payment_method = $4,
                 seller_id = COALESCE($5, seller_id),
                 paid_amount = $6,
                 change_amount = $7,
                 cash_amount = $8,
                 card_amount = $9,
                 wallet_amount = $10,
                 bank_transfer_amount = $11,
                 payment_splits = $12
             WHERE id = $13`,
            [
              newTotal,
              Number(orderData.invoice_discount || 0),
              orderData.invoice_discount_type || 'amount',
              normOrderMethod,
              orderData.seller_id || null,
              Number(orderData.paid_amount || 0),
              Number(orderData.change_amount || 0),
              Number(orderData.cash_amount || 0),
              Number(orderData.card_amount || 0),
              Number(orderData.wallet_amount || 0),
              Number(orderData.bank_transfer_amount || 0),
              splitsToSave,
              centralOrderId,
            ]
          );

          await tx.query('DELETE FROM order_items WHERE order_id = $1', [centralOrderId]);
          for (const item of resolvedNewItems) {
            await tx.query(
              `INSERT INTO order_items (order_id, inventory_id, quantity, price_at_time, discount, discount_type, size, color)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [
                centralOrderId,
                item.resolved_inventory_id,
                Number(item.quantity || 1),
                Number(item.price_at_time ?? item.price ?? 0),
                Number(item.discount || 0),
                item.discount_type || 'amount',
                item.size || null,
                item.color ? String(item.color).trim() : null,
              ]
            );
          }

          return { success: true, order_id: centralOrderId, edited: true };
        }

        if (operation.action === 'update') {
          const splitsToSave = orderData.payment_splits
            ? (typeof orderData.payment_splits === 'object' ? JSON.stringify(orderData.payment_splits) : orderData.payment_splits)
            : null;
          const normOrderMethod = normalizePaymentMethod(orderData.payment_method || 'cash');
          const customerCreditParam = orderData.customer_credit_amount !== undefined && orderData.customer_credit_amount !== null
            ? Number(orderData.customer_credit_amount || 0)
            : null;
          await tx.query(
            `UPDATE orders 
             SET paid_amount = $1, 
                 change_amount = $2, 
                 payment_method = $3,
                 cash_amount = $4, 
                 card_amount = $5, 
                 wallet_amount = $6, 
                 bank_transfer_amount = $7, 
                 payment_splits = $8,
                 customer_credit_amount = COALESCE($9, customer_credit_amount)
             WHERE id = $10`,
            [
              orderData.paid_amount || 0,
              orderData.change_amount || 0,
              normOrderMethod,
              Number(orderData.cash_amount || 0),
              Number(orderData.card_amount || 0),
              Number(orderData.wallet_amount || 0),
              Number(orderData.bank_transfer_amount || 0),
              splitsToSave,
              customerCreditParam,
              centralOrderId
            ]
          );
          const settledAmt = Number(orderData.settled_payment_amount || 0);
          if (settledAmt > 0) {
            const settledMethod = normalizePaymentMethod(orderData.settled_payment_method || orderData.payment_method || 'cash');
            const opUuid = orderData.payment_offline_uuid || orderData.operation_uuid || operation.operation_uuid || null;
            const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
            const validPaymentUuid = opUuid && uuidRegex.test(String(opUuid).trim()) ? String(opUuid).trim() : null;
            let alreadyRecorded = false;
            if (validPaymentUuid) {
              const byUuidOrMarker = await tx.query(
                'SELECT id FROM order_payments WHERE offline_uuid = $1 OR notes LIKE $2 LIMIT 1',
                [validPaymentUuid, `%[SYNC-${opUuid}]%`]
              );
              if (byUuidOrMarker.rows.length) alreadyRecorded = true;
            } else if (opUuid) {
              const byMarker = await tx.query(
                'SELECT id FROM order_payments WHERE notes LIKE $1 LIMIT 1',
                [`%[SYNC-${opUuid}]%`]
              );
              if (byMarker.rows.length) alreadyRecorded = true;
            } else {
              const existingOrderPmt = await tx.query(
                'SELECT id FROM order_payments WHERE order_id = $1 AND amount = $2 AND payment_method = $3 LIMIT 1',
                [centralOrderId, settledAmt, settledMethod]
              );
              if (existingOrderPmt.rows.length) {
                alreadyRecorded = true;
              }
            }
            if (!alreadyRecorded) {
              const pmtNotes = `سداد دفعة متبقية للطلب #${centralOrderId}${opUuid ? ` [SYNC-${opUuid}]` : ''}`;
              const pmtSellerId = await resolveEmployeeForSync(tx, orderData.seller_id);
              await tx.query(
                `INSERT INTO order_payments (order_id, amount, payment_method, payment_date, branch_id, seller_id, notes, offline_uuid)
                 VALUES ($1, $2, $3, ${CAIRO_NOW_SQL}, $4, $5, $6, $7)`,
                [centralOrderId, settledAmt, settledMethod, centralBranchId, pmtSellerId, pmtNotes, validPaymentUuid]
              );
            }
          }
          return { success: true, order_id: centralOrderId, updated: true };
        }
        return { success: true, order_id: centralOrderId, deduplicated: true };
      }
      const branchId = await resolveBranchIdForSync(tx, orderData.branch_id, operation.branch_id || 1);
      const customer = payload.customer || {};
      if (customer.phone) {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`customer-phone:${customer.phone}`]);
      }
      let customerId;
      const existingCustomer = await tx.query('SELECT id FROM customers WHERE phone = $1 AND branch_id = $2 FOR UPDATE', [customer.phone || '', branchId]);
      if (existingCustomer.rows.length) {
        customerId = existingCustomer.rows[0].id;
        await tx.query('UPDATE customers SET total_spent = COALESCE(total_spent, 0) + $1 WHERE id = $2', [orderData.total_amount || 0, customerId]);
      } else {
        const customerRes = await tx.query(
          `INSERT INTO customers (name, initials, phone, join_date, total_spent, status, branch_id, offline_uuid)
           VALUES ($1, $2, $3, CURRENT_DATE, $4, 'نشط', $5, $6) RETURNING id`,
          [customer.name || 'عميل', getInitialsFromName(customer.name || 'عميل'), customer.phone || null, orderData.total_amount || 0, branchId, newUuid()]
        );
        customerId = customerRes.rows[0].id;
      }
      await tx.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [4001, branchId]);
      let orderResetAt = null;
      try {
        const resetRes = await tx.query(
          'SELECT value FROM settings WHERE key IN ($1, $2)',
          [`invoice_counter_reset_at_${branchId}`, 'invoice_counter_reset_at']
        );
        for (const row of resetRes.rows) {
          if (row.value && (!orderResetAt || row.value > orderResetAt)) orderResetAt = row.value;
        }
      } catch {}
      const invParams = [branchId];
      let invQuery = "SELECT COALESCE(MAX(CAST(branch_invoice_number AS INTEGER)), 0) + 1 AS next_no FROM orders WHERE branch_id = $1 AND COALESCE(order_source, 'pos') IN ('cashier', 'pos')";
      if (orderResetAt) {
        invParams.push(orderResetAt);
        invQuery += ` AND order_date >= $${invParams.length}`;
      }
      const invoiceRes = await tx.query(invQuery, invParams);
      let nextBranchInvoiceNumber = Number(invoiceRes.rows[0].next_no) || 1;
      const providedInvoiceNo = Number(orderData.branch_invoice_number);
      if (Number.isInteger(providedInvoiceNo) && providedInvoiceNo > 0) {
        const conflictParams = [branchId, providedInvoiceNo];
        let conflictQuery = "SELECT id FROM orders WHERE branch_id = $1 AND branch_invoice_number = $2 AND COALESCE(order_source, 'pos') IN ('cashier', 'pos')";
        if (orderResetAt) {
          conflictParams.push(orderResetAt);
          conflictQuery += ` AND order_date >= $${conflictParams.length}`;
        }
        conflictQuery += ' LIMIT 1';
        const conflictCheck = await tx.query(conflictQuery, conflictParams);
        if (!conflictCheck.rows.length) {
          nextBranchInvoiceNumber = providedInvoiceNo;
        }
      }

      const sellerId = await resolveEmployeeForSync(
        tx,
        orderData.seller_id || payload.seller_id,
        orderData.seller_ref || payload.seller_ref
      );

      const splitsToSave = orderData.payment_splits
        ? (typeof orderData.payment_splits === 'object' ? JSON.stringify(orderData.payment_splits) : orderData.payment_splits)
        : null;
      const normOrderMethod = normalizePaymentMethod(orderData.payment_method || 'cash');

      const insertOrderRes = await tx.query(
        `INSERT INTO orders (
          customer_id, total_amount, order_date, branch_id, payment_method,
          seller_id, paid_amount, change_amount, invoice_discount, invoice_discount_type,
          branch_invoice_number, offline_uuid,
          cash_amount, card_amount, wallet_amount, bank_transfer_amount, payment_splits
        )
         VALUES ($1, $2, COALESCE($12::timestamp, ${CAIRO_NOW_SQL}), $3, $4, $5, $6, $7, $8, $9, $10, $11, $13, $14, $15, $16, $17)
         ON CONFLICT (offline_uuid) DO NOTHING
         RETURNING id`,
        [
          customerId, orderData.total_amount || 0, branchId, normOrderMethod,
          sellerId, orderData.paid_amount || 0, orderData.change_amount || 0, orderData.invoice_discount || 0,
          orderData.invoice_discount_type || 'amount', nextBranchInvoiceNumber, orderOfflineUuid,
          orderData.order_date || null,
          Number(orderData.cash_amount || 0),
          Number(orderData.card_amount || 0),
          Number(orderData.wallet_amount || 0),
          Number(orderData.bank_transfer_amount || 0),
          splitsToSave
        ]
      );
      if (!insertOrderRes.rows.length) {
        const fallback = await tx.query('SELECT id FROM orders WHERE offline_uuid = $1', [orderOfflineUuid]);
        return { success: true, order_id: fallback.rows[0]?.id, deduplicated: true };
      }
      const orderId = insertOrderRes.rows[0].id;

      // Resolve each item's Central inventory_id by barcode first, then pre-sort ascending to prevent deadlocks
      const resolvedItems = [];
      for (const rawItem of (payload.items || [])) {
        const resolvedInvId = await resolveInventoryIdForSync(tx, rawItem.inventory_id, rawItem.barcode, rawItem.name);
        resolvedItems.push({ ...rawItem, inventory_id: resolvedInvId || rawItem.inventory_id });
      }
      const sortedSyncItems = resolvedItems.sort((a, b) => Number(a.inventory_id) - Number(b.inventory_id));

      for (const item of sortedSyncItems) {
        const qty = parsePositiveInt(item.quantity, 'quantity');
        await tx.query(
          'INSERT INTO order_items (order_id, inventory_id, quantity, price_at_time, discount, discount_type, size, color) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
          [orderId, item.inventory_id, qty, item.price || 0, item.discount || 0, item.discount_type || 'amount', item.size || null, item.color ? String(item.color).trim() : null]
        );

        // Check & lock branch stock
        const branchStockRes = await tx.query(
          'SELECT stock_level FROM inventory_branches WHERE inventory_id = $1 AND branch_id = $2 FOR UPDATE',
          [item.inventory_id, branchId]
        );
        const currentBranchStock = Number(branchStockRes.rows[0]?.stock_level || 0);
        if (currentBranchStock < qty) {
          const deficit = qty - currentBranchStock;
          console.warn(`[Sync Conflict] Deficit detected during offline order replay for inventory #${item.inventory_id} at branch #${branchId}: required ${qty}, available ${currentBranchStock}, deficit ${deficit}`);
          await logActivity(
            null,
            'SyncService',
            'تعارض مزامنة مخزون فرع',
            `عجز في مخزون الفرع #${branchId} للمنتج #${item.inventory_id} (المطلوب: ${qty}، المتاح: ${currentBranchStock}، العجز: ${deficit}) في طلب #${orderId}`,
            'Sync',
            branchId
          );
        }

        // Check & lock global stock
        const globalStockRes = await tx.query(
          'SELECT stock_level FROM inventory WHERE id = $1 FOR UPDATE',
          [item.inventory_id]
        );
        const currentGlobalStock = Number(globalStockRes.rows[0]?.stock_level || 0);
        if (currentGlobalStock < qty) {
          const deficit = qty - currentGlobalStock;
          console.warn(`[Sync Conflict] Deficit detected during offline order replay for global inventory #${item.inventory_id}: required ${qty}, available ${currentGlobalStock}, deficit ${deficit}`);
          await logActivity(
            null,
            'SyncService',
            'تعارض مزامنة مخزون عام',
            `عجز في المخزون العام للمنتج #${item.inventory_id} (المطلوب: ${qty}، المتاح: ${currentGlobalStock}، العجز: ${deficit}) في طلب #${orderId}`,
            'Sync',
            branchId
          );
        }

        await adjustInventoryStock(tx, {
          inventoryId: item.inventory_id,
          branchId,
          quantityDelta: -qty,
          size: item.size || null,
          color: item.color || null,
        });
      }
      return;
    }

    if (operation.entity_type === 'return') {
      const exists = await tx.query('SELECT id FROM returns WHERE offline_uuid = $1', [payload.offline_uuid]);
      if (exists.rows.length) return;
      const branchId = payload.branch_id || operation.branch_id || 1;

      let resolvedOrderId = payload.order_id;
      if (payload.order_offline_uuid) {
        const orderLookup = await tx.query(
          'SELECT id FROM orders WHERE offline_uuid::text LIKE $1 LIMIT 1',
          [payload.order_offline_uuid + '%']
        );
        if (orderLookup.rows.length) {
          resolvedOrderId = orderLookup.rows[0].id;
        }
      } else if (resolvedOrderId) {
        const idStr = String(resolvedOrderId).trim();
        if (idStr.toUpperCase().startsWith('OFF-')) {
          const offlinePart = idStr.slice(4);
          const orderLookup = await tx.query(
            'SELECT id FROM orders WHERE offline_uuid::text LIKE $1 OR offline_uuid::text LIKE $2 LIMIT 1',
            [offlinePart + '%', idStr + '%']
          );
          resolvedOrderId = orderLookup.rows.length ? orderLookup.rows[0].id : null;
        } else if (!/^\d+$/.test(idStr)) {
          const orderLookup = await tx.query(
            'SELECT id FROM orders WHERE offline_uuid::text = $1 LIMIT 1',
            [idStr]
          );
          resolvedOrderId = orderLookup.rows.length ? orderLookup.rows[0].id : null;
        }
      }

      let sellerId = payload.seller_id || null;
      if (sellerId) {
        if (/^\d+$/.test(String(sellerId))) {
          const empCheck = await tx.query('SELECT id FROM employees WHERE id = $1', [sellerId]);
          if (!empCheck.rows.length) sellerId = null;
        } else {
          sellerId = null;
        }
      }
      let orderCustomer = null;
      if (resolvedOrderId) {
        if (/^\d+$/.test(String(resolvedOrderId))) {
          const orderCheck = await tx.query('SELECT id, customer_id FROM orders WHERE id = $1', [resolvedOrderId]);
          if (!orderCheck.rows.length) {
            resolvedOrderId = null;
          } else {
            orderCustomer = orderCheck.rows[0];
          }
        } else {
          resolvedOrderId = null;
        }
      }

      const finalReturnAmount = Number(payload.total_return_amount || 0);
      const normRefundMethod = normalizePaymentMethod(payload.refund_method || 'cash');
      const returnOfflineUuid = payload.offline_uuid || operation.operation_uuid || newUuid();
      const returnRes = await tx.query(
        `INSERT INTO returns (order_id, total_return_amount, branch_id, seller_id, offline_uuid, refund_method, return_date) VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamp, ${CAIRO_NOW_SQL})) RETURNING id`,
        [resolvedOrderId, finalReturnAmount, branchId, sellerId, returnOfflineUuid, normRefundMethod, payload.return_date || null]
      );
      const returnId = returnRes.rows[0].id;
      for (const item of payload.items || []) {
        const qty = parsePositiveInt(item.quantity, 'quantity');
        const resolvedInvId = (await resolveInventoryIdForSync(tx, item.inventory_id, item.barcode, item.name)) || item.inventory_id;
        try {
          await tx.query(
            'INSERT INTO return_items (return_id, inventory_id, quantity, price_at_time, size, color, discount, discount_type) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
            [returnId, resolvedInvId, qty, item.price || 0, item.size || null, item.color ? String(item.color).trim() : null, Number(item.discount || 0), item.discount_type || 'amount']
          );
        } catch {
          await tx.query(
            'INSERT INTO return_items (return_id, inventory_id, quantity, price_at_time, size) VALUES ($1, $2, $3, $4, $5)',
            [returnId, resolvedInvId, qty, item.price || 0, item.size || null]
          );
        }
        await adjustInventoryStock(tx, {
          inventoryId: resolvedInvId,
          branchId,
          quantityDelta: qty,
          size: item.size || null,
          color: item.color || null,
        });
      }
      if (orderCustomer && orderCustomer.customer_id && finalReturnAmount > 0) {
        if (normRefundMethod === 'customer_credit' || normRefundMethod === 'wallet_credit') {
          const custBefore = await tx.query('SELECT COALESCE(wallet_balance, 0) AS wallet_balance FROM customers WHERE id = $1 FOR UPDATE', [orderCustomer.customer_id]);
          const bBefore = roundCurrency(Number(custBefore.rows[0]?.wallet_balance || 0));
          const bAfter = roundCurrency(bBefore + finalReturnAmount);
          await tx.query(
            'UPDATE customers SET total_spent = GREATEST(0, total_spent - $1), wallet_balance = $2 WHERE id = $3',
            [finalReturnAmount, bAfter, orderCustomer.customer_id]
          );
          await tx.query(
            `INSERT INTO customer_wallet_transactions (
              customer_id, type, direction, amount, balance_before, balance_after,
              payment_method, reference_type, reference_id, reference_uuid,
              branch_id, notes, offline_uuid
            ) VALUES ($1, 'return_credit', 'credit', $2, $3, $4, 'return_credit', 'return', $5, $6, $7, $8, $9)
            ON CONFLICT (offline_uuid) DO NOTHING`,
            [
              orderCustomer.customer_id,
              finalReturnAmount,
              bBefore,
              bAfter,
              returnId,
              returnOfflineUuid,
              branchId,
              `مرتجع مبيعات (فاتورة #${resolvedOrderId}) إلى رصيد المحفظة`,
              returnOfflineUuid,
            ]
          );
        } else {
          await tx.query(
            'UPDATE customers SET total_spent = GREATEST(0, total_spent - $1) WHERE id = $2',
            [finalReturnAmount, orderCustomer.customer_id]
          );
        }
      }

      if (resolvedOrderId) {
        const nextStatus = payload.order_status === 'partially_returned' ? 'partially_returned' : 'returned';
        await tx.query('UPDATE orders SET status = $1 WHERE id = $2', [nextStatus, resolvedOrderId]);
      }
      return;
    }

    if (operation.entity_type === 'alteration') {
      const altUuid = payload.offline_uuid ? String(payload.offline_uuid) : null;
      if (operation.action === 'delete') {
        if (altUuid) {
          const delByUuid = await tx.query('DELETE FROM alterations WHERE offline_uuid = $1', [altUuid]);
          if (delByUuid.rowCount > 0) return { success: true };
        }
        await tx.query('DELETE FROM alterations WHERE id = $1', [payload.id]);
        return { success: true };
      }
      if (operation.action === 'update') {
        if (altUuid) {
          const updByUuid = await tx.query(
            'UPDATE alterations SET status = COALESCE($1, status), description = COALESCE($2, description), due_date = COALESCE($3, due_date) WHERE offline_uuid = $4',
            [payload.status, payload.description, payload.due_date, altUuid]
          );
          if (updByUuid.rowCount > 0) return { success: true };
        }
        await tx.query(
          'UPDATE alterations SET status = COALESCE($1, status), description = COALESCE($2, description), due_date = COALESCE($3, due_date) WHERE id = $4',
          [payload.status, payload.description, payload.due_date, payload.id]
        );
        return { success: true };
      }
      if (altUuid) {
        const byUuid = await tx.query('SELECT id FROM alterations WHERE offline_uuid = $1 LIMIT 1', [altUuid]);
        if (byUuid.rows.length) {
          return { success: true, id: byUuid.rows[0].id, deduplicated: true };
        }
      }
      const targetBranchId = payload.branch_id || operation.branch_id || 1;
      const exists = payload.id ? await tx.query('SELECT id, branch_id, description FROM alterations WHERE id = $1', [payload.id]) : { rows: [] };
      const sameExisting = exists.rows.length > 0 && Number(exists.rows[0].branch_id) === Number(targetBranchId) && exists.rows[0].description === payload.description;
      if (sameExisting) {
        return { success: true, id: exists.rows[0].id, deduplicated: true };
      }
      let orderId = payload.order_id || null;
      let customerId = payload.customer_id || null;
      let inventoryId = payload.inventory_id || null;

      if (payload.order_offline_uuid) {
        const ord = await tx.query('SELECT id FROM orders WHERE offline_uuid = $1 LIMIT 1', [payload.order_offline_uuid]);
        orderId = ord.rows.length ? ord.rows[0].id : null;
      } else if (orderId) {
        if (/^\d+$/.test(String(orderId))) {
          const ord = await tx.query('SELECT id FROM orders WHERE id = $1 LIMIT 1', [orderId]);
          orderId = ord.rows.length ? ord.rows[0].id : null;
        } else {
          const ord = await tx.query('SELECT id FROM orders WHERE offline_uuid::text = $1 LIMIT 1', [String(orderId)]);
          orderId = ord.rows.length ? ord.rows[0].id : null;
        }
      }

      if (payload.customer_offline_uuid) {
        const cust = await tx.query('SELECT id FROM customers WHERE offline_uuid = $1 LIMIT 1', [payload.customer_offline_uuid]);
        customerId = cust.rows.length ? cust.rows[0].id : null;
      } else if (customerId) {
        if (/^\d+$/.test(String(customerId))) {
          const cust = await tx.query('SELECT id FROM customers WHERE id = $1 LIMIT 1', [customerId]);
          customerId = cust.rows.length ? cust.rows[0].id : null;
        } else {
          const cust = await tx.query('SELECT id FROM customers WHERE offline_uuid::text = $1 LIMIT 1', [String(customerId)]);
          customerId = cust.rows.length ? cust.rows[0].id : null;
        }
      }

      if (inventoryId) {
        if (/^\d+$/.test(String(inventoryId))) {
          const inv = await tx.query('SELECT id FROM inventory WHERE id = $1 LIMIT 1', [inventoryId]);
          if (!inv.rows.length) inventoryId = null;
        } else {
          inventoryId = null;
        }
      }

      let orderItemId = payload.order_item_id || null;
      if (orderItemId && orderId) {
        const oiCheck = await tx.query('SELECT id FROM order_items WHERE id = $1 AND order_id = $2 LIMIT 1', [orderItemId, orderId]);
        if (!oiCheck.rows.length && inventoryId) {
          const oiFallback = await tx.query('SELECT id FROM order_items WHERE order_id = $1 AND inventory_id = $2 ORDER BY id LIMIT 1', [orderId, inventoryId]);
          orderItemId = oiFallback.rows[0]?.id || null;
        }
      }

      if (payload.id && exists.rows.length === 0) {
        await tx.query(
          'INSERT INTO alterations (id, order_id, customer_id, branch_id, description, status, due_date, inventory_id, offline_uuid, order_item_id, product_size) VALUES ($1, $2, $3, $4, $5, COALESCE($6, \'pending\'), $7, $8, $9, $10, $11)',
          [payload.id, orderId, customerId, targetBranchId, payload.description, payload.status, payload.due_date, inventoryId, altUuid, orderItemId, payload.product_size || null]
        );
        try {
          await tx.query("SELECT setval('alterations_id_seq', (SELECT GREATEST(MAX(id), 1) FROM alterations), true)");
        } catch {}
      } else {
        await tx.query(
          'INSERT INTO alterations (order_id, customer_id, branch_id, description, status, due_date, inventory_id, offline_uuid, order_item_id, product_size) VALUES ($1, $2, $3, $4, COALESCE($5, \'pending\'), $6, $7, $8, $9, $10)',
          [orderId, customerId, targetBranchId, payload.description, payload.status, payload.due_date, inventoryId, altUuid, orderItemId, payload.product_size || null]
        );
      }
      return { success: true };
    }
  return null;
}

module.exports = applyOrderOperation;
