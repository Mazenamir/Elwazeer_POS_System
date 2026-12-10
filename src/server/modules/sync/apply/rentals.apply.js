const { getInitialsFromName, newUuid } = require('../../../../shared/utils/string');
const { CAIRO_DATE_SQL } = require('../../../../shared/constants/system');
const { parsePositiveInt } = require('../../../../shared/utils/numbers');
const { logActivity } = require('../../../database/sync.helpers');
const { normalizePaymentMethod } = require('../../reports/reports.helpers');
const { recalculateCustomerTotalSpent, allocateNextRentalBranchInvoiceNumber } = require('../../rentals/rentals.helpers');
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

async function resolveRentalInventoryIdForSync(tx, candidateId, barcode = null, name = null) {
  const numId = Number(candidateId);
  if (numId && !Number.isNaN(numId) && numId > 0) {
    const byId = await tx.query('SELECT id FROM rental_inventory WHERE id = $1 LIMIT 1', [numId]);
    if (byId.rows.length) return byId.rows[0].id;
  }
  if (barcode && String(barcode).trim()) {
    const byBarcode = await tx.query('SELECT id FROM rental_inventory WHERE barcode = $1 LIMIT 1', [String(barcode).trim()]);
    if (byBarcode.rows.length) return byBarcode.rows[0].id;
  }
  if (name && String(name).trim()) {
    const byName = await tx.query('SELECT id FROM rental_inventory WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) AND is_deleted = FALSE LIMIT 1', [String(name).trim()]);
    if (byName.rows.length) return byName.rows[0].id;
  }
  return null;
}

