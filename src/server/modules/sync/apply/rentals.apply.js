const { getInitialsFromName, newUuid } = require('../../../../shared/utils/string');
const { CAIRO_DATE_SQL, CAIRO_NOW_SQL } = require('../../../../shared/constants/system');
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

let _pgHasRemainingAmountCol = null;
async function hasRentalsRemainingAmountCol(tx) {
  if (tx?.sqlite) return true;
  if (_pgHasRemainingAmountCol !== null) return _pgHasRemainingAmountCol;
  try {
    const r = await tx.query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'rentals' AND column_name = 'remaining_amount' LIMIT 1"
    );
    _pgHasRemainingAmountCol = r.rows.length > 0;
  } catch {
    _pgHasRemainingAmountCol = false;
  }
  return _pgHasRemainingAmountCol;
}

async function resolveRentalInventoryIdForSync(tx, candidateId, barcode = null, name = null, sizeCut = null, color = null) {
  const cleanBc = barcode ? String(barcode).trim() : '';
  const cleanName = name ? String(name).trim() : '';
  const cleanSize = sizeCut ? String(sizeCut).trim() : '';
  const cleanColor = color ? String(color).trim() : '';

  if (cleanBc) {
    const byBarcode = await tx.query(
      'SELECT id FROM rental_inventory WHERE barcode = $1 ORDER BY is_deleted ASC, id ASC LIMIT 1',
      [cleanBc]
    );
    if (byBarcode.rows.length) return byBarcode.rows[0].id;
  }

  const numId = Number(candidateId);
  if (numId && !Number.isNaN(numId) && numId > 0) {
    const byId = await tx.query('SELECT id, barcode, name FROM rental_inventory WHERE id = $1 LIMIT 1', [numId]);
    if (byId.rows.length) {
      const row = byId.rows[0];
      const rowBc = row.barcode ? String(row.barcode).trim() : '';
      if ((!cleanBc || !rowBc || rowBc === cleanBc) && (!cleanName || String(row.name || '').trim().toLowerCase() === cleanName.toLowerCase())) {
        return row.id;
      }
    }
  }

  if (cleanName) {
    if (cleanSize || cleanColor) {
      const byExactVariant = await tx.query(
        `SELECT id FROM rental_inventory
         WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))
           AND ($2 = '' OR LOWER(TRIM(COALESCE(size_cut, ''))) = LOWER(TRIM($2)))
           AND ($3 = '' OR LOWER(TRIM(COALESCE(color, ''))) = LOWER(TRIM($3)))
           AND is_deleted = FALSE
         ORDER BY id ASC LIMIT 1`,
        [cleanName, cleanSize, cleanColor]
      );
      if (byExactVariant.rows.length) return byExactVariant.rows[0].id;
    }
    const byName = await tx.query(
      'SELECT id FROM rental_inventory WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) AND is_deleted = FALSE ORDER BY id ASC LIMIT 1',
      [cleanName]
    );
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
        if (!existingRes.rows.length) return { success: false, not_found: true, error: 'RENTAL_NOT_FOUND_ON_CENTRAL' };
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
          const resId = (it.rental_inventory_id || it.rental_inventory_barcode || it.barcode)
            ? await resolveRentalInventoryIdForSync(
                tx,
                it.rental_inventory_id,
                it.rental_inventory_barcode || it.barcode,
                it.rental_inventory_name || it.name,
                it.size_cut || it.size,
                it.color
              )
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

        const hasRemAmtCol = await hasRentalsRemainingAmountCol(tx);
        await tx.query(
          `UPDATE rentals
           SET rental_inventory_id = $1,
               pickup_date = COALESCE($2::date, pickup_date),
               return_date = COALESCE($3::date, return_date),
               total_price = COALESCE($4, total_price),
               deposit = COALESCE($5, deposit),
               paid_amount = COALESCE($6, paid_amount),
               remaining = COALESCE($7, remaining),
               ${hasRemAmtCol ? 'remaining_amount = COALESCE($7, remaining_amount),' : ''}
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
        if (payload.sync_settlement_payments && Array.isArray(payload.settlement_payments)) {
          await tx.query(
            "DELETE FROM rental_payments WHERE rental_id = $1 AND COALESCE(payment_type, 'settlement') = 'settlement'",
            [primary.id]
          );
          for (const sp of payload.settlement_payments) {
            const spAmt = Number(sp.amount || 0);
            if (spAmt <= 0) continue;
            const spMethod = normalizePaymentMethod(sp.payment_method || sp.method || 'cash');
            const spUuid = sp.offline_uuid || newUuid();
            const spSellerId = await resolveEmployeeForSync(tx, sp.seller_id || sellerId);
            await tx.query(
              `INSERT INTO rental_payments (rental_id, amount, payment_method, payment_type, payment_date, branch_id, seller_id, notes, offline_uuid)
               VALUES ($1, $2, $3, 'settlement', COALESCE($4::timestamp, ${CAIRO_NOW_SQL}), $5, $6, $7, $8)
               ON CONFLICT (offline_uuid) WHERE offline_uuid IS NOT NULL DO UPDATE SET
                 amount = EXCLUDED.amount,
                 payment_method = EXCLUDED.payment_method,
                 notes = EXCLUDED.notes`,
              [
                primary.id,
                spAmt,
                spMethod,
                sp.payment_date || null,
                branchId,
                spSellerId,
                sp.notes || `دفعة استلام عقد #${payload.branch_invoice_number || primary.branch_invoice_number || primary.id}`,
                spUuid,
              ]
            );
          }
        }
        return;
      }

      if (operation.action === 'add_items') {
        const rentalId = payload.id || operation.entity_id;
        const exists = payload.offline_uuid
          ? await tx.query('SELECT * FROM rentals WHERE offline_uuid = $1', [payload.offline_uuid])
          : (payload.rental_group_uuid
              ? await tx.query('SELECT * FROM rentals WHERE rental_group_uuid = $1 ORDER BY id ASC LIMIT 1', [payload.rental_group_uuid])
              : (rentalId ? await tx.query('SELECT * FROM rentals WHERE id = $1', [rentalId]) : { rows: [] }));
        const targetRental = exists.rows[0];
        if (targetRental) {
          const resolvedGroupUuid = payload.rental_group_uuid || targetRental.rental_group_uuid || null;
          await tx.query(
            `UPDATE rentals
             SET total_price = COALESCE($1, total_price),
                 remaining = COALESCE($2, remaining),
                 deposit = COALESCE($3, deposit),
                 paid_amount = COALESCE($4, paid_amount),
                 cash_amount = COALESCE($5, cash_amount),
                 card_amount = COALESCE($6, card_amount),
                 wallet_amount = COALESCE($7, wallet_amount),
                 bank_transfer_amount = COALESCE($8, bank_transfer_amount),
                 custom_items = COALESCE($9, custom_items),
                 notes = COALESCE($10, notes),
                 rental_group_uuid = COALESCE($11, rental_group_uuid)
             WHERE id = $12`,
            [
              payload.total_price !== undefined ? payload.total_price : null,
              payload.remaining !== undefined ? payload.remaining : null,
              payload.deposit !== undefined ? payload.deposit : null,
              payload.paid_amount !== undefined ? payload.paid_amount : null,
              payload.cash_amount !== undefined ? payload.cash_amount : null,
              payload.card_amount !== undefined ? payload.card_amount : null,
              payload.wallet_amount !== undefined ? payload.wallet_amount : null,
              payload.bank_transfer_amount !== undefined ? payload.bank_transfer_amount : null,
              payload.custom_items !== undefined ? (typeof payload.custom_items === 'object' ? JSON.stringify(payload.custom_items) : payload.custom_items) : null,
              payload.notes !== undefined ? payload.notes : null,
              resolvedGroupUuid,
              targetRental.id,
            ]
          );

          if (payload.extra_payment && Number(payload.extra_payment.amount || 0) > 0) {
            const ep = payload.extra_payment;
            const epUuid = ep.offline_uuid || null;
            const epSellerId = await resolveEmployeeForSync(tx, targetRental.seller_id);
            await tx.query(
              `INSERT INTO rental_payments (rental_id, amount, payment_method, payment_type, payment_date, branch_id, seller_id, notes, offline_uuid)
               VALUES ($1, $2, $3, 'settlement', ${CAIRO_NOW_SQL}, $4, $5, $6, $7)
               ON CONFLICT (offline_uuid) WHERE offline_uuid IS NOT NULL DO NOTHING`,
              [
                targetRental.id,
                Number(ep.amount),
                normalizePaymentMethod(ep.payment_method || 'cash'),
                targetRental.branch_id || operation.branch_id || 1,
                epSellerId,
                ep.notes || '[عربون إضافي عند إضافة قطع]',
                epUuid,
              ]
            );
          }

          const addedItemsList = Array.isArray(payload.added_inventory_items) && payload.added_inventory_items.length > 0
            ? payload.added_inventory_items
            : (Array.isArray(payload.added_inventory_ids) ? payload.added_inventory_ids.map((invId) => ({ rental_inventory_id: invId })) : []);
          const targetBranchId = targetRental.branch_id || operation.branch_id || 1;
          const groupUuid = payload.rental_group_uuid || targetRental.rental_group_uuid || null;
          const groupInvoiceNo = targetRental.branch_invoice_number || payload.branch_invoice_number || null;

          for (const addedItem of addedItemsList) {
            const rawInvId = addedItem?.rental_inventory_id ?? addedItem;
            const resolvedInvId = await resolveRentalInventoryIdForSync(
              tx,
              rawInvId,
              addedItem?.barcode || addedItem?.rental_inventory_barcode || null,
              addedItem?.name || addedItem?.rental_inventory_name || null,
              addedItem?.size_cut || addedItem?.size || null,
              addedItem?.color || null
            );
            if (!resolvedInvId) continue;
            const itemUuid = addedItem?.offline_uuid || newUuid();
            if (addedItem?.offline_uuid) {
              const dup = await tx.query('SELECT id FROM rentals WHERE offline_uuid = $1', [addedItem.offline_uuid]);
              if (dup.rows.length) continue;
            }
            await tx.query(
              `INSERT INTO rentals (
                 customer_id, rental_inventory_id, branch_id, branch_invoice_number, pickup_date, return_date,
                 total_price, national_id, deposit, remaining, paid_amount,
                 id_card_guarantee, notes, status, daily_fine, seller_id,
                 payment_method, rental_group_uuid, offline_uuid, booking_date
               ) VALUES (
                 $1, $2, $3, $4, $5, $6,
                 0, $7, 0, 0, 0,
                 $8, $9, $10, $11, $12,
                 $13, $14, $15, COALESCE($16::date, CURRENT_DATE)
               )`,
              [
                targetRental.customer_id,
                resolvedInvId,
                targetBranchId,
                groupInvoiceNo,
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
                targetRental.booking_date || null,
              ]
            );
            if (targetRental.status === 'active') {
              await tx.query(
                'UPDATE rental_inventory_branches SET stock_level = GREATEST(stock_level - 1, 0) WHERE rental_inventory_id = $1 AND branch_id = $2',
                [resolvedInvId, targetBranchId]
              );
            }
          }
        }
        return { success: true };
      }
      if (operation.action === 'update') {
        const rentalId = payload.id || operation.entity_id;
        let exists = { rows: [] };
        if (payload.offline_uuid) {
          exists = await tx.query('SELECT * FROM rentals WHERE offline_uuid = $1 ORDER BY id ASC', [payload.offline_uuid]);
        }
        if (!exists.rows.length && payload.rental_group_uuid) {
          exists = await tx.query('SELECT * FROM rentals WHERE rental_group_uuid = $1 ORDER BY id ASC', [payload.rental_group_uuid]);
        }
        const opBranchId = toPositiveIntOrNull(payload.branch_id || operation.branch_id);
        if (!exists.rows.length && rentalId) {
          exists = opBranchId
            ? await tx.query('SELECT * FROM rentals WHERE id = $1 AND branch_id = $2', [rentalId, opBranchId])
            : await tx.query('SELECT * FROM rentals WHERE id = $1', [rentalId]);
        }
        const existingRental = exists.rows[0];
        if (!existingRental) return { success: false, not_found: true, error: 'RENTAL_NOT_FOUND_ON_CENTRAL' };
        const targetId = existingRental.id;
        if (targetId) {
          const groupUuid = payload.rental_group_uuid || existingRental?.rental_group_uuid;
          let groupRows = [existingRental];
          if (groupUuid) {
            const gRes = await tx.query('SELECT * FROM rentals WHERE rental_group_uuid = $1 ORDER BY id ASC', [groupUuid]);
            if (gRes.rows.length) groupRows = gRes.rows;
          }
          const wasAlreadyReturned = groupRows.every((r) => r.status === 'returned');
          const nextRemainingVal = payload.remaining !== undefined
            ? payload.remaining
            : (payload.remaining_amount !== undefined ? payload.remaining_amount : null);
          const hasRemAmtCol = await hasRentalsRemainingAmountCol(tx);
          await tx.query(
            `UPDATE rentals
             SET remaining = COALESCE($1, remaining),
                 ${hasRemAmtCol ? 'remaining_amount = COALESCE($1, remaining_amount),' : ''}
                 status = COALESCE($2, status),
                 fine_amount = COALESCE($3, fine_amount),
                 paid_amount = COALESCE($4, paid_amount),
                 cash_amount = COALESCE($5, cash_amount),
                 card_amount = COALESCE($6, card_amount),
                 wallet_amount = COALESCE($7, wallet_amount),
                 bank_transfer_amount = COALESCE($8, bank_transfer_amount),
                 customer_credit_amount = COALESCE($13, customer_credit_amount),
                 notes = COALESCE($14, notes),
                 payment_method = COALESCE($9, payment_method),
                 payment_splits = COALESCE($10, payment_splits),
                 actual_return_date = CASE WHEN $2 = 'returned' THEN COALESCE($12::date, ${CAIRO_DATE_SQL}) ELSE actual_return_date END
             WHERE id = $11`,
            [
              nextRemainingVal,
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
              payload.customer_credit_amount !== undefined ? payload.customer_credit_amount : null,
              payload.notes !== undefined ? payload.notes : null,
            ]
          );

          if (groupUuid && payload.status) {
            await tx.query(
              `UPDATE rentals
               SET status = $1,
                   remaining = CASE WHEN id = $2 THEN remaining ELSE 0 END,
                   ${hasRemAmtCol ? 'remaining_amount = CASE WHEN id = $2 THEN remaining_amount ELSE 0 END,' : ''}
                   actual_return_date = CASE WHEN $1 = 'returned' THEN COALESCE($3::date, ${CAIRO_DATE_SQL}) ELSE actual_return_date END
               WHERE rental_group_uuid = $4 AND id != $2`,
              [payload.status, targetId, payload.actual_return_date || null, groupUuid]
            );
          }

          if (payload.status === 'returned' && !wasAlreadyReturned) {
            const branchId = existingRental?.branch_id || operation.branch_id || 1;
            let resolvedInvIds = [];
            if (Array.isArray(payload.rental_inventory_items) && payload.rental_inventory_items.length > 0) {
              for (const rIt of payload.rental_inventory_items) {
                const rid = await resolveRentalInventoryIdForSync(
                  tx,
                  rIt.id || rIt.rental_inventory_id,
                  rIt.barcode,
                  rIt.name,
                  rIt.size_cut,
                  rIt.color
                );
                if (rid) resolvedInvIds.push(rid);
              }
            }
            if (resolvedInvIds.length === 0) {
              resolvedInvIds = groupRows.filter((r) => r.status !== 'returned' && r.rental_inventory_id).map((r) => r.rental_inventory_id);
              if (resolvedInvIds.length === 0) {
                resolvedInvIds = groupRows.map((r) => r.rental_inventory_id).filter(Boolean);
              }
            }
            for (const rInvId of resolvedInvIds) {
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

          const branchId = existingRental?.branch_id || operation.branch_id || 1;
          const opUuid = payload.operation_uuid || operation.operation_uuid;
          const rentalPmtSellerId = await resolveEmployeeForSync(tx, payload.seller_id || existingRental?.seller_id, payload.seller_ref);
          const displayContractNo = existingRental?.branch_invoice_number || targetId;

          if (Array.isArray(payload.settled_payments) && payload.settled_payments.length > 0) {
            for (let idx = 0; idx < payload.settled_payments.length; idx += 1) {
              const sp = payload.settled_payments[idx];
              const spAmt = Number(sp.amount || 0);
              if (spAmt === 0) continue;
              const spMethod = normalizePaymentMethod(sp.payment_method || sp.method || 'cash');
              const spType = sp.payment_type || (spAmt < 0 ? 'cancellation_refund' : 'settlement');
              const spUuid = sp.offline_uuid || null;
              const marker = opUuid ? `[SYNC-${opUuid}-${idx}]` : null;
              let alreadyRecorded = false;
              if (spUuid) {
                const byUuid = await tx.query('SELECT id FROM rental_payments WHERE offline_uuid = $1 LIMIT 1', [spUuid]);
                if (byUuid.rows.length) alreadyRecorded = true;
              }
              if (!alreadyRecorded && marker) {
                const byMarker = await tx.query('SELECT id FROM rental_payments WHERE notes LIKE $1 LIMIT 1', [`%${marker}%`]);
                if (byMarker.rows.length) alreadyRecorded = true;
              }
              if (!alreadyRecorded) {
                const baseNotes = sp.notes || payload.settled_payment_notes || `سداد دفعة إيجار #${displayContractNo}`;
                const pmtNotes = marker ? `${baseNotes} ${marker}` : baseNotes;
                await tx.query(
                  `INSERT INTO rental_payments (rental_id, amount, payment_method, payment_type, payment_date, branch_id, seller_id, notes, offline_uuid)
                   VALUES ($1, $2, $3, $4, COALESCE($5::timestamp, ${CAIRO_NOW_SQL}), $6, $7, $8, $9)
                   ON CONFLICT (offline_uuid) WHERE offline_uuid IS NOT NULL DO NOTHING`,
                  [targetId, spAmt, spMethod, spType, sp.payment_date || null, branchId, rentalPmtSellerId, pmtNotes, spUuid]
                );
              }
            }
          } else if (Number(payload.settled_payment_amount || 0) !== 0) {
            const settledAmt = Number(payload.settled_payment_amount);
            const rawSettledMethod = payload.settled_payment_method || payload.payment_method || 'cash';
            const settledMethod = normalizePaymentMethod(rawSettledMethod === 'split' ? 'cash' : rawSettledMethod);
            const pmtType = payload.settled_payment_type || (settledAmt < 0 ? 'cancellation_refund' : 'settlement');
            const pmtUuid = payload.settled_payment_uuid || null;
            let alreadyRecorded = false;
            if (pmtUuid) {
              const byUuid = await tx.query('SELECT id FROM rental_payments WHERE offline_uuid = $1 LIMIT 1', [pmtUuid]);
              if (byUuid.rows.length) alreadyRecorded = true;
            }
            if (!alreadyRecorded && opUuid) {
              const byMarker = await tx.query(
                'SELECT id FROM rental_payments WHERE notes LIKE $1 LIMIT 1',
                [`%[SYNC-${opUuid}]%`]
              );
              if (byMarker.rows.length) alreadyRecorded = true;
            } else if (!alreadyRecorded) {
              const existingRentalPmt = await tx.query(
                'SELECT id FROM rental_payments WHERE rental_id = $1 AND amount = $2 AND payment_method = $3 LIMIT 1',
                [targetId, settledAmt, settledMethod]
              );
              if (existingRentalPmt.rows.length) {
                alreadyRecorded = true;
              }
            }
            if (!alreadyRecorded) {
              const baseNotes = payload.settled_payment_notes || `سداد دفعة إيجار #${displayContractNo}`;
              const pmtNotes = opUuid ? `${baseNotes} [SYNC-${opUuid}]` : baseNotes;
              await tx.query(
                `INSERT INTO rental_payments (rental_id, amount, payment_method, payment_type, payment_date, branch_id, seller_id, notes, offline_uuid)
                 VALUES ($1, $2, $3, $4, COALESCE($5::timestamp, ${CAIRO_NOW_SQL}), $6, $7, $8, $9)
                 ON CONFLICT (offline_uuid) WHERE offline_uuid IS NOT NULL DO NOTHING`,
                [
                  targetId,
                  settledAmt,
                  settledMethod,
                  pmtType,
                  payload.settled_payment_date || null,
                  branchId,
                  rentalPmtSellerId,
                  pmtNotes,
                  pmtUuid,
                ]
              );
            }
          }
        }
        return { success: true };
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
      const resolvedRentalInvId = (payload.rental?.rental_inventory_id || payload.rental?.rental_inventory_barcode)
        ? await resolveRentalInventoryIdForSync(
            tx,
            payload.rental?.rental_inventory_id,
            payload.rental?.rental_inventory_barcode,
            payload.rental?.rental_inventory_name,
            payload.rental?.rental_inventory_size_cut,
            payload.rental?.rental_inventory_color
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
      const lookupGroupUuid = payload.rental_group_uuid || null;
      const lookupId = payload.rental_id || payload.id || operation.entity_id;
      let rentalRes = { rows: [] };
      if (lookupUuid) {
        rentalRes = await tx.query('SELECT * FROM rentals WHERE offline_uuid = $1 ORDER BY id ASC', [lookupUuid]);
      }
      if (!rentalRes.rows.length && lookupGroupUuid) {
        rentalRes = await tx.query('SELECT * FROM rentals WHERE rental_group_uuid = $1 ORDER BY id ASC', [lookupGroupUuid]);
      }
      const opBranchId = toPositiveIntOrNull(payload.branch_id || operation.branch_id);
      if (!rentalRes.rows.length && lookupId) {
        rentalRes = opBranchId
          ? await tx.query('SELECT * FROM rentals WHERE id = $1 AND branch_id = $2', [lookupId, opBranchId])
          : await tx.query('SELECT * FROM rentals WHERE id = $1', [lookupId]);
      }
      if (!rentalRes.rows.length) return { success: false, not_found: true, error: 'RENTAL_NOT_FOUND_ON_CENTRAL' };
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
          const gRes = await tx.query('SELECT * FROM rentals WHERE rental_group_uuid = $1 ORDER BY id ASC', [groupUuid]);
          if (gRes.rows.length) groupRentals = gRes.rows;
          await tx.query(
            `UPDATE rentals
             SET status = 'active',
                 actual_pickup_date = COALESCE($2::timestamp, actual_pickup_date, ${CAIRO_NOW_SQL})
             WHERE rental_group_uuid = $1`,
            [groupUuid, payload.actual_pickup_date || null]
          );
        } else {
          await tx.query(
            `UPDATE rentals
             SET status = 'active',
                 actual_pickup_date = COALESCE($2::timestamp, actual_pickup_date, ${CAIRO_NOW_SQL})
             WHERE id = $1`,
            [rental.id, payload.actual_pickup_date || null]
          );
        }

        const invIds = groupRentals.map((r) => r.rental_inventory_id).filter(Boolean);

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
          const gRes = await tx.query('SELECT * FROM rentals WHERE rental_group_uuid = $1 ORDER BY id ASC', [groupUuid]);
          if (gRes.rows.length) groupRentals = gRes.rows;
          await tx.query("UPDATE rentals SET status = 'cancelled' WHERE rental_group_uuid = $1", [groupUuid]);
        } else {
          await tx.query("UPDATE rentals SET status = 'cancelled' WHERE id = $1", [rental.id]);
        }
        if (wasActive) {
          const invIds = groupRentals.map((r) => r.rental_inventory_id).filter(Boolean);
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
        const refundAmt = Math.abs(Number(payload.refund_amount || 0));
        if (refundAmt > 0) {
          const refundMethod = normalizePaymentMethod(payload.refund_method || 'cash');
          const refundUuid = payload.refund_offline_uuid || null;
          const opUuid = payload.operation_uuid || operation.operation_uuid;
          let refundExists = false;
          if (refundUuid) {
            const chk = await tx.query('SELECT id FROM rental_payments WHERE offline_uuid = $1 LIMIT 1', [refundUuid]);
            if (chk.rows.length) refundExists = true;
          }
          if (!refundExists && opUuid) {
            const chk = await tx.query('SELECT id FROM rental_payments WHERE notes LIKE $1 LIMIT 1', [`%[SYNC-${opUuid}]%`]);
            if (chk.rows.length) refundExists = true;
          }
          if (!refundExists) {
            const contractNo = rental.branch_invoice_number || rental.id;
            const baseNotes = payload.refund_notes || `مرتجع إلغاء حجز إيجار عقد #${contractNo}`;
            const finalNotes = opUuid ? `${baseNotes} [SYNC-${opUuid}]` : baseNotes;
            const refundSellerId = await resolveEmployeeForSync(tx, payload.seller_id || rental.seller_id, payload.seller_ref);
            await tx.query(
              `INSERT INTO rental_payments (rental_id, amount, payment_method, payment_type, payment_date, branch_id, seller_id, notes, offline_uuid)
               VALUES ($1, $2, $3, 'cancellation_refund', COALESCE($4::timestamp, ${CAIRO_NOW_SQL}), $5, $6, $7, $8)
               ON CONFLICT (offline_uuid) WHERE offline_uuid IS NOT NULL DO NOTHING`,
              [rental.id, -refundAmt, refundMethod, payload.refund_date || null, rental.branch_id || operation.branch_id || 1, refundSellerId, finalNotes, refundUuid]
            );
          }
        }
        if (rental.customer_id) {
          await recalculateCustomerTotalSpent(tx, rental.customer_id);
        }
        return { success: true, status: 'cancelled' };
      }
      if (isReturn) {
        let groupRentals = [rental];
        if (groupUuid) {
          const gRes = await tx.query('SELECT * FROM rentals WHERE rental_group_uuid = $1 ORDER BY id ASC', [groupUuid]);
          if (gRes.rows.length) groupRentals = gRes.rows;
        }
        if (groupRentals.every((r) => r.status === 'returned')) return { success: true, already_returned: true };
        const unreturnedInvIds = groupRentals.filter((r) => r.status !== 'returned' && r.rental_inventory_id).map((r) => r.rental_inventory_id);
        if (groupUuid) {
          await tx.query(
            `UPDATE rentals SET status = 'returned', actual_return_date = ${CAIRO_DATE_SQL}, fine_amount = CASE WHEN id = $2 THEN $1 ELSE 0 END WHERE rental_group_uuid = $3`,
            [payload.fine_amount || 0, groupRentals[0].id, groupUuid]
          );
        } else {
          await tx.query(`UPDATE rentals SET status = 'returned', actual_return_date = ${CAIRO_DATE_SQL}, fine_amount = $1 WHERE id = $2`, [payload.fine_amount || 0, rental.id]);
        }
        const invIds = unreturnedInvIds.length > 0 ? unreturnedInvIds : groupRentals.map((r) => r.rental_inventory_id).filter(Boolean);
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
        let groupRentals = [rental];
        if (groupUuid) {
          const gRes = await tx.query('SELECT * FROM rentals WHERE rental_group_uuid = $1 ORDER BY id ASC', [groupUuid]);
          if (gRes.rows.length) groupRentals = gRes.rows;
        }
        const primary = groupRentals[0];
        if (groupRentals.every((r) => r.status === 'sold')) return { success: true, already_sold: true };

        const sellPrice = Number(payload.sell_price || primary.total_price || 0);
        if (!Number.isFinite(sellPrice) || sellPrice <= 0) throw new Error('Invalid sell price');

        const isPartial = Boolean(payload.is_partial);
        let selectedRows = groupRentals;
        let unselectedRows = [];

        if (isPartial) {
          const selectedUuidSet = new Set(
            (Array.isArray(payload.selected_offline_uuids) ? payload.selected_offline_uuids : []).map(String)
          );
          if (selectedUuidSet.size > 0) {
            selectedRows = groupRentals.filter((r) => r.offline_uuid && selectedUuidSet.has(String(r.offline_uuid)));
            unselectedRows = groupRentals.filter((r) => !r.offline_uuid || !selectedUuidSet.has(String(r.offline_uuid)));
          } else if (Array.isArray(payload.items) && payload.items.length > 0) {
            const payloadInvQueue = [];
            for (const it of payload.items) {
              if (it && !it.is_custom && (it.rental_inventory_id || it.barcode || it.name)) {
                const resolvedId = await resolveRentalInventoryIdForSync(
                  tx,
                  it.rental_inventory_id,
                  it.barcode,
                  it.name,
                  it.size,
                  it.color
                );
                if (resolvedId) payloadInvQueue.push(Number(resolvedId));
              }
            }
            selectedRows = [];
            unselectedRows = [];
            for (const r of groupRentals) {
              const idx = payloadInvQueue.indexOf(Number(r.rental_inventory_id));
              if (idx !== -1) {
                selectedRows.push(r);
                payloadInvQueue.splice(idx, 1);
              } else {
                unselectedRows.push(r);
              }
            }
          }
        }

        const wasBooked = Boolean(payload.was_booked) || selectedRows.some((r) => r.status === 'booked');
        if (wasBooked) {
          const invIdsToDeduct = selectedRows
            .filter((r) => r.status === 'booked' && r.rental_inventory_id)
            .map((r) => r.rental_inventory_id);
          for (const rInvId of invIdsToDeduct) {
            await tx.query(
              'UPDATE rental_inventory_branches SET stock_level = GREATEST(stock_level - 1, 0) WHERE rental_inventory_id = $1 AND branch_id = $2',
              [rInvId, primary.branch_id]
            );
          }
        }

        const alreadyPaid = Number(primary.paid_amount ?? primary.deposit ?? 0);
        const rawDeducted = payload.deducted_paid ?? payload.deducted_paid_amount;
        const deductedPaid = rawDeducted !== undefined && rawDeducted !== null
          ? Math.min(sellPrice, alreadyPaid, Math.max(0, Number(rawDeducted)))
          : (isPartial ? 0 : Math.min(sellPrice, alreadyPaid));
        const netAmountDue = payload.net_amount_due !== undefined && payload.net_amount_due !== null
          ? Math.max(0, Number(payload.net_amount_due))
          : Math.max(0, Number((sellPrice - deductedPaid).toFixed(2)));
        const paidNow = payload.paid_now !== undefined && payload.paid_now !== null
          ? Math.max(0, Math.min(netAmountDue, Number(payload.paid_now)))
          : netAmountDue;
        const totalOrderPaid = Math.min(sellPrice, Number((deductedPaid + paidNow).toFixed(2)));
        const soldBranchInvoiceNumber = payload.branch_invoice_number !== undefined && payload.branch_invoice_number !== null && String(payload.branch_invoice_number).trim() !== ''
          ? String(payload.branch_invoice_number).trim()
          : (primary.branch_invoice_number != null ? String(primary.branch_invoice_number) : String(primary.id));

        const orderOfflineUuid = payload.order_offline_uuid || payload.operation_uuid || newUuid();
        const existingOrder = await tx.query('SELECT id FROM orders WHERE offline_uuid = $1', [orderOfflineUuid]);
        let saleOrderId = null;

        if (existingOrder.rows.length) {
          saleOrderId = existingOrder.rows[0].id;
          await tx.query(
            "UPDATE orders SET order_source = 'rental_sale', branch_invoice_number = COALESCE(branch_invoice_number, $2) WHERE id = $1",
            [saleOrderId, soldBranchInvoiceNumber]
          );
        } else {
          const pMethod = normalizePaymentMethod(payload.payment_method || primary.payment_method || 'cash');
          let r_cash = 0;
          let r_card = 0;
          let r_wallet = 0;
          let r_bank = 0;
          let r_customer_credit = 0;
          let splitsJson = null;

          if (paidNow > 0) {
            if (pMethod === 'split' && Array.isArray(payload.payment_splits) && payload.payment_splits.length > 0) {
              const cleanSplits = payload.payment_splits
                .map((s) => ({ method: normalizePaymentMethod(s.method || 'cash'), amount: Number(s.amount || 0) }))
                .filter((s) => s.amount > 0);
              for (const s of cleanSplits) {
                if (s.method === 'card') r_card += s.amount;
                else if (s.method === 'wallet') r_wallet += s.amount;
                else if (s.method === 'bank_transfer') r_bank += s.amount;
                else if (s.method === 'customer_credit') r_customer_credit += s.amount;
                else r_cash += s.amount;
              }
              splitsJson = cleanSplits.length > 1 ? JSON.stringify(cleanSplits) : null;
            } else if (payload.cash_amount !== undefined || payload.card_amount !== undefined || payload.bank_transfer_amount !== undefined || payload.wallet_amount !== undefined || payload.customer_credit_amount !== undefined) {
              r_cash = Number(payload.cash_amount || 0);
              r_card = Number(payload.card_amount || 0);
              r_wallet = Number(payload.wallet_amount || 0);
              r_bank = Number(payload.bank_transfer_amount || 0);
              r_customer_credit = Number(payload.customer_credit_amount || 0);
            } else {
              if (pMethod === 'card') r_card = paidNow;
              else if (pMethod === 'wallet') r_wallet = paidNow;
              else if (pMethod === 'bank_transfer') r_bank = paidNow;
              else if (pMethod === 'customer_credit') r_customer_credit = paidNow;
              else r_cash = paidNow;
            }
          }

          const orderRes = await tx.query(
            `INSERT INTO orders (
              customer_id, total_amount, order_date, branch_id, payment_method, seller_id,
              paid_amount, change_amount, order_source, branch_invoice_number, offline_uuid,
              cash_amount, card_amount, wallet_amount, bank_transfer_amount, customer_credit_amount, payment_splits
            )
             VALUES ($1, $2, COALESCE($7::timestamp, ${CAIRO_NOW_SQL}), $3, $4, $5, $8, 0, 'rental_sale', $15, $6, $9, $10, $11, $12, $13, $14)
             RETURNING id`,
            [
              primary.customer_id,
              sellPrice,
              primary.branch_id,
              pMethod,
              primary.seller_id || null,
              orderOfflineUuid,
              payload.order_date || null,
              totalOrderPaid,
              r_cash,
              r_card,
              r_wallet,
              r_bank,
              r_customer_credit,
              splitsJson,
              soldBranchInvoiceNumber,
            ]
          );
          saleOrderId = orderRes.rows[0].id;

          const payloadInvItems = Array.isArray(payload.items)
            ? payload.items.filter((it) => it && !it.is_custom && (it.rental_inventory_id || it.barcode || it.name))
            : [];

          if (payloadInvItems.length > 0) {
            for (const it of payloadInvItems) {
              const resolvedRInvId = await resolveRentalInventoryIdForSync(
                tx,
                it.rental_inventory_id,
                it.barcode,
                it.name,
                it.size,
                it.color
              );
              if (!resolvedRInvId) continue;
              const unitPrice = Number(it.price || 0) || Number((sellPrice / payloadInvItems.length).toFixed(2));
              const salesInventoryId = await getOrCreateSalesInventoryForRental(tx, resolvedRInvId, unitPrice);
              await tx.query(
                'INSERT INTO order_items (order_id, inventory_id, quantity, price_at_time, size, color) VALUES ($1, $2, 1, $3, $4, $5)',
                [saleOrderId, salesInventoryId, unitPrice, it.size || null, it.color || null]
              );
            }
          } else {
            const invRows = selectedRows.filter((r) => r.rental_inventory_id);
            let allocated = 0;
            for (let idx = 0; idx < invRows.length; idx += 1) {
              const r = invRows[idx];
              const unitPrice = idx === invRows.length - 1
                ? Math.max(0, Number((sellPrice - allocated).toFixed(2)))
                : Number((sellPrice / invRows.length).toFixed(2));
              allocated += unitPrice;
              const salesInventoryId = await getOrCreateSalesInventoryForRental(tx, r.rental_inventory_id, unitPrice);
              await tx.query(
                'INSERT INTO order_items (order_id, inventory_id, quantity, price_at_time) VALUES ($1, $2, 1, $3)',
                [saleOrderId, salesInventoryId, unitPrice]
              );
            }
          }
        }

        const hasRemAmtCol = await hasRentalsRemainingAmountCol(tx);
        if (!isPartial) {
          const allGroupIds = groupRentals.map((r) => r.id);
          await tx.query(
            `UPDATE rentals
             SET status = 'sold',
                 actual_return_date = CURRENT_DATE,
                 total_price = CASE WHEN id = $2 THEN $1 ELSE 0 END,
                 remaining = 0,
                 ${hasRemAmtCol ? 'remaining_amount = 0,' : ''}
                 sale_order_id = $3
             WHERE id = ANY($4::int[])`,
            [sellPrice, primary.id, saleOrderId, allGroupIds]
          );
        } else {
          const origGroupUuid = payload.orig_group_uuid || primary.rental_group_uuid || groupUuid || newUuid();
          const soldGroupUuid = payload.sold_group_uuid || newUuid();
          const remTotal = payload.remaining_rental_total !== undefined && payload.remaining_rental_total !== null
            ? Number(payload.remaining_rental_total)
            : Number(primary.total_price || 0);
          const remPaid = payload.remaining_rental_paid !== undefined && payload.remaining_rental_paid !== null
            ? Number(payload.remaining_rental_paid)
            : Math.max(0, Number((alreadyPaid - deductedPaid).toFixed(2)));
          const remBalance = payload.remaining_rental_balance !== undefined && payload.remaining_rental_balance !== null
            ? Number(payload.remaining_rental_balance)
            : Math.max(0, Number((remTotal - remPaid).toFixed(2)));
          const remCustomArr = Array.isArray(payload.remaining_custom_items) ? payload.remaining_custom_items : [];
          const soldCustomArr = Array.isArray(payload.selected_custom_items) ? payload.selected_custom_items : [];

          // Match branch proportional split-row buckets (or use explicit payload buckets if sent)
          const deductRatio = alreadyPaid > 0 ? Math.min(1, Math.max(0, deductedPaid / alreadyPaid)) : 0;
          let origCash = Number(primary.cash_amount || 0);
          let origCard = Number(primary.card_amount || 0);
          let origWallet = Number(primary.wallet_amount || 0);
          let origBank = Number(primary.bank_transfer_amount || 0);
          let origCustCredit = Number(primary.customer_credit_amount || 0);
          if (origCash === 0 && origCard === 0 && origWallet === 0 && origBank === 0 && origCustCredit === 0 && alreadyPaid > 0) {
            const om = normalizePaymentMethod(primary.payment_method || 'cash');
            if (om === 'card') origCard = alreadyPaid;
            else if (om === 'wallet') origWallet = alreadyPaid;
            else if (om === 'bank_transfer') origBank = alreadyPaid;
            else if (om === 'customer_credit') origCustCredit = alreadyPaid;
            else origCash = alreadyPaid;
          }
          const origDeposit = Number(primary.deposit || 0);
          const splitShare = (num) => (deductRatio <= 0 ? 0 : (deductRatio >= 1 ? num : Math.min(num, Number((num * deductRatio).toFixed(2)))));
          const payloadSoldBuckets = payload.sold_rental_buckets && typeof payload.sold_rental_buckets === 'object' ? payload.sold_rental_buckets : null;
          const payloadRemBuckets = payload.remaining_rental_buckets && typeof payload.remaining_rental_buckets === 'object' ? payload.remaining_rental_buckets : null;

          const soldDeposit = payloadSoldBuckets?.deposit !== undefined ? Number(payloadSoldBuckets.deposit) : splitShare(origDeposit);
          const soldCash = payloadSoldBuckets?.cash_amount !== undefined ? Number(payloadSoldBuckets.cash_amount) : splitShare(origCash);
          const soldCard = payloadSoldBuckets?.card_amount !== undefined ? Number(payloadSoldBuckets.card_amount) : splitShare(origCard);
          const soldWallet = payloadSoldBuckets?.wallet_amount !== undefined ? Number(payloadSoldBuckets.wallet_amount) : splitShare(origWallet);
          const soldBank = payloadSoldBuckets?.bank_transfer_amount !== undefined ? Number(payloadSoldBuckets.bank_transfer_amount) : splitShare(origBank);
          const soldCustCredit = payloadSoldBuckets?.customer_credit_amount !== undefined ? Number(payloadSoldBuckets.customer_credit_amount) : splitShare(origCustCredit);

          const remDeposit = payloadRemBuckets?.deposit !== undefined ? Number(payloadRemBuckets.deposit) : Math.max(0, Number((origDeposit - soldDeposit).toFixed(2)));
          const remCash = payloadRemBuckets?.cash_amount !== undefined ? Number(payloadRemBuckets.cash_amount) : Math.max(0, Number((origCash - soldCash).toFixed(2)));
          const remCard = payloadRemBuckets?.card_amount !== undefined ? Number(payloadRemBuckets.card_amount) : Math.max(0, Number((origCard - soldCard).toFixed(2)));
          const remWallet = payloadRemBuckets?.wallet_amount !== undefined ? Number(payloadRemBuckets.wallet_amount) : Math.max(0, Number((origWallet - soldWallet).toFixed(2)));
          const remBank = payloadRemBuckets?.bank_transfer_amount !== undefined ? Number(payloadRemBuckets.bank_transfer_amount) : Math.max(0, Number((origBank - soldBank).toFixed(2)));
          const remCustCredit = payloadRemBuckets?.customer_credit_amount !== undefined ? Number(payloadRemBuckets.customer_credit_amount) : Math.max(0, Number((origCustCredit - soldCustCredit).toFixed(2)));

          if (unselectedRows.length > 0) {
            const remainingPrimary = unselectedRows[0];
            await tx.query(
              `UPDATE rentals
               SET rental_group_uuid = $1,
                   total_price = $2,
                   paid_amount = $3,
                   deposit = $4,
                   remaining = $5,
                   ${hasRemAmtCol ? 'remaining_amount = $5,' : ''}
                   cash_amount = $6,
                   card_amount = $7,
                   wallet_amount = $8,
                   bank_transfer_amount = $9,
                   customer_credit_amount = $10,
                   custom_items = $11
               WHERE id = $12`,
              [
                origGroupUuid,
                remTotal,
                remPaid,
                remDeposit,
                remBalance,
                remCash,
                remCard,
                remWallet,
                remBank,
                remCustCredit,
                remCustomArr.length > 0 ? JSON.stringify(remCustomArr) : null,
                remainingPrimary.id,
              ]
            );
            const remSecIds = unselectedRows.slice(1).map((r) => r.id);
            if (remSecIds.length > 0) {
              await tx.query(
                `UPDATE rentals
                 SET rental_group_uuid = $1,
                     total_price = 0,
                     paid_amount = 0,
                     deposit = 0,
                     remaining = 0,
                     ${hasRemAmtCol ? 'remaining_amount = 0,' : ''}
                     cash_amount = 0,
                     card_amount = 0,
                     wallet_amount = 0,
                     bank_transfer_amount = 0,
                     customer_credit_amount = 0,
                     custom_items = NULL
                 WHERE id = ANY($2::int[])`,
                [origGroupUuid, remSecIds]
              );
            }
            if (primary.id !== remainingPrimary.id && remPaid >= deductedPaid) {
              await tx.query('UPDATE rental_payments SET rental_id = $1 WHERE rental_id = $2', [remainingPrimary.id, primary.id]);
            }
          }

          if (selectedRows.length > 0) {
            const soldPrimary = selectedRows[0];
            await tx.query(
              `UPDATE rentals
               SET status = 'sold',
                   actual_return_date = CURRENT_DATE,
                   rental_group_uuid = $1,
                   total_price = $2,
                   paid_amount = $3,
                   deposit = $4,
                   remaining = 0,
                   ${hasRemAmtCol ? 'remaining_amount = 0,' : ''}
                   cash_amount = $5,
                   card_amount = $6,
                   wallet_amount = $7,
                   bank_transfer_amount = $8,
                   customer_credit_amount = $9,
                   custom_items = $10,
                   sale_order_id = $11
               WHERE id = $12`,
              [
                soldGroupUuid,
                sellPrice,
                deductedPaid,
                soldDeposit,
                soldCash,
                soldCard,
                soldWallet,
                soldBank,
                soldCustCredit,
                soldCustomArr.length > 0 ? JSON.stringify(soldCustomArr) : null,
                saleOrderId,
                soldPrimary.id,
              ]
            );
            const soldSecIds = selectedRows.slice(1).map((r) => r.id);
            if (soldSecIds.length > 0) {
              await tx.query(
                `UPDATE rentals
                 SET status = 'sold',
                     actual_return_date = CURRENT_DATE,
                     rental_group_uuid = $1,
                     total_price = 0,
                     paid_amount = 0,
                     deposit = 0,
                     remaining = 0,
                     ${hasRemAmtCol ? 'remaining_amount = 0,' : ''}
                     cash_amount = 0,
                     card_amount = 0,
                     wallet_amount = 0,
                     bank_transfer_amount = 0,
                     customer_credit_amount = 0,
                     custom_items = NULL,
                     sale_order_id = $2
                 WHERE id = ANY($3::int[])`,
                [soldGroupUuid, saleOrderId, soldSecIds]
              );
            }
          }
        }

        if (primary.customer_id) {
          await recalculateCustomerTotalSpent(tx, primary.customer_id);
        }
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
          const invIds = groupRentals.map((r) => r.rental_inventory_id).filter(Boolean);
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
