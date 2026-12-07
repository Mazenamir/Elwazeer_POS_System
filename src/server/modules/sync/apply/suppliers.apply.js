const { getInitialsFromName, newUuid } = require('../../../../shared/utils/string');
const { CAIRO_DATE_SQL } = require('../../../../shared/constants/system');
const { parsePositiveInt } = require('../../../../shared/utils/numbers');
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
  normalizeArabicName,
} = require('../sync.utils');

async function applySupplierOperation(tx, operation, payload) {
    if (operation.entity_type === 'supplier_transaction') {
      const opUuid = payload.operation_uuid || operation.operation_uuid;
      if (opUuid) {
        const marker = `[SYNC-${opUuid}]`;
        const existingTx = await tx.query(
          "SELECT id FROM supplier_transactions WHERE notes LIKE $1 LIMIT 1",
          [`%${marker}%`]
        );
        if (existingTx.rows.length) {
          return { success: true, id: existingTx.rows[0].id, deduplicated: true };
        }
      }
      if (payload.purchase_batch_id) {
        const existingBatch = await tx.query(
          'SELECT id FROM supplier_transactions WHERE purchase_batch_id = $1 LIMIT 1',
          [payload.purchase_batch_id]
        );
        if (existingBatch.rows.length) {
          return { success: true, id: existingBatch.rows[0].id, deduplicated: true };
        }
      }

      const supplierId = await resolveSupplierForSync(tx, payload.supplier_id, payload.supplier_ref);
      const transType = payload.transaction_type || payload.type || 'payment';
      const amount = Number(payload.amount || 0);
      const branchId = payload.branch_id || operation.branch_id || null;
      const paymentMethod = payload.payment_method || 'cash';
      const paidFromDrawer = payload.paid_from_drawer !== undefined ? Boolean(payload.paid_from_drawer) : true;
      let notes = payload.notes || null;
      if (opUuid) {
        notes = `${notes ? notes + ' ' : ''}[SYNC-${opUuid}]`;
      }

      const insertRes = await tx.query(
        `INSERT INTO supplier_transactions (supplier_id, transaction_type, amount, notes, branch_id, payment_method, paid_from_drawer, purchase_batch_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [supplierId, transType, amount, notes, branchId, paymentMethod, Boolean(paidFromDrawer), payload.purchase_batch_id || null]
      );
      const createdTxId = insertRes.rows[0]?.id || insertRes.lastInsertRowid;

      if (Array.isArray(payload.supply_items) && payload.supply_items.length > 0) {
        const batchId = payload.purchase_batch_id || opUuid || null;
        for (const sItem of payload.supply_items) {
          const sQty = Math.max(1, Number(sItem.quantity || 1));
          const sCost = Number(sItem.cost_price || 0);
          const resolvedInvId = await resolveInventoryIdForSync(tx, sItem.inventory_id, sItem.barcode || null, sItem.name || null);
          if (!resolvedInvId) continue;
          await tx.query(
            'INSERT INTO supply_records (supplier_id, inventory_id, quantity, cost_price, notes, branch_id, purchase_batch_id, supplier_transaction_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
            [supplierId, resolvedInvId, sQty, sCost, sItem.notes || notes, branchId || 1, batchId, createdTxId]
          );
          await adjustInventoryStock(tx, {
            inventoryId: resolvedInvId,
            branchId: branchId || 1,
            quantityDelta: sQty,
            size: sItem.size || null,
            color: sItem.color || null,
          });
        }
      }

      if (transType === 'purchase') {
        await tx.query(
          `UPDATE suppliers SET total_purchases = total_purchases + $1, balance = balance - $1, purchase_count = purchase_count + 1, last_supply_date = CURRENT_DATE WHERE id = $2`,
          [amount, supplierId]
        );
      } else if (transType === 'payment') {
        await tx.query(
          'UPDATE suppliers SET total_paid = total_paid + $1, balance = balance + $1 WHERE id = $2',
          [amount, supplierId]
        );
      } else if (transType === 'return') {
        if (Array.isArray(payload.return_items) && payload.return_items.length > 0) {
          for (const rItem of payload.return_items) {
            const resolvedInvId = await resolveInventoryIdForSync(tx, rItem.inventory_id, rItem.barcode || null, rItem.name || null);
            const rBranchId = rItem.branch_id || branchId || 1;
            const rQty = Math.max(1, Math.abs(Number(rItem.quantity || 1)));
            if (!resolvedInvId) continue;
            await adjustInventoryStock(tx, {
              inventoryId: resolvedInvId,
              branchId: rBranchId,
              quantityDelta: -rQty,
              size: rItem.size || null,
              color: rItem.color || null,
            });
            const variantTag = rItem.size || rItem.color
              ? ` [${[rItem.size ? `مقاس: ${rItem.size}` : '', rItem.color ? `لون: ${rItem.color}` : ''].filter(Boolean).join(' - ')}]`
              : '';
            const retNote = `مرتجع [RTN-${createdTxId}]${variantTag}${notes ? ` - ${notes}` : ''}`;
            await tx.query(
              'INSERT INTO supply_records (supplier_id, inventory_id, branch_id, quantity, cost_price, notes, purchase_batch_id, supplier_transaction_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
              [supplierId, resolvedInvId, rBranchId, -rQty, Number(rItem.cost_price || 0), retNote, payload.purchase_batch_id || null, createdTxId]
            );
          }
        }
        await tx.query(
          'UPDATE suppliers SET total_purchases = total_purchases - $1, balance = balance + $1 WHERE id = $2',
          [amount, supplierId]
        );
      }
      return { success: true, id: createdTxId };
    }

    if (operation.entity_type === 'supplier') {
      const supId = toPositiveIntOrNull(payload.id);
      if (operation.action === 'delete') {
        let deleteSupId = null;
        if (supId) {
          const byId = await tx.query('SELECT id, name, phone, code FROM suppliers WHERE id = $1', [supId]);
          if (byId.rows.length) {
            const row = byId.rows[0];
            const matchesIdentity = !payload.name
              || normalizeArabicName(row.name) === normalizeArabicName(payload.name)
              || (payload.code && String(row.code || '').trim() === String(payload.code).trim())
              || (payload.phone && String(row.phone || '').trim() === String(payload.phone).trim());
            if (matchesIdentity) deleteSupId = row.id;
          }
        }
        if (!deleteSupId) {
          deleteSupId = await findSupplierByIdentity(tx, payload);
        }
        if (deleteSupId) {
          await tx.query("UPDATE suppliers SET is_active = FALSE, status = 'inactive' WHERE id = $1", [deleteSupId]);
        }
        return { success: true };
      }

      let targetSupId = null;
      // Only trust the branch ID for updates when it points to the same supplier (name/code/phone);
      // on create, NEVER match or insert by branch-local ID because SQLite IDs collide with central PostgreSQL IDs.
      if (operation.action === 'update' && supId) {
        const byId = await tx.query('SELECT id, name, phone, code FROM suppliers WHERE id = $1', [supId]);
        if (byId.rows.length) {
          const row = byId.rows[0];
          const matchesIdentity = !payload.name
            || normalizeArabicName(row.name) === normalizeArabicName(payload.name)
            || (payload.code && String(row.code || '').trim() === String(payload.code).trim())
            || (payload.phone && String(row.phone || '').trim() === String(payload.phone).trim());
          if (matchesIdentity) {
            targetSupId = row.id;
          }
        }
      }
      if (!targetSupId) {
        targetSupId = await findSupplierByIdentity(tx, payload);
      }
      const existing = { rows: targetSupId ? [{ id: targetSupId }] : [] };
      const safePaymentTerms = parseInt(payload.payment_terms, 10) || 0;
      const safeMoq = parseInt(payload.moq, 10) || 0;
      const safeLeadTime = parseInt(payload.lead_time, 10) || 0;
      const safeRating = parseInt(payload.rating, 10) || 5;

      if (existing.rows.length) {
        await tx.query(
          `UPDATE suppliers SET
            name = COALESCE($1, name),
            initials = COALESCE($2, initials),
            code = COALESCE($3, code),
            contact_person = COALESCE($4, contact_person),
            phone = COALESCE($5, phone),
            extra_phone = COALESCE($6, extra_phone),
            email = COALESCE($7, email),
            address = COALESCE($8, address),
            city = COALESCE($9, city),
            country = COALESCE($10, country),
            supplier_type = COALESCE($11, supplier_type),
            company_name = COALESCE($12, company_name),
            tax_id = COALESCE($13, tax_id),
            payment_method = COALESCE($14, payment_method),
            payment_terms = COALESCE($15, payment_terms),
            currency = COALESCE($16, currency),
            moq = COALESCE($17, moq),
            lead_time = COALESCE($18, lead_time),
            rating = COALESCE($19, rating),
            notes = COALESCE($20, notes),
            status = COALESCE($21, status),
            logo_url = COALESCE($22, logo_url),
            supply_type = COALESCE($23, supply_type),
            gender_category = COALESCE($24, gender_category)
           WHERE id = $25`,
          [
            payload.name || null,
            payload.initials || (payload.name ? getInitialsFromName(payload.name) : null),
            payload.code || null,
            payload.contact_person || null,
            payload.phone || null,
            payload.extra_phone || null,
            payload.email || null,
            payload.address || null,
            payload.city || null,
            payload.country || null,
            payload.supplier_type || null,
            payload.company_name || null,
            payload.tax_id || null,
            payload.payment_method || null,
            payload.payment_terms !== undefined ? safePaymentTerms : null,
            payload.currency || null,
            payload.moq !== undefined ? safeMoq : null,
            payload.lead_time !== undefined ? safeLeadTime : null,
            payload.rating !== undefined ? safeRating : null,
            payload.notes || null,
            payload.status || null,
            payload.logo_url || null,
            payload.supply_type || null,
            payload.gender_category || null,
            targetSupId,
          ]
        );
      } else {
        // Always let PostgreSQL assign a fresh central ID to prevent overwriting unrelated central suppliers.
        await tx.query(
          `INSERT INTO suppliers (
            name, initials, code, contact_person, phone, extra_phone, email,
            address, city, country, supplier_type, company_name, tax_id,
            payment_method, payment_terms, currency,
            moq, lead_time, rating, notes, status, logo_url, supply_type, gender_category,
            created_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7,
            $8, $9, $10, $11, $12, $13,
            $14, $15, $16,
            $17, $18, $19, $20, COALESCE($21, 'active'), $22, $23, $24,
            COALESCE($25::timestamptz, CURRENT_TIMESTAMP)
          )`,
          [
            payload.name,
            payload.initials || getInitialsFromName(payload.name),
            payload.code || null,
            payload.contact_person || null,
            payload.phone || null,
            payload.extra_phone || null,
            payload.email || null,
            payload.address || null,
            payload.city || null,
            payload.country || null,
            payload.supplier_type || null,
            payload.company_name || null,
            payload.tax_id || null,
            payload.payment_method || 'نقدي',
            safePaymentTerms,
            payload.currency || 'ج.م',
            safeMoq,
            safeLeadTime,
            safeRating,
            payload.notes || null,
            payload.status || 'active',
            payload.logo_url || null,
            payload.supply_type || null,
            payload.gender_category || 'رجالي',
            payload.created_at || null,
          ]
        );
      }
      return { success: true };
    }
  return null;
}

module.exports = applySupplierOperation;
