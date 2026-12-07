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
} = require('../sync.utils');

async function applyAdminOperation(tx, operation, payload) {
    if (operation.entity_type === 'user') {
      const userId = payload.id || operation.entity_id;
      const permsJson = payload.permissions !== undefined
        ? (typeof payload.permissions === 'string' ? payload.permissions : JSON.stringify(payload.permissions || []))
        : null;
      const branchIdsJson = payload.branch_ids !== undefined
        ? (typeof payload.branch_ids === 'string' ? payload.branch_ids : JSON.stringify(payload.branch_ids || []))
        : null;

      if (operation.action === 'create') {
        let linkedEmployeeId = null;
        if (payload.employee_offline_uuid) {
          const empCheck = await tx.query('SELECT id FROM employees WHERE offline_uuid = $1 LIMIT 1', [payload.employee_offline_uuid]);
          if (empCheck.rows.length) linkedEmployeeId = empCheck.rows[0].id;
        } else if (payload.employee_id) {
          const empCheck = await tx.query('SELECT id FROM employees WHERE id = $1 LIMIT 1', [payload.employee_id]);
          if (empCheck.rows.length) linkedEmployeeId = empCheck.rows[0].id;
        }
        const existingUser = await tx.query('SELECT id FROM users WHERE username = $1', [payload.username]);
        if (existingUser.rows.length) {
          await tx.query(
            `UPDATE users
             SET full_name = COALESCE($1, full_name),
                 password_hash = COALESCE($2, password_hash),
                 role = COALESCE($3, role),
                 branch_id = COALESCE($4, branch_id),
                 permissions = COALESCE($5, permissions),
                 employee_id = COALESCE($6, employee_id),
                 branch_scope = COALESCE($7, branch_scope),
                 branch_ids = COALESCE($8, branch_ids),
                 token_version = COALESCE($9, token_version)
             WHERE id = $10`,
            [
              payload.full_name || null,
              payload.password_hash || null,
              payload.role || 'branch_user',
              payload.branch_id || null,
              permsJson,
              linkedEmployeeId,
              payload.branch_scope || 'single',
              branchIdsJson,
              Number(payload.token_version || 1),
              existingUser.rows[0].id,
            ]
          );
        } else {
          await tx.query(
            `INSERT INTO users (full_name, username, password_hash, role, branch_id, permissions, employee_id, branch_scope, branch_ids, token_version)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              payload.full_name || null,
              payload.username,
              payload.password_hash || '$2b$10$temporarySanitizedUserPasswordHashFallback00000000000000000',
              payload.role || 'branch_user',
              payload.branch_id || null,
              permsJson || '[]',
              linkedEmployeeId,
              payload.branch_scope || 'single',
              branchIdsJson || '[]',
              Number(payload.token_version || 1),
            ]
          );
        }
      } else if (operation.action === 'update') {
        let targetId = userId;
        if (targetId) {
          const idCheck = await tx.query('SELECT id FROM users WHERE id = $1', [targetId]);
          if (!idCheck.rows.length && payload.username) {
            const nameCheck = await tx.query('SELECT id FROM users WHERE username = $1', [payload.username]);
            if (nameCheck.rows.length) targetId = nameCheck.rows[0].id;
          }
        } else if (payload.username) {
          const nameCheck = await tx.query('SELECT id FROM users WHERE username = $1', [payload.username]);
          if (nameCheck.rows.length) targetId = nameCheck.rows[0].id;
        }

        let updateLinkedEmp = undefined;
        if (payload.employee_offline_uuid) {
          const empCheck = await tx.query('SELECT id FROM employees WHERE offline_uuid = $1 LIMIT 1', [payload.employee_offline_uuid]);
          if (empCheck.rows.length) updateLinkedEmp = empCheck.rows[0].id;
        } else if (payload.employee_id !== undefined) {
          if (payload.employee_id) {
            const empCheck = await tx.query('SELECT id FROM employees WHERE id = $1 LIMIT 1', [payload.employee_id]);
            if (empCheck.rows.length) updateLinkedEmp = empCheck.rows[0].id;
            else updateLinkedEmp = null;
          } else {
            updateLinkedEmp = null;
          }
        }

        if (targetId) {
          await tx.query(
            `UPDATE users
             SET username = COALESCE($1, username),
                 full_name = COALESCE($2, full_name),
                 password_hash = COALESCE($3, password_hash),
                 role = COALESCE($4, role),
                 branch_id = COALESCE($5, branch_id),
                 permissions = COALESCE($6, permissions),
                 employee_id = COALESCE($7, employee_id),
                 branch_scope = COALESCE($8, branch_scope),
                 branch_ids = COALESCE($9, branch_ids),
                 token_version = COALESCE($10, token_version)
             WHERE id = $11`,
            [
              payload.username || null,
              payload.full_name !== undefined ? payload.full_name : null,
              payload.password_hash || null,
              payload.role || null,
              payload.branch_id !== undefined ? payload.branch_id : null,
              permsJson,
              updateLinkedEmp !== undefined ? updateLinkedEmp : (payload.employee_id !== undefined ? payload.employee_id : null),
              payload.branch_scope || null,
              branchIdsJson,
              payload.token_version !== undefined ? Number(payload.token_version) : null,
              targetId,
            ]
          );
          try {
            const { invalidateUserCache } = require('../../auth/auth.service');
            if (typeof invalidateUserCache === 'function') invalidateUserCache(targetId);
          } catch {}
        }
      } else if (operation.action === 'delete') {
        if (payload.username) {
          await tx.query("DELETE FROM users WHERE username = $1 AND role != 'admin'", [payload.username]);
        } else if (userId) {
          await tx.query("DELETE FROM users WHERE id = $1 AND role != 'admin'", [userId]);
        }
      }
      return { success: true };
    }

    if (operation.entity_type === 'branch') {
      const branchId = payload.id || operation.entity_id || operation.branch_id;
      const rentalsEnabled = payload.rentals_enabled !== undefined && payload.rentals_enabled !== null
        ? Boolean(payload.rentals_enabled === true || payload.rentals_enabled === 'true' || payload.rentals_enabled === 1 || payload.rentals_enabled === '1')
        : null;
      const logoBgEnabled = payload.invoice_logo_bg_enabled !== undefined && payload.invoice_logo_bg_enabled !== null
        ? Boolean(payload.invoice_logo_bg_enabled === true || payload.invoice_logo_bg_enabled === 'true' || payload.invoice_logo_bg_enabled === 1 || payload.invoice_logo_bg_enabled === '1')
        : null;

      if (operation.action === 'create') {
        const cleanName = String(payload.name || '').trim();
        let existingBranch = null;
        if (cleanName) {
          const byName = await tx.query('SELECT id FROM branches WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1', [cleanName]);
          if (byName.rows.length) existingBranch = byName.rows[0];
        }
        if (existingBranch) {
          await tx.query(
            `UPDATE branches
             SET name = COALESCE($1, name),
                 location = COALESCE($2, location),
                 phone = COALESCE($3, phone),
                 type = COALESCE($4, type),
                 logo_url = COALESCE($5, logo_url),
                 allowed_gender = COALESCE($6, allowed_gender),
                 rentals_enabled = COALESCE($7, rentals_enabled)
             WHERE id = $8`,
            [
              cleanName || null,
              payload.location !== undefined ? payload.location : null,
              payload.phone !== undefined ? payload.phone : null,
              payload.type !== undefined ? payload.type : null,
              payload.logo_url !== undefined ? payload.logo_url : null,
              payload.allowed_gender !== undefined ? payload.allowed_gender : null,
              rentalsEnabled,
              existingBranch.id,
            ]
          );
          return { success: true, id: existingBranch.id };
        }
        const insBranch = await tx.query(
          `INSERT INTO branches (
            name, location, phone, type, is_main_warehouse, logo_url,
            invoice_logo_height, invoice_logo_spacing, invoice_logo_filter,
            invoice_logo_bg_enabled, invoice_logo_bg_start, invoice_logo_bg_end,
            allowed_gender, rentals_enabled, cashier_footer, rental_footer
          ) VALUES ($1, $2, $3, COALESCE($4, 'men'), $5, $6, COALESCE($7, 160), COALESCE($8, 8), COALESCE($9, 'black'), COALESCE($10, FALSE), COALESCE($11, '#ffffff'), COALESCE($12, '#ffffff'), COALESCE($13, 'both'), COALESCE($14, TRUE), $15, $16)
          RETURNING id`,
          [
            cleanName || 'فرع جديد',
            payload.location || null,
            payload.phone || null,
            payload.type || 'men',
            Boolean(payload.is_main_warehouse),
            payload.logo_url || null,
            payload.invoice_logo_height !== undefined ? Number(payload.invoice_logo_height) : 160,
            payload.invoice_logo_spacing !== undefined ? Number(payload.invoice_logo_spacing) : 8,
            payload.invoice_logo_filter || 'black',
            logoBgEnabled !== null ? logoBgEnabled : false,
            payload.invoice_logo_bg_start || '#ffffff',
            payload.invoice_logo_bg_end || '#ffffff',
            payload.allowed_gender || 'both',
            rentalsEnabled !== null ? rentalsEnabled : true,
            payload.cashier_footer || null,
            payload.rental_footer || null,
          ]
        );
        const createdBranchId = insBranch.rows[0]?.id;
        if (createdBranchId) {
          await tx.query(
            `INSERT INTO inventory_branches (inventory_id, branch_id, stock_level)
             SELECT id, $1, 0 FROM inventory
             ON CONFLICT DO NOTHING`,
            [createdBranchId]
          );
        }
        return { success: true, id: createdBranchId };
      }

      if (operation.action === 'delete' && branchId) {
        const brCheck = await tx.query('SELECT id, is_main_warehouse FROM branches WHERE id = $1 LIMIT 1', [branchId]);
        if (brCheck.rows.length && !brCheck.rows[0].is_main_warehouse) {
          let fallbackBranchId = Number(payload.fallback_branch_id || 0);
          if (!fallbackBranchId || fallbackBranchId === Number(branchId)) {
            const mainRes = await tx.query('SELECT id FROM branches WHERE id != $1 ORDER BY is_main_warehouse DESC, id ASC LIMIT 1', [branchId]);
            fallbackBranchId = mainRes.rows[0]?.id || 1;
          }
          await tx.query('UPDATE orders SET branch_id = $1 WHERE branch_id = $2', [fallbackBranchId, branchId]);
          await tx.query('UPDATE customers SET branch_id = $1 WHERE branch_id = $2', [fallbackBranchId, branchId]);
          await tx.query('UPDATE rentals SET branch_id = $1 WHERE branch_id = $2', [fallbackBranchId, branchId]);
          await tx.query('UPDATE tailoring_orders SET branch_id = $1 WHERE branch_id = $2', [fallbackBranchId, branchId]);
          await tx.query('UPDATE alterations SET branch_id = $1 WHERE branch_id = $2', [fallbackBranchId, branchId]);
          await tx.query('UPDATE expenses SET branch_id = $1 WHERE branch_id = $2', [fallbackBranchId, branchId]);
          await tx.query('UPDATE employees SET branch_id = $1 WHERE branch_id = $2', [fallbackBranchId, branchId]);
          await tx.query('UPDATE users SET branch_id = $1 WHERE branch_id = $2', [fallbackBranchId, branchId]);
          await tx.query('DELETE FROM rental_inventory_branches WHERE branch_id = $1', [branchId]);
          await tx.query('DELETE FROM inventory_branches WHERE branch_id = $1', [branchId]);
          await tx.query('DELETE FROM branches WHERE id = $1 AND COALESCE(is_main_warehouse, FALSE) = FALSE', [branchId]);
        }
        return { success: true };
      }

      if (branchId && operation.action === 'update') {
        await tx.query(
          `UPDATE branches
           SET name = COALESCE($1, name),
               location = COALESCE($2, location),
               phone = COALESCE($3, phone),
               type = COALESCE($4, type),
               logo_url = COALESCE($5, logo_url),
               invoice_logo_height = COALESCE($6, invoice_logo_height),
               invoice_logo_spacing = COALESCE($7, invoice_logo_spacing),
               invoice_logo_filter = COALESCE($8, invoice_logo_filter),
               invoice_logo_bg_enabled = COALESCE($9, invoice_logo_bg_enabled),
               invoice_logo_bg_start = COALESCE($10, invoice_logo_bg_start),
               invoice_logo_bg_end = COALESCE($11, invoice_logo_bg_end),
               allowed_gender = COALESCE($12, allowed_gender),
               rentals_enabled = COALESCE($13, rentals_enabled),
               cashier_footer = COALESCE($14, cashier_footer),
               rental_footer = COALESCE($15, rental_footer)
           WHERE id = $16`,
          [
            payload.name !== undefined ? payload.name : null,
            payload.location !== undefined ? payload.location : null,
            payload.phone !== undefined ? payload.phone : null,
            payload.type !== undefined ? payload.type : null,
            payload.logo_url !== undefined ? payload.logo_url : null,
            payload.invoice_logo_height !== undefined ? Number(payload.invoice_logo_height) : null,
            payload.invoice_logo_spacing !== undefined ? Number(payload.invoice_logo_spacing) : null,
            payload.invoice_logo_filter !== undefined ? payload.invoice_logo_filter : null,
            logoBgEnabled,
            payload.invoice_logo_bg_start !== undefined ? payload.invoice_logo_bg_start : null,
            payload.invoice_logo_bg_end !== undefined ? payload.invoice_logo_bg_end : null,
            payload.allowed_gender !== undefined ? payload.allowed_gender : null,
            rentalsEnabled,
            payload.cashier_footer !== undefined ? payload.cashier_footer : null,
            payload.rental_footer !== undefined ? payload.rental_footer : null,
            branchId,
          ]
        );
      }
      return { success: true };
    }

    if (operation.entity_type === 'settings') {
      const key = payload.key;
      const value = payload.value;
      if (operation.action === 'delete') {
        if (key) {
          await tx.query('DELETE FROM settings WHERE key = $1', [key]);
        }
        if (payload.base_key) {
          await tx.query('DELETE FROM settings WHERE key = $1', [payload.base_key]);
        }
        return { success: true };
      }
      if (key) {
        await tx.query(
          `INSERT INTO settings (key, value)
           VALUES ($1, $2)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [key, value]
        );
      }
      return { success: true };
    }
  return null;
}

module.exports = applyAdminOperation;
