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
  sanitizeAttendanceSyncPayload,
} = require('../sync.utils');

async function applyHrOperation(tx, operation, payload) {
    if (operation.entity_type === 'attendance') {
      const { normalizeDateStr, normalizeTimeString, computeWorkedHours } = require('../../hr/payroll.calculator');
      const empId = await resolveEmployeeForSync(tx, payload.employee_id, payload.employee_ref);
      if (!empId) {
        console.warn(`[Sync] Attendance skipped: cannot resolve employee #${payload.employee_id}`);
        return;
      }
      const cleanDate = normalizeDateStr(payload.date);
      const cleanCheckIn = normalizeTimeString(payload.check_in);
      const cleanCheckOut = normalizeTimeString(payload.check_out);
      const cleanStatus = payload.status ? String(payload.status).trim() : 'present';
      const cleanNotes = payload.notes ? String(payload.notes) : null;
      const isAbsentOrLeave = cleanStatus === 'absent' || cleanStatus === 'leave' || (cleanNotes && (cleanNotes.includes('غياب') || cleanNotes.includes('إجازة') || cleanNotes.includes('جاز')));

      const safeAttPayload = sanitizeAttendanceSyncPayload(payload);
      const lateMinutes = Math.max(0, Math.round(Number(safeAttPayload.late_minutes) || 0));
      const earlyDepartureMinutes = Math.max(0, Math.round(Number(safeAttPayload.early_departure_minutes) || 0));
      const overtimeMinutes = Math.max(0, Math.round(Number(safeAttPayload.overtime_minutes) || 0));
      let totalHours = Math.round((Number(safeAttPayload.total_hours) || 0) * 100) / 100;
      if (isAbsentOrLeave) {
        totalHours = 0;
      } else if (cleanCheckIn && cleanCheckOut) {
        totalHours = computeWorkedHours(cleanCheckIn, cleanCheckOut);
      }
      if (!Number.isFinite(totalHours) || totalHours < 0) totalHours = 0;
      if (totalHours > 24) totalHours = 24;

      const attBranchId = toPositiveIntOrNull(safeAttPayload.branch_id) || toPositiveIntOrNull(operation.branch_id);
      await tx.query(
        `INSERT INTO attendance
          (employee_id, date, check_in, check_out, status, notes, total_hours, late_minutes, early_departure_minutes, overtime_minutes, branch_id)
         VALUES ($1::int, COALESCE($2::date, CURRENT_DATE), $3::time, $4::time, COALESCE($5, 'present'), $6, COALESCE($7::numeric, 0), COALESCE($8::int, 0), COALESCE($9::int, 0), COALESCE($10::int, 0), $11::int)
         ON CONFLICT (employee_id, date)
         DO UPDATE SET
           check_in = EXCLUDED.check_in,
           check_out = EXCLUDED.check_out,
           status = EXCLUDED.status,
           notes = EXCLUDED.notes,
           total_hours = EXCLUDED.total_hours,
           late_minutes = EXCLUDED.late_minutes,
           early_departure_minutes = EXCLUDED.early_departure_minutes,
           overtime_minutes = EXCLUDED.overtime_minutes,
           branch_id = COALESCE(EXCLUDED.branch_id, attendance.branch_id)`,
        [
          empId,
          cleanDate,
          cleanCheckIn,
          cleanCheckOut,
          cleanStatus,
          cleanNotes,
          totalHours,
          lateMinutes,
          earlyDepartureMinutes,
          overtimeMinutes,
          attBranchId,
        ]
      );
      return;
    }

    if (operation.entity_type === 'employee_transaction') {
      if (operation.action === 'delete') {
        if (payload.offline_uuid) {
          await tx.query('DELETE FROM employee_transactions WHERE offline_uuid = $1', [payload.offline_uuid]);
        } else if (payload.id) {
          const empId = await resolveEmployeeForSync(tx, payload.employee_id, payload.employee_ref);
          if (empId) {
            await tx.query('DELETE FROM employee_transactions WHERE id = $1 AND employee_id = $2', [payload.id, empId]);
          } else {
            await tx.query('DELETE FROM employee_transactions WHERE id = $1', [payload.id]);
          }
        }
        return;
      }
      const empId = await resolveEmployeeForSync(tx, payload.employee_id, payload.employee_ref);
      if (!empId) {
        console.warn(`[Sync] Employee transaction skipped: cannot resolve employee #${payload.employee_id}`);
        return;
      }
      const paidFromDrawerBool = payload.paid_from_drawer === true || payload.paid_from_drawer === 1 || payload.paid_from_drawer === '1' || payload.paid_from_drawer === 'true';
      const txBranchId = payload.branch_id || operation.branch_id || null;
      if (operation.action === 'update' && !payload.offline_uuid && payload.id) {
        await tx.query(
          `UPDATE employee_transactions
           SET amount = COALESCE($1, amount),
               notes = $2,
               transaction_date = COALESCE($3::date, transaction_date)
           WHERE id = $4 AND employee_id = $5`,
          [payload.amount ?? null, payload.notes ?? null, payload.transaction_date || null, payload.id, empId]
        );
        return;
      }
      await tx.query(
        `INSERT INTO employee_transactions (employee_id, type, amount, transaction_date, notes, payment_method, paid_from_drawer, branch_id, offline_uuid)
         VALUES ($1, $2, $3, COALESCE($4::date, CURRENT_DATE), $5, $6, $7, $8, $9)
         ON CONFLICT (offline_uuid) DO UPDATE SET
           employee_id = EXCLUDED.employee_id,
           type = EXCLUDED.type,
           amount = EXCLUDED.amount,
           transaction_date = EXCLUDED.transaction_date,
           notes = EXCLUDED.notes,
           payment_method = EXCLUDED.payment_method,
           paid_from_drawer = EXCLUDED.paid_from_drawer,
           branch_id = COALESCE(EXCLUDED.branch_id, employee_transactions.branch_id)`,
        [
          empId,
          payload.type,
          payload.amount || 0,
          payload.transaction_date || null,
          payload.notes || null,
          payload.payment_method || 'cash',
          paidFromDrawerBool,
          txBranchId,
          payload.offline_uuid,
        ]
      );
      return;
    }

    if (operation.entity_type === 'employee_payroll_adjustment') {
      const empId = await resolveEmployeeForSync(tx, payload.employee_id, payload.employee_ref);
      if (!empId) {
        console.warn(`[Sync] Payroll adjustment skipped: cannot resolve employee #${payload.employee_id}`);
        return;
      }
      if (operation.action === 'delete') {
        await tx.query(
          'DELETE FROM employee_payroll_adjustments WHERE employee_id = $1 AND month = $2',
          [empId, payload.month]
        );
        return;
      }
      const includeUnused = payload.include_unused_leave_payout === null || payload.include_unused_leave_payout === undefined
        ? null
        : (payload.include_unused_leave_payout === true || payload.include_unused_leave_payout === 1 || payload.include_unused_leave_payout === '1' || payload.include_unused_leave_payout === 'true');
      await tx.query(
        `INSERT INTO employee_payroll_adjustments (
           employee_id, month, basic_salary_override, work_days, allowed_leave_days, include_unused_leave_payout,
           unused_leave_amount_override, required_hours, overtime_amount_override, delay_deduction_override,
           absent_days_override, leave_days_override, half_days_override, penalty_days,
           manual_deductions_override, manual_bonuses_override, commissions, transportation_allowance,
           old_advances, previous_dues, external_debts, notes, updated_by, updated_at, offline_uuid
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, CURRENT_TIMESTAMP, $24)
         ON CONFLICT (employee_id, month) DO UPDATE SET
           basic_salary_override = EXCLUDED.basic_salary_override,
           work_days = EXCLUDED.work_days,
           allowed_leave_days = EXCLUDED.allowed_leave_days,
           include_unused_leave_payout = EXCLUDED.include_unused_leave_payout,
           unused_leave_amount_override = EXCLUDED.unused_leave_amount_override,
           required_hours = EXCLUDED.required_hours,
           overtime_amount_override = EXCLUDED.overtime_amount_override,
           delay_deduction_override = EXCLUDED.delay_deduction_override,
           absent_days_override = EXCLUDED.absent_days_override,
           leave_days_override = EXCLUDED.leave_days_override,
           half_days_override = EXCLUDED.half_days_override,
           penalty_days = EXCLUDED.penalty_days,
           manual_deductions_override = EXCLUDED.manual_deductions_override,
           manual_bonuses_override = EXCLUDED.manual_bonuses_override,
           commissions = EXCLUDED.commissions,
           transportation_allowance = EXCLUDED.transportation_allowance,
           old_advances = EXCLUDED.old_advances,
           previous_dues = EXCLUDED.previous_dues,
           external_debts = EXCLUDED.external_debts,
           notes = EXCLUDED.notes,
           updated_by = EXCLUDED.updated_by,
           updated_at = CURRENT_TIMESTAMP,
           offline_uuid = COALESCE(EXCLUDED.offline_uuid, employee_payroll_adjustments.offline_uuid)`,
        [
          empId,
          payload.month,
          payload.basic_salary_override ?? null,
          payload.work_days ?? null,
          payload.allowed_leave_days ?? null,
          includeUnused,
          payload.unused_leave_amount_override ?? null,
          payload.required_hours ?? null,
          payload.overtime_amount_override ?? null,
          payload.delay_deduction_override ?? null,
          payload.absent_days_override ?? null,
          payload.leave_days_override ?? null,
          payload.half_days_override ?? null,
          Number(payload.penalty_days || 0),
          payload.manual_deductions_override ?? null,
          payload.manual_bonuses_override ?? null,
          Number(payload.commissions || 0),
          Number(payload.transportation_allowance || 0),
          Number(payload.old_advances || 0),
          Number(payload.previous_dues || 0),
          Number(payload.external_debts || 0),
          payload.notes || null,
          payload.updated_by || null,
          payload.offline_uuid || null,
        ]
      );
      return;
    }

    if (operation.entity_type === 'employee') {
      const branchId = payload.branch_id || operation.branch_id || 1;
      const empUuid = payload.offline_uuid || null;
      const parseSyncMonthlyTarget = (p) => {
        const hasProp = Object.prototype.hasOwnProperty.call(p, 'monthly_target');
        if (p.clear_monthly_target === true || (hasProp && (p.monthly_target === null || p.monthly_target === ''))) {
          return { shouldSet: true, value: null };
        }
        if (!hasProp || p.monthly_target === undefined || typeof p.monthly_target === 'boolean' || typeof p.monthly_target === 'object') {
          return { shouldSet: false, value: null };
        }
        const num = Number(p.monthly_target);
        if (!Number.isFinite(num)) {
          return { shouldSet: false, value: null };
        }
        return { shouldSet: true, value: Math.max(0, Math.round(num * 100) / 100) };
      };
      const targetInfo = parseSyncMonthlyTarget(payload);
      if (operation.action === 'create') {
        let existing = null;
        if (empUuid) {
          const byUuid = await tx.query('SELECT id FROM employees WHERE offline_uuid = $1 LIMIT 1', [empUuid]);
          if (byUuid.rows.length) existing = byUuid.rows[0];
        }
        if (!existing && payload.phone) {
          const byPhone = await tx.query('SELECT id FROM employees WHERE phone = $1 AND branch_id = $2 LIMIT 1', [payload.phone, branchId]);
          if (byPhone.rows.length) existing = byPhone.rows[0];
        }
        const empBranchIdsJson = payload.branch_ids !== undefined
          ? (typeof payload.branch_ids === 'string' ? payload.branch_ids : JSON.stringify(payload.branch_ids || []))
          : null;
        if (existing) {
          await tx.query(
            `UPDATE employees
             SET name = COALESCE($1, name),
                 position = COALESCE($2, position),
                 branch_id = COALESCE($3, branch_id),
                 basic_salary = COALESCE($4, basic_salary),
                 commission_rate = COALESCE($5, commission_rate),
                 phone = COALESCE($6, phone),
                 shift_start = COALESCE($7, shift_start),
                 shift_end = COALESCE($8, shift_end),
                 status = COALESCE($9, status),
                 offline_uuid = COALESCE($10, offline_uuid),
                 branch_scope = COALESCE($11, branch_scope),
                 branch_ids = COALESCE($12, branch_ids),
                 join_date = COALESCE($13::date, join_date),
                 end_date = COALESCE($14::date, end_date),
                 monthly_target = CASE WHEN $15::boolean THEN $16::numeric ELSE monthly_target END
             WHERE id = $17`,
            [
              payload.name || null,
              payload.position || null,
              branchId,
              payload.basic_salary !== undefined ? payload.basic_salary : null,
              payload.commission_rate !== undefined ? Number(payload.commission_rate || 0) : null,
              payload.phone || null,
              payload.shift_start || null,
              payload.shift_end || null,
              payload.status || 'active',
              empUuid,
              payload.branch_scope || null,
              empBranchIdsJson,
              payload.join_date || null,
              payload.end_date || null,
              targetInfo.shouldSet,
              targetInfo.value,
              existing.id,
            ]
          );
        } else {
          await tx.query(
            `INSERT INTO employees (name, position, branch_id, branch_scope, branch_ids, basic_salary, commission_rate, monthly_target, phone, join_date, end_date, status, shift_start, shift_end, offline_uuid)
             VALUES ($1, $2, $3, COALESCE($4, 'single'), COALESCE($5, '[]'::jsonb), $6, COALESCE($7, 0), $8::numeric, $9, COALESCE($10::date, CURRENT_DATE), $11::date, COALESCE($12, 'active'), $13, $14, $15)`,
            [
              payload.name,
              payload.position || null,
              branchId,
              payload.branch_scope || 'single',
              empBranchIdsJson || '[]',
              payload.basic_salary || 0,
              payload.commission_rate !== undefined ? Number(payload.commission_rate || 0) : 0,
              targetInfo.shouldSet ? targetInfo.value : null,
              payload.phone || null,
              payload.join_date || null,
              payload.end_date || null,
              payload.status || 'active',
              payload.shift_start || null,
              payload.shift_end || null,
              empUuid,
            ]
          );
        }
      } else if (operation.action === 'update') {
        let empId = null;
        if (empUuid) {
          const byUuid = await tx.query('SELECT id FROM employees WHERE offline_uuid = $1 LIMIT 1', [empUuid]);
          if (byUuid.rows.length) empId = byUuid.rows[0].id;
        }
        if (!empId && payload.phone) {
          const byPhone = await tx.query('SELECT id FROM employees WHERE phone = $1 AND branch_id = $2 LIMIT 1', [payload.phone, branchId]);
          if (byPhone.rows.length) empId = byPhone.rows[0].id;
        }
        if (!empId && !empUuid && (payload.id || operation.entity_id)) {
          const byId = await tx.query('SELECT id FROM employees WHERE id = $1 LIMIT 1', [payload.id || operation.entity_id]);
          if (byId.rows.length) empId = byId.rows[0].id;
        }
        if (empId) {
          const empBranchIdsJson = payload.branch_ids !== undefined
            ? (typeof payload.branch_ids === 'string' ? payload.branch_ids : JSON.stringify(payload.branch_ids || []))
            : null;
          await tx.query(
            `UPDATE employees
             SET name = COALESCE($1, name),
                 position = COALESCE($2, position),
                 branch_id = COALESCE($3, branch_id),
                 basic_salary = COALESCE($4, basic_salary),
                 commission_rate = COALESCE($5, commission_rate),
                 phone = COALESCE($6, phone),
                 shift_start = COALESCE($7, shift_start),
                 shift_end = COALESCE($8, shift_end),
                 status = COALESCE($9, status),
                 offline_uuid = COALESCE($10, offline_uuid),
                 branch_scope = COALESCE($11, branch_scope),
                 branch_ids = COALESCE($12, branch_ids),
                 join_date = COALESCE($13::date, join_date),
                 end_date = CASE WHEN $14::boolean THEN $15::date ELSE COALESCE($15::date, end_date) END,
                 monthly_target = CASE WHEN $16::boolean THEN $17::numeric ELSE monthly_target END
             WHERE id = $18`,
            [
              payload.name || null,
              payload.position || null,
              payload.branch_id || null,
              payload.basic_salary !== undefined ? payload.basic_salary : null,
              payload.commission_rate !== undefined ? Number(payload.commission_rate || 0) : null,
              payload.phone || null,
              payload.shift_start || null,
              payload.shift_end || null,
              payload.status || null,
              empUuid,
              payload.branch_scope || null,
              empBranchIdsJson,
              payload.join_date || null,
              payload.clear_end_date === true,
              payload.end_date || null,
              targetInfo.shouldSet,
              targetInfo.value,
              empId,
            ]
          );
        }
      } else if (operation.action === 'delete') {
        let empId = null;
        if (empUuid) {
          const byUuid = await tx.query('SELECT id FROM employees WHERE offline_uuid = $1 LIMIT 1', [empUuid]);
          if (byUuid.rows.length) empId = byUuid.rows[0].id;
        }
        if (!empId && payload.phone) {
          const byPhone = await tx.query('SELECT id FROM employees WHERE phone = $1 AND branch_id = $2 LIMIT 1', [payload.phone, branchId]);
          if (byPhone.rows.length) empId = byPhone.rows[0].id;
        }
        if (!empId && !empUuid && (payload.id || operation.entity_id)) {
          const byId = await tx.query('SELECT id FROM employees WHERE id = $1 LIMIT 1', [payload.id || operation.entity_id]);
          if (byId.rows.length) empId = byId.rows[0].id;
        }
        if (empId) {
          await tx.query("UPDATE employees SET status = 'inactive', end_date = COALESCE($2::date, end_date, CURRENT_DATE) WHERE id = $1", [empId, payload.end_date || null]);
        }
      }
      return { success: true };
    }

    if (operation.entity_type === 'employee_branch_transfer') {
      const empId = await resolveEmployeeForSync(tx, payload.employee_id, payload.employee_ref);
      if (!empId) return { success: false, not_found: true };
      const toBranchId = toPositiveIntOrNull(payload.to_branch_id);
      const fromBranchId = toPositiveIntOrNull(payload.from_branch_id);
      if (!toBranchId) return { success: false, invalid_branch: true };

      const prevEmpRes = await tx.query('SELECT branch_id, branch_scope, branch_ids FROM employees WHERE id = $1', [empId]);
      const prevEmp = prevEmpRes.rows[0] || {};
      await tx.query('UPDATE employees SET branch_id = $1 WHERE id = $2', [toBranchId, empId]);

      const effectiveDate = payload.effective_date || null;
      const dupCheck = await tx.query(
        `SELECT id FROM employee_branch_transfers
         WHERE employee_id = $1
           AND to_branch_id = $2
           AND COALESCE(from_branch_id, 0) = COALESCE($3::int, 0)
           AND effective_date = COALESCE($4::date, ${CAIRO_DATE_SQL})
         LIMIT 1`,
        [empId, toBranchId, fromBranchId || prevEmp.branch_id || null, effectiveDate]
      );
      if (!dupCheck.rows.length) {
        const transferredBy = await resolveUserId(tx, payload.transferred_by);
        await tx.query(
          `INSERT INTO employee_branch_transfers (employee_id, from_branch_id, to_branch_id, effective_date, notes, transferred_by)
           VALUES ($1, $2, $3, COALESCE($4::date, ${CAIRO_DATE_SQL}), $5, $6)`,
          [
            empId,
            fromBranchId || prevEmp.branch_id || null,
            toBranchId,
            effectiveDate,
            payload.notes || null,
            transferredBy,
          ]
        );
      }
      return { success: true };
    }
  return null;
}

module.exports = applyHrOperation;