async function applyRentalOperation(tx, operation, payload) {
    if (operation.entity_type === 'rental') {
      if (operation.action === 'edit_rental') {
        const groupUuid = payload.rental_group_uuid || null;
        const existingRes = groupUuid
          ? await tx.query('SELECT * FROM rentals WHERE rental_group_uuid = $1 ORDER BY id', [groupUuid])
          : (payload.offline_uuid
              ? await tx.query('SELECT * FROM rentals WHERE offline_uuid = $1 ORDER BY id', [payload.offline_uuid])
              : await tx.query('SELECT * FROM rentals WHERE id = $1 ORDER BY id', [payload.id || operation.entity_id]));
        if (!existingRes.rows.length) return;
        const existingRows = existingRes.rows;
        const primary = existingRows[0];
        const branchId = Number(payload.branch_id || primary.branch_id || operation.branch_id || 1);

        let sellerId = payload.seller_id !== undefined ? payload.seller_id : primary.seller_id;
        if (sellerId) {
          const empCheck = await tx.query('SELECT id FROM employees WHERE id = $1', [sellerId]);
          if (!empCheck.rows.length) sellerId = primary.seller_id;
        }

        const desiredItems = Array.isArray(payload.items) && payload.items.length > 0
          ? payload.items
          : existingRows.map((r) => ({ rental_inventory_id: r.rental_inventory_id }));
        const resolvedSlots = [];
        for (const it of desiredItems) {
          const resId = it.rental_inventory_id
            ? await resolveRentalInventoryIdForSync(tx, it.rental_inventory_id, it.rental_inventory_barcode, it.rental_inventory_name)
            : null;
          resolvedSlots.push(resId);
        }
        if (resolvedSlots.length === 0) resolvedSlots.push(null);

        if (primary.status === 'active') {
          const oldCounts = new Map();
          for (const r of existingRows) {
            if (r.rental_inventory_id) oldCounts.set(Number(r.rental_inventory_id), (oldCounts.get(Number(r.rental_inventory_id)) || 0) + 1);
          }
          const newCounts = new Map();
          for (const iid of resolvedSlots) {
            if (iid) newCounts.set(Number(iid), (newCounts.get(Number(iid)) || 0) + 1);
          }
          for (const iid of new Set([...oldCounts.keys(), ...newCounts.keys()])) {
            const diff = (oldCounts.get(iid) || 0) - (newCounts.get(iid) || 0);
            if (diff !== 0) {
              await tx.query(
                `UPDATE rental_inventory_branches
                 SET stock_level = GREATEST(0, COALESCE(stock_level, 0) + $1)
                 WHERE rental_inventory_id = $2 AND branch_id = $3`,
                [diff, iid, branchId]
              );
            }
          }
        }

        const splitsStr = payload.payment_splits
          ? (typeof payload.payment_splits === 'object' ? JSON.stringify(payload.payment_splits) : payload.payment_splits)
          : null;
        const customStr = payload.custom_items
          ? (typeof payload.custom_items === 'object' ? JSON.stringify(payload.custom_items) : payload.custom_items)
          : null;
        const normMethod = normalizePaymentMethod(payload.payment_method || primary.payment_method || 'cash');

        await tx.query(
          `UPDATE rentals
           SET rental_inventory_id = $1,
               pickup_date = COALESCE($2::date, pickup_date),
               return_date = COALESCE($3::date, return_date),
               total_price = COALESCE($4, total_price),
               deposit = COALESCE($5, deposit),
               paid_amount = COALESCE($6, paid_amount),
               remaining = COALESCE($7, remaining),
               daily_fine = COALESCE($8, daily_fine),
               seller_id = $9,
               notes = COALESCE($10, notes),
               national_id = COALESCE($11, national_id),
               id_card_guarantee = COALESCE($12, id_card_guarantee),
               payment_method = $13,
               payment_splits = $14,
               cash_amount = COALESCE($15, cash_amount),
               card_amount = COALESCE($16, card_amount),
               wallet_amount = COALESCE($17, wallet_amount),
               bank_transfer_amount = COALESCE($18, bank_transfer_amount),
               customer_credit_amount = COALESCE($19, customer_credit_amount),
               custom_items = $20,
               branch_invoice_number = COALESCE($21, branch_invoice_number)
           WHERE id = $22`,
          [
            resolvedSlots[0],
            payload.pickup_date || null,
            payload.return_date || null,
            payload.total_price ?? null,
            payload.deposit ?? null,
            payload.paid_amount ?? null,
            payload.remaining ?? null,
            payload.daily_fine ?? null,
            sellerId,
            payload.notes ?? null,
            payload.national_id ?? null,
            payload.id_card_guarantee !== undefined ? Boolean(payload.id_card_guarantee) : null,
            normMethod,
            splitsStr,
            payload.cash_amount ?? null,
            payload.card_amount ?? null,
            payload.wallet_amount ?? null,
            payload.bank_transfer_amount ?? null,
            payload.customer_credit_amount ?? null,
            customStr,
            payload.branch_invoice_number ?? null,
            primary.id,
          ]
        );

        const secondaryExisting = existingRows.slice(1);
        const secondaryDesired = resolvedSlots.slice(1);
        for (let i = 0; i < Math.max(secondaryExisting.length, secondaryDesired.length); i += 1) {
          const ex = secondaryExisting[i];
          const desiredItemId = secondaryDesired[i];
          if (ex && desiredItemId !== undefined) {
            await tx.query(
              `UPDATE rentals
               SET rental_inventory_id = $1,
                   pickup_date = COALESCE($2::date, pickup_date),
                   return_date = COALESCE($3::date, return_date),
                   daily_fine = COALESCE($4, daily_fine),
                   seller_id = $5,
                   notes = COALESCE($6, notes),
                   payment_method = $7,
                   branch_invoice_number = COALESCE($8, branch_invoice_number)
               WHERE id = $9`,
              [desiredItemId, payload.pickup_date || null, payload.return_date || null, payload.daily_fine ?? null, sellerId, payload.notes ?? null, normMethod, payload.branch_invoice_number ?? null, ex.id]
            );
          } else if (ex && desiredItemId === undefined) {
            await tx.query('DELETE FROM rentals WHERE id = $1', [ex.id]);
          } else if (!ex && desiredItemId !== undefined) {
            await tx.query(
              `INSERT INTO rentals (
                 customer_id, rental_inventory_id, branch_id, branch_invoice_number, pickup_date, return_date,
                 total_price, national_id, deposit, remaining, paid_amount, id_card_guarantee, notes, status,
                 daily_fine, seller_id, payment_method, rental_group_uuid, offline_uuid, booking_date
               ) VALUES ($1, $2, $3, $4, $5, $6, 0, $7, 0, 0, 0, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
              [
                primary.customer_id,
                desiredItemId,
                branchId,
                payload.branch_invoice_number || primary.branch_invoice_number || null,
                payload.pickup_date || primary.pickup_date,
                payload.return_date || primary.return_date,
                payload.national_id ?? primary.national_id,
                payload.id_card_guarantee !== undefined ? Boolean(payload.id_card_guarantee) : Boolean(primary.id_card_guarantee),
                payload.notes ?? primary.notes,
                primary.status,
                payload.daily_fine ?? primary.daily_fine ?? 0,
                sellerId,
                normMethod,
                primary.rental_group_uuid || groupUuid,
                newUuid(),
                primary.booking_date,
              ]
            );
          }
        }
        await recalculateCustomerTotalSpent(tx, primary.customer_id);
        return;
      }

      if (operation.action === 'add_items') {
        const rentalId = payload.id || operation.entity_id;
        const exists = payload.offline_uuid
          ? await tx.query('SELECT * FROM rentals WHERE offline_uuid = $1', [payload.offline_uuid])
          : (rentalId ? await tx.query('SELECT * FROM rentals WHERE id = $1', [rentalId]) : { rows: [] });
        const targetRental = exists.rows[0];
        if (targetRental) {
          await tx.query(
            `UPDATE rentals
             SET total_price = COALESCE($1, total_price),
                 remaining = COALESCE($2, remaining),
                 deposit = COALESCE($3, deposit),
                 custom_items = COALESCE($4, custom_items),
                 notes = COALESCE($5, notes)
             WHERE id = $6`,
            [
              payload.total_price !== undefined ? payload.total_price : null,
              payload.remaining !== undefined ? payload.remaining : null,
              payload.deposit !== undefined ? payload.deposit : null,
              payload.custom_items !== undefined ? (typeof payload.custom_items === 'object' ? JSON.stringify(payload.custom_items) : payload.custom_items) : null,
              payload.notes !== undefined ? payload.notes : null,
              targetRental.id,
            ]
          );

          const addedItemsList = Array.isArray(payload.added_inventory_items) && payload.added_inventory_items.length > 0
            ? payload.added_inventory_items
            : (Array.isArray(payload.added_inventory_ids) ? payload.added_inventory_ids.map((invId) => ({ rental_inventory_id: invId })) : []);
          const targetBranchId = targetRental.branch_id || operation.branch_id || 1;
          const groupUuid = payload.rental_group_uuid || targetRental.rental_group_uuid || null;

          for (const addedItem of addedItemsList) {
            const invId = Number(addedItem?.rental_inventory_id ?? addedItem);
            if (!invId) continue;
            const itemUuid = addedItem?.offline_uuid || newUuid();
            if (addedItem?.offline_uuid) {
              const dup = await tx.query('SELECT id FROM rentals WHERE offline_uuid = $1', [addedItem.offline_uuid]);
              if (dup.rows.length) continue;
            }
            await tx.query(
              `INSERT INTO rentals (
                 customer_id, rental_inventory_id, branch_id, pickup_date, return_date,
                 total_price, national_id, deposit, remaining, paid_amount,
                 id_card_guarantee, notes, status, daily_fine, seller_id,
                 payment_method, rental_group_uuid, offline_uuid
               ) VALUES (
                 $1, $2, $3, $4, $5,
                 0, $6, 0, 0, 0,
                 $7, $8, $9, $10, $11,
                 $12, $13, $14
               )`,
              [
                targetRental.customer_id,
                invId,
                targetBranchId,
                targetRental.pickup_date,
                targetRental.return_date,
                targetRental.national_id || null,
                Boolean(targetRental.id_card_guarantee),
                payload.notes || targetRental.notes || null,
                targetRental.status || 'booked',
                targetRental.daily_fine || 0,
                targetRental.seller_id || null,
                targetRental.payment_method || 'cash',
                groupUuid,
                itemUuid,
              ]
            );
            if (targetRental.status === 'active') {
              await tx.query(
                'UPDATE rental_inventory_branches SET stock_level = GREATEST(stock_level - 1, 0) WHERE rental_inventory_id = $1 AND branch_id = $2',
                [invId, targetBranchId]
              );
            }
          }
        }
        return { success: true };
      }
      if (operation.action === 'update') {
        const rentalId = payload.id;
        const exists = payload.offline_uuid
          ? await tx.query('SELECT * FROM rentals WHERE offline_uuid = $1', [payload.offline_uuid])
          : (rentalId ? await tx.query('SELECT * FROM rentals WHERE id = $1', [rentalId]) : { rows: [] });
        const existingRental = exists.rows[0];
        const targetId = existingRental?.id || rentalId;
        if (targetId) {
          const wasAlreadyReturned = existingRental?.status === 'returned';
          await tx.query(
            `UPDATE rentals
             SET remaining = COALESCE($1, remaining),
                 status = COALESCE($2, status),
                 fine_amount = COALESCE($3, fine_amount),
                 paid_amount = COALESCE($4, paid_amount),
                 cash_amount = COALESCE($5, cash_amount),
                 card_amount = COALESCE($6, card_amount),
                 wallet_amount = COALESCE($7, wallet_amount),
                 bank_transfer_amount = COALESCE($8, bank_transfer_amount),
                 payment_method = COALESCE($9, payment_method),
                 payment_splits = COALESCE($10, payment_splits),
                 actual_return_date = CASE WHEN $2 = 'returned' THEN COALESCE($12::date, CURRENT_DATE) ELSE actual_return_date END
             WHERE id = $11`,
            [
              payload.remaining !== undefined ? payload.remaining : null,
              payload.status || null,
              payload.fine_amount !== undefined ? payload.fine_amount : null,
              payload.paid_amount !== undefined ? payload.paid_amount : null,
              payload.cash_amount !== undefined ? payload.cash_amount : null,
              payload.card_amount !== undefined ? payload.card_amount : null,
              payload.wallet_amount !== undefined ? payload.wallet_amount : null,
              payload.bank_transfer_amount !== undefined ? payload.bank_transfer_amount : null,
              payload.payment_method ? normalizePaymentMethod(payload.payment_method) : null,
              payload.payment_splits ? (typeof payload.payment_splits === 'object' ? JSON.stringify(payload.payment_splits) : payload.payment_splits) : null,
              targetId,
              payload.actual_return_date || null,
            ]
          );

          const groupUuid = payload.rental_group_uuid || existingRental?.rental_group_uuid;
          if (groupUuid && payload.status) {
            await tx.query(
              `UPDATE rentals
               SET status = $1,
                   remaining = CASE WHEN id = $2 THEN remaining ELSE 0 END,
                   actual_return_date = CASE WHEN $1 = 'returned' THEN COALESCE($3::date, CURRENT_DATE) ELSE actual_return_date END
               WHERE rental_group_uuid = $4 AND id != $2`,
              [payload.status, targetId, payload.actual_return_date || null, groupUuid]
            );
          }

          if (payload.status === 'returned' && !wasAlreadyReturned) {
            const branchId = existingRental?.branch_id || operation.branch_id || 1;
            const invIds = Array.isArray(payload.rental_inventory_ids) && payload.rental_inventory_ids.length > 0
              ? payload.rental_inventory_ids
              : (existingRental?.rental_inventory_id ? [existingRental.rental_inventory_id] : []);
            for (const rInvId of invIds) {
              if (!rInvId) continue;
              await tx.query(
                `INSERT INTO rental_inventory_branches (rental_inventory_id, branch_id, stock_level)
                 VALUES ($1, $2, 1)
                 ON CONFLICT (rental_inventory_id, branch_id)
                 DO UPDATE SET stock_level = rental_inventory_branches.stock_level + 1`,
                [rInvId, branchId]
              );
            }
          }

          if (Number(payload.settled_payment_amount || 0) > 0) {
            const branchId = existingRental?.branch_id || operation.branch_id || 1;
            const settledAmt = Number(payload.settled_payment_amount);
            const settledMethod = payload.payment_method ? normalizePaymentMethod(payload.payment_method) : 'cash';
            const opUuid = payload.operation_uuid || operation.operation_uuid;
            let alreadyRecorded = false;
            if (opUuid) {
              const byMarker = await tx.query(
                'SELECT id FROM rental_payments WHERE notes LIKE $1 LIMIT 1',
                [`%[SYNC-${opUuid}]%`]
              );
              if (byMarker.rows.length) alreadyRecorded = true;
            } else {
              const existingRentalPmt = await tx.query(
                'SELECT id FROM rental_payments WHERE rental_id = $1 AND amount = $2 AND payment_method = $3 LIMIT 1',
                [targetId, settledAmt, settledMethod]
              );
              if (existingRentalPmt.rows.length) {
                alreadyRecorded = true;
              }
            }
            if (!alreadyRecorded) {
              const baseNotes = payload.settled_payment_notes || `سداد دفعة إيجار #${targetId}`;
              const pmtNotes = opUuid ? `${baseNotes} [SYNC-${opUuid}]` : baseNotes;
              const rentalPmtSellerId = await resolveEmployeeForSync(tx, payload.seller_id || existingRental?.seller_id);
              await tx.query(
                `INSERT INTO rental_payments (rental_id, amount, payment_method, payment_date, branch_id, seller_id, notes)
                 VALUES ($1, $2, $3, CURRENT_TIMESTAMP, $4, $5, $6)`,
                [
                  targetId,
                  settledAmt,
                  settledMethod,
                  branchId,
                  rentalPmtSellerId,
                  pmtNotes,
                ]
              );
            }
          }
        }
        return;
      }
      const exists = await tx.query('SELECT id FROM rentals WHERE offline_uuid = $1', [payload.offline_uuid]);
      if (exists.rows.length) return;
      const branchId = await resolveBranchIdForSync(tx, payload.rental?.branch_id, operation.branch_id || 1);
      const customer = payload.customer || {};
      let customerId;
      if (customer.phone) {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`customer-phone:${customer.phone}`]);
      }
      const existingCustomer = await tx.query('SELECT id FROM customers WHERE phone = $1 AND branch_id = $2 FOR UPDATE', [customer.phone || '', branchId]);
      if (existingCustomer.rows.length) {
        customerId = existingCustomer.rows[0].id;
      } else {
        const initials = getInitialsFromName(customer.name || 'عميل');
        const customerOfflineUuid = newUuid();
        try {
          const customerRes = await tx.query(
            `INSERT INTO customers (name, initials, phone, national_id, join_date, total_spent, status, branch_id, offline_uuid)
             VALUES ($1, $2, $3, $4, CURRENT_DATE, 0, 'نشط', $5, $6) RETURNING id`,
            [customer.name || 'عميل', initials, customer.phone || null, customer.national_id || null, branchId, customerOfflineUuid]
          );
          customerId = customerRes.rows[0].id;
        } catch (insertErr) {
          const retryCust = await tx.query('SELECT id FROM customers WHERE phone = $1 AND branch_id = $2 FOR UPDATE', [customer.phone || '', branchId]);
          if (retryCust.rows.length) {
            customerId = retryCust.rows[0].id;
          } else {
            throw insertErr;
          }
        }
      }
      let sellerId = payload.rental?.seller_id || null;
      if (sellerId) {
        const empCheck = await tx.query('SELECT id FROM employees WHERE id = $1', [sellerId]);
        if (!empCheck.rows.length) sellerId = null;
      }

      const rentalSplits = payload.rental?.payment_splits
        ? (typeof payload.rental.payment_splits === 'object' ? JSON.stringify(payload.rental.payment_splits) : payload.rental.payment_splits)
        : null;
      const rentalCustomItems = payload.rental?.custom_items
        ? (typeof payload.rental.custom_items === 'object' ? JSON.stringify(payload.rental.custom_items) : payload.rental.custom_items)
        : null;
      const normRentalMethod = normalizePaymentMethod(payload.rental?.payment_method || 'cash');
      const resolvedRentalInvId = payload.rental?.rental_inventory_id
        ? await resolveRentalInventoryIdForSync(
            tx,
            payload.rental.rental_inventory_id,
            payload.rental?.rental_inventory_barcode,
            payload.rental?.rental_inventory_name
          )
        : null;

      let branchInvoiceNumber = Number(payload.rental?.branch_invoice_number);
      const groupUuidVal = payload.rental?.rental_group_uuid || payload.rental_group_uuid || null;
      if (!Number.isInteger(branchInvoiceNumber) || branchInvoiceNumber <= 0) {
        if (groupUuidVal) {
          const siblingRes = await tx.query(
            'SELECT branch_invoice_number FROM rentals WHERE rental_group_uuid = $1 AND branch_invoice_number IS NOT NULL LIMIT 1',
            [groupUuidVal]
          );
          if (siblingRes.rows.length) {
            branchInvoiceNumber = Number(siblingRes.rows[0].branch_invoice_number);
          }
        }
        if (!Number.isInteger(branchInvoiceNumber) || branchInvoiceNumber <= 0) {
          branchInvoiceNumber = await allocateNextRentalBranchInvoiceNumber(tx, branchId);
        }
      }

      await tx.query(
        `INSERT INTO rentals (customer_id, rental_inventory_id, branch_id, branch_invoice_number, pickup_date, return_date, total_price, national_id, deposit, remaining, id_card_guarantee, notes, status, daily_fine, seller_id, payment_method, rental_group_uuid, offline_uuid, paid_amount, cash_amount, card_amount, wallet_amount, bank_transfer_amount, customer_credit_amount, wallet_overpayment_amount, payment_splits, custom_items, booking_date)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'booked', $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, COALESCE($27::date, CURRENT_DATE))`,
        [
          customerId, resolvedRentalInvId, branchId, branchInvoiceNumber, payload.rental?.pickup_date, payload.rental?.return_date,
          payload.rental?.total_price || 0, payload.rental?.national_id || null, payload.rental?.deposit || 0, payload.rental?.remaining || 0,
          !!payload.rental?.id_card_guarantee, payload.rental?.notes || null, payload.rental?.daily_fine || 0, sellerId, normRentalMethod,
          groupUuidVal, payload.offline_uuid,
          Number(payload.rental?.paid_amount || 0),
          Number(payload.rental?.cash_amount || 0),
          Number(payload.rental?.card_amount || 0),
          Number(payload.rental?.wallet_amount || 0),
          Number(payload.rental?.bank_transfer_amount || 0),
          Number(payload.rental?.customer_credit_amount || 0),
          Number(payload.rental?.wallet_overpayment_amount || 0),
          rentalSplits,
          rentalCustomItems,
          payload.rental?.booking_date || null,
        ]
      );
      await recalculateCustomerTotalSpent(tx, customerId);
      return;
    }

    if (operation.entity_type === 'rental_status') {
      const lookupUuid = payload.rental_offline_uuid || payload.offline_uuid;
      const lookupId = payload.rental_id || payload.id || operation.entity_id;
      const rentalRes = lookupUuid
        ? await tx.query('SELECT * FROM rentals WHERE offline_uuid = $1', [lookupUuid])
        : await tx.query('SELECT * FROM rentals WHERE id = $1', [lookupId]);
      if (!rentalRes.rows.length) return { success: false, not_found: true };
      const rental = rentalRes.rows[0];

      const isPickup = operation.action === 'pickup' || (operation.action === 'update' && payload.status === 'active');
      const isCancel = operation.action === 'cancel' || (operation.action === 'update' && payload.status === 'cancelled');
      const isReturn = operation.action === 'return' || (operation.action === 'update' && payload.status === 'returned');
      const isSell = operation.action === 'sell' || (operation.action === 'update' && payload.status === 'sold');
      const isPrepare = operation.action === 'prepare';
      const groupUuid = payload.rental_group_uuid || rental.rental_group_uuid || null;

      if (isPrepare) {
        const isPrep = payload.is_prepared !== false;
        if (groupUuid) {
          await tx.query(
            `UPDATE rentals
             SET is_prepared = $1,
                 prepared_at = CASE WHEN $1 = TRUE THEN COALESCE($2::timestamp, CURRENT_TIMESTAMP) ELSE NULL END,
                 prepared_by = CASE WHEN $1 = TRUE THEN COALESCE($3, prepared_by) ELSE NULL END,
                 prep_notes = COALESCE($4, prep_notes)
             WHERE id = $5 OR rental_group_uuid = $6`,
            [isPrep, payload.prepared_at || null, payload.prepared_by || null, payload.prep_notes || null, rental.id, groupUuid]
          );
        } else {
          await tx.query(
            `UPDATE rentals
             SET is_prepared = $1,
                 prepared_at = CASE WHEN $1 = TRUE THEN COALESCE($2::timestamp, CURRENT_TIMESTAMP) ELSE NULL END,
                 prepared_by = CASE WHEN $1 = TRUE THEN COALESCE($3, prepared_by) ELSE NULL END,
                 prep_notes = COALESCE($4, prep_notes)
             WHERE id = $5`,
            [isPrep, payload.prepared_at || null, payload.prepared_by || null, payload.prep_notes || null, rental.id]
          );
        }
        return { success: true, is_prepared: isPrep };
      }

      if (isPickup) {
        if (rental.status === 'active') return { success: true, already_active: true };
        let groupRentals = [rental];
        if (groupUuid) {
          const gRes = await tx.query('SELECT * FROM rentals WHERE rental_group_uuid = $1', [groupUuid]);
          if (gRes.rows.length) groupRentals = gRes.rows;
          await tx.query("UPDATE rentals SET status = 'active' WHERE rental_group_uuid = $1", [groupUuid]);
        } else {
          await tx.query("UPDATE rentals SET status = 'active' WHERE id = $1", [rental.id]);
        }

        const invIds = Array.isArray(payload.rental_inventory_ids) && payload.rental_inventory_ids.length > 0
          ? payload.rental_inventory_ids
          : groupRentals.map((r) => r.rental_inventory_id).filter(Boolean);

        for (const rInvId of invIds) {
          const rentalStockRes = await tx.query(
            'SELECT stock_level FROM rental_inventory_branches WHERE rental_inventory_id = $1 AND branch_id = $2 FOR UPDATE',
            [rInvId, rental.branch_id]
          );
          const currentStock = Number(rentalStockRes.rows[0]?.stock_level || 0);
          if (currentStock < 1) {
            console.warn(`[Sync Conflict] Deficit detected during offline rental pickup replay for rental #${rInvId} at branch #${rental.branch_id}`);
            await logActivity(
              null,
              'SyncService',
              'تعارض مزامنة تسليم إيجار',
              `عجز في مخزون الفرع #${rental.branch_id} لمنتج الإيجار #${rInvId} عند تسليم الحجز #${rental.id}`,
              'Sync',
              rental.branch_id
            );
          }
          await tx.query(
            'UPDATE rental_inventory_branches SET stock_level = GREATEST(stock_level - 1, 0) WHERE rental_inventory_id = $1 AND branch_id = $2',
            [rInvId, rental.branch_id]
          );
        }
        return { success: true, status: 'active' };
      }
      if (isCancel) {
        if (rental.status === 'cancelled') return { success: true, already_cancelled: true };
        const wasActive = rental.status === 'active';
        let groupRentals = [rental];
        if (groupUuid) {
          const gRes = await tx.query('SELECT * FROM rentals WHERE rental_group_uuid = $1', [groupUuid]);
          if (gRes.rows.length) groupRentals = gRes.rows;
          await tx.query("UPDATE rentals SET status = 'cancelled' WHERE rental_group_uuid = $1", [groupUuid]);
        } else {
          await tx.query("UPDATE rentals SET status = 'cancelled' WHERE id = $1", [rental.id]);
        }
        if (wasActive) {
          const invIds = Array.isArray(payload.rental_inventory_ids) && payload.rental_inventory_ids.length > 0
            ? payload.rental_inventory_ids
            : groupRentals.map((r) => r.rental_inventory_id).filter(Boolean);
          for (const rInvId of invIds) {
            await tx.query(
              `INSERT INTO rental_inventory_branches (rental_inventory_id, branch_id, stock_level)
               VALUES ($1, $2, 1)
               ON CONFLICT (rental_inventory_id, branch_id)
               DO UPDATE SET stock_level = rental_inventory_branches.stock_level + 1`,
              [rInvId, rental.branch_id]
            );
          }
        }
        return { success: true, status: 'cancelled' };
      }
      if (isReturn) {
        if (rental.status === 'returned') return { success: true, already_returned: true };
        let groupRentals = [rental];
        if (groupUuid) {
          const gRes = await tx.query('SELECT * FROM rentals WHERE rental_group_uuid = $1', [groupUuid]);
          if (gRes.rows.length) groupRentals = gRes.rows;
          await tx.query(
            "UPDATE rentals SET status = 'returned', actual_return_date = CURRENT_DATE, fine_amount = CASE WHEN id = $2 THEN $1 ELSE 0 END WHERE rental_group_uuid = $3",
            [payload.fine_amount || 0, rental.id, groupUuid]
          );
        } else {
          await tx.query("UPDATE rentals SET status = 'returned', actual_return_date = CURRENT_DATE, fine_amount = $1 WHERE id = $2", [payload.fine_amount || 0, rental.id]);
        }
        const invIds = Array.isArray(payload.rental_inventory_ids) && payload.rental_inventory_ids.length > 0
          ? payload.rental_inventory_ids
          : groupRentals.map((r) => r.rental_inventory_id).filter(Boolean);
        for (const rInvId of invIds) {
          await tx.query(
            `INSERT INTO rental_inventory_branches (rental_inventory_id, branch_id, stock_level)
             VALUES ($1, $2, 1)
             ON CONFLICT (rental_inventory_id, branch_id)
             DO UPDATE SET stock_level = rental_inventory_branches.stock_level + 1`,
            [rInvId, rental.branch_id]
          );
        }
        return { success: true, status: 'returned' };
      }
      if (isSell) {
        if (rental.status === 'sold') return { success: true, already_sold: true };
        const sellPrice = Number(payload.sell_price || rental.total_price || 0);
        if (!Number.isFinite(sellPrice) || sellPrice <= 0) throw new Error('Invalid sell price');
        const salesInventoryId = await getOrCreateSalesInventoryForRental(tx, rental.rental_inventory_id, sellPrice);
        const orderOfflineUuid = payload.order_offline_uuid || payload.operation_uuid || newUuid();
        const existingOrder = await tx.query('SELECT id FROM orders WHERE offline_uuid = $1', [orderOfflineUuid]);
        if (existingOrder.rows.length) {
          await tx.query("UPDATE orders SET order_source = 'rental_sale', branch_invoice_number = NULL WHERE id = $1", [existingOrder.rows[0].id]);
          await tx.query("UPDATE rentals SET sale_order_id = $1 WHERE id = $2", [existingOrder.rows[0].id, rental.id]);
        } else {
          const pMethod = normalizePaymentMethod(payload.payment_method || rental.payment_method || 'cash');
          let r_cash = 0;
          let r_card = 0;
          let r_wallet = 0;
          let r_bank = 0;
          if (pMethod === 'card') r_card = sellPrice;
          else if (pMethod === 'wallet') r_wallet = sellPrice;
          else if (pMethod === 'bank_transfer') r_bank = sellPrice;
          else r_cash = sellPrice;

          const orderRes = await tx.query(
            `INSERT INTO orders (
              customer_id, total_amount, order_date, branch_id, payment_method, seller_id,
              paid_amount, change_amount, order_source, branch_invoice_number, offline_uuid,
              cash_amount, card_amount, wallet_amount, bank_transfer_amount
            )
             VALUES ($1, $2, COALESCE($7::timestamp, timezone('utc', now())), $3, $4, $5, $2, 0, 'rental_sale', NULL, $6, $8, $9, $10, $11)
             RETURNING id`,
            [rental.customer_id, sellPrice, rental.branch_id, pMethod, rental.seller_id || null, orderOfflineUuid, payload.order_date || null, r_cash, r_card, r_wallet, r_bank]
          );
          await tx.query(
            'INSERT INTO order_items (order_id, inventory_id, quantity, price_at_time) VALUES ($1, $2, 1, $3)',
            [orderRes.rows[0].id, salesInventoryId, sellPrice]
          );
          await tx.query('UPDATE customers SET total_spent = COALESCE(total_spent, 0) + $1 WHERE id = $2', [sellPrice, rental.customer_id]);
          await tx.query("UPDATE rentals SET sale_order_id = $1 WHERE id = $2", [orderRes.rows[0].id, rental.id]);
        }
        await tx.query("UPDATE rentals SET status = 'sold', actual_return_date = CURRENT_DATE, total_price = $1 WHERE id = $2", [sellPrice, rental.id]);
        return { success: true, status: 'sold' };
      }
      if (operation.action === 'update' && payload.status === 'booked') {
        if (rental.status === 'booked') return { success: true, already_booked: true };
        const wasActive = rental.status === 'active';
        let groupRentals = [rental];
        if (groupUuid) {
          const gRes = await tx.query('SELECT * FROM rentals WHERE rental_group_uuid = $1', [groupUuid]);
          if (gRes.rows.length) groupRentals = gRes.rows;
          await tx.query("UPDATE rentals SET status = 'booked' WHERE rental_group_uuid = $1", [groupUuid]);
        } else {
          await tx.query("UPDATE rentals SET status = 'booked' WHERE id = $1", [rental.id]);
        }
        if (wasActive) {
          const invIds = Array.isArray(payload.rental_inventory_ids) && payload.rental_inventory_ids.length > 0
            ? payload.rental_inventory_ids
            : groupRentals.map((r) => r.rental_inventory_id).filter(Boolean);
          for (const rInvId of invIds) {
            await tx.query(
              `INSERT INTO rental_inventory_branches (rental_inventory_id, branch_id, stock_level)
               VALUES ($1, $2, 1)
               ON CONFLICT (rental_inventory_id, branch_id)
               DO UPDATE SET stock_level = rental_inventory_branches.stock_level + 1`,
              [rInvId, rental.branch_id]
            );
          }
        }
        return { success: true, status: 'booked' };
      }
      return { success: true };
    }

    if (operation.entity_type === 'rental_inventory') {
      if (operation.action === 'delete') {
        const riId = payload.id || operation.entity_id;
        if (riId) {
          await tx.query('UPDATE rental_inventory SET is_deleted = TRUE WHERE id = $1', [riId]);
        }
        return { success: true };
      }
      if (operation.action === 'create' || operation.action === 'update') {
        const riId = payload.id || operation.entity_id;
        const branchId = operation.branch_id || 1;
        let resolvedRiId = null;
        if (payload.barcode) {
          const byBc = await tx.query('SELECT id FROM rental_inventory WHERE barcode = $1 LIMIT 1', [payload.barcode]);
          if (byBc.rows.length) resolvedRiId = byBc.rows[0].id;
        }
        if (!resolvedRiId && riId && (operation.action === 'update' || !payload.barcode)) {
          const check = await tx.query('SELECT id FROM rental_inventory WHERE id = $1', [riId]);
          if (check.rows.length) resolvedRiId = check.rows[0].id;
        }
        if (resolvedRiId) {
          await tx.query(
            `UPDATE rental_inventory
             SET name = COALESCE($1, name),
                 category = COALESCE($2, category),
                 size_cut = COALESCE($3, size_cut),
                 color = COALESCE($4, color),
                 barcode = COALESCE($5, barcode),
                 price = COALESCE($6, price),
                 image_url = COALESCE($7, image_url),
                 gender = COALESCE($8, gender),
                 is_deleted = FALSE
             WHERE id = $9`,
            [
              payload.name || null,
              payload.category || null,
              payload.size_cut || null,
              payload.color || null,
              payload.barcode || null,
              payload.price !== undefined ? payload.price : null,
              payload.image_url || null,
              payload.gender || null,
              resolvedRiId,
            ]
          );
        } else {
          const ins = await tx.query(
            `INSERT INTO rental_inventory (name, category, size_cut, color, barcode, price, image_url, gender, is_deleted)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE)
             RETURNING id`,
            [
              payload.name || 'منتج تأجير',
              payload.category || null,
              payload.size_cut || null,
              payload.color || null,
              payload.barcode || null,
              Number(payload.price || 0),
              payload.image_url || null,
              payload.gender || 'both',
            ]
          );
          resolvedRiId = ins.rows[0]?.id;
        }
        if (resolvedRiId && Array.isArray(payload.branch_stocks)) {
          for (const bs of payload.branch_stocks) {
            if (bs.branch_id) {
              await tx.query(
                `INSERT INTO rental_inventory_branches (rental_inventory_id, branch_id, stock_level)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (rental_inventory_id, branch_id)
                 DO UPDATE SET stock_level = EXCLUDED.stock_level`,
                [resolvedRiId, bs.branch_id, Number(bs.stock_level || 0)]
              );
            }
          }
        } else if (resolvedRiId && payload.stock_level !== undefined) {
          await tx.query(
            `INSERT INTO rental_inventory_branches (rental_inventory_id, branch_id, stock_level)
             VALUES ($1, $2, $3)
             ON CONFLICT (rental_inventory_id, branch_id)
             DO UPDATE SET stock_level = EXCLUDED.stock_level`,
            [resolvedRiId, branchId, Number(payload.stock_level || 0)]
          );
        }
        return { success: true, id: resolvedRiId };
      }
      if (operation.action === 'transfer_from_sales') {
        const invId = Number(payload.inventory_id);
        const fromBranch = Number(payload.from_branch || operation.branch_id || 1);
        const toBranch = Number(payload.to_branch || fromBranch);
        const qty = Math.max(1, Number(payload.quantity || 1));
        const rItem = payload.rental_item || {};

        let targetInvId = null;
        if (payload.product_barcode) {
          const bRes = await tx.query('SELECT id FROM inventory WHERE barcode = $1 LIMIT 1', [payload.product_barcode]);
          if (bRes.rows.length) targetInvId = bRes.rows[0].id;
        }
        if (!targetInvId && invId) {
          const idRes = await tx.query('SELECT id FROM inventory WHERE id = $1 LIMIT 1', [invId]);
          if (idRes.rows.length) targetInvId = idRes.rows[0].id;
        }
        if (targetInvId) {
          await adjustInventoryStock(tx, {
            inventoryId: targetInvId,
            branchId: fromBranch,
            quantityDelta: -qty,
            size: payload.size || null,
            color: payload.color || null,
          });
        }

        let rId = null;
        if (rItem.barcode) {
          const byBc = await tx.query('SELECT id FROM rental_inventory WHERE barcode = $1 LIMIT 1', [rItem.barcode]);
          if (byBc.rows.length) rId = byBc.rows[0].id;
        }
        if (!rId && rItem.name) {
          const existingRi = await tx.query(
            `SELECT id FROM rental_inventory 
             WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) 
               AND COALESCE(LOWER(TRIM(category)), '') = COALESCE(LOWER(TRIM($2)), '') 
               AND COALESCE(LOWER(TRIM(size_cut)), '') = COALESCE(LOWER(TRIM($3)), '') 
               AND COALESCE(LOWER(TRIM(color)), '') = COALESCE(LOWER(TRIM($4)), '') 
               AND is_deleted = FALSE LIMIT 1`,
            [rItem.name, rItem.category || '', rItem.size_cut || '', rItem.color || '']
          );
          if (existingRi.rows.length) {
            rId = existingRi.rows[0].id;
          }
        }
        if (!rId && rItem.name) {
          let bCode = rItem.barcode ? normalizeBarcodeInput(rItem.barcode) : null;
          if (bCode) {
            const conflict = await tx.query('SELECT id FROM rental_inventory WHERE barcode = $1 LIMIT 1', [bCode]);
            if (conflict.rows.length) {
              bCode = await generateUniqueBarcode(tx, { prefix: 'RENT' });
            }
          } else {
            bCode = await generateUniqueBarcode(tx, { prefix: 'RENT' });
          }
          const insRi = await tx.query(
            `INSERT INTO rental_inventory (name, category, size_cut, color, barcode, price, image_url, gender, is_deleted)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE)
             RETURNING id`,
            [
              rItem.name,
              rItem.category || null,
              rItem.size_cut || null,
              rItem.color || null,
              bCode,
              Number(rItem.price || 0),
              rItem.image_url || null,
              rItem.gender || 'both',
            ]
          );
          rId = insRi.rows[0]?.id;
        }
        if (rId) {
          await tx.query(
            `INSERT INTO rental_inventory_branches (rental_inventory_id, branch_id, stock_level)
             VALUES ($1, $2, $3)
             ON CONFLICT (rental_inventory_id, branch_id)
             DO UPDATE SET stock_level = rental_inventory_branches.stock_level + EXCLUDED.stock_level`,
            [rId, toBranch, qty]
          );
        }
        return { success: true, id: rId };
      }
      return { success: true };
    }
  return null;
}

module.exports = applyRentalOperation;
