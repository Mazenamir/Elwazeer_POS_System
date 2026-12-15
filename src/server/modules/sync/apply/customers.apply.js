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
  resolveCustomerId,
  resolveBranchIdForSync,
} = require('../sync.utils');

async function applyCustomerOperation(tx, operation, payload) {
    if (operation.entity_type === 'customer') {
      if (operation.action === 'delete') {
        let custId = payload.id || operation.entity_id;
        if (payload.offline_uuid) {
          const byUuid = await tx.query('SELECT id FROM customers WHERE offline_uuid = $1 LIMIT 1', [payload.offline_uuid]);
          if (byUuid.rows.length) custId = byUuid.rows[0].id;
        }
        if (custId) {
          const historyCheck = await tx.query(`
            SELECT 
              (SELECT COUNT(*)::int FROM orders WHERE customer_id = $1) as orders_count,
              (SELECT COUNT(*)::int FROM rentals WHERE customer_id = $1) as rentals_count,
              (SELECT COUNT(*)::int FROM alterations WHERE customer_id = $1) as alterations_count
          `, [custId]);
          const hasHistory = (Number(historyCheck.rows[0]?.orders_count || 0) > 0) ||
                             (Number(historyCheck.rows[0]?.rentals_count || 0) > 0) ||
                             (Number(historyCheck.rows[0]?.alterations_count || 0) > 0);
          if (hasHistory) {
            await tx.query("UPDATE customers SET status = 'غير نشط', is_active = FALSE WHERE id = $1", [custId]);
          } else {
            await tx.query('UPDATE orders SET customer_id = NULL WHERE customer_id = $1', [custId]);
            await tx.query('UPDATE rentals SET customer_id = NULL WHERE customer_id = $1', [custId]);
            await tx.query('UPDATE alterations SET customer_id = NULL WHERE customer_id = $1', [custId]);
            await tx.query('DELETE FROM customers WHERE id = $1', [custId]);
          }
        }
        return { success: true };
      }
      if (operation.action === 'update') {
        const custId = payload.id || operation.entity_id;
        let resolvedCustId = null;
        if (payload.offline_uuid) {
          const targetRes = await tx.query('SELECT id FROM customers WHERE offline_uuid = $1 LIMIT 1', [payload.offline_uuid]);
          if (targetRes.rows.length) resolvedCustId = targetRes.rows[0].id;
        }
        if (!resolvedCustId && payload.phone) {
          const targetRes = await tx.query('SELECT id FROM customers WHERE phone = $1 LIMIT 1', [payload.phone]);
          if (targetRes.rows.length) resolvedCustId = targetRes.rows[0].id;
        }
        if (!resolvedCustId && !payload.offline_uuid && custId) {
          const targetRes = await tx.query('SELECT id FROM customers WHERE id = $1 LIMIT 1', [custId]);
          if (targetRes.rows.length) resolvedCustId = targetRes.rows[0].id;
        }
        if (resolvedCustId) {
          const upd = await tx.query(
            `UPDATE customers
             SET name = COALESCE($1, name),
                 initials = COALESCE($2, initials),
                 email = $3,
                 phone = COALESCE($4, phone),
                 national_id = $5,
                 status = COALESCE($6, status),
                 wallet_balance = COALESCE($7, wallet_balance)
             WHERE id = $8
             RETURNING id`,
            [
              payload.name || null,
              payload.initials || (payload.name ? getInitialsFromName(payload.name) : null),
              payload.email !== undefined ? payload.email : null,
              payload.phone || null,
              payload.national_id !== undefined ? payload.national_id : null,
              payload.status || null,
              payload.wallet_balance !== undefined ? Number(payload.wallet_balance) : null,
              resolvedCustId,
            ]
          );
          if (upd.rows.length) return { success: true, id: upd.rows[0].id };
        }
      }
      const resolvedCustBranchId = await resolveBranchIdForSync(tx, payload.branch_id, operation.branch_id || 1);
      await tx.query(
        `INSERT INTO customers (name, initials, email, phone, national_id, join_date, total_spent, status, branch_id, offline_uuid, wallet_balance)
         VALUES ($1, $2, $3, $4, $5, COALESCE($6::date, CURRENT_DATE), COALESCE($7, 0), COALESCE($8, 'نشط'), $9, $10, COALESCE($11, 0))
         ON CONFLICT (offline_uuid) DO UPDATE SET
           name = EXCLUDED.name,
           initials = EXCLUDED.initials,
           email = EXCLUDED.email,
           phone = EXCLUDED.phone,
           national_id = EXCLUDED.national_id,
           status = EXCLUDED.status,
           branch_id = EXCLUDED.branch_id,
           wallet_balance = COALESCE(EXCLUDED.wallet_balance, customers.wallet_balance)`,
        [payload.name, payload.initials || getInitialsFromName(payload.name), payload.email || null, payload.phone || null, payload.national_id || null, payload.join_date || null, payload.total_spent || 0, payload.status || 'نشط', resolvedCustBranchId, payload.offline_uuid || newUuid(), payload.wallet_balance !== undefined ? Number(payload.wallet_balance) : 0]
      );
      return;
    }

    if (operation.entity_type === 'customer_wallet_transaction') {
      const customerId = await resolveCustomerId(tx, payload.customer_id, payload.customer_uuid, payload.customer_phone, payload.customer_name, payload.branch_id || operation.branch_id || 1);
      if (!customerId) return;
      const txUuid = payload.offline_uuid || operation.operation_uuid || newUuid();
      const existingTx = await tx.query('SELECT id FROM customer_wallet_transactions WHERE offline_uuid = $1 LIMIT 1', [txUuid]);
      if (existingTx.rows.length > 0) return { success: true, id: existingTx.rows[0].id };

      const direction = payload.direction === 'debit' ? 'debit' : 'credit';
      const amount = roundCurrency(Math.abs(Number(payload.amount || 0)));
      if (amount <= 0) return;

      const custRes = await tx.query('SELECT COALESCE(wallet_balance, 0) AS wallet_balance FROM customers WHERE id = $1 FOR UPDATE', [customerId]);
      const balanceBefore = roundCurrency(Number(custRes.rows[0]?.wallet_balance || 0));
      const balanceAfter = direction === 'debit'
        ? roundCurrency(Math.max(0, balanceBefore - amount))
        : roundCurrency(balanceBefore + amount);

      await tx.query('UPDATE customers SET wallet_balance = $1 WHERE id = $2', [balanceAfter, customerId]);
      const createdBy = await resolveUserId(tx, payload.created_by);
      const inserted = await tx.query(
        `INSERT INTO customer_wallet_transactions (
          customer_id, type, direction, amount, balance_before, balance_after,
          payment_method, reference_type, reference_id, reference_uuid,
          branch_id, created_by, notes, offline_uuid, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, COALESCE($15::timestamp, CURRENT_TIMESTAMP))
        ON CONFLICT (offline_uuid) DO NOTHING
        RETURNING id`,
        [
          customerId,
          payload.type || (direction === 'debit' ? 'payment' : 'deposit'),
          direction,
          amount,
          balanceBefore,
          balanceAfter,
          payload.payment_method || 'cash',
          payload.reference_type || 'manual',
          payload.reference_id || null,
          payload.reference_uuid || null,
          payload.branch_id || operation.branch_id || 1,
          createdBy,
          payload.notes || null,
          txUuid,
          payload.created_at || null,
        ]
      );
      return { success: true, id: inserted.rows[0]?.id || null };
    }

    if (operation.entity_type === 'expense') {
      const normExpenseMethod = normalizePaymentMethod(payload.payment_method || 'cash');
      const createdBy = await resolveUserId(tx, payload.created_by);
      const updatedBy = await resolveUserId(tx, payload.updated_by);
      const deletedBy = await resolveUserId(tx, payload.deleted_by);
      const isDeletedBool = parseSyncBool(payload.is_deleted);

      await tx.query(
        `INSERT INTO expenses (branch_id, category, amount, expense_date, notes, offline_uuid, payment_method, created_by, updated_by, is_deleted, deleted_by)
         VALUES ($1, $2, $3, COALESCE($4::date, CURRENT_DATE), $5, $6, COALESCE($7, 'cash'), $8, $9, COALESCE($10, FALSE), $11)
         ON CONFLICT (offline_uuid) DO UPDATE SET
           branch_id = EXCLUDED.branch_id,
           category = EXCLUDED.category,
           amount = EXCLUDED.amount,
           expense_date = EXCLUDED.expense_date,
           notes = EXCLUDED.notes,
           payment_method = EXCLUDED.payment_method,
           updated_by = EXCLUDED.updated_by,
           updated_at = CURRENT_TIMESTAMP,
           is_deleted = EXCLUDED.is_deleted,
           deleted_by = EXCLUDED.deleted_by,
           deleted_at = CASE WHEN EXCLUDED.is_deleted THEN CURRENT_TIMESTAMP ELSE expenses.deleted_at END`,
        [
          payload.branch_id || operation.branch_id || null,
          payload.category,
          payload.amount || 0,
          payload.expense_date || null,
          payload.notes || null,
          payload.offline_uuid,
          normExpenseMethod,
          createdBy,
          updatedBy,
          isDeletedBool,
          deletedBy,
        ]
      );
      const marker = `[EXP-${payload.offline_uuid}]`;
      if (isDeletedBool) {
        await tx.query(
          "DELETE FROM employee_transactions WHERE (offline_uuid = $1 OR notes LIKE $2) AND type = 'bonus'",
          [payload.offline_uuid, `%${marker}%`]
        );
      } else if (payload.category === 'bonus') {
        const existingBonus = await tx.query(
          "SELECT id FROM employee_transactions WHERE (offline_uuid = $1 OR notes LIKE $2) AND type = 'bonus' LIMIT 1",
          [payload.offline_uuid, `%${marker}%`]
        );
        const bonusBranchId = payload.branch_id || operation.branch_id || null;
        if (existingBonus.rows.length) {
          await tx.query(
            `UPDATE employee_transactions SET amount = $1, transaction_date = COALESCE($2::date, transaction_date), notes = $3, branch_id = COALESCE($4, branch_id), offline_uuid = COALESCE(offline_uuid, $5) WHERE id = $6`,
            [payload.amount || 0, payload.expense_date || null, payload.notes || `مكسرات ${marker}`, bonusBranchId, payload.offline_uuid, existingBonus.rows[0].id]
          );
        } else if (payload.employee_id) {
          const bonusEmpId = await resolveEmployeeForSync(tx, payload.employee_id, payload.employee_ref);
          if (bonusEmpId) {
            await tx.query(
              `INSERT INTO employee_transactions (employee_id, type, amount, transaction_date, notes, branch_id, offline_uuid)
               VALUES ($1, 'bonus', $2, COALESCE($3::date, CURRENT_DATE), $4, $5, $6)`,
              [bonusEmpId, payload.amount || 0, payload.expense_date || null, payload.notes || `مكسرات ${marker}`, bonusBranchId, payload.offline_uuid]
            );
          }
        }
      }
      return;
    }

    if (operation.entity_type === 'tailoring_order') {
      if (operation.action === 'delete') {
        if (payload.offline_uuid) {
          const ordRes = await tx.query('SELECT id FROM tailoring_orders WHERE offline_uuid = $1', [payload.offline_uuid]);
          if (ordRes.rows.length > 0) {
            await tx.query('DELETE FROM tailoring_payments WHERE tailoring_order_id = $1', [ordRes.rows[0].id]);
          }
          await tx.query('DELETE FROM tailoring_orders WHERE offline_uuid = $1', [payload.offline_uuid]);
        } else if (payload.id) {
          await tx.query('DELETE FROM tailoring_payments WHERE tailoring_order_id = $1', [payload.id]);
          await tx.query('DELETE FROM tailoring_orders WHERE id = $1', [payload.id]);
        }
        return { success: true, deleted: true };
      }

      const branchId = await resolveBranchIdForSync(tx, payload.branch_id, operation.branch_id || 1);
      const paidAmount = Number(payload.paid_amount || 0);
      const remainingAmount = Number(payload.remaining_amount || 0);
      const normTailoringMethod = normalizePaymentMethod(payload.payment_method || 'cash');
      if (!Number.isFinite(paidAmount) || paidAmount < 0 || !Number.isFinite(remainingAmount) || remainingAmount < 0) {
        throw new Error('Invalid tailoring payment amounts');
      }

      const existing = payload.offline_uuid
        ? await tx.query('SELECT id FROM tailoring_orders WHERE offline_uuid = $1', [payload.offline_uuid])
        : (payload.id ? await tx.query('SELECT id FROM tailoring_orders WHERE id = $1', [payload.id]) : { rows: [] });

      if (existing.rows.length) {
        if (operation.action === 'update') {
          const normMethod = normalizePaymentMethod(payload.payment_method || 'cash');
          await tx.query(
            `UPDATE tailoring_orders
             SET paid_amount = $1, remaining_amount = $2, payment_method = $3
             WHERE id = $4`,
            [paidAmount, remainingAmount, normMethod, existing.rows[0].id]
          );
          if (Array.isArray(payload.payment_splits) && payload.payment_splits.length > 0) {
            for (const s of payload.payment_splits) {
              const sAmt = Number(s.amount || 0);
              const sMethod = normalizePaymentMethod(s.method || s.payment_method || 'cash');
              if (sAmt > 0) {
                await tx.query(
                  `INSERT INTO tailoring_payments (tailoring_order_id, amount, branch_id, payment_date, is_remainder, payment_method)
                   VALUES ($1, $2, $3, CURRENT_TIMESTAMP, $4, $5)`,
                  [existing.rows[0].id, sAmt, branchId, remainingAmount === 0, sMethod]
                );
              }
            }
          } else if (Number(payload.payment_to_apply || 0) > 0) {
            const pApply = Number(payload.payment_to_apply);
            const existingPayment = await tx.query(
              'SELECT id FROM tailoring_payments WHERE tailoring_order_id = $1 AND amount = $2 AND is_remainder = $3 LIMIT 1',
              [existing.rows[0].id, pApply, remainingAmount === 0]
            );
            if (!existingPayment.rows.length) {
              await tx.query(
                `INSERT INTO tailoring_payments (tailoring_order_id, amount, branch_id, payment_date, is_remainder, payment_method)
                 VALUES ($1, $2, $3, CURRENT_TIMESTAMP, $4, $5)`,
                [existing.rows[0].id, pApply, branchId, remainingAmount === 0, normMethod]
              );
            }
          }
        }
        return { success: true, order_id: existing.rows[0].id, deduplicated: true };
      }

      if (operation.action === 'update') {
        // Order not yet created on central; do not throw fatal error so sync can retry after create arrives
        return { success: false, not_found: true };
      }

      if (!payload.offline_uuid || !payload.customer_name || !payload.customer_phone) {
        throw new Error('Missing tailoring order data');
      }
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`tailoring-invoice:${branchId}`]);
      let invoiceNumber = String(payload.invoice_number || '').trim();
      const invoiceConflict = /^\d+$/.test(invoiceNumber)
        ? await tx.query(
            'SELECT id FROM tailoring_orders WHERE branch_id = $1 AND invoice_number = $2 LIMIT 1',
            [branchId, invoiceNumber]
          )
        : { rows: [{}] };
      if (invoiceConflict.rows.length) {
        const nextRes = await tx.query(
          `SELECT COALESCE(
             MAX(CAST(invoice_number AS INTEGER)) FILTER (WHERE invoice_number ~ '^[0-9]+$'),
             0
           ) + 1 AS next_number
           FROM tailoring_orders
           WHERE branch_id = $1`,
          [branchId]
        );
        invoiceNumber = String(nextRes.rows[0].next_number);
      }
      const sellerId = await resolveEmployeeForSync(tx, payload.seller_id, payload.seller_ref);
      const createdBy = await resolveUserId(tx, payload.created_by);
      const dueDate = payload.due_date || payload.delivery_date || null;

      const insertResult = await tx.query(
        `INSERT INTO tailoring_orders
          (invoice_number, customer_name, customer_phone, product_description, measurements, total_amount,
           paid_amount, remaining_amount, payment_method, seller_id, branch_id, created_by, offline_uuid, created_at, due_date)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, COALESCE($14::timestamp, ${CAIRO_NOW_SQL}), $15::date)
         ON CONFLICT (offline_uuid) DO NOTHING
         RETURNING id, created_at`,
        [
          invoiceNumber,
          payload.customer_name,
          payload.customer_phone,
          payload.product_description || '',
          payload.measurements || '',
          paidAmount + remainingAmount,
          paidAmount,
          remainingAmount,
          normTailoringMethod,
          sellerId,
          branchId,
          createdBy,
          payload.offline_uuid,
          payload.created_at || null,
          dueDate,
        ]
      );
      const insertedOrder = insertResult.rows[0];
      if (insertedOrder) {
        if (Array.isArray(payload.payments) && payload.payments.length > 0) {
          for (const pm of payload.payments) {
            const pAmt = Number(pm.amount || 0);
            const pMethod = normalizePaymentMethod(pm.payment_method || pm.method || 'cash');
            if (pAmt > 0) {
              await tx.query(
                `INSERT INTO tailoring_payments (tailoring_order_id, amount, branch_id, payment_date, is_remainder, payment_method)
                 VALUES ($1, $2, $3, COALESCE($4::timestamp, $5), $6, $7)`,
                [insertedOrder.id, pAmt, branchId, pm.payment_date || null, insertedOrder.created_at, Boolean(pm.is_remainder), pMethod]
              );
            }
          }
        } else if (paidAmount > 0) {
          await tx.query(
            `INSERT INTO tailoring_payments (tailoring_order_id, amount, branch_id, payment_date, is_remainder, payment_method)
             VALUES ($1, $2, $3, $4, FALSE, $5)`,
            [insertedOrder.id, paidAmount, branchId, insertedOrder.created_at, normTailoringMethod]
          );
        }
      }
      return;
    }
  return null;
}

module.exports = applyCustomerOperation;
