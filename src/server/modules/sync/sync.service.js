const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../../database/connection');
const config = require('../../config/env');
const { getInitialsFromName, newUuid } = require('../../../shared/utils/string');
const { CAIRO_DATE_SQL } = require('../../../shared/constants/system');
const { parsePositiveInt } = require('../../../shared/utils/numbers');
const { sanitizeSyncPayload } = require('../../../shared/utils/sanitize');
const { logActivity, queueSyncOperation, getSupplierSyncRef } = require('../../database/sync.helpers');
const offlineStore = require('./offline.store');
const uploadSyncHelpers = require('./upload-sync.helpers');
const errorLogger = require('../../core/error-logger');
const { normalizePaymentMethod } = require('../reports/reports.helpers');
const { adjustInventoryStock, generateUniqueBarcode, normalizeBarcodeInput } = require('../inventory/inventory.helpers');

const MAX_SYNC_ATTEMPTS = 5;
let lastServerMutationAt = null;
let hasRepairedLegacyImages = false;
let lastTransfersDeltaAt = null;
let isUrgentTransferPushActive = false;
const inFlightSyncOpIds = new Set();

function touchServerMutation() {
  lastServerMutationAt = new Date().toISOString();
  return lastServerMutationAt;
}

function parseSyncBool(val) {
  if (val === true || val === 1 || val === '1') return true;
  if (typeof val === 'string') return val.trim().toLowerCase() === 'true';
  return false;
}

/**
 * Parse a strict positive 32-bit integer ID or return null.
 * Prevents decimal or malformed values from triggering PostgreSQL 22P02 errors.
 */
function toPositiveIntOrNull(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') {
    return Number.isInteger(val) && val > 0 && val <= 2147483647 ? val : null;
  }
  const str = String(val).trim();
  if (!/^\d+$/.test(str)) return null;
  const parsed = Number.parseInt(str, 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 2147483647 ? parsed : null;
}

function sanitizeAttendanceSyncPayload(opPayload) {
  if (!opPayload || typeof opPayload !== 'object') return opPayload;
  const out = { ...opPayload };
  if (out.late_minutes !== undefined) out.late_minutes = Math.max(0, Math.round(Number(out.late_minutes) || 0));
  if (out.early_departure_minutes !== undefined) out.early_departure_minutes = Math.max(0, Math.round(Number(out.early_departure_minutes) || 0));
  if (out.overtime_minutes !== undefined) out.overtime_minutes = Math.max(0, Math.round(Number(out.overtime_minutes) || 0));
  if (out.total_hours !== undefined) {
    const hrs = Math.round((Number(out.total_hours) || 0) * 100) / 100;
    out.total_hours = Number.isFinite(hrs) ? Math.max(0, Math.min(24, hrs)) : 0;
  }
  if (out.branch_id !== undefined) out.branch_id = toPositiveIntOrNull(out.branch_id);
  if (out.employee_id !== undefined) {
    const validEmpId = toPositiveIntOrNull(out.employee_id);
    if (validEmpId !== null) out.employee_id = validEmpId;
  }
  return out;
}

// Safe SSL configuration: process.env.NODE_TLS_REJECT_UNAUTHORIZED is not disabled globally

function timeoutError(timeoutMs) {
  const err = new Error(`Sync request timed out after ${timeoutMs}ms`);
  err.name = 'TimeoutError';
  return err;
}

function fetchWithTimeout(url, options = {}, timeoutMs = config.SYNC_FETCH_TIMEOUT_MS) {
  if (!timeoutMs || timeoutMs <= 0 || typeof AbortController === 'undefined') {
    return fetch(url, options);
  }

  const controller = new AbortController();
  const originalSignal = options.signal;
  let abortListener = null;
  const timeoutId = setTimeout(() => controller.abort(timeoutError(timeoutMs)), timeoutMs);

  if (originalSignal?.aborted) {
    controller.abort(originalSignal.reason);
  } else if (originalSignal) {
    abortListener = () => controller.abort(originalSignal.reason);
    originalSignal.addEventListener('abort', abortListener, { once: true });
  }

  return fetch(url, { ...options, signal: controller.signal }).finally(() => {
    clearTimeout(timeoutId);
    if (originalSignal && abortListener) {
      originalSignal.removeEventListener('abort', abortListener);
    }
  });
}

async function getOrCreateSalesInventoryForRental(tx, rentalInventoryId, sellPrice) {
  const rentalItemRes = await tx.query(
    'SELECT name, category, size_cut, color, image_url FROM rental_inventory WHERE id = $1 AND is_deleted = FALSE',
    [rentalInventoryId]
  );
  if (!rentalItemRes.rows.length) throw new Error('Rental inventory item not found');
  const rentalItem = rentalItemRes.rows[0];

  const existingRes = await tx.query(
    `SELECT id
     FROM inventory
     WHERE name = $1
       AND category IS NOT DISTINCT FROM $2
       AND size_cut IS NOT DISTINCT FROM $3
       AND color IS NOT DISTINCT FROM $4
       AND is_deleted = FALSE
     LIMIT 1`,
    [rentalItem.name, rentalItem.category, rentalItem.size_cut, rentalItem.color]
  );
  if (existingRes.rows.length) return existingRes.rows[0].id;

  const createdRes = await tx.query(
    `INSERT INTO inventory (name, category, size_cut, color, price, cost_price, image_url, stock_level, is_deleted)
     VALUES ($1, $2, $3, $4, $5, 0, $6, 0, FALSE)
     RETURNING id`,
    [rentalItem.name, rentalItem.category, rentalItem.size_cut, rentalItem.color, sellPrice, rentalItem.image_url]
  );
  const inventoryId = createdRes.rows[0].id;
  await tx.query(
    `INSERT INTO inventory_branches (inventory_id, branch_id, stock_level)
     SELECT $1, id, 0 FROM branches
     ON CONFLICT (inventory_id, branch_id) DO NOTHING`,
    [inventoryId]
  );
  return inventoryId;
}

async function pruneSyncedQueue(customDays = null) {
  const retentionDays = customDays !== null ? customDays : config.SYNC_QUEUE_RETENTION_DAYS;
  if (retentionDays <= 0) return;
  const days = Math.max(0, Number(retentionDays) || 0);
  const isBranch = Boolean(config.IS_BRANCH_MODE || db._isBranchMode || process.env.APP_MODE === 'branch');
  if (isBranch) {
    await db.query(
      `DELETE FROM sync_queue
       WHERE status = 'synced'
         AND synced_at IS NOT NULL
         AND synced_at < datetime('now', '-' || $1 || ' days')`,
      [days]
    );
  } else {
    await db.query(
      `DELETE FROM sync_queue
       WHERE status = 'synced'
         AND synced_at IS NOT NULL
         AND synced_at < CURRENT_TIMESTAMP - ($1 * INTERVAL '1 day')`,
      [days]
    );
  }
}

function normalizeSummarySizeCut(rawSizeCut, sizesArray = null, maxLength = 100) {
  let parts = [];
  if (Array.isArray(sizesArray) && sizesArray.length > 0) {
    parts = sizesArray
      .map((s) => String(s?.size || s?.size_name || '').trim())
      .filter(Boolean);
  }
  if (parts.length === 0 && rawSizeCut) {
    parts = String(rawSizeCut)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (parts.length === 0) return null;
  const seen = new Set();
  const unique = [];
  for (const p of parts) {
    const key = p.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(p);
    }
  }
  const joined = unique.join(', ');
  if (!maxLength || joined.length <= maxLength) return joined;
  return joined.slice(0, maxLength).replace(/,\s*$/, '').trim() || joined.slice(0, maxLength);
}

async function resolveSizeId(tx, sizeName, candidateSizeId = null) {
  const clean = normalizeSummarySizeCut(sizeName, null, 100) || '';
  if (clean) {
    try {
      await tx.query('SAVEPOINT sp_resolve_size');
      const existing = await tx.query(
        'SELECT id FROM sizes WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1',
        [clean]
      );
      if (existing.rows && existing.rows.length > 0) {
        await tx.query('RELEASE SAVEPOINT sp_resolve_size');
        return existing.rows[0].id;
      }
      const inserted = await tx.query(
        'INSERT INTO sizes (name) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id',
        [clean]
      );
      if (inserted.rows && inserted.rows.length > 0) {
        await tx.query('RELEASE SAVEPOINT sp_resolve_size');
        return inserted.rows[0].id;
      }
      const refetch = await tx.query(
        'SELECT id FROM sizes WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1',
        [clean]
      );
      await tx.query('RELEASE SAVEPOINT sp_resolve_size');
      if (refetch.rows && refetch.rows.length > 0) return refetch.rows[0].id;
    } catch (err) {
      try { await tx.query('ROLLBACK TO SAVEPOINT sp_resolve_size'); } catch {}
      console.warn('[Sync] Non-critical size resolution warning:', err.message);
    }
  }
  if (candidateSizeId) {
    try {
      await tx.query('SAVEPOINT sp_resolve_size_id');
      const check = await tx.query('SELECT id FROM sizes WHERE id = $1 LIMIT 1', [candidateSizeId]);
      await tx.query('RELEASE SAVEPOINT sp_resolve_size_id');
      if (check.rows && check.rows.length > 0) return candidateSizeId;
    } catch {
      try { await tx.query('ROLLBACK TO SAVEPOINT sp_resolve_size_id'); } catch {}
    }
  }
  return null;
}

async function resolveColorId(tx, colorName, candidateColorId = null) {
  const clean = String(colorName || '').trim().slice(0, 100);
  if (clean) {
    try {
      await tx.query('SAVEPOINT sp_resolve_color');
      const existing = await tx.query(
        'SELECT id FROM colors WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1',
        [clean]
      );
      if (existing.rows && existing.rows.length > 0) {
        await tx.query('RELEASE SAVEPOINT sp_resolve_color');
        return existing.rows[0].id;
      }
      const inserted = await tx.query(
        'INSERT INTO colors (name) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id',
        [clean]
      );
      if (inserted.rows && inserted.rows.length > 0) {
        await tx.query('RELEASE SAVEPOINT sp_resolve_color');
        return inserted.rows[0].id;
      }
      const refetch = await tx.query(
        'SELECT id FROM colors WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1',
        [clean]
      );
      await tx.query('RELEASE SAVEPOINT sp_resolve_color');
      if (refetch.rows && refetch.rows.length > 0) return refetch.rows[0].id;
    } catch (err) {
      try { await tx.query('ROLLBACK TO SAVEPOINT sp_resolve_color'); } catch {}
      console.warn('[Sync] Non-critical color resolution warning:', err.message);
    }
  }
  if (candidateColorId) {
    try {
      await tx.query('SAVEPOINT sp_resolve_color_id');
      const check = await tx.query('SELECT id FROM colors WHERE id = $1 LIMIT 1', [candidateColorId]);
      await tx.query('RELEASE SAVEPOINT sp_resolve_color_id');
      if (check.rows && check.rows.length > 0) return candidateColorId;
    } catch {
      try { await tx.query('ROLLBACK TO SAVEPOINT sp_resolve_color_id'); } catch {}
    }
  }
  return null;
}

function normalizeArabicName(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .trim()
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/[يى]/g, 'ي')
    .replace(/\s+/g, ' ');
}

async function resolveInventoryIdForSync(tx, candidateId, barcode = null, name = null) {
  const id = toPositiveIntOrNull(candidateId);
  const cleanBc = barcode ? String(barcode).trim() : '';
  const cleanName = name ? String(name).trim() : '';
  if (id) {
    try {
      const byId = await tx.query('SELECT id, barcode, name FROM inventory WHERE id = $1 LIMIT 1', [id]);
      if (byId.rows.length) {
        const row = byId.rows[0];
        const rowBc = row.barcode ? String(row.barcode).trim() : '';
        if ((!cleanBc || !rowBc || rowBc === cleanBc) && (!cleanName || String(row.name || '').trim() === cleanName)) {
          return row.id;
        }
      }
    } catch {}
  }
  if (cleanBc) {
    try {
      const byBc = await tx.query('SELECT id FROM inventory WHERE barcode = $1 ORDER BY is_deleted ASC, id ASC LIMIT 1', [cleanBc]);
      if (byBc.rows.length) return byBc.rows[0].id;
    } catch {}
  }
  if (cleanName) {
    try {
      const byName = await tx.query('SELECT id FROM inventory WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) ORDER BY is_deleted ASC, id ASC LIMIT 1', [cleanName]);
      if (byName.rows.length) return byName.rows[0].id;
    } catch {}
  }
  return id;
}

async function resolveSupplierId(tx, candidateSupplierId, ref = null) {
  if (ref && (ref.name || ref.phone || ref.code)) {
    return resolveSupplierForSync(tx, candidateSupplierId, ref);
  }
  if (!candidateSupplierId) return null;
  const num = Number(candidateSupplierId);
  if (!num) return null;
  try {
    const check = await tx.query('SELECT id FROM suppliers WHERE id = $1 LIMIT 1', [num]);
    return check.rows && check.rows.length > 0 ? num : null;
  } catch {
    return null;
  }
}

async function findSupplierByIdentity(tx, ref) {
  const phone = String(ref?.phone || '').trim();
  if (phone) {
    const byPhone = await tx.query(
      'SELECT id FROM suppliers WHERE phone = $1 ORDER BY COALESCE(is_active, TRUE) DESC, id ASC LIMIT 1',
      [phone]
    );
    if (byPhone.rows.length) return byPhone.rows[0].id;
  }

  const name = String(ref?.name || '').trim();
  if (name) {
    const byName = await tx.query(
      'SELECT id FROM suppliers WHERE TRIM(name) = $1 OR LOWER(TRIM(name)) = LOWER($1) ORDER BY COALESCE(is_active, TRUE) DESC, id ASC LIMIT 1',
      [name]
    );
    if (byName.rows.length) return byName.rows[0].id;

    // Normalized Arabic name match
    const targetNorm = normalizeArabicName(name);
    const allSups = await tx.query('SELECT id, name FROM suppliers ORDER BY COALESCE(is_active, TRUE) DESC, id ASC');
    for (const s of allSups.rows) {
      if (normalizeArabicName(s.name) === targetNorm) {
        return s.id;
      }
    }
  }

  const code = String(ref?.code || '').trim();
  if (code) {
    const byCode = await tx.query('SELECT id FROM suppliers WHERE code = $1 ORDER BY id ASC LIMIT 1', [code]);
    if (byCode.rows.length) return byCode.rows[0].id;
  }
  return null;
}

// Branch-local supplier IDs are not guaranteed to match central IDs.
// Resolve by (id + matching name) -> name/code -> create from snapshot.
async function resolveSupplierForSync(tx, candidateId, ref) {
  const id = Number(candidateId) || null;
  const refName = String(ref?.name || '').trim();

  if (refName) {
    if (id) {
      const byId = await tx.query('SELECT id, name FROM suppliers WHERE id = $1', [id]);
      if (byId.rows.length && String(byId.rows[0].name || '').trim() === refName) return id;
    }
    const found = await findSupplierByIdentity(tx, ref);
    if (found) return found;
    const ins = await tx.query(
      `INSERT INTO suppliers (
        name, initials, code, phone, company_name, address, gender_category,
        payment_method, payment_terms, currency, moq, lead_time, rating, status
      ) VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, 'رجالي'), $8, $9, $10, $11, $12, $13, 'active')
       RETURNING id`,
      [
        refName,
        getInitialsFromName(refName),
        ref.code || null,
        ref.phone || null,
        ref.company_name || null,
        ref.address || null,
        ref.gender_category || null,
        ref.payment_method || 'نقدي',
        parseInt(ref.payment_terms, 10) || 0,
        ref.currency || 'ج.م',
        parseInt(ref.moq, 10) || 0,
        parseInt(ref.lead_time, 10) || 0,
        parseInt(ref.rating, 10) || 5,
      ]
    );
    return ins.rows[0].id;
  }

  if (id) {
    const byId = await tx.query('SELECT id FROM suppliers WHERE id = $1', [id]);
    if (byId.rows.length) return id;
  }

  // Safety fallback: if no supplier identity ref was provided and ID does not exist on central,
  // auto-create a placeholder supplier record so financial transactions never violate FK constraints.
  const fallbackName = `مورد فرع #${candidateId || 'مجهول'}`;
  const insFallback = await tx.query(
    `INSERT INTO suppliers (name, initials, gender_category, notes, status)
     VALUES ($1, $2, 'مشترك', 'تم إنشاؤه تلقائياً لعدم توفر بيانات المورد أثناء مزامنة المعاملة', 'active')
     RETURNING id`,
    [fallbackName, getInitialsFromName(fallbackName)]
  );
  return insFallback.rows[0].id;
}

// Safely resolve user ID against central database; if invalid or missing, returns null
// to prevent foreign key violations (expenses_created_by_fkey, etc.)
async function resolveUserId(tx, candidateUserId) {
  if (!candidateUserId) return null;
  const num = Number(candidateUserId);
  if (!Number.isInteger(num) || num <= 0) return null;
  try {
    const check = await tx.query('SELECT id FROM users WHERE id = $1 LIMIT 1', [num]);
    return check.rows.length ? check.rows[0].id : null;
  } catch {
    return null;
  }
}

// Safely resolve employee ID against central database;
// checks ID first, then optional phone/name, and auto-provisions placeholder if needed
async function resolveEmployeeForSync(tx, candidateEmployeeId, employeeRef = null) {
  const id = toPositiveIntOrNull(candidateEmployeeId);
  if (id) {
    try {
      await tx.query('SAVEPOINT sp_resolve_emp_id');
      const check = await tx.query('SELECT id FROM employees WHERE id = $1 LIMIT 1', [id]);
      await tx.query('RELEASE SAVEPOINT sp_resolve_emp_id');
      if (check.rows.length) return check.rows[0].id;
    } catch {
      try { await tx.query('ROLLBACK TO SAVEPOINT sp_resolve_emp_id'); } catch {}
    }
  }
  if (employeeRef && typeof employeeRef === 'object') {
    if (employeeRef.offline_uuid) {
      try {
        await tx.query('SAVEPOINT sp_resolve_emp_uuid');
        const byUuid = await tx.query('SELECT id FROM employees WHERE offline_uuid = $1 LIMIT 1', [String(employeeRef.offline_uuid)]);
        await tx.query('RELEASE SAVEPOINT sp_resolve_emp_uuid');
        if (byUuid.rows.length) return byUuid.rows[0].id;
      } catch {
        try { await tx.query('ROLLBACK TO SAVEPOINT sp_resolve_emp_uuid'); } catch {}
      }
    }
    if (employeeRef.phone) {
      try {
        await tx.query('SAVEPOINT sp_resolve_emp_phone');
        const byPhone = await tx.query('SELECT id FROM employees WHERE phone = $1 LIMIT 1', [String(employeeRef.phone)]);
        await tx.query('RELEASE SAVEPOINT sp_resolve_emp_phone');
        if (byPhone.rows.length) return byPhone.rows[0].id;
      } catch {
        try { await tx.query('ROLLBACK TO SAVEPOINT sp_resolve_emp_phone'); } catch {}
      }
    }
    if (employeeRef.name) {
      try {
        await tx.query('SAVEPOINT sp_resolve_emp_name');
        const byName = await tx.query('SELECT id FROM employees WHERE TRIM(name) = $1 LIMIT 1', [String(employeeRef.name).trim()]);
        await tx.query('RELEASE SAVEPOINT sp_resolve_emp_name');
        if (byName.rows.length) return byName.rows[0].id;
      } catch {
        try { await tx.query('ROLLBACK TO SAVEPOINT sp_resolve_emp_name'); } catch {}
      }
    }
  }
  if (id) {
    try {
      await tx.query('SAVEPOINT sp_resolve_emp_fallback');
      const fallbackName = employeeRef?.name || `موظف فرع #${id}`;
      const ins = await tx.query(
        `INSERT INTO employees (name, position, branch_id, basic_salary, status, join_date)
         VALUES ($1, 'موظف فرع', 1, 0, 'active', CURRENT_DATE)
         RETURNING id`,
        [fallbackName]
      );
      await tx.query('RELEASE SAVEPOINT sp_resolve_emp_fallback');
      return ins.rows[0].id;
    } catch {
      try { await tx.query('ROLLBACK TO SAVEPOINT sp_resolve_emp_fallback'); } catch {}
    }
  }
  return null;
}

async function repairAndReviveDeadLetterOperations() {
  const isBranch = Boolean(config.IS_BRANCH_MODE || db._isBranchMode || process.env.APP_MODE === 'branch');
  if (!isBranch) return;

  try {
    const { rows } = await db.query(`
      SELECT id, payload, last_error, entity_type
      FROM sync_queue
      WHERE (status IN ('failed', 'dead_letter') OR last_error IS NOT NULL)
        AND (
          entity_type IN ('product', 'inventory', 'supplier', 'supplier_transaction', 'attendance', 'employee_transaction', 'employee_payroll_adjustment', 'expense', 'worn_product', 'tailoring_order', 'stock_transfer')
          OR last_error LIKE '%inventory_size_id_fkey%'
          OR last_error LIKE '%supplier_transactions_supplier_id_fkey%'
          OR last_error LIKE '%employee_id_fkey%'
          OR last_error LIKE '%invalid input syntax%'
          OR last_error LIKE '%foreign key constraint%'
        )
    `);

    for (const op of rows) {
      let p = op.payload;
      if (typeof p === 'string') {
        try { p = JSON.parse(p); } catch { p = null; }
      }
      if (p && typeof p === 'object') {
        p = sanitizeSyncPayload(op.entity_type, p);
        if (op.entity_type === 'product' || op.entity_type === 'inventory') {
          p.size_id = null;
          p.color_id = null;
          if (p.size_cut || (Array.isArray(p.sizes) && p.sizes.length > 0)) {
            p.size_cut = normalizeSummarySizeCut(p.size_cut, p.sizes, 100);
          }
          if (typeof p.color === 'string' && p.color.length > 50) {
            p.color = p.color.trim().slice(0, 50);
          }
        }
        if (op.entity_type === 'supplier_transaction' || (op.last_error && op.last_error.includes('supplier_id_fkey'))) {
          if (!p.supplier_ref && p.supplier_id) {
            p.supplier_ref = await getSupplierSyncRef(db, p.supplier_id);
          }
        }
        if (op.entity_type === 'supplier') {
          if (p.payment_terms !== undefined) p.payment_terms = parseInt(p.payment_terms, 10) || 0;
          if (p.moq !== undefined) p.moq = parseInt(p.moq, 10) || 0;
          if (p.lead_time !== undefined) p.lead_time = parseInt(p.lead_time, 10) || 0;
          if (p.rating !== undefined) p.rating = parseInt(p.rating, 10) || 5;
        }
        if (op.entity_type === 'attendance') {
          const { normalizeDateStr, normalizeTimeString, computeWorkedHours } = require('../hr/payroll.calculator');
          p = sanitizeAttendanceSyncPayload(p);
          if (p.date !== undefined) p.date = normalizeDateStr(p.date) || p.date;
          if (p.check_in !== undefined) p.check_in = normalizeTimeString(p.check_in);
          if (p.check_out !== undefined) p.check_out = normalizeTimeString(p.check_out);
          let repairedHours = Math.round((Number(p.total_hours) || 0) * 100) / 100;
          if (p.status === 'absent' || p.status === 'leave') {
            repairedHours = 0;
          } else if (p.check_in && p.check_out) {
            repairedHours = computeWorkedHours(p.check_in, p.check_out);
          }
          p.total_hours = Number.isFinite(repairedHours) ? Math.max(0, Math.min(24, repairedHours)) : 0;
          const safeEmpId = toPositiveIntOrNull(p.employee_id);
          if (!p.employee_ref && safeEmpId) {
            try {
              const empRef = await db.query('SELECT name, phone, offline_uuid FROM employees WHERE id = $1', [safeEmpId]);
              if (empRef.rows.length) p.employee_ref = empRef.rows[0];
            } catch {}
          }
        }
        const serialized = JSON.stringify(p);
        await db.query(
          "UPDATE sync_queue SET payload = $1, status = 'pending', attempts = 0, last_error = NULL WHERE id = $2",
          [serialized, op.id]
        );
        console.log(`[Sync Repair] Repaired and revived operation #${op.id} (${op.entity_type}) for retry`);
      }
    }
  } catch (err) {
    console.warn('[Sync Repair] Failed to auto-repair sync queue operations:', err.message);
  }
}

async function applyOperation(operation) {
  const rawPayload = operation.payload;
  let payload = {};
  if (typeof rawPayload === 'string') {
    try { payload = JSON.parse(rawPayload); } catch { payload = {}; }
  } else if (rawPayload && typeof rawPayload === 'object') {
    payload = rawPayload;
  }
  payload = sanitizeSyncPayload(operation.entity_type, payload);
  const txResult = await db.transaction(async (tx) => {
    if (operation.entity_type === 'color') {
      if (payload.name) {
        const colorId = await resolveColorId(tx, payload.name, payload.id || operation.entity_id);
        return { success: true, id: colorId };
      }
      return { success: true };
    }

    if (operation.entity_type === 'size') {
      if (payload.name) {
        const sizeId = await resolveSizeId(tx, payload.name, payload.id || operation.entity_id);
        return { success: true, id: sizeId };
      }
      return { success: true };
    }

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
        [payload.name, payload.initials || getInitialsFromName(payload.name), payload.email || null, payload.phone || null, payload.national_id || null, payload.join_date || null, payload.total_spent || 0, payload.status || 'نشط', payload.branch_id || operation.branch_id || 1, payload.offline_uuid || newUuid(), payload.wallet_balance !== undefined ? Number(payload.wallet_balance) : 0]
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

    if (operation.entity_type === 'attendance') {
      const { normalizeDateStr, normalizeTimeString, computeWorkedHours } = require('../hr/payroll.calculator');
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

    if (operation.entity_type === 'worn_product') {
      if (operation.action === 'delete') {
        const lookupRes = payload.offline_uuid
          ? await tx.query('SELECT * FROM worn_products WHERE offline_uuid = $1', [payload.offline_uuid])
          : (payload.id ? await tx.query('SELECT * FROM worn_products WHERE id = $1', [payload.id]) : { rows: [] });
        if (!lookupRes.rows.length) return;
        const wpRow = lookupRes.rows[0];
        if (wpRow.deduct_stock !== false) {
          if (wpRow.product_type === 'rental' && wpRow.rental_inventory_id) {
            await tx.query(
              `INSERT INTO rental_inventory_branches (rental_inventory_id, branch_id, stock_level)
               VALUES ($1, $2, $3)
               ON CONFLICT (rental_inventory_id, branch_id) DO UPDATE SET stock_level = rental_inventory_branches.stock_level + EXCLUDED.stock_level`,
              [wpRow.rental_inventory_id, wpRow.branch_id, Number(wpRow.quantity || 0)]
            );
          } else if (wpRow.inventory_id) {
            const { adjustInventoryStock } = require('../inventory/inventory.helpers');
            let parsedVariants = null;
            if (wpRow.sizes_data) {
              try { parsedVariants = JSON.parse(wpRow.sizes_data); } catch {}
            }
            if (Array.isArray(parsedVariants) && parsedVariants.length > 0) {
              for (const v of parsedVariants) {
                const vQty = Number(v.quantity || 0);
                if (vQty <= 0) continue;
                await adjustInventoryStock(tx, {
                  inventoryId: Number(v.inventory_id || wpRow.inventory_id),
                  branchId: wpRow.branch_id,
                  quantityDelta: vQty,
                  size: v.size_name || null,
                  color: v.color_name || null,
                });
              }
            } else {
              await adjustInventoryStock(tx, {
                inventoryId: wpRow.inventory_id,
                branchId: wpRow.branch_id,
                quantityDelta: Number(wpRow.quantity || 0),
                size: wpRow.size_name || null,
                color: wpRow.color_name || null,
              });
            }
          }
        }
        await tx.query('DELETE FROM worn_products WHERE id = $1', [wpRow.id]);
        return;
      }

      if (operation.action === 'update') {
        if (!payload.offline_uuid) {
          throw new Error('Missing worn product offline_uuid');
        }
        const result = await tx.query(
          `UPDATE worn_products
           SET status = COALESCE($1, status),
               notes = COALESCE($2, notes)
           WHERE offline_uuid = $3
           RETURNING id`,
          [payload.status || null, payload.notes || null, payload.offline_uuid]
        );
        if (!result.rows.length) {
          throw new Error('Worn product not found for offline update');
        }
        return;
      }

      const exists = payload.offline_uuid
        ? await tx.query('SELECT id FROM worn_products WHERE offline_uuid = $1', [payload.offline_uuid])
        : { rows: [] };
      if (exists.rows.length) return;

      const productType = payload.product_type === 'rental' ? 'rental' : 'sales';
      const qty = parsePositiveInt(payload.quantity, 'quantity');
      const branchId = payload.branch_id || operation.branch_id || 1;
      const inventoryId = productType === 'sales' ? payload.inventory_id : null;
      const rentalInventoryId = productType === 'rental' ? payload.rental_inventory_id : null;
      if (productType === 'sales' && !inventoryId) throw new Error('Missing inventory_id');
      if (productType === 'rental' && !rentalInventoryId) throw new Error('Missing rental_inventory_id');

      let parsedSizes = null;
      if (Array.isArray(payload.sizes_data)) parsedSizes = payload.sizes_data;
      else if (typeof payload.sizes_data === 'string' && payload.sizes_data.trim()) {
        try { parsedSizes = JSON.parse(payload.sizes_data); } catch {}
      }

      if (payload.deduct_stock !== false) {
        if (productType === 'sales') {
          const { adjustInventoryStock } = require('../inventory/inventory.helpers');
          if (Array.isArray(parsedSizes) && parsedSizes.length > 0) {
            for (const v of parsedSizes) {
              const vQty = Number(v.quantity || 0);
              if (vQty <= 0) continue;
              const vInvId = Number(v.inventory_id || inventoryId);
              const branchStockRes = await tx.query(
                'SELECT stock_level FROM inventory_branches WHERE inventory_id = $1 AND branch_id = $2 FOR UPDATE',
                [vInvId, branchId]
              );
              const currentBranchStock = Number(branchStockRes.rows[0]?.stock_level || 0);
              if (currentBranchStock < vQty) {
                await logActivity(null, 'SyncService', 'تعارض مزامنة مخزون فرع', `عجز في مخزون الفرع #${branchId} للمنتج التالف #${vInvId}`, 'Sync', branchId);
              }
              await adjustInventoryStock(tx, {
                inventoryId: vInvId,
                branchId,
                quantityDelta: -vQty,
                size: v.size_name || null,
                color: v.color_name || null,
              });
            }
          } else {
            const globalStockRes = await tx.query(
              'SELECT stock_level FROM inventory WHERE id = $1 FOR UPDATE',
              [inventoryId]
            );
            const currentGlobalStock = Number(globalStockRes.rows[0]?.stock_level || 0);
            if (currentGlobalStock < qty) {
              const deficit = qty - currentGlobalStock;
              await logActivity(null, 'SyncService', 'تعارض مزامنة مخزون عام', `عجز في المخزون العام للمنتج التالف #${inventoryId} (المطلوب: ${qty}، المتاح: ${currentGlobalStock}، العجز: ${deficit})`, 'Sync', branchId);
            }
            const branchStockRes = await tx.query(
              'SELECT stock_level FROM inventory_branches WHERE inventory_id = $1 AND branch_id = $2 FOR UPDATE',
              [inventoryId, branchId]
            );
            const currentBranchStock = Number(branchStockRes.rows[0]?.stock_level || 0);
            if (currentBranchStock < qty) {
              const deficit = qty - currentBranchStock;
              await logActivity(null, 'SyncService', 'تعارض مزامنة مخزون فرع', `عجز في مخزون الفرع #${branchId} للمنتج التالف #${inventoryId} (المطلوب: ${qty}، المتاح: ${currentBranchStock}، العجز: ${deficit})`, 'Sync', branchId);
            }
            await adjustInventoryStock(tx, {
              inventoryId,
              branchId,
              quantityDelta: -qty,
              size: payload.size_name || null,
              color: payload.color_name || null,
            });
          }
        } else {
          const rentalStockRes = await tx.query(
            'SELECT stock_level FROM rental_inventory_branches WHERE rental_inventory_id = $1 AND branch_id = $2 FOR UPDATE',
            [rentalInventoryId, branchId]
          );
          const currentRentalStock = Number(rentalStockRes.rows[0]?.stock_level || 0);
          if (currentRentalStock < qty) {
            const deficit = qty - currentRentalStock;
            await logActivity(null, 'SyncService', 'تعارض مزامنة مخزون إيجار', `عجز في مخزون إيجار الفرع #${branchId} للمنتج التالف #${rentalInventoryId} (المطلوب: ${qty}، المتاح: ${currentRentalStock}، العجز: ${deficit})`, 'Sync', branchId);
          }

          await tx.query(
            'UPDATE rental_inventory_branches SET stock_level = GREATEST(stock_level - $1, 0) WHERE rental_inventory_id = $2 AND branch_id = $3',
            [qty, rentalInventoryId, branchId]
          );
        }
      }

      const sizesDataStr = Array.isArray(parsedSizes) && parsedSizes.length > 0 ? JSON.stringify(parsedSizes) : (typeof payload.sizes_data === 'string' ? payload.sizes_data : null);
      const reportedBy = await resolveUserId(tx, payload.reported_by);
      await tx.query(
        `INSERT INTO worn_products
          (product_type, inventory_id, rental_inventory_id, branch_id, quantity, condition, reason, estimated_loss, notes, status, reported_by, occurred_at, offline_uuid, color_name, size_name, sizes_data, deduct_stock)
         VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8, 0), $9, COALESCE($10, 'recorded'), $11, COALESCE($12::date, CURRENT_DATE), $13, $14, $15, $16, COALESCE($17, TRUE))
         ON CONFLICT (offline_uuid) DO NOTHING`,
        [
          productType,
          inventoryId,
          rentalInventoryId,
          branchId,
          qty,
          payload.condition || 'worn',
          payload.reason || null,
          payload.estimated_loss || 0,
          payload.notes || null,
          payload.status || 'recorded',
          reportedBy,
          payload.occurred_at || null,
          payload.offline_uuid || null,
          payload.color_name || null,
          payload.size_name || null,
          sizesDataStr,
          payload.deduct_stock !== false,
        ]
      );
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

      const branchId = payload.branch_id || operation.branch_id || 1;
      const paidAmount = Number(payload.paid_amount || 0);
      const remainingAmount = Number(payload.remaining_amount || 0);
      const normTailoringMethod = normalizePaymentMethod(payload.payment_method || 'cash');
      if (!payload.offline_uuid || !payload.invoice_number || !payload.customer_name || !payload.customer_phone
          || !payload.product_description || !payload.measurements) {
        throw new Error('Missing tailoring order data');
      }
      if (!Number.isFinite(paidAmount) || paidAmount < 0 || !Number.isFinite(remainingAmount) || remainingAmount < 0) {
        throw new Error('Invalid tailoring payment amounts');
      }
      const existing = await tx.query('SELECT id FROM tailoring_orders WHERE offline_uuid = $1', [payload.offline_uuid]);
      if (existing.rows.length) {
        if (operation.action === 'update') {
          const normMethod = normalizePaymentMethod(payload.payment_method || 'cash');
          await tx.query(
            `UPDATE tailoring_orders
             SET paid_amount = $1, remaining_amount = $2, payment_method = $3
             WHERE id = $4`,
            [Number(payload.paid_amount || 0), Number(payload.remaining_amount || 0), normMethod, existing.rows[0].id]
          );
          if (Array.isArray(payload.payment_splits) && payload.payment_splits.length > 0) {
            for (const s of payload.payment_splits) {
              const sAmt = Number(s.amount || 0);
              const sMethod = normalizePaymentMethod(s.method || s.payment_method || 'cash');
              if (sAmt > 0) {
                await tx.query(
                  `INSERT INTO tailoring_payments (tailoring_order_id, amount, branch_id, payment_date, is_remainder, payment_method)
                   VALUES ($1, $2, $3, CURRENT_TIMESTAMP, $4, $5)`,
                  [existing.rows[0].id, sAmt, branchId, Number(payload.remaining_amount || 0) === 0, sMethod]
                );
              }
            }
          } else if (payload.payment_to_apply > 0) {
            const existingPayment = await tx.query(
              'SELECT id FROM tailoring_payments WHERE tailoring_order_id = $1 AND amount = $2 AND is_remainder = $3 LIMIT 1',
              [existing.rows[0].id, payload.payment_to_apply, Number(payload.remaining_amount || 0) === 0]
            );
            if (!existingPayment.rows.length) {
              await tx.query(
                `INSERT INTO tailoring_payments (tailoring_order_id, amount, branch_id, payment_date, is_remainder, payment_method)
                 VALUES ($1, $2, $3, CURRENT_TIMESTAMP, $4, $5)`,
                [existing.rows[0].id, payload.payment_to_apply, branchId, Number(payload.remaining_amount || 0) === 0, normMethod]
              );
            }
          }
        }
        return { success: true, order_id: existing.rows[0].id, deduplicated: true };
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
             -1
           ) + 1 AS next_number
           FROM tailoring_orders
           WHERE branch_id = $1`,
          [branchId]
        );
        invoiceNumber = String(nextRes.rows[0].next_number);
      }
      const sellerId = await resolveEmployeeForSync(tx, payload.seller_id);
      const createdBy = await resolveUserId(tx, payload.created_by);
      const dueDate = payload.due_date || payload.delivery_date || null;

      const insertResult = await tx.query(
        `INSERT INTO tailoring_orders
          (invoice_number, customer_name, customer_phone, product_description, measurements, total_amount,
           paid_amount, remaining_amount, payment_method, seller_id, branch_id, created_by, offline_uuid, created_at, due_date)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, COALESCE($14::timestamp, timezone('utc', now())), $15::date)
         ON CONFLICT (offline_uuid) DO NOTHING
         RETURNING id, created_at`,
        [
          invoiceNumber,
          payload.customer_name,
          payload.customer_phone,
          payload.product_description,
          payload.measurements,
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
          for (const ni of (orderData.items || [])) {
            const iId = Number(ni.inventory_id ?? ni.id);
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
          for (const item of (orderData.items || [])) {
            await tx.query(
              `INSERT INTO order_items (order_id, inventory_id, quantity, price_at_time, discount, discount_type, size)
               VALUES ($1, $2, $3, $4, $5, $6, $7)`,
              [
                centralOrderId,
                item.inventory_id ?? item.id,
                Number(item.quantity || 1),
                Number(item.price_at_time ?? item.price ?? 0),
                Number(item.discount || 0),
                item.discount_type || 'amount',
                item.size || null,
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
          await tx.query(
            `UPDATE orders 
             SET paid_amount = $1, 
                 change_amount = $2, 
                 payment_method = $3,
                 cash_amount = $4, 
                 card_amount = $5, 
                 wallet_amount = $6, 
                 bank_transfer_amount = $7, 
                 payment_splits = $8
             WHERE id = $9`,
            [
              orderData.paid_amount || 0,
              orderData.change_amount || 0,
              normOrderMethod,
              Number(orderData.cash_amount || 0),
              Number(orderData.card_amount || 0),
              Number(orderData.wallet_amount || 0),
              Number(orderData.bank_transfer_amount || 0),
              splitsToSave,
              centralOrderId
            ]
          );
          const settledAmt = Number(orderData.settled_payment_amount || 0);
          if (settledAmt > 0) {
            const settledMethod = normalizePaymentMethod(orderData.settled_payment_method || orderData.payment_method || 'cash');
            const opUuid = orderData.operation_uuid || operation.operation_uuid;
            let alreadyRecorded = false;
            if (opUuid) {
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
                `INSERT INTO order_payments (order_id, amount, payment_method, payment_date, branch_id, seller_id, notes)
                 VALUES ($1, $2, $3, CURRENT_TIMESTAMP, $4, $5, $6)`,
                [centralOrderId, settledAmt, settledMethod, centralBranchId, pmtSellerId, pmtNotes]
              );
            }
          }
          return { success: true, order_id: centralOrderId, updated: true };
        }
        return { success: true, order_id: centralOrderId, deduplicated: true };
      }
      const branchId = orderData.branch_id || operation.branch_id || 1;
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
      const invoiceRes = await tx.query(
        "SELECT COALESCE(MAX(CAST(branch_invoice_number AS INTEGER)), 0) + 1 AS next_no FROM orders WHERE branch_id = $1 AND COALESCE(order_source, 'cashier') = 'cashier'",
        [branchId]
      );
      let nextBranchInvoiceNumber = Number(invoiceRes.rows[0].next_no) || 1;
      const providedInvoiceNo = Number(orderData.branch_invoice_number);
      if (Number.isInteger(providedInvoiceNo) && providedInvoiceNo > 0) {
        const conflictCheck = await tx.query(
          "SELECT id FROM orders WHERE branch_id = $1 AND branch_invoice_number = $2 AND COALESCE(order_source, 'cashier') = 'cashier' LIMIT 1",
          [branchId, providedInvoiceNo]
        );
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
         VALUES ($1, $2, COALESCE($12::timestamp, timezone('utc', now())), $3, $4, $5, $6, $7, $8, $9, $10, $11, $13, $14, $15, $16, $17)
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

      // Pre-sort items ascending by inventory_id to prevent deadlocks during replay
      const sortedSyncItems = [...(payload.items || [])].sort((a, b) => Number(a.inventory_id) - Number(b.inventory_id));

      for (const item of sortedSyncItems) {
        const qty = parsePositiveInt(item.quantity, 'quantity');
        await tx.query(
          'INSERT INTO order_items (order_id, inventory_id, quantity, price_at_time, discount, discount_type, size) VALUES ($1, $2, $3, $4, $5, $6, $7)',
          [orderId, item.inventory_id, qty, item.price || 0, item.discount || 0, item.discount_type || 'amount', item.size || null]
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
      const returnRes = await tx.query(
        'INSERT INTO returns (order_id, total_return_amount, branch_id, seller_id, offline_uuid, refund_method, return_date) VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamp, CURRENT_TIMESTAMP)) RETURNING id',
        [resolvedOrderId, finalReturnAmount, branchId, sellerId, payload.offline_uuid, normRefundMethod, payload.return_date || null]
      );
      const returnId = returnRes.rows[0].id;
      for (const item of payload.items || []) {
        const qty = parsePositiveInt(item.quantity, 'quantity');
        try {
          await tx.query(
            'INSERT INTO return_items (return_id, inventory_id, quantity, price_at_time, size) VALUES ($1, $2, $3, $4, $5)',
            [returnId, item.inventory_id, qty, item.price || 0, item.size || null]
          );
        } catch {
          await tx.query(
            'INSERT INTO return_items (return_id, inventory_id, quantity, price_at_time) VALUES ($1, $2, $3, $4)',
            [returnId, item.inventory_id, qty, item.price || 0]
          );
        }
        await adjustInventoryStock(tx, {
          inventoryId: item.inventory_id,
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

    if (operation.entity_type === 'rental') {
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
      const branchId = payload.rental?.branch_id || operation.branch_id || 1;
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

      await tx.query(
        `INSERT INTO rentals (customer_id, rental_inventory_id, branch_id, pickup_date, return_date, total_price, national_id, deposit, remaining, id_card_guarantee, notes, status, daily_fine, seller_id, payment_method, rental_group_uuid, offline_uuid, paid_amount, cash_amount, card_amount, wallet_amount, bank_transfer_amount, payment_splits, custom_items, booking_date)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'booked', $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, COALESCE($24::date, CURRENT_DATE))`,
        [
          customerId, payload.rental?.rental_inventory_id, branchId, payload.rental?.pickup_date, payload.rental?.return_date,
          payload.rental?.total_price || 0, payload.rental?.national_id || null, payload.rental?.deposit || 0, payload.rental?.remaining || 0,
          !!payload.rental?.id_card_guarantee, payload.rental?.notes || null, payload.rental?.daily_fine || 0, sellerId, normRentalMethod,
          payload.rental?.rental_group_uuid || payload.rental_group_uuid || null, payload.offline_uuid,
          Number(payload.rental?.paid_amount || 0),
          Number(payload.rental?.cash_amount || 0),
          Number(payload.rental?.card_amount || 0),
          Number(payload.rental?.wallet_amount || 0),
          Number(payload.rental?.bank_transfer_amount || 0),
          rentalSplits,
          rentalCustomItems,
          payload.rental?.booking_date || null,
        ]
      );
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

    if (operation.entity_type === 'product' || operation.entity_type === 'inventory') {
      if (operation.action === 'delete') {
        let prodId = payload.id || operation.entity_id;
        if (payload.barcode) {
          const byBc = await tx.query('SELECT id FROM inventory WHERE barcode = $1 LIMIT 1', [payload.barcode]);
          if (byBc.rows.length) prodId = byBc.rows[0].id;
        }
        if (prodId) {
          await tx.query('UPDATE inventory SET is_deleted = TRUE WHERE id = $1', [prodId]);
        }
        return { success: true };
      }
      const branchId = payload.branch_id || operation.branch_id || 1;
      const initialStock = Number(payload.stock_level ?? 0);

      // Safe foreign key & column-length resolution for Central PostgreSQL
      const safeSizeCut = normalizeSummarySizeCut(payload.size_cut, payload.sizes, 100);
      const safeColor = payload.color ? String(payload.color).trim().slice(0, 50) : null;
      const safeCategory = payload.category ? String(payload.category).trim().slice(0, 100) : null;
      const safeName = payload.name ? String(payload.name).trim().slice(0, 255) : null;
      const resolvedSizeId = await resolveSizeId(tx, safeSizeCut, payload.size_id);
      const resolvedColorId = await resolveColorId(tx, safeColor, payload.color_id);
      const resolvedSupplierId = await resolveSupplierId(tx, payload.preferred_supplier_id, payload.supplier_ref);

      if (operation.action === 'create') {
        let existing = null;
        if (payload.barcode) {
          const check = await tx.query('SELECT id, is_deleted FROM inventory WHERE barcode = $1 LIMIT 1', [payload.barcode]);
          if (check.rows.length) existing = check.rows[0];
        }
        if (existing && existing.is_deleted) {
          await tx.query(
            `UPDATE inventory
             SET name = COALESCE($1, name),
                 category = COALESCE($2, category),
                 size_cut = COALESCE($3, size_cut),
                 color = COALESCE($4, color),
                 stock_level = $5,
                 min_stock_level = COALESCE($6, min_stock_level),
                 preferred_supplier_id = COALESCE($7, preferred_supplier_id),
                 price = COALESCE($8, price),
                 cost_price = COALESCE($9, cost_price),
                 image_url = COALESCE($10, image_url),
                 color_id = COALESCE($11, color_id),
                 size_id = COALESCE($12, size_id),
                 wholesale_price = COALESCE($13, wholesale_price),
                 semi_wholesale_price = COALESCE($14, semi_wholesale_price),
                 gender = COALESCE($15, gender),
                 is_deleted = FALSE
             WHERE id = $16`,
            [
              safeName,
              safeCategory,
              safeSizeCut,
              safeColor,
              initialStock,
              payload.min_stock_level || 5,
              resolvedSupplierId,
              payload.price || 0,
              payload.cost_price || 0,
              payload.image_url || null,
              resolvedColorId,
              resolvedSizeId,
              payload.wholesale_price || 0,
              payload.semi_wholesale_price || 0,
              payload.gender || 'both',
              existing.id,
            ]
          );
        }
        if (!existing) {
          const insertRes = await tx.query(
            `INSERT INTO inventory (
              name, category, size_cut, color, barcode, stock_level, min_stock_level,
              preferred_supplier_id, price, cost_price, image_url, is_deleted,
              color_id, size_id, wholesale_price, semi_wholesale_price, gender
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, FALSE, $12, $13, $14, $15, $16)
            RETURNING id`,
            [
              safeName,
              safeCategory,
              safeSizeCut,
              safeColor,
              payload.barcode || null,
              initialStock,
              payload.min_stock_level || 5,
              resolvedSupplierId,
              payload.price || 0,
              payload.cost_price || 0,
              payload.image_url || null,
              resolvedColorId,
              resolvedSizeId,
              payload.wholesale_price || 0,
              payload.semi_wholesale_price || 0,
              payload.gender || 'both',
            ]
          );
          existing = insertRes.rows[0];
        }

        if (existing && branchId) {
          await tx.query(
            `INSERT INTO inventory_branches (inventory_id, branch_id, stock_level)
             VALUES ($1, $2, $3)
             ON CONFLICT (inventory_id, branch_id)
             DO UPDATE SET stock_level = EXCLUDED.stock_level`,
            [existing.id, branchId, initialStock]
          );

          if (resolvedSupplierId && initialStock > 0 && Number(payload.cost_price || 0) > 0) {
            const numCost = Number(payload.cost_price || 0);
            const total_cost = initialStock * numCost;
            const batchId = payload.purchase_batch_id || crypto.randomUUID();
            try {
              const existingSr = await tx.query(
                'SELECT id FROM supply_records WHERE supplier_id = $1 AND inventory_id = $2 AND branch_id = $3 LIMIT 1',
                [resolvedSupplierId, existing.id, branchId]
              );
              if (existingSr.rows.length === 0) {
                await tx.query(
                  'INSERT INTO supply_records (supplier_id, inventory_id, quantity, cost_price, notes, branch_id, purchase_batch_id) VALUES ($1, $2, $3, $4, $5, $6, $7)',
                  [resolvedSupplierId, existing.id, initialStock, numCost, 'مزامنة إضافة منتج جديد برصيد', branchId, batchId]
                );
                await tx.query(
                  'INSERT INTO supplier_transactions (supplier_id, transaction_type, amount, notes, purchase_batch_id, branch_id) VALUES ($1, $2, $3, $4, $5, $6)',
                  [resolvedSupplierId, 'purchase', total_cost, `فاتورة مشتريات (مزامنة منتج جديد: ${payload.name})`, batchId, branchId]
                );
                await tx.query(
                  `UPDATE suppliers SET total_purchases = COALESCE(total_purchases, 0) + $1, balance = COALESCE(balance, 0) - $1, purchase_count = COALESCE(purchase_count, 0) + 1, last_supply_date = ${CAIRO_DATE_SQL} WHERE id = $2`,
                  [total_cost, resolvedSupplierId]
                );
              }
            } catch (supSyncErr) {
              console.warn('[Sync] Non-critical warning updating supplier for new product:', supSyncErr.message);
            }
          }
        }

        if (existing && Array.isArray(payload.sizes) && payload.sizes.length > 0) {
          for (const s of payload.sizes) {
            const sName = (s.size || s.size_name || '').trim();
            if (!sName) continue;
            const sSizeId = await resolveSizeId(tx, sName, s.size_id || null);
            const sColor = (s.color || s.color_name || payload.color || '').trim();
            const sStock = Number(s.stock ?? s.stock_level ?? 0);
            const sBarcode = s.barcode || null;
            try {
              await tx.query('SAVEPOINT sp_sync_inv_size');
              await tx.query(
                `INSERT INTO inventory_sizes (inventory_id, size_id, size_name, color_name, barcode, stock_level, branch_id)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)
                 ON CONFLICT (inventory_id, LOWER(TRIM(size_name)), LOWER(TRIM(COALESCE(color_name, ''))), COALESCE(branch_id, 1))
                 DO UPDATE SET stock_level = EXCLUDED.stock_level, size_id = EXCLUDED.size_id, barcode = COALESCE(EXCLUDED.barcode, inventory_sizes.barcode)`,
                [existing.id, sSizeId, sName.slice(0, 100), sColor.slice(0, 100), sBarcode, sStock, branchId]
              );
              await tx.query('RELEASE SAVEPOINT sp_sync_inv_size');
            } catch (err) {
              try { await tx.query('ROLLBACK TO SAVEPOINT sp_sync_inv_size'); } catch {}
              console.warn('[Sync] Non-critical warning inserting inventory_sizes:', err.message);
            }
          }
          const totalSizesStock = payload.sizes.reduce((sum, s) => sum + Number(s.stock ?? s.stock_level ?? 0), 0);
          await tx.query(
            'UPDATE inventory_branches SET stock_level = $1 WHERE inventory_id = $2 AND branch_id = $3',
            [totalSizesStock, existing.id, branchId]
          );
          await tx.query(
            `UPDATE inventory
             SET stock_level = (SELECT COALESCE(SUM(stock_level), 0) FROM inventory_branches WHERE inventory_id = $1)
             WHERE id = $1`,
            [existing.id]
          );
        }
      } else if (operation.action === 'update') {
        let prodId = payload.id || operation.entity_id;
        if (payload.barcode) {
          const currentById = prodId
            ? await tx.query('SELECT id, barcode FROM inventory WHERE id = $1 LIMIT 1', [prodId])
            : { rows: [] };
          const matchesIdAndBarcode = currentById.rows.length > 0 && String(currentById.rows[0].barcode || '').trim() === String(payload.barcode).trim();
          if (!matchesIdAndBarcode) {
            const byBc = await tx.query('SELECT id FROM inventory WHERE barcode = $1 LIMIT 1', [payload.barcode]);
            if (byBc.rows.length) {
              prodId = byBc.rows[0].id;
            }
          }
        }
        if (prodId) {
          await tx.query(
            `UPDATE inventory
             SET name = COALESCE($1, name),
                 category = COALESCE($2, category),
                 size_cut = COALESCE($3, size_cut),
                 color = COALESCE($4, color),
                 barcode = COALESCE($5, barcode),
                 min_stock_level = COALESCE($6, min_stock_level),
                 preferred_supplier_id = COALESCE($7, preferred_supplier_id),
                 price = COALESCE($8, price),
                 cost_price = COALESCE($9, cost_price),
                 image_url = COALESCE($10, image_url),
                 color_id = COALESCE($11, color_id),
                 size_id = COALESCE($12, size_id),
                 wholesale_price = COALESCE($13, wholesale_price),
                 semi_wholesale_price = COALESCE($14, semi_wholesale_price),
                 gender = COALESCE($15, gender)
             WHERE id = $16`,
            [
              safeName,
              safeCategory,
              safeSizeCut,
              safeColor,
              payload.barcode || null,
              payload.min_stock_level !== undefined ? payload.min_stock_level : null,
              resolvedSupplierId,
              payload.price !== undefined ? payload.price : null,
              payload.cost_price !== undefined ? payload.cost_price : null,
              payload.image_url || null,
              resolvedColorId,
              resolvedSizeId,
              payload.wholesale_price !== undefined ? payload.wholesale_price : null,
              payload.semi_wholesale_price !== undefined ? payload.semi_wholesale_price : null,
              payload.gender || null,
              prodId,
            ]
          );

          if (Array.isArray(payload.sizes) && payload.sizes.length > 0 && branchId) {
            await tx.query('DELETE FROM inventory_sizes WHERE inventory_id = $1 AND branch_id = $2', [prodId, branchId]);
            let sumSizesStock = 0;
            for (const s of payload.sizes) {
              const sName = String(s.size || s.size_name || '').trim();
              if (!sName) continue;
              const sSizeId = await resolveSizeId(tx, sName, s.size_id || null);
              const sColor = String(s.color || s.color_name || payload.color || '').trim();
              const sStock = Math.max(0, Number(s.stock ?? s.stock_level ?? 0));
              sumSizesStock += sStock;
              const sBarcode = s.barcode || null;
              await tx.query(
                `INSERT INTO inventory_sizes (inventory_id, size_id, size_name, color_name, barcode, stock_level, branch_id)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                [prodId, sSizeId, sName, sColor, sBarcode, sStock, branchId]
              );
            }
            await tx.query(
              `INSERT INTO inventory_branches (inventory_id, branch_id, stock_level)
               VALUES ($1, $2, $3)
               ON CONFLICT (inventory_id, branch_id)
               DO UPDATE SET stock_level = EXCLUDED.stock_level`,
              [prodId, branchId, sumSizesStock]
            );
            const totalRes = await tx.query('SELECT COALESCE(SUM(stock_level), 0) AS total FROM inventory_branches WHERE inventory_id = $1', [prodId]);
            await tx.query('UPDATE inventory SET stock_level = $1 WHERE id = $2', [Number(totalRes.rows[0]?.total || 0), prodId]);
          } else if (payload.stock_level !== undefined && payload.stock_level !== null && branchId) {
            const nextStock = Math.max(0, Number(payload.stock_level) || 0);
            await tx.query(
              `INSERT INTO inventory_branches (inventory_id, branch_id, stock_level)
               VALUES ($1, $2, $3)
               ON CONFLICT (inventory_id, branch_id)
               DO UPDATE SET stock_level = EXCLUDED.stock_level`,
              [prodId, branchId, nextStock]
            );
            const totalRes = await tx.query('SELECT COALESCE(SUM(stock_level), 0) AS total FROM inventory_branches WHERE inventory_id = $1', [prodId]);
            await tx.query('UPDATE inventory SET stock_level = $1 WHERE id = $2', [Number(totalRes.rows[0]?.total || 0), prodId]);
          }
        }
      }
      return;
    }

    if (operation.entity_type === 'employee') {
      const branchId = payload.branch_id || operation.branch_id || 1;
      const empUuid = payload.offline_uuid || null;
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
                 end_date = COALESCE($14::date, end_date)
             WHERE id = $15`,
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
              existing.id,
            ]
          );
        } else {
          await tx.query(
            `INSERT INTO employees (name, position, branch_id, branch_scope, branch_ids, basic_salary, commission_rate, phone, join_date, end_date, status, shift_start, shift_end, offline_uuid)
             VALUES ($1, $2, $3, COALESCE($4, 'single'), COALESCE($5, '[]'::jsonb), $6, COALESCE($7, 0), $8, COALESCE($9::date, CURRENT_DATE), $10::date, COALESCE($11, 'active'), $12, $13, $14)`,
            [
              payload.name,
              payload.position || null,
              branchId,
              payload.branch_scope || 'single',
              empBranchIdsJson || '[]',
              payload.basic_salary || 0,
              payload.commission_rate !== undefined ? Number(payload.commission_rate || 0) : 0,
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
                 end_date = CASE WHEN $14::boolean THEN $15::date ELSE COALESCE($15::date, end_date) END
             WHERE id = $16`,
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
            const { invalidateUserCache } = require('../auth/auth.service');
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
      if (operation.action === 'delete') {
        await tx.query("UPDATE suppliers SET is_active = FALSE, status = 'inactive' WHERE id = $1", [payload.id]);
        return { success: true };
      }
      const supId = payload.id;
      let targetSupId = null;
      // Only trust the branch ID for updates when it points to the same-named supplier;
      // on create, branch-local IDs can collide with unrelated central suppliers.
      if (operation.action === 'update' && supId) {
        const byId = await tx.query('SELECT id FROM suppliers WHERE id = $1', [supId]);
        if (byId.rows.length) targetSupId = byId.rows[0].id;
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
      } else if (supId) {
        await tx.query(
          `INSERT INTO suppliers (
            id, name, initials, code, contact_person, phone, extra_phone, email,
            address, city, country, supplier_type, company_name, tax_id,
            payment_method, payment_terms, currency,
            moq, lead_time, rating, notes, status, logo_url, supply_type, gender_category,
            created_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8,
            $9, $10, $11, $12, $13, $14,
            $15, $16, $17,
            $18, $19, $20, $21, COALESCE($22, 'active'), $23, $24, $25,
            COALESCE($26::timestamptz, CURRENT_TIMESTAMP)
          )
          ON CONFLICT (id) DO UPDATE SET
            name = EXCLUDED.name,
            phone = EXCLUDED.phone,
            company_name = EXCLUDED.company_name,
            address = EXCLUDED.address,
            city = EXCLUDED.city,
            country = EXCLUDED.country,
            extra_phone = EXCLUDED.extra_phone,
            email = EXCLUDED.email,
            supplier_type = EXCLUDED.supplier_type,
            tax_id = EXCLUDED.tax_id,
            payment_method = EXCLUDED.payment_method,
            payment_terms = EXCLUDED.payment_terms,
            currency = EXCLUDED.currency,
            moq = EXCLUDED.moq,
            lead_time = EXCLUDED.lead_time,
            rating = EXCLUDED.rating,
            logo_url = EXCLUDED.logo_url,
            supply_type = EXCLUDED.supply_type,
            gender_category = EXCLUDED.gender_category,
            notes = EXCLUDED.notes,
            status = EXCLUDED.status`,
          [
            supId,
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
        try {
          await tx.query("SELECT setval('suppliers_id_seq', (SELECT GREATEST(MAX(id), 1) FROM suppliers), true)");
        } catch {}
      } else {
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

    if (operation.entity_type === 'stock_transfer') {
      const invId = payload.inventory_id
        ? await resolveInventoryIdForSync(tx, payload.inventory_id, payload.barcode || payload.inventory_barcode || null, payload.inventory_name || null)
        : null;
      const fromBranch = payload.from_branch_id;
      const toBranch = payload.to_branch_id;
      const qty = Number(payload.quantity || 0);
      const isRequest = operation.action === 'request' || payload.status === 'requested';
      const isReject = operation.action === 'reject' || payload.status === 'rejected';
      const isApprove = operation.action === 'approve';
      const isDirect = payload.is_direct === true || payload.status === 'completed';
      const isReceive = operation.action === 'receive' || payload.status === 'received';
      const transferUuid = payload.offline_uuid ? String(payload.offline_uuid) : null;
      let parsedSizes = null;
      if (typeof payload.sizes === 'string') {
        try {
          parsedSizes = JSON.parse(payload.sizes);
        } catch {
          parsedSizes = null;
        }
      } else if (Array.isArray(payload.sizes)) {
        parsedSizes = payload.sizes;
      }

      if (isReject) {
        let rejectRow = null;
        if (transferUuid) {
          const byUuid = await tx.query("SELECT id FROM stock_transfers WHERE offline_uuid = $1 AND status = 'requested' LIMIT 1", [transferUuid]);
          if (byUuid.rows.length) rejectRow = byUuid.rows[0];
        }
        const rejectId = rejectRow?.id || payload.id || operation.entity_id;
        if (rejectId) {
          await tx.query(
            "UPDATE stock_transfers SET status = 'rejected', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'requested'",
            [rejectId]
          );
        }
        return { success: true };
      }

      if (isRequest && invId && fromBranch && toBranch && qty > 0) {
        if (transferUuid) {
          const existingReq = await tx.query('SELECT id FROM stock_transfers WHERE offline_uuid = $1 LIMIT 1', [transferUuid]);
          if (existingReq.rows.length) {
            return { success: true, id: existingReq.rows[0].id, deduplicated: true };
          }
        }
        const sizesJson = parsedSizes ? JSON.stringify(parsedSizes) : null;
        const createdBy = await resolveUserId(tx, payload.created_by);
        const reqPriority = payload.priority === 'urgent' ? 'urgent' : 'normal';
        const reqNotes = payload.notes ? String(payload.notes) : null;
        const insReq = await tx.query(
          `INSERT INTO stock_transfers (inventory_id, from_branch_id, to_branch_id, quantity, status, sizes_data, created_by, created_by_name, notes, priority, offline_uuid, updated_at)
           VALUES ($1, $2, $3, $4, 'requested', $5, $6, $7, $8, $9, $10, CURRENT_TIMESTAMP)
           RETURNING id`,
          [invId, fromBranch, toBranch, qty, sizesJson, createdBy, payload.created_by_name || null, reqNotes, reqPriority, transferUuid]
        );
        return { success: true, id: insReq.rows[0]?.id };
      }

      if (isApprove) {
        const transferId = payload.id || operation.entity_id;
        let reqRow = null;
        if (transferUuid) {
          const byUuid = await tx.query("SELECT * FROM stock_transfers WHERE offline_uuid = $1 AND status = 'requested' FOR UPDATE", [transferUuid]);
          if (byUuid.rows.length) reqRow = byUuid.rows[0];
        }
        if (!reqRow && transferId) {
          const byId = await tx.query("SELECT * FROM stock_transfers WHERE id = $1 AND status = 'requested' FOR UPDATE", [transferId]);
          if (byId.rows.length) reqRow = byId.rows[0];
        }
        if (!reqRow && invId && fromBranch && toBranch) {
          const byTuple = await tx.query(
            "SELECT * FROM stock_transfers WHERE inventory_id = $1 AND from_branch_id = $2 AND to_branch_id = $3 AND status = 'requested' ORDER BY id DESC LIMIT 1 FOR UPDATE",
            [invId, fromBranch, toBranch]
          );
          if (byTuple.rows.length) reqRow = byTuple.rows[0];
        }
        if (reqRow) {
          const effInvId = invId || reqRow.inventory_id;
          const effFromBranch = fromBranch || reqRow.from_branch_id;
          const effQty = qty > 0 ? qty : Number(reqRow.quantity || 0);
          let approveSizes = parsedSizes;
          if (!approveSizes && reqRow.sizes_data) {
            try {
              approveSizes = typeof reqRow.sizes_data === 'string' ? JSON.parse(reqRow.sizes_data) : reqRow.sizes_data;
            } catch {
              approveSizes = null;
            }
          }
          if (effInvId && effFromBranch && effQty > 0) {
            await tx.query(
              `INSERT INTO inventory_branches (inventory_id, branch_id, stock_level)
               VALUES ($1, $2, 0)
               ON CONFLICT (inventory_id, branch_id)
               DO UPDATE SET stock_level = GREATEST(0, inventory_branches.stock_level - $3)`,
              [effInvId, effFromBranch, effQty]
            );
            if (Array.isArray(approveSizes) && approveSizes.length > 0) {
              for (const s of approveSizes) {
                const sqty = Number(s.quantity || s.stock || 0);
                if (sqty <= 0) continue;
                const sName = (s.size_name || s.size || '').trim();
                const sColor = (s.color_name || s.color || '').trim();
                await tx.query(
                  `UPDATE inventory_sizes
                   SET stock_level = GREATEST(0, stock_level - $1), updated_at = CURRENT_TIMESTAMP
                   WHERE inventory_id = $2 AND COALESCE(branch_id, 1) = COALESCE($3, 1)
                     AND LOWER(TRIM(size_name)) = LOWER(TRIM($4))
                     AND LOWER(TRIM(COALESCE(color_name, ''))) = LOWER(TRIM(COALESCE($5, '')))`,
                  [sqty, effInvId, effFromBranch, sName, sColor]
                );
              }
            }
            const senderId = await resolveUserId(tx, payload.sender_id);
            await tx.query(
              "UPDATE stock_transfers SET status = 'pending', sender_id = $1, sender_name = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3",
              [senderId, payload.sender_name || null, reqRow.id]
            );
            await tx.query(
              `UPDATE inventory
               SET stock_level = (SELECT COALESCE(SUM(stock_level), 0) FROM inventory_branches WHERE inventory_id = $1)
               WHERE id = $1`,
              [effInvId]
            );
          }
        }
        return { success: true };
      }

      if (invId && qty > 0) {
        if (operation.action === 'transfer' || operation.action === 'create') {
          if (transferUuid) {
            const existingTr = await tx.query('SELECT id FROM stock_transfers WHERE offline_uuid = $1 LIMIT 1', [transferUuid]);
            if (existingTr.rows.length) {
              return { success: true, id: existingTr.rows[0].id, deduplicated: true };
            }
          }
          if (fromBranch) {
            await tx.query(
              `INSERT INTO inventory_branches (inventory_id, branch_id, stock_level)
               VALUES ($1, $2, 0)
               ON CONFLICT (inventory_id, branch_id)
               DO UPDATE SET stock_level = GREATEST(0, inventory_branches.stock_level - $3)`,
              [invId, fromBranch, qty]
            );

            if (parsedSizes && parsedSizes.length > 0) {
              for (const s of parsedSizes) {
                const sqty = Number(s.quantity || s.stock || 0);
                if (sqty <= 0) continue;
                const sName = (s.size_name || s.size || '').trim();
                const sColor = (s.color_name || s.color || '').trim();
                await tx.query(
                  `UPDATE inventory_sizes
                   SET stock_level = GREATEST(0, stock_level - $1), updated_at = CURRENT_TIMESTAMP
                   WHERE inventory_id = $2 AND COALESCE(branch_id, 1) = COALESCE($3, 1)
                     AND LOWER(TRIM(size_name)) = LOWER(TRIM($4))
                     AND LOWER(TRIM(COALESCE(color_name, ''))) = LOWER(TRIM(COALESCE($5, '')))`,
                  [sqty, invId, fromBranch, sName, sColor]
                );
              }
            }
          }

          if (isDirect && toBranch) {
            await tx.query(
              `INSERT INTO inventory_branches (inventory_id, branch_id, stock_level)
               VALUES ($1, $2, $3)
               ON CONFLICT (inventory_id, branch_id)
               DO UPDATE SET stock_level = inventory_branches.stock_level + $3`,
              [invId, toBranch, qty]
            );

            if (parsedSizes && parsedSizes.length > 0) {
              for (const s of parsedSizes) {
                const sqty = Number(s.quantity || s.stock || 0);
                if (sqty <= 0) continue;
                const sName = (s.size_name || s.size || '').trim();
                const sColor = (s.color_name || s.color || '').trim();
                const sSizeId = await resolveSizeId(tx, sName, s.size_id || null);
                await tx.query(
                  `INSERT INTO inventory_sizes (inventory_id, size_id, size_name, color_name, barcode, stock_level, branch_id)
                   VALUES ($1, $2, $3, $4, $5, $6, $7)
                   ON CONFLICT (inventory_id, LOWER(TRIM(size_name)), LOWER(TRIM(COALESCE(color_name, ''))), COALESCE(branch_id, 1))
                   DO UPDATE SET stock_level = inventory_sizes.stock_level + EXCLUDED.stock_level`,
                  [invId, sSizeId, sName, sColor, s.barcode || null, sqty, toBranch]
                );
              }
            }
          }

          try {
            const sizesJson = parsedSizes ? JSON.stringify(parsedSizes) : null;
            const createdBy = await resolveUserId(tx, payload.created_by || payload.sender_id);
            const senderId = await resolveUserId(tx, payload.sender_id);
            const receivedBy = isDirect ? await resolveUserId(tx, payload.received_by || payload.sender_id) : null;
            const receivedByName = isDirect ? (payload.received_by_name || payload.sender_name || null) : null;
            await tx.query(
              `INSERT INTO stock_transfers (inventory_id, from_branch_id, to_branch_id, quantity, status, sizes_data, created_by, created_by_name, sender_id, sender_name, received_by, received_by_name, offline_uuid, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, CURRENT_TIMESTAMP)`,
              [invId, fromBranch, toBranch, qty, isDirect ? 'completed' : 'pending', sizesJson, createdBy, payload.created_by_name || payload.sender_name || null, senderId, payload.sender_name || null, receivedBy, receivedByName, transferUuid]
            );
          } catch (err) {
            console.warn('[Sync] Non-critical warning inserting stock_transfers:', err.message);
          }
        } else if (isReceive && toBranch) {
          let pendingTargetId = null;
          if (transferUuid) {
            const byUuid = await tx.query("SELECT id, status FROM stock_transfers WHERE offline_uuid = $1 LIMIT 1 FOR UPDATE", [transferUuid]);
            if (byUuid.rows.length) {
              if (byUuid.rows[0].status === 'received') {
                return { success: true, id: byUuid.rows[0].id, deduplicated: true };
              }
              if (byUuid.rows[0].status === 'pending') {
                pendingTargetId = byUuid.rows[0].id;
              }
            }
          }
          await tx.query(
            `INSERT INTO inventory_branches (inventory_id, branch_id, stock_level)
             VALUES ($1, $2, $3)
             ON CONFLICT (inventory_id, branch_id)
             DO UPDATE SET stock_level = inventory_branches.stock_level + $3`,
            [invId, toBranch, qty]
          );

          if (parsedSizes && parsedSizes.length > 0) {
            for (const s of parsedSizes) {
              const sqty = Number(s.quantity || s.stock || 0);
              if (sqty <= 0) continue;
              const sName = (s.size_name || s.size || '').trim();
              const sColor = (s.color_name || s.color || '').trim();
              const sSizeId = await resolveSizeId(tx, sName, s.size_id || null);
              await tx.query(
                `INSERT INTO inventory_sizes (inventory_id, size_id, size_name, color_name, barcode, stock_level, branch_id)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)
                 ON CONFLICT (inventory_id, LOWER(TRIM(size_name)), LOWER(TRIM(COALESCE(color_name, ''))), COALESCE(branch_id, 1))
                 DO UPDATE SET stock_level = inventory_sizes.stock_level + EXCLUDED.stock_level`,
                [invId, sSizeId, sName, sColor, s.barcode || null, sqty, toBranch]
              );
            }
          }

          try {
            const receivedBy = await resolveUserId(tx, payload.received_by);
            const transferId = pendingTargetId || payload.id || operation.entity_id;
            let updatedTransfer = { rowCount: 0 };
            if (transferId) {
              updatedTransfer = await tx.query(
                `UPDATE stock_transfers
                 SET status = 'received', received_by = $1, received_by_name = $2, updated_at = CURRENT_TIMESTAMP
                 WHERE id = $3 AND status = 'pending'`,
                [receivedBy, payload.received_by_name || null, transferId]
              );
            }
            if (!updatedTransfer.rowCount) {
              await tx.query(
                `UPDATE stock_transfers
                 SET status = 'received', received_by = $1, received_by_name = $2, updated_at = CURRENT_TIMESTAMP
                 WHERE id = (
                   SELECT id FROM stock_transfers
                   WHERE inventory_id = $3 AND from_branch_id = $4 AND to_branch_id = $5 AND status = 'pending'
                   ORDER BY id ASC LIMIT 1
                 )`,
                [receivedBy, payload.received_by_name || null, invId, fromBranch, toBranch]
              );
            }
          } catch (err) {
            console.warn('[Sync] Non-critical warning updating stock_transfers:', err.message);
          }
        }

        await tx.query(
          `UPDATE inventory
           SET stock_level = (SELECT COALESCE(SUM(stock_level), 0) FROM inventory_branches WHERE inventory_id = $1)
           WHERE id = $1`,
          [invId]
        );
      }
      return { success: true };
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
    return { success: true };
  });
  lastServerMutationAt = new Date().toISOString();
  return txResult;
}

let cachedCentralConnectivity = {
  checked_at: 0,
  online: false,
  reason: null,
  message: '',
};

async function getCachedOrFreshConnectivity(maxAgeMs = 15000) {
  const now = Date.now();
  if (now - cachedCentralConnectivity.checked_at < maxAgeMs && cachedCentralConnectivity.checked_at > 0) {
    return cachedCentralConnectivity;
  }
  const check = await checkCentralConnectivity(3000);
  cachedCentralConnectivity = {
    checked_at: now,
    online: Boolean(check.ok),
    reason: check.reason || (check.ok ? 'connected' : 'unreachable'),
    message: check.message || '',
  };
  return cachedCentralConnectivity;
}

async function getSyncStatus({ cachedOnly = false } = {}) {
  const local = (config.IS_BRANCH_MODE && !config.IS_SYNC_TARGET) ? offlineStore.status() : { pending: 0, failed: 0, last_synced_at: null };

  let counts = {};
  let lastSyncedAt = null;
  let dbAvailable = true;
  let dbConnectivityOverride = null;

  try {
    const [countsRes, lastSyncedRes] = await Promise.all([
      db.query(`
        SELECT status, COUNT(*) AS count
        FROM sync_queue
        WHERE status IN ('pending', 'failed')
        GROUP BY status
      `),
      db.query(`
        SELECT synced_at AS last_synced_at
        FROM sync_queue
        WHERE synced_at IS NOT NULL
        ORDER BY synced_at DESC
        LIMIT 1
      `),
    ]);
    counts = Object.fromEntries(countsRes.rows.map(row => [row.status, Number(row.count || 0)]));
    lastSyncedAt = lastSyncedRes.rows[0]?.last_synced_at || null;
  } catch (dbErr) {
    dbAvailable = false;
    const isAuthErr = dbErr?.code === '28P01' || dbErr?.code === '28000' || /password authentication failed/i.test(String(dbErr?.message || ''));
    dbConnectivityOverride = {
      online: false,
      reason: isAuthErr ? 'db_auth_failed' : 'db_unavailable',
      message: 'قاعدة البيانات غير متاحة مؤقتاً',
    };
  }

  let connectivity = { online: true, reason: 'master', message: '' };
  if (config.IS_BRANCH_MODE) {
    connectivity = cachedOnly && cachedCentralConnectivity.checked_at > 0
      ? cachedCentralConnectivity
      : await getCachedOrFreshConnectivity(15000);
  } else if (dbConnectivityOverride) {
    connectivity = dbConnectivityOverride;
  }

  return {
    is_branch_mode: Boolean(config.IS_BRANCH_MODE),
    configured: Boolean(config.SYNC_SERVER_URL),
    target: config.IS_BRANCH_MODE ? false : config.IS_SYNC_TARGET,
    server_url: config.SYNC_SERVER_URL || null,
    db_available: dbAvailable,
    online: Boolean(connectivity.online),
    connectivity_reason: connectivity.reason,
    connectivity_message: connectivity.message,
    pending: Number(counts.pending || 0) + Number(local.pending || 0),
    failed: Number(counts.failed || 0) + Number(local.failed || 0),
    last_synced_at: lastSyncedAt || local.last_synced_at || lastServerMutationAt,
    last_catalog_imported_at: lastCatalogImportedAt,
    last_server_activity_at: lastServerMutationAt,
    local_store_path: local.path,
  };
}

async function runSync(requestedLimit = 50) {
  if (!config.SYNC_SERVER_URL) {
    const err = new Error('SYNC_SERVER_URL is not configured');
    err.statusCode = 400;
    throw err;
  }

  const isStandaloneRun = !isSyncCycleActive;
  if (isStandaloneRun) {
    isSyncCycleActive = true;
  }

  try {
    const limit = Math.min(Math.max(Number(requestedLimit) || 50, 1), 200);
    const result = { synced: 0, failed: 0 };

    const { rows } = await db.query(
      `SELECT * FROM sync_queue
       WHERE status = 'pending' OR (status = 'failed' AND attempts < 5)
       ORDER BY created_at ASC
       LIMIT $1`,
      [limit]
    );

  const localRows = (config.IS_BRANCH_MODE && !config.IS_SYNC_TARGET)
    ? offlineStore.pending(Math.max(0, limit - rows.length))
    : [];

  for (const op of rows) {
    if (inFlightSyncOpIds.has(op.id)) continue;
    inFlightSyncOpIds.add(op.id);
    try {
      let opPayload = op.payload;
      if (typeof opPayload === 'string') {
        try { opPayload = JSON.parse(opPayload); } catch {}
      }

      if (op.entity_type === 'attendance' && opPayload && typeof opPayload === 'object') {
        opPayload = sanitizeAttendanceSyncPayload(opPayload);
      }

      const response = await fetchWithTimeout(`${config.SYNC_SERVER_URL}/api/sync/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(config.SYNC_API_KEY ? { 'x-sync-key': config.SYNC_API_KEY } : {}),
        },
        body: JSON.stringify({
          operation_uuid: op.operation_uuid,
          entity_type: op.entity_type,
          action: op.action,
          entity_id: op.entity_id,
          branch_id: toPositiveIntOrNull(op.branch_id),
          payload: opPayload,
        }),
      });

      if (response.status === 401 || response.status === 403) {
        const authErr = new Error('SYNC_AUTH_FAILED: مفتاح المزامنة غير صالح أو مرفوض من السيرفر');
        authErr.statusCode = response.status;
        authErr.isAuthError = true;
        throw authErr;
      }

      const text = await response.text();
      if (!response.ok) {
        const httpErr = new Error(text.slice(0, 500) || `HTTP ${response.status}`);
        httpErr.statusCode = response.status;
        if ([408, 429, 502, 503, 504].includes(response.status)) {
          httpErr.isTransient = true;
        }
        throw httpErr;
      }
      await db.query("UPDATE sync_queue SET status = 'synced', synced_at = CURRENT_TIMESTAMP, last_error = NULL WHERE id = $1", [op.id]);
      if (op.entity_id) {
        const pendingTableMap = {
          customer: 'customers',
          expense: 'expenses',
          employee_transaction: 'employee_transactions',
          employee_payroll_adjustment: 'employee_payroll_adjustments',
          tailoring_order: 'tailoring_orders',
          order: 'orders',
          sale: 'orders',
          return: 'returns',
          rental: 'rentals',
          worn_product: 'worn_products',
        };
        const targetTbl = pendingTableMap[op.entity_type];
        if (targetTbl) {
          try {
            await db.query(`UPDATE ${targetTbl} SET pending_sync = 0 WHERE id = $1`, [op.entity_id]);
          } catch {}
        }
      }
      result.synced += 1;
    } catch (err) {
      if (err.isAuthError) throw err;
      const errCode = err.code || err.cause?.code || '';
      const isNetworkErr = Boolean(err.isTransient)
        || err.name === 'AbortError' || err.name === 'TimeoutError'
        || ['ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(errCode)
        || err.message?.includes('fetch failed');
      if (isNetworkErr) {
        await db.query("UPDATE sync_queue SET last_error = $2 WHERE id = $1", [op.id, err.message]);
        result.failed += 1;
        break; // stop on network drop to preserve remaining operations
      }
      const nextAttempts = (op.attempts || 0) + 1;
      if (nextAttempts >= MAX_SYNC_ATTEMPTS) {
        await db.query(
          "UPDATE sync_queue SET status = 'dead_letter', attempts = $2, last_error = $3 WHERE id = $1",
          [op.id, nextAttempts, err.message]
        );
        console.warn(`[Sync Dead-Letter] Operation ${op.id} (${op.entity_type} ${op.action}) reached max attempts (${nextAttempts}). Marked as dead_letter to prevent head-of-line blocking. Error: ${err.message}`);
        errorLogger.logError({
          source: 'sync',
          level: 'error',
          code: 'SYNC_DEAD_LETTER',
          message: `فشلت مزامنة (${op.entity_type} / ${op.action}) بعد ${nextAttempts} محاولات`,
          rawMessage: err.message,
          branchId: op.branch_id || null,
          details: { queueId: op.id, entityType: op.entity_type, action: op.action, entityId: op.entity_id, attempts: nextAttempts },
        });
      } else {
        await db.query(
          "UPDATE sync_queue SET status = 'failed', attempts = $2, last_error = $3 WHERE id = $1",
          [op.id, nextAttempts, err.message]
        );
        errorLogger.logError({
          source: 'sync',
          level: 'warn',
          code: 'SYNC_PUSH_FAILED',
          message: `فشل مؤقت في مزامنة (${op.entity_type} / ${op.action}) — محاولة ${nextAttempts}`,
          rawMessage: err.message,
          branchId: op.branch_id || null,
          details: { queueId: op.id, entityType: op.entity_type, action: op.action, entityId: op.entity_id, attempts: nextAttempts },
        });
      }
      result.failed += 1;
    } finally {
      inFlightSyncOpIds.delete(op.id);
    }
  }

  for (const op of localRows) {
    try {
      let opPayload = op.payload;
      if (typeof opPayload === 'string') {
        try { opPayload = JSON.parse(opPayload); } catch {}
      }

      if (op.entity_type === 'attendance' && opPayload && typeof opPayload === 'object') {
        opPayload = sanitizeAttendanceSyncPayload(opPayload);
      }

      const response = await fetchWithTimeout(`${config.SYNC_SERVER_URL}/api/sync/apply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(config.SYNC_API_KEY ? { 'x-sync-key': config.SYNC_API_KEY } : {}),
        },
        body: JSON.stringify({
          operation_uuid: op.operation_uuid,
          entity_type: op.entity_type,
          action: op.action,
          entity_id: null,
          branch_id: toPositiveIntOrNull(op.branch_id),
          payload: opPayload,
        }),
      });

      if (response.status === 401 || response.status === 403) {
        const authErr = new Error('SYNC_AUTH_FAILED: مفتاح المزامنة غير صالح أو مرفوض من السيرفر');
        authErr.statusCode = response.status;
        authErr.isAuthError = true;
        throw authErr;
      }

      const text = await response.text();
      if (!response.ok) throw new Error(text.slice(0, 500));
      offlineStore.markSynced(op.id);
      result.synced += 1;
    } catch (err) {
      if (err.isAuthError) throw err;
      const isNetworkErr = err.name === 'AbortError' || err.name === 'TimeoutError'
        || err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.message?.includes('fetch failed');
      offlineStore.markFailed(op.id, err.message);
      result.failed += 1;
      if (isNetworkErr) break;
    }
  }

    await pruneSyncedQueue();
    if (config.IS_BRANCH_MODE && !config.IS_SYNC_TARGET && offlineStore?.pruneSynced) {
      offlineStore.pruneSynced(config.SYNC_QUEUE_RETENTION_DAYS);
    }

    return result;
  } finally {
    if (isStandaloneRun) {
      isSyncCycleActive = false;
    }
  }
}

async function exportCatalogForBranch(branchId = null) {
  if (!hasRepairedLegacyImages) {
    try {
      await uploadSyncHelpers.repairLegacyImagePaths(db);
    } catch {}
    hasRepairedLegacyImages = true;
  }

  const usersPromise = db.query(
    'SELECT id, username, password_hash, role, branch_id, permissions, employee_id, full_name, branch_scope, branch_ids, token_version FROM users'
  );

  const employeesPromise = db.query(
    `SELECT id, name, position, branch_id, branch_scope, branch_ids, basic_salary, COALESCE(commission_rate, 0) AS commission_rate, phone,
            TO_CHAR(join_date, 'YYYY-MM-DD') AS join_date,
            TO_CHAR(end_date, 'YYYY-MM-DD') AS end_date,
            status, shift_start, shift_end, offline_uuid
     FROM employees`
  );

  const customersPromise = db.query(
    'SELECT id, name, initials, email, phone, national_id, join_date, total_spent, COALESCE(wallet_balance, 0) AS wallet_balance, status, branch_id, offline_uuid FROM customers'
  );

  const suppliersPromise = db.query(`
    SELECT id, name, initials, category, contact_person, phone, supply_type, balance, status, created_at, code,
           COALESCE(total_purchases, 0) as total_purchases,
           COALESCE(total_paid, 0) as total_paid,
           COALESCE(gender_category, 'كلاهما') as gender_category,
           company_name, address
    FROM suppliers
    WHERE COALESCE(is_active, TRUE) = TRUE
  `);
  const deletedSuppliersPromise = db.query('SELECT id FROM suppliers WHERE is_active = FALSE');

  const [
    usersRes,
    branchesRes,
    inventoryRes,
    invBranchesRes,
    rentalInvRes,
    rentalBranchesRes,
    colorsRes,
    sizesRes,
    invSizesRes,
    settingsRes,
    customersRes,
    employeesRes,
    suppliersRes,
    deletedInvRes,
    deletedRentalRes,
    deletedSuppliersRes,
    expensesRes,
    attendanceRes,
    empTransRes,
    empPayrollAdjRes,
    tailoringOrdersRes,
    tailoringPaymentsRes,
    alterationsRes,
    ordersRes,
    orderItemsRes,
    orderPaymentsRes,
    returnsRes,
    returnItemsRes,
    rentalsRes,
    rentalPaymentsRes,
    supplierTxRes,
    supplyRecordsRes,
    wornProductsRes,
    stockTransfersRes,
    customerWalletTxRes,
  ] = await Promise.all([
    usersPromise,
    db.query('SELECT id, name, location, type, is_main_warehouse, phone, logo_url, invoice_logo_height, invoice_logo_spacing, invoice_logo_filter, invoice_logo_bg_enabled, invoice_logo_bg_start, invoice_logo_bg_end, allowed_gender, rentals_enabled, cashier_footer, rental_footer FROM branches'),
    db.query('SELECT id, name, category, size_cut, color, barcode, stock_level, min_stock_level, preferred_supplier_id, price, cost_price, image_url, is_deleted, color_id, size_id, wholesale_price, semi_wholesale_price, gender FROM inventory WHERE is_deleted = FALSE'),
    db.query('SELECT inventory_id, branch_id, stock_level FROM inventory_branches'),
    db.query('SELECT id, name, category, size_cut, color, barcode, price, image_url, is_deleted, color_id, size_id, gender FROM rental_inventory WHERE is_deleted = FALSE'),
    db.query('SELECT rental_inventory_id, branch_id, stock_level FROM rental_inventory_branches'),
    db.query('SELECT id, name FROM colors'),
    db.query('SELECT id, name FROM sizes'),
    db.query('SELECT inventory_id, size_id, size_name, color_name, barcode, stock_level, branch_id FROM inventory_sizes'),
    db.query('SELECT key, value FROM settings'),
    customersPromise,
    employeesPromise,
    suppliersPromise,
    db.query('SELECT id FROM inventory WHERE is_deleted = TRUE'),
    db.query('SELECT id FROM rental_inventory WHERE is_deleted = TRUE'),
    deletedSuppliersPromise,
    db.query(`
      SELECT id, branch_id, category, amount, TO_CHAR(expense_date, 'YYYY-MM-DD') AS expense_date, notes, offline_uuid,
             COALESCE(payment_method, 'cash') AS payment_method, created_by, updated_by, created_at, updated_at,
             COALESCE(is_deleted, FALSE) AS is_deleted, deleted_by, deleted_at
      FROM expenses
    `),
    db.query(`
      SELECT id, employee_id, TO_CHAR(date, 'YYYY-MM-DD') AS date, check_in::text AS check_in, check_out::text AS check_out,
             status, notes, COALESCE(total_hours, 0) AS total_hours, COALESCE(late_minutes, 0) AS late_minutes,
             COALESCE(early_departure_minutes, 0) AS early_departure_minutes, COALESCE(overtime_minutes, 0) AS overtime_minutes,
             branch_id
      FROM attendance
    `),
    db.query(`
      SELECT id, employee_id, type, amount, TO_CHAR(transaction_date, 'YYYY-MM-DD') AS transaction_date, notes,
             COALESCE(payment_method, 'cash') AS payment_method,
             COALESCE(paid_from_drawer, FALSE) AS paid_from_drawer,
             branch_id,
             offline_uuid
      FROM employee_transactions
    `),
    db.query(`
      SELECT id, employee_id, month, basic_salary_override, work_days, allowed_leave_days, include_unused_leave_payout,
             unused_leave_amount_override, required_hours, overtime_amount_override, delay_deduction_override,
             absent_days_override, leave_days_override, half_days_override, COALESCE(penalty_days, 0) AS penalty_days,
             manual_deductions_override, manual_bonuses_override, COALESCE(commissions, 0) AS commissions,
             COALESCE(transportation_allowance, 0) AS transportation_allowance,
             COALESCE(old_advances, 0) AS old_advances, COALESCE(previous_dues, 0) AS previous_dues,
             COALESCE(external_debts, 0) AS external_debts, notes, updated_by, updated_at, offline_uuid
      FROM employee_payroll_adjustments
    `),
    db.query(`
      SELECT id, invoice_number, customer_name, customer_phone, product_description, measurements,
             total_amount, paid_amount, remaining_amount, COALESCE(payment_method, 'cash') AS payment_method,
             COALESCE(status, 'pending') AS status, TO_CHAR(created_at, 'YYYY-MM-DD') AS order_date,
             TO_CHAR(due_date, 'YYYY-MM-DD') AS due_date, seller_id, branch_id, created_by, offline_uuid, created_at
      FROM tailoring_orders
    `),
    db.query(`
      SELECT id, tailoring_order_id, amount, branch_id, payment_date,
             COALESCE(is_remainder, FALSE) AS is_remainder, COALESCE(payment_method, 'cash') AS payment_method, offline_uuid
      FROM tailoring_payments
    `),
    db.query(`
      SELECT id, order_id, customer_id, branch_id, description, COALESCE(status, 'pending') AS status,
             TO_CHAR(due_date, 'YYYY-MM-DD') AS due_date, created_at, inventory_id,
             offline_uuid, order_item_id, product_size
      FROM alterations
    `),
    db.query(`
      SELECT id, customer_id, seller_id, order_date, total_amount, COALESCE(paid_amount, 0) AS paid_amount,
             COALESCE(change_amount, 0) AS change_amount, COALESCE(status, 'completed') AS status, branch_id,
             COALESCE(payment_method, 'cash') AS payment_method, COALESCE(total_cost_price, 0) AS total_cost_price,
             COALESCE(profit, 0) AS profit, COALESCE(invoice_discount, 0) AS invoice_discount,
             COALESCE(invoice_discount_type, 'amount') AS invoice_discount_type, branch_invoice_number,
             COALESCE(cash_amount, 0) AS cash_amount, COALESCE(card_amount, 0) AS card_amount,
             COALESCE(wallet_amount, 0) AS wallet_amount, COALESCE(bank_transfer_amount, 0) AS bank_transfer_amount,
             COALESCE(customer_credit_amount, 0) AS customer_credit_amount,
             COALESCE(wallet_overpayment_amount, 0) AS wallet_overpayment_amount,
             payment_splits, offline_uuid, COALESCE(order_source, 'pos') AS order_source
      FROM orders
    `),
    db.query(`
      SELECT id, order_id, inventory_id, quantity, price_at_time,
             COALESCE(discount, 0) AS discount, COALESCE(discount_type, 'amount') AS discount_type, size
      FROM order_items
    `),
    db.query(`
      SELECT id, order_id, amount, COALESCE(payment_method, 'cash') AS payment_method, payment_date, branch_id, seller_id, notes, offline_uuid
      FROM order_payments
    `),
    db.query(`
      SELECT id, order_id, return_date, total_return_amount, reason, seller_id, branch_id,
             COALESCE(refund_method, 'cash') AS refund_method, offline_uuid
      FROM returns
    `),
    db.query(`
      SELECT id, return_id, inventory_id, quantity, price_at_time, size,
             COALESCE(discount, 0) AS discount, COALESCE(discount_type, 'amount') AS discount_type
      FROM return_items
    `),
    db.query(`
      SELECT id, customer_id, inventory_id, rental_inventory_id, seller_id, branch_id,
             TO_CHAR(booking_date, 'YYYY-MM-DD') AS booking_date,
             TO_CHAR(pickup_date, 'YYYY-MM-DD') AS pickup_date,
             TO_CHAR(return_date, 'YYYY-MM-DD') AS return_date,
             TO_CHAR(actual_return_date, 'YYYY-MM-DD') AS actual_return_date,
             actual_pickup_date,
             total_price,
             COALESCE(deposit, 0) AS deposit,
             COALESCE(paid_amount, 0) AS paid_amount,
             COALESCE(remaining, 0) AS remaining,
             COALESCE(status, 'booked') AS status, notes,
             COALESCE(daily_fine, 50) AS daily_fine, COALESCE(fine_amount, 0) AS fine_amount,
             COALESCE(payment_method, 'cash') AS payment_method, national_id,
             COALESCE(id_card_guarantee, FALSE) AS id_card_guarantee, sale_order_id, offline_uuid, rental_group_uuid,
             COALESCE(is_prepared, FALSE) AS is_prepared, prepared_at, prepared_by, prep_notes,
             COALESCE(cash_amount, 0) AS cash_amount, COALESCE(card_amount, 0) AS card_amount,
             COALESCE(wallet_amount, 0) AS wallet_amount, COALESCE(bank_transfer_amount, 0) AS bank_transfer_amount,
             COALESCE(customer_credit_amount, 0) AS customer_credit_amount,
             COALESCE(wallet_overpayment_amount, 0) AS wallet_overpayment_amount,
             payment_splits, custom_items
      FROM rentals
    `),
    db.query(`
      SELECT id, rental_id, amount, COALESCE(payment_method, 'cash') AS payment_method, payment_date, branch_id, seller_id, notes, offline_uuid
      FROM rental_payments
    `),
    db.query(`
      SELECT id, supplier_id, branch_id, transaction_type, amount, COALESCE(payment_method, 'cash') AS payment_method,
             COALESCE(paid_from_drawer, TRUE) AS paid_from_drawer, transaction_date, notes, purchase_batch_id
      FROM supplier_transactions
    `),
    db.query(`
      SELECT id, supplier_id, inventory_id, branch_id, quantity, TO_CHAR(supply_date, 'YYYY-MM-DD') AS supply_date,
             cost_price, notes, purchase_batch_id, supplier_transaction_id
      FROM supply_records
    `),
    db.query(`
      SELECT id, product_type, inventory_id, rental_inventory_id, branch_id, quantity, condition, reason,
             COALESCE(estimated_loss, 0) AS estimated_loss, notes, reported_by,
             TO_CHAR(occurred_at, 'YYYY-MM-DD') AS occurred_at, COALESCE(status, 'recorded') AS status,
             created_at, offline_uuid, color_name, size_name, sizes_data,
             COALESCE(deduct_stock, TRUE) AS deduct_stock
      FROM worn_products
    `),
    db.query(`
      SELECT id, inventory_id, from_branch_id, to_branch_id, quantity, transfer_date, status, updated_at,
             sizes_data, created_by, sender_id, received_by, sender_name, received_by_name, created_by_name,
             notes, COALESCE(priority, 'normal') AS priority, offline_uuid
      FROM stock_transfers
    `),
    db.query(`
      SELECT id, customer_id, type, direction, amount, COALESCE(balance_before, 0) AS balance_before,
             COALESCE(balance_after, 0) AS balance_after, COALESCE(payment_method, 'cash') AS payment_method,
             reference_type, reference_id, reference_uuid, branch_id, created_by, notes, offline_uuid, created_at
      FROM customer_wallet_transactions
    `),
  ]);

  const resetTokenRow = (settingsRes?.rows || []).find((s) => s.key === 'system_reset_token');
  const systemResetToken = resetTokenRow?.value || null;

  return {
    timestamp: new Date().toISOString(),
    system_reset_token: systemResetToken,
    users: usersRes.rows,
    branches: branchesRes.rows,
    inventory: inventoryRes.rows,
    deleted_inventory_ids: (deletedInvRes?.rows || []).map((r) => r.id),
    inventory_branches: invBranchesRes.rows,
    rental_inventory: rentalInvRes.rows,
    deleted_rental_ids: (deletedRentalRes?.rows || []).map((r) => r.id),
    rental_inventory_branches: rentalBranchesRes.rows,
    deleted_supplier_ids: (deletedSuppliersRes?.rows || []).map((r) => r.id),
    colors: colorsRes.rows,
    sizes: sizesRes.rows,
    inventory_sizes: invSizesRes.rows,
    settings: settingsRes.rows,
    customers: customersRes.rows,
    employees: employeesRes.rows,
    suppliers: suppliersRes.rows,
    expenses: expensesRes.rows,
    attendance: attendanceRes.rows,
    employee_transactions: empTransRes.rows,
    employee_payroll_adjustments: empPayrollAdjRes.rows,
    tailoring_orders: tailoringOrdersRes.rows,
    tailoring_payments: tailoringPaymentsRes.rows,
    alterations: alterationsRes.rows,
    orders: ordersRes.rows,
    order_items: orderItemsRes.rows,
    order_payments: orderPaymentsRes.rows,
    returns: returnsRes.rows,
    return_items: returnItemsRes.rows,
    rentals: rentalsRes.rows,
    rental_payments: rentalPaymentsRes.rows,
    supplier_transactions: supplierTxRes.rows,
    supply_records: supplyRecordsRes.rows,
    worn_products: wornProductsRes.rows,
    stock_transfers: stockTransfersRes.rows,
    customer_wallet_transactions: customerWalletTxRes.rows,
  };
}

async function importCatalogIntoBranch(catalog, targetSqlite = null) {
  const baseSqlite = targetSqlite || db.sqlite;
  if (!baseSqlite) {
    return { ok: false, message: 'SQLite database instance not available' };
  }

  const executeImport = (activeSqlite) => {
    const sqlite = activeSqlite;

    // Check for Central Server Reset token during catalog import
    const serverResetToken = catalog.system_reset_token || (Array.isArray(catalog.settings) ? catalog.settings.find((s) => s.key === 'system_reset_token')?.value : null);
    if (serverResetToken && serverResetToken !== 'initial') {
      let localResetToken = null;
      try {
        const tokenRow = sqlite.prepare("SELECT value FROM settings WHERE key = 'system_reset_token'").get();
        localResetToken = tokenRow?.value || null;
      } catch {}

      if (localResetToken !== serverResetToken) {
        console.warn(`[Sync] Server Reset token mismatch during catalog import (local: ${localResetToken}, server: ${serverResetToken}). Resetting local tables...`);
        const tablesToWipe = [
          'orders', 'order_items', 'order_payments', 'returns', 'return_items',
          'rentals', 'rental_payments', 'tailoring_orders', 'tailoring_payments', 'alterations',
          'expenses', 'attendance', 'employee_payroll_adjustments', 'employee_transactions', 'stock_transfers',
          'supplier_transactions', 'supply_records', 'worn_products', 'customer_wallet_transactions', 'sync_queue', 'notification_reads'
        ];
        for (const t of tablesToWipe) {
          try { sqlite.exec(`DELETE FROM ${t};`); } catch {}
        }
        try {
          const quoted = tablesToWipe.map((t) => `'${t}'`).join(', ');
          sqlite.exec(`DELETE FROM sqlite_sequence WHERE name IN (${quoted});`);
        } catch {}
        try {
          sqlite.prepare("INSERT INTO settings (key, value) VALUES ('system_reset_token', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(serverResetToken);
        } catch {}
      }
    }

    const getPendingSyncTracker = (entityTypes) => {
      const ids = new Set();
      const uuids = new Set();
      const typesList = Array.isArray(entityTypes) ? entityTypes : [entityTypes];
      try {
        const placeholders = typesList.map(() => '?').join(', ');
        const rows = sqlite.prepare(
          `SELECT entity_id, payload FROM sync_queue WHERE entity_type IN (${placeholders}) AND status IN ('pending', 'processing', 'retry', 'failed', 'dead_letter')`
        ).all(...typesList);
        for (const r of rows) {
          if (r.entity_id) ids.add(Number(r.entity_id));
          try {
            const p = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
            if (p?.id) ids.add(Number(p.id));
            if (p?.offline_uuid) uuids.add(String(p.offline_uuid));
            if (p?.order?.offline_uuid) uuids.add(String(p.order.offline_uuid));
            if (p?.rental?.offline_uuid) uuids.add(String(p.rental.offline_uuid));
            if (p?.operation_uuid) uuids.add(String(p.operation_uuid));
          } catch {}
        }
      } catch {}
      try {
        const localOps = offlineStore.pending(1000) || [];
        for (const op of localOps) {
          if (!typesList.includes(op.entity_type)) continue;
          const p = op.payload || {};
          if (p?.id) ids.add(Number(p.id));
          if (p?.offline_uuid) uuids.add(String(p.offline_uuid));
          if (op.operation_uuid) uuids.add(String(op.operation_uuid));
        }
      } catch {}
      return { ids, uuids };
    };

    const ensuredColsCache = new Map();
    const ensureCol = (table, column, typeDef) => {
      try {
        let colsSet = ensuredColsCache.get(table);
        if (!colsSet) {
          colsSet = new Set(sqlite.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name.toLowerCase()));
          ensuredColsCache.set(table, colsSet);
        }
        const colLower = column.toLowerCase();
        if (!colsSet.has(colLower)) {
          sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${typeDef}`);
          colsSet.add(colLower);
        }
      } catch {}
    };

    // 1. Users
    if (Array.isArray(catalog.users)) {
      ensureCol('users', 'token_version', 'INTEGER DEFAULT 1');
      let pendingUserIds = new Set();
      let pendingUsernames = new Set();
      try {
        const pendingRows = sqlite.prepare("SELECT entity_id, payload FROM sync_queue WHERE entity_type = 'user' AND status IN ('pending', 'processing')").all();
        for (const r of pendingRows) {
          if (r.entity_id) pendingUserIds.add(Number(r.entity_id));
          try {
            const p = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
            if (p?.id) pendingUserIds.add(Number(p.id));
            if (p?.username) pendingUsernames.add(String(p.username));
          } catch {}
        }
      } catch {}

      const cleanStaleUserStmt = sqlite.prepare("DELETE FROM users WHERE username = ? AND id != ?");
      const uStmt = sqlite.prepare(`
        INSERT INTO users (id, username, password_hash, role, branch_id, permissions, employee_id, full_name, branch_scope, branch_ids, token_version)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          username = excluded.username,
          password_hash = CASE
            WHEN excluded.password_hash IS NOT NULL AND excluded.password_hash != '' THEN excluded.password_hash
            ELSE users.password_hash
          END,
          role = excluded.role,
          branch_id = excluded.branch_id,
          permissions = excluded.permissions,
          employee_id = excluded.employee_id,
          full_name = COALESCE(excluded.full_name, users.full_name),
          branch_scope = COALESCE(excluded.branch_scope, users.branch_scope),
          branch_ids = COALESCE(excluded.branch_ids, users.branch_ids),
          token_version = COALESCE(excluded.token_version, users.token_version)
      `);
      for (const u of catalog.users) {
        if (pendingUserIds.has(Number(u.id)) || pendingUsernames.has(String(u.username))) continue;
        cleanStaleUserStmt.run(u.username, u.id);
        let perms = [];
        try {
          perms = typeof u.permissions === 'string' ? JSON.parse(u.permissions) : (u.permissions || []);
        } catch {
          perms = [];
        }

        const isAllScopeRole = u.role === 'admin' || u.role === 'accountant' || /^(acct|hesabat|accountant|حسابات)/i.test(u.username || '');
        let bScope = isAllScopeRole ? 'all' : (u.branch_scope || 'single');
        let bIds = typeof u.branch_ids === 'object' ? JSON.stringify(u.branch_ids) : (u.branch_ids || '[]');
        if (u.username === 'دمنهور' && (!u.branch_scope || u.branch_scope === 'single')) {
          bScope = 'selected';
          bIds = '[9, 10]';
        }

        let pwdHash = (u.password_hash !== null && u.password_hash !== undefined && u.password_hash !== '')
          ? u.password_hash
          : null;
        if (!pwdHash) {
          const existingUser = sqlite.prepare('SELECT password_hash FROM users WHERE id = ?').get(u.id);
          pwdHash = existingUser?.password_hash || '$2b$10$temporarySanitizedUserPasswordHashFallback00000000000000000';
        }

        uStmt.run(u.id, u.username, pwdHash, u.role, (u.branch_id !== undefined && u.branch_id !== null) ? u.branch_id : null, JSON.stringify(perms), u.employee_id || null, u.full_name || null, bScope, bIds, Number(u.token_version || 1));
        try {
          const { invalidateUserCache } = require('../auth/auth.service');
          if (typeof invalidateUserCache === 'function') invalidateUserCache(u.id);
        } catch {}
      }

      // Reconcile and purge deleted users from SQLite
      // If a non-admin user exists in SQLite but is not in catalog.users and has no pending sync, delete them
      try {
        const validServerUserIds = new Set(catalog.users.map((u) => Number(u.id)));
        const allLocalUsers = sqlite.prepare("SELECT id, username FROM users WHERE role != 'admin'").all();
        const deleteUserStmt = sqlite.prepare("DELETE FROM users WHERE id = ?");
        for (const lu of allLocalUsers) {
          if (!validServerUserIds.has(Number(lu.id)) && !pendingUserIds.has(Number(lu.id)) && !pendingUsernames.has(String(lu.username))) {
            deleteUserStmt.run(lu.id);
            try {
              const authService = require('../auth/auth.service');
              authService.revokeUserId(lu.id);
            } catch {}
            console.log(`[Sync] Pruned deleted user #${lu.id} (${lu.username}) from branch SQLite (deleted on server)`);
          }
        }
      } catch (userReconcileErr) {
        console.warn('[Sync] User reconcile warning:', userReconcileErr.message);
      }
      try {
        const authService = require('../auth/auth.service');
        if (typeof authService.invalidateUserCache === 'function') {
          authService.invalidateUserCache();
        }
      } catch {}
    }

    // 2. Branches
    if (Array.isArray(catalog.branches)) {
      let pendingBranchIds = new Set();
      try {
        const pendingRows = sqlite.prepare("SELECT entity_id, branch_id FROM sync_queue WHERE entity_type = 'branch' AND status IN ('pending', 'processing', 'retry')").all();
        for (const r of pendingRows) {
          if (r.entity_id) pendingBranchIds.add(Number(r.entity_id));
          if (r.branch_id) pendingBranchIds.add(Number(r.branch_id));
        }
      } catch {}

      const bStmt = sqlite.prepare(`
        INSERT INTO branches (id, name, location, type, is_main_warehouse, phone, logo_url, invoice_logo_height, invoice_logo_spacing, invoice_logo_filter, invoice_logo_bg_enabled, invoice_logo_bg_start, invoice_logo_bg_end, allowed_gender, rentals_enabled, cashier_footer, rental_footer)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          location = excluded.location,
          type = excluded.type,
          is_main_warehouse = excluded.is_main_warehouse,
          phone = excluded.phone,
          logo_url = excluded.logo_url,
          invoice_logo_height = excluded.invoice_logo_height,
          invoice_logo_spacing = excluded.invoice_logo_spacing,
          invoice_logo_filter = excluded.invoice_logo_filter,
          invoice_logo_bg_enabled = excluded.invoice_logo_bg_enabled,
          invoice_logo_bg_start = excluded.invoice_logo_bg_start,
          invoice_logo_bg_end = excluded.invoice_logo_bg_end,
          allowed_gender = excluded.allowed_gender,
          rentals_enabled = excluded.rentals_enabled,
          cashier_footer = COALESCE(excluded.cashier_footer, branches.cashier_footer),
          rental_footer = COALESCE(excluded.rental_footer, branches.rental_footer)
      `);
      for (const b of catalog.branches) {
        if (pendingBranchIds.has(Number(b.id))) continue;
        let gender = b.allowed_gender || 'both';
        if ([2, 3, 4, 5, 6, 7, 8, 9].includes(Number(b.id))) gender = 'men';
        if (Number(b.id) === 10) gender = 'women';
        bStmt.run(
          b.id, b.name, b.location || null, b.type || null, b.is_main_warehouse ? 1 : 0,
          b.phone || null, b.logo_url || null, b.invoice_logo_height || 160, b.invoice_logo_spacing || 8,
          b.invoice_logo_filter || 'black', b.invoice_logo_bg_enabled ? 1 : 0,
          b.invoice_logo_bg_start || '#ffffff', b.invoice_logo_bg_end || '#ffffff',
          gender,
          b.rentals_enabled !== undefined ? (b.rentals_enabled ? 1 : 0) : 1,
          b.cashier_footer || null,
          b.rental_footer || null
        );
      }
    }

    // 3. Settings
    if (Array.isArray(catalog.settings)) {
      let pendingSettingKeys = new Set();
      try {
        const pendingRows = sqlite.prepare("SELECT payload FROM sync_queue WHERE entity_type = 'settings' AND status IN ('pending', 'processing', 'retry')").all();
        for (const r of pendingRows) {
          try {
            const p = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
            if (p?.key) pendingSettingKeys.add(String(p.key));
            if (p?.base_key) pendingSettingKeys.add(String(p.base_key));
          } catch {}
        }
      } catch {}

      const sStmt = sqlite.prepare(`
        INSERT INTO settings (key, value)
        VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = CASE
          WHEN excluded.key LIKE '%_password_hash' AND (excluded.value IS NULL OR excluded.value = '') THEN settings.value
          ELSE excluded.value
        END
      `);
      for (const s of catalog.settings) {
        if (s.key && pendingSettingKeys.has(String(s.key))) continue;
        if (s.key && s.key.endsWith('_password_hash') && (s.value === null || s.value === undefined || s.value === '')) {
          continue;
        }
        sStmt.run(s.key, s.value);
      }
    }

    // 4. Inventory
    if (Array.isArray(catalog.inventory)) {
      const findStaleBarcodeStmt = sqlite.prepare("SELECT id FROM inventory WHERE barcode = ? AND id != ? AND barcode IS NOT NULL AND barcode != ''");
      const invStmt = sqlite.prepare(`
        INSERT INTO inventory (id, name, category, size_cut, color, barcode, stock_level, min_stock_level, preferred_supplier_id, price, cost_price, image_url, is_deleted, color_id, size_id, wholesale_price, semi_wholesale_price, gender)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          category = excluded.category,
          size_cut = excluded.size_cut,
          color = excluded.color,
          barcode = excluded.barcode,
          stock_level = excluded.stock_level,
          min_stock_level = excluded.min_stock_level,
          preferred_supplier_id = excluded.preferred_supplier_id,
          price = excluded.price,
          cost_price = excluded.cost_price,
          image_url = excluded.image_url,
          is_deleted = excluded.is_deleted,
          color_id = excluded.color_id,
          size_id = excluded.size_id,
          wholesale_price = excluded.wholesale_price,
          semi_wholesale_price = excluded.semi_wholesale_price,
          gender = excluded.gender
      `);
      for (const i of catalog.inventory) {
        if (i.barcode) {
          const dupInvs = findStaleBarcodeStmt.all(i.barcode, i.id);
          for (const dupInv of dupInvs) {
            try { sqlite.prepare('UPDATE order_items SET inventory_id = ? WHERE inventory_id = ?').run(i.id, dupInv.id); } catch {}
            try { sqlite.prepare('UPDATE return_items SET inventory_id = ? WHERE inventory_id = ?').run(i.id, dupInv.id); } catch {}
            try { sqlite.prepare('UPDATE supply_records SET inventory_id = ? WHERE inventory_id = ?').run(i.id, dupInv.id); } catch {}
            try { sqlite.prepare('UPDATE stock_transfers SET inventory_id = ? WHERE inventory_id = ?').run(i.id, dupInv.id); } catch {}
            try { sqlite.prepare('UPDATE worn_products SET inventory_id = ? WHERE inventory_id = ?').run(i.id, dupInv.id); } catch {}
            try { sqlite.prepare('UPDATE alterations SET inventory_id = ? WHERE inventory_id = ?').run(i.id, dupInv.id); } catch {}
            try { sqlite.prepare('DELETE FROM inventory_branches WHERE inventory_id = ?').run(dupInv.id); } catch {}
            try { sqlite.prepare('DELETE FROM inventory_sizes WHERE inventory_id = ?').run(dupInv.id); } catch {}
            sqlite.prepare('DELETE FROM inventory WHERE id = ?').run(dupInv.id);
          }
        }
        invStmt.run(
          i.id, i.name, i.category || null, i.size_cut || null, i.color || null,
          i.barcode || null, i.stock_level || 0, i.min_stock_level || 5,
          i.preferred_supplier_id || null, i.price || 0, i.cost_price || 0,
          i.image_url || null, i.is_deleted ? 1 : 0,
          i.color_id || null, i.size_id || null, i.wholesale_price || 0, i.semi_wholesale_price || 0, i.gender || 'both'
        );
      }

      // Gather all unsynced local product creations (including failed / dead_letter)
      // so catalog pulls NEVER soft-delete locally created products awaiting sync or retry.
      const pendingCreationIds = new Set();
      const pendingCreationBarcodes = new Set();
      try {
        const pendingRows = sqlite.prepare(
          "SELECT entity_id, payload FROM sync_queue WHERE entity_type IN ('product', 'inventory') AND action = 'create' AND status IN ('pending', 'processing', 'retry', 'failed', 'dead_letter')"
        ).all();
        for (const r of pendingRows) {
          if (r.entity_id) pendingCreationIds.add(Number(r.entity_id));
          if (r.payload) {
            try {
              const p = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
              if (p?.barcode && String(p.barcode).trim()) {
                pendingCreationBarcodes.add(String(p.barcode).trim());
              }
            } catch {}
          }
        }
      } catch {}

      // Explicit deleted IDs from server
      if (Array.isArray(catalog.deleted_inventory_ids) && catalog.deleted_inventory_ids.length > 0) {
        const delStmt = sqlite.prepare('UPDATE inventory SET is_deleted = 1 WHERE id = ?');
        for (const delId of catalog.deleted_inventory_ids) {
          if (!pendingCreationIds.has(Number(delId))) {
            delStmt.run(delId);
          }
        }
      }

      // Reconcile items omitted/removed from server catalog:
      // Any inventory in branch SQLite that is NOT in incoming catalog
      // and NOT a locally created unsynced item in sync_queue should be marked deleted!
      try {
        const incomingIds = new Set(catalog.inventory.map((i) => Number(i.id)));
        const incomingBarcodes = new Set(catalog.inventory.map((i) => String(i.barcode || '').trim()).filter(Boolean));

        const allLocalItems = sqlite.prepare("SELECT id, barcode FROM inventory WHERE is_deleted = 0").all();
        const markDeletedStmt = sqlite.prepare("UPDATE inventory SET is_deleted = 1 WHERE id = ?");
        for (const item of allLocalItems) {
          const cleanBc = String(item.barcode || '').trim();
          const hasMatchingBarcode = cleanBc && incomingBarcodes.has(cleanBc);
          const isPendingLocal = pendingCreationIds.has(Number(item.id)) || (cleanBc && pendingCreationBarcodes.has(cleanBc));
          if (!incomingIds.has(Number(item.id)) && !isPendingLocal && !hasMatchingBarcode) {
            markDeletedStmt.run(item.id);
          }
        }
      } catch (reconcileErr) {
        console.warn('[Sync] Inventory reconcile warning:', reconcileErr.message);
      }
    }

    // 5. Inventory Branches
    if (Array.isArray(catalog.inventory_branches)) {
      const ibStmt = sqlite.prepare(`
        INSERT INTO inventory_branches (inventory_id, branch_id, stock_level)
        VALUES (?, ?, ?)
        ON CONFLICT(inventory_id, branch_id) DO UPDATE SET stock_level = excluded.stock_level
      `);
      for (const ib of catalog.inventory_branches) {
        ibStmt.run(ib.inventory_id, ib.branch_id, ib.stock_level || 0);
      }
    }

    // 6. Rental Inventory
    if (Array.isArray(catalog.rental_inventory)) {
      const cleanStaleRentalBarcodeStmt = sqlite.prepare("DELETE FROM rental_inventory WHERE barcode = ? AND id != ? AND barcode IS NOT NULL AND barcode != ''");
      const riStmt = sqlite.prepare(`
        INSERT INTO rental_inventory (id, name, category, size_cut, color, barcode, price, image_url, is_deleted, stock_level, color_id, size_id, gender)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          category = excluded.category,
          size_cut = excluded.size_cut,
          color = excluded.color,
          barcode = excluded.barcode,
          price = excluded.price,
          image_url = excluded.image_url,
          is_deleted = excluded.is_deleted,
          stock_level = excluded.stock_level,
          color_id = excluded.color_id,
          size_id = excluded.size_id,
          gender = excluded.gender
      `);
      for (const ri of catalog.rental_inventory) {
        if (ri.barcode) cleanStaleRentalBarcodeStmt.run(ri.barcode, ri.id);
        riStmt.run(
          ri.id, ri.name, ri.category || null, ri.size_cut || null, ri.color || null,
          ri.barcode || null, ri.price || 0, ri.image_url || null, ri.is_deleted ? 1 : 0, ri.stock_level || 0,
          ri.color_id || null, ri.size_id || null, ri.gender || 'both'
        );
      }

      // Gather all unsynced local rental creations (including failed / dead_letter)
      const pendingRentalCreationIds = new Set();
      const pendingRentalCreationBarcodes = new Set();
      try {
        const pendingRows = sqlite.prepare(
          "SELECT entity_id, payload FROM sync_queue WHERE entity_type = 'rental_inventory' AND action IN ('create', 'update', 'transfer_from_sales') AND status IN ('pending', 'processing', 'retry', 'failed', 'dead_letter')"
        ).all();
        for (const r of pendingRows) {
          if (r.entity_id) pendingRentalCreationIds.add(Number(r.entity_id));
          if (r.payload) {
            try {
              const p = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
              if (p?.barcode && String(p.barcode).trim()) {
                pendingRentalCreationBarcodes.add(String(p.barcode).trim());
              }
            } catch {}
          }
        }
      } catch {}

      // Explicit deleted rental IDs from server
      if (Array.isArray(catalog.deleted_rental_ids) && catalog.deleted_rental_ids.length > 0) {
        const delRentalStmt = sqlite.prepare('UPDATE rental_inventory SET is_deleted = 1 WHERE id = ?');
        for (const delId of catalog.deleted_rental_ids) {
          if (!pendingRentalCreationIds.has(Number(delId))) {
            delRentalStmt.run(delId);
          }
        }
      }

      // Reconcile rental inventory omitted/removed from server catalog:
      try {
        const incomingRentalIds = new Set(catalog.rental_inventory.map((r) => Number(r.id)));
        const incomingRentalBarcodes = new Set(catalog.rental_inventory.map((r) => String(r.barcode || '').trim()).filter(Boolean));

        const allLocalRentals = sqlite.prepare("SELECT id, barcode FROM rental_inventory WHERE is_deleted = 0").all();
        const markRentalDeletedStmt = sqlite.prepare("UPDATE rental_inventory SET is_deleted = 1 WHERE id = ?");
        for (const item of allLocalRentals) {
          const cleanBc = String(item.barcode || '').trim();
          const hasMatchingBarcode = cleanBc && incomingRentalBarcodes.has(cleanBc);
          const isPendingLocal = pendingRentalCreationIds.has(Number(item.id)) || (cleanBc && pendingRentalCreationBarcodes.has(cleanBc));
          if (!incomingRentalIds.has(Number(item.id)) && !isPendingLocal && !hasMatchingBarcode) {
            markRentalDeletedStmt.run(item.id);
          }
        }
      } catch (reconcileErr) {
        console.warn('[Sync] Rental inventory reconcile warning:', reconcileErr.message);
      }
    }

    // 7. Rental Inventory Branches
    if (Array.isArray(catalog.rental_inventory_branches)) {
      const ribStmt = sqlite.prepare(`
        INSERT INTO rental_inventory_branches (rental_inventory_id, branch_id, stock_level)
        VALUES (?, ?, ?)
        ON CONFLICT(rental_inventory_id, branch_id) DO UPDATE SET stock_level = excluded.stock_level
      `);
      for (const rib of catalog.rental_inventory_branches) {
        ribStmt.run(rib.rental_inventory_id, rib.branch_id, rib.stock_level || 0);
      }
    }

    // 8. Colors & Sizes
    if (Array.isArray(catalog.colors)) {
      const cleanDupColorStmt = sqlite.prepare('DELETE FROM colors WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND id != ?');
      const cStmt = sqlite.prepare('INSERT INTO colors (id, name) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name');
      for (const c of catalog.colors) {
        if (c.name) cleanDupColorStmt.run(c.name, c.id);
        cStmt.run(c.id, c.name);
      }
    }
    if (Array.isArray(catalog.sizes)) {
      const cleanDupSizeStmt = sqlite.prepare('DELETE FROM sizes WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND id != ?');
      const sStmt = sqlite.prepare('INSERT INTO sizes (id, name) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name');
      for (const s of catalog.sizes) {
        if (s.name) cleanDupSizeStmt.run(s.name, s.id);
        sStmt.run(s.id, s.name);
      }
    }
    if (Array.isArray(catalog.inventory_sizes)) {
      try { sqlite.exec('ALTER TABLE inventory_sizes ADD COLUMN color_name TEXT'); } catch {}
      try { sqlite.exec('ALTER TABLE inventory_sizes ADD COLUMN barcode TEXT'); } catch {}

      const findStmt = sqlite.prepare(`
        SELECT id FROM inventory_sizes
        WHERE inventory_id = ?
          AND LOWER(TRIM(size_name)) = LOWER(TRIM(?))
          AND LOWER(TRIM(COALESCE(color_name, ''))) = LOWER(TRIM(?))
          AND (branch_id = ? OR (? = 1 AND branch_id IS NULL))
        LIMIT 1
      `);
      const updateStmt = sqlite.prepare(`
        UPDATE inventory_sizes
        SET stock_level = ?, barcode = COALESCE(?, barcode), size_id = COALESCE(?, size_id), updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `);
      const insertStmt = sqlite.prepare(`
        INSERT INTO inventory_sizes (inventory_id, size_id, size_name, color_name, barcode, stock_level, branch_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      const incomingSizeKeys = new Set();
      for (const isz of catalog.inventory_sizes) {
        const sizeName = String(isz.size_name || '').trim();
        const colorName = String(isz.color_name || '').trim();
        const branchId = isz.branch_id || 1;
        const barcode = isz.barcode || null;
        const stockLevel = Number(isz.stock_level) || 0;
        const sizeId = isz.size_id || null;

        incomingSizeKeys.add(`${Number(isz.inventory_id)}::${branchId}::${sizeName.toLowerCase()}::${colorName.toLowerCase()}`);

        const existing = findStmt.get(isz.inventory_id, sizeName, colorName, branchId, branchId);
        if (existing) {
          updateStmt.run(stockLevel, barcode, sizeId, existing.id);
        } else {
          insertStmt.run(isz.inventory_id, sizeId, sizeName, colorName, barcode, stockLevel, branchId);
        }
      }

      try {
        const pendingSizeAffecting = getPendingSyncTracker(['product', 'inventory', 'order', 'sale', 'return', 'stock_transfer']);
        const hasPendingSizeOps = pendingSizeAffecting.ids.size > 0 || pendingSizeAffecting.uuids.size > 0;
        if (!hasPendingSizeOps && Array.isArray(catalog.inventory) && catalog.inventory.length > 0) {
          const syncedInvIds = new Set(catalog.inventory.map((inv) => Number(inv.id)));
          const localSizes = sqlite.prepare('SELECT id, inventory_id, size_name, color_name, branch_id FROM inventory_sizes').all();
          const delSizeRowStmt = sqlite.prepare('DELETE FROM inventory_sizes WHERE id = ?');
          for (const lsz of localSizes) {
            if (!syncedInvIds.has(Number(lsz.inventory_id))) continue;
            const k = `${Number(lsz.inventory_id)}::${lsz.branch_id || 1}::${String(lsz.size_name || '').trim().toLowerCase()}::${String(lsz.color_name || '').trim().toLowerCase()}`;
            if (!incomingSizeKeys.has(k)) {
              delSizeRowStmt.run(lsz.id);
            }
          }
        }
      } catch (szReconcileErr) {
        console.warn('[Sync] Inventory sizes reconcile warning:', szReconcileErr.message);
      }
    }

    // Helper to safely format dates and primitives for SQLite
    const toSqliteDate = (val) => {
      if (!val) return null;
      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
        const parsed = new Date(trimmed);
        if (!Number.isNaN(parsed.getTime())) {
          return new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Africa/Cairo',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(parsed);
        }
        return trimmed.slice(0, 10);
      }
      if (val instanceof Date && !Number.isNaN(val.getTime())) {
        return new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Africa/Cairo',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(val);
      }
      return String(val).slice(0, 10);
    };
    const toSqliteTimestamp = (val) => {
      if (val === null || val === undefined || val === '') return null;
      if (val instanceof Date) return val.toISOString();
      return String(val);
    };
    const toSqliteJson = (val) => {
      if (val === null || val === undefined) return null;
      if (typeof val === 'string') return val;
      try { return JSON.stringify(val); } catch { return null; }
    };

    // 9. Customers
    if (Array.isArray(catalog.customers)) {
      const pendingCustomers = getPendingSyncTracker('customer');
      const findCustByUuidStmt = sqlite.prepare('SELECT id FROM customers WHERE offline_uuid = ? AND id != ?');
      const custStmt = sqlite.prepare(`
        INSERT INTO customers (id, name, initials, email, phone, national_id, join_date, total_spent, wallet_balance, status, branch_id, offline_uuid, pending_sync)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          initials = excluded.initials,
          email = excluded.email,
          phone = excluded.phone,
          national_id = excluded.national_id,
          total_spent = excluded.total_spent,
          wallet_balance = COALESCE(excluded.wallet_balance, customers.wallet_balance),
          status = excluded.status,
          branch_id = excluded.branch_id,
          offline_uuid = COALESCE(excluded.offline_uuid, customers.offline_uuid),
          pending_sync = 0
      `);
      for (const cust of catalog.customers) {
        if (pendingCustomers.ids.has(Number(cust.id)) || (cust.offline_uuid && pendingCustomers.uuids.has(String(cust.offline_uuid)))) continue;
        if (cust.offline_uuid) {
          const dupCust = findCustByUuidStmt.get(cust.offline_uuid, cust.id);
          if (dupCust) {
            try { sqlite.prepare('UPDATE orders SET customer_id = ? WHERE customer_id = ?').run(cust.id, dupCust.id); } catch {}
            try { sqlite.prepare('UPDATE rentals SET customer_id = ? WHERE customer_id = ?').run(cust.id, dupCust.id); } catch {}
            try { sqlite.prepare('UPDATE alterations SET customer_id = ? WHERE customer_id = ?').run(cust.id, dupCust.id); } catch {}
            sqlite.prepare('DELETE FROM customers WHERE id = ?').run(dupCust.id);
          }
        }
        custStmt.run(
          cust.id, cust.name, cust.initials || null, cust.email || null, cust.phone || null,
          cust.national_id || null, toSqliteDate(cust.join_date), Number(cust.total_spent || 0),
          cust.wallet_balance !== undefined && cust.wallet_balance !== null ? Number(cust.wallet_balance) : 0,
          cust.status || 'نشط', cust.branch_id || 1, cust.offline_uuid || null
        );
      }

      // Reconcile customers omitted from server catalog
      try {
        const incomingCustIds = new Set(catalog.customers.map((c) => Number(c.id)));
        const allLocalCusts = sqlite.prepare("SELECT id, offline_uuid FROM customers WHERE status != 'غير نشط'").all();
        const markCustInactiveStmt = sqlite.prepare("UPDATE customers SET status = 'غير نشط' WHERE id = ?");
        for (const c of allLocalCusts) {
          const isPending = pendingCustomers.ids.has(Number(c.id)) || (c.offline_uuid && pendingCustomers.uuids.has(String(c.offline_uuid)));
          if (!isPending && !incomingCustIds.has(Number(c.id))) {
            const hasOrders = sqlite.prepare("SELECT (SELECT COUNT(*) FROM orders WHERE customer_id = ?) + (SELECT COUNT(*) FROM rentals WHERE customer_id = ?) as cnt").get(c.id, c.id)?.cnt || 0;
            if (hasOrders === 0) {
              sqlite.prepare("DELETE FROM customers WHERE id = ?").run(c.id);
            } else {
              markCustInactiveStmt.run(c.id);
            }
          }
        }
      } catch (custErr) {
        console.warn('[Sync] Customers reconcile warning:', custErr.message);
      }
    }

    // 10. Employees
    if (Array.isArray(catalog.employees)) {
      ensureCol('employees', 'offline_uuid', 'TEXT');
      ensureCol('employees', 'end_date', 'TEXT');
      ensureCol('employees', 'commission_rate', 'REAL DEFAULT 0');
      try { sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_offline_uuid ON employees (offline_uuid) WHERE offline_uuid IS NOT NULL'); } catch {}
      const pendingEmps = getPendingSyncTracker('employee');
      const findEmpByUuidStmt = sqlite.prepare('SELECT id FROM employees WHERE offline_uuid = ? AND id != ?');

      const empStmt = sqlite.prepare(`
        INSERT INTO employees (id, name, position, branch_id, branch_scope, branch_ids, basic_salary, commission_rate, phone, join_date, end_date, status, shift_start, shift_end, offline_uuid)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          position = COALESCE(excluded.position, employees.position),
          branch_id = COALESCE(excluded.branch_id, employees.branch_id),
          branch_scope = COALESCE(excluded.branch_scope, employees.branch_scope),
          branch_ids = COALESCE(excluded.branch_ids, employees.branch_ids),
          basic_salary = excluded.basic_salary,
          commission_rate = excluded.commission_rate,
          phone = excluded.phone,
          join_date = COALESCE(excluded.join_date, employees.join_date),
          end_date = excluded.end_date,
          status = excluded.status,
          shift_start = excluded.shift_start,
          shift_end = excluded.shift_end,
          offline_uuid = COALESCE(excluded.offline_uuid, employees.offline_uuid)
      `);
      for (const emp of catalog.employees) {
        if (pendingEmps.ids.has(Number(emp.id)) || (emp.offline_uuid && pendingEmps.uuids.has(String(emp.offline_uuid)))) continue;
        if (emp.offline_uuid) {
          const dupEmp = findEmpByUuidStmt.get(emp.offline_uuid, emp.id);
          if (dupEmp) {
            try {
              sqlite.prepare('DELETE FROM attendance WHERE employee_id = ? AND date IN (SELECT date FROM attendance WHERE employee_id = ?)').run(dupEmp.id, emp.id);
              sqlite.prepare('UPDATE attendance SET employee_id = ? WHERE employee_id = ?').run(emp.id, dupEmp.id);
            } catch {}
            try { sqlite.prepare('UPDATE employee_transactions SET employee_id = ? WHERE employee_id = ?').run(emp.id, dupEmp.id); } catch {}
            try { sqlite.prepare('UPDATE employee_payroll_adjustments SET employee_id = ? WHERE employee_id = ?').run(emp.id, dupEmp.id); } catch {}
            try { sqlite.prepare('UPDATE orders SET seller_id = ? WHERE seller_id = ?').run(emp.id, dupEmp.id); } catch {}
            try { sqlite.prepare('UPDATE returns SET seller_id = ? WHERE seller_id = ?').run(emp.id, dupEmp.id); } catch {}
            try { sqlite.prepare('UPDATE rentals SET seller_id = ? WHERE seller_id = ?').run(emp.id, dupEmp.id); } catch {}
            try { sqlite.prepare('UPDATE rentals SET prepared_by = ? WHERE prepared_by = ?').run(emp.id, dupEmp.id); } catch {}
            try { sqlite.prepare('UPDATE tailoring_orders SET seller_id = ? WHERE seller_id = ?').run(emp.id, dupEmp.id); } catch {}
            try { sqlite.prepare('UPDATE order_payments SET seller_id = ? WHERE seller_id = ?').run(emp.id, dupEmp.id); } catch {}
            try { sqlite.prepare('UPDATE rental_payments SET seller_id = ? WHERE seller_id = ?').run(emp.id, dupEmp.id); } catch {}
            try { sqlite.prepare('UPDATE users SET employee_id = ? WHERE employee_id = ?').run(emp.id, dupEmp.id); } catch {}
            sqlite.prepare('DELETE FROM employees WHERE id = ?').run(dupEmp.id);
          }
        }
        const empBIds = Array.isArray(emp.branch_ids) ? JSON.stringify(emp.branch_ids) : (typeof emp.branch_ids === 'string' ? emp.branch_ids : '[]');
        empStmt.run(
          emp.id,
          emp.name,
          emp.position || null,
          emp.branch_id || null,
          emp.branch_scope || 'single',
          empBIds,
          Number(emp.basic_salary || 0),
          Number(emp.commission_rate || 0),
          emp.phone || null,
          toSqliteDate(emp.join_date),
          emp.end_date ? toSqliteDate(emp.end_date) : null,
          emp.status || 'active',
          emp.shift_start || null,
          emp.shift_end || null,
          emp.offline_uuid || null
        );
      }

      // Reconcile employees removed/deleted from server catalog
      try {
        const incomingEmpIds = new Set(catalog.employees.map((e) => Number(e.id)));
        const allLocalEmps = sqlite.prepare("SELECT id, offline_uuid FROM employees WHERE status = 'active'").all();
        const markEmpInactiveStmt = sqlite.prepare("UPDATE employees SET status = 'inactive' WHERE id = ?");
        for (const e of allLocalEmps) {
          const isPending = pendingEmps.ids.has(Number(e.id)) || (e.offline_uuid && pendingEmps.uuids.has(String(e.offline_uuid)));
          if (!incomingEmpIds.has(Number(e.id)) && !isPending) {
            markEmpInactiveStmt.run(e.id);
          }
        }
      } catch (empReconcileErr) {
        console.warn('[Sync] Employees reconcile warning:', empReconcileErr.message);
      }
    }

    // 11. Suppliers
    if (Array.isArray(catalog.suppliers)) {
      try { sqlite.exec('ALTER TABLE suppliers ADD COLUMN total_purchases REAL DEFAULT 0'); } catch {}
      try { sqlite.exec('ALTER TABLE suppliers ADD COLUMN total_paid REAL DEFAULT 0'); } catch {}
      try { sqlite.exec('ALTER TABLE suppliers ADD COLUMN gender_category TEXT DEFAULT "كلاهما"'); } catch {}
      try { sqlite.exec('ALTER TABLE suppliers ADD COLUMN company_name TEXT'); } catch {}
      try { sqlite.exec('ALTER TABLE suppliers ADD COLUMN address TEXT'); } catch {}

      let pendingCreationIds = new Set();
      try {
        const pendingRows = sqlite.prepare("SELECT entity_id FROM sync_queue WHERE entity_type = 'supplier' AND action = 'create' AND status IN ('pending', 'processing', 'retry', 'failed')").all();
        for (const r of pendingRows) {
          if (r.entity_id) pendingCreationIds.add(Number(r.entity_id));
        }
      } catch {}

      const findDupSupByCodeStmt = sqlite.prepare('SELECT id FROM suppliers WHERE code = ? AND id != ?');
      const findDupSupByNameStmt = sqlite.prepare("SELECT id FROM suppliers WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND COALESCE(TRIM(phone), '') = COALESCE(TRIM(?), '') AND id != ?");

      const supStmt = sqlite.prepare(`
        INSERT INTO suppliers (
          id, name, initials, code, contact_person, phone, supply_type, balance,
          status, created_at, total_purchases, total_paid, gender_category, company_name, address
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          initials = excluded.initials,
          code = excluded.code,
          contact_person = excluded.contact_person,
          phone = excluded.phone,
          supply_type = excluded.supply_type,
          balance = excluded.balance,
          status = excluded.status,
          created_at = COALESCE(excluded.created_at, suppliers.created_at),
          total_purchases = excluded.total_purchases,
          total_paid = excluded.total_paid,
          gender_category = excluded.gender_category,
          company_name = excluded.company_name,
          address = excluded.address
      `);
      for (const sup of catalog.suppliers) {
        const dupSupRows = [];
        if (sup.code) {
          dupSupRows.push(...findDupSupByCodeStmt.all(sup.code, sup.id));
        }
        if (sup.name) {
          dupSupRows.push(...findDupSupByNameStmt.all(sup.name, sup.phone || '', sup.id));
        }
        const seenDupIds = new Set();
        for (const dupSup of dupSupRows) {
          if (!dupSup?.id || seenDupIds.has(Number(dupSup.id)) || pendingCreationIds.has(Number(dupSup.id))) continue;
          seenDupIds.add(Number(dupSup.id));
          try { sqlite.prepare('UPDATE inventory SET preferred_supplier_id = ? WHERE preferred_supplier_id = ?').run(sup.id, dupSup.id); } catch {}
          try { sqlite.prepare('UPDATE supplier_transactions SET supplier_id = ? WHERE supplier_id = ?').run(sup.id, dupSup.id); } catch {}
          try { sqlite.prepare('UPDATE supply_records SET supplier_id = ? WHERE supplier_id = ?').run(sup.id, dupSup.id); } catch {}
          sqlite.prepare('DELETE FROM suppliers WHERE id = ?').run(dupSup.id);
        }

        const createdAtStr = sup.created_at
          ? (sup.created_at instanceof Date ? sup.created_at.toISOString() : String(sup.created_at))
          : null;
        supStmt.run(
          sup.id,
          sup.name,
          sup.initials || null,
          sup.code || null,
          sup.contact_person || null,
          sup.phone || null,
          sup.supply_type || null,
          Number(sup.balance || 0),
          sup.status || 'active',
          createdAtStr,
          Number(sup.total_purchases || 0),
          Number(sup.total_paid || 0),
          sup.gender_category || 'كلاهما',
          sup.company_name || null,
          sup.address || null
        );
      }

      // Explicit deleted supplier IDs from server
      if (Array.isArray(catalog.deleted_supplier_ids) && catalog.deleted_supplier_ids.length > 0) {
        const delSupStmt = sqlite.prepare("UPDATE suppliers SET is_active = 0, status = 'inactive', balance = 0 WHERE id = ?");
        for (const delId of catalog.deleted_supplier_ids) {
          delSupStmt.run(delId);
        }
      }

      // Reconcile suppliers removed/deleted from server catalog:
      // Any active supplier in branch SQLite that is NOT in incoming catalog
      // and NOT a locally created unsynced supplier in sync_queue should be marked inactive!
      try {
        const incomingSupIds = new Set(catalog.suppliers.map((s) => Number(s.id)));
        const allLocalSups = sqlite.prepare("SELECT id, phone, name FROM suppliers WHERE is_active = 1").all();
        const markSupInactiveStmt = sqlite.prepare("UPDATE suppliers SET is_active = 0, status = 'inactive', balance = 0 WHERE id = ?");
        for (const item of allLocalSups) {
          if (!incomingSupIds.has(Number(item.id)) && !pendingCreationIds.has(Number(item.id))) {
            markSupInactiveStmt.run(item.id);
          }
        }
      } catch (reconcileErr) {
        console.warn('[Sync] Suppliers reconcile warning:', reconcileErr.message);
      }
    }

    // 12. Expenses
    if (Array.isArray(catalog.expenses)) {
      ensureCol('expenses', 'payment_method', "TEXT DEFAULT 'cash'");
      ensureCol('expenses', 'created_by', 'INTEGER');
      ensureCol('expenses', 'updated_by', 'INTEGER');
      ensureCol('expenses', 'created_at', 'TEXT DEFAULT CURRENT_TIMESTAMP');
      ensureCol('expenses', 'updated_at', 'TEXT DEFAULT CURRENT_TIMESTAMP');
      ensureCol('expenses', 'is_deleted', 'INTEGER DEFAULT 0');
      ensureCol('expenses', 'deleted_by', 'INTEGER');
      ensureCol('expenses', 'deleted_at', 'TEXT');
      ensureCol('expenses', 'pending_sync', 'INTEGER DEFAULT 1');

      const pendingExp = getPendingSyncTracker('expense');
      try {
        const unsyncedExpRows = sqlite.prepare('SELECT id, offline_uuid FROM expenses WHERE pending_sync = 1').all();
        for (const r of unsyncedExpRows) {
          if (r.id) pendingExp.ids.add(Number(r.id));
          if (r.offline_uuid) pendingExp.uuids.add(String(r.offline_uuid));
        }
      } catch {}
      const cleanStaleExpStmt = sqlite.prepare('DELETE FROM expenses WHERE offline_uuid = ? AND id != ?');
      const expStmt = sqlite.prepare(`
        INSERT INTO expenses (
          id, branch_id, category, amount, expense_date, notes, offline_uuid,
          payment_method, created_by, updated_by, created_at, updated_at, is_deleted, deleted_by, deleted_at, pending_sync
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, 0)
        ON CONFLICT(id) DO UPDATE SET
          branch_id = excluded.branch_id,
          category = excluded.category,
          amount = excluded.amount,
          expense_date = excluded.expense_date,
          notes = excluded.notes,
          offline_uuid = COALESCE(excluded.offline_uuid, expenses.offline_uuid),
          payment_method = excluded.payment_method,
          created_by = COALESCE(excluded.created_by, expenses.created_by),
          updated_by = excluded.updated_by,
          updated_at = COALESCE(excluded.updated_at, expenses.updated_at),
          is_deleted = excluded.is_deleted,
          deleted_by = excluded.deleted_by,
          deleted_at = excluded.deleted_at,
          pending_sync = 0
      `);

      const incomingExpIds = new Set();
      for (const exp of catalog.expenses) {
        incomingExpIds.add(Number(exp.id));
        if (pendingExp.ids.has(Number(exp.id)) || (exp.offline_uuid && pendingExp.uuids.has(String(exp.offline_uuid)))) continue;
        if (exp.offline_uuid) {
          cleanStaleExpStmt.run(exp.offline_uuid, exp.id);
        }
        expStmt.run(
          exp.id,
          exp.branch_id || null,
          exp.category || 'other',
          Number(exp.amount || 0),
          toSqliteDate(exp.expense_date),
          exp.notes || null,
          exp.offline_uuid || null,
          exp.payment_method || 'cash',
          exp.created_by || null,
          exp.updated_by || null,
          toSqliteTimestamp(exp.created_at),
          toSqliteTimestamp(exp.updated_at),
          parseSyncBool(exp.is_deleted) ? 1 : 0,
          exp.deleted_by || null,
          toSqliteTimestamp(exp.deleted_at)
        );
      }

      try {
        const localExps = sqlite.prepare('SELECT id, offline_uuid, pending_sync FROM expenses').all();
        const delExpStmt = sqlite.prepare('DELETE FROM expenses WHERE id = ?');
        for (const le of localExps) {
          const isPending = Number(le.pending_sync) === 1 || pendingExp.ids.has(Number(le.id)) || (le.offline_uuid && pendingExp.uuids.has(String(le.offline_uuid)));
          if (!isPending && !incomingExpIds.has(Number(le.id))) {
            delExpStmt.run(le.id);
          }
        }
      } catch {}
    }

    // 13. Attendance
    if (Array.isArray(catalog.attendance)) {
      const pendingAttKeys = new Set();
      try {
        const pendingAttRows = sqlite.prepare("SELECT payload FROM sync_queue WHERE entity_type = 'attendance' AND status IN ('pending', 'processing', 'retry', 'failed')").all();
        for (const r of pendingAttRows) {
          try {
            const p = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
            if (p?.employee_id && p?.date) {
              pendingAttKeys.add(`${Number(p.employee_id)}::${String(p.date).slice(0, 10)}`);
            }
          } catch {}
        }
      } catch {}

      ensureCol('attendance', 'branch_id', 'INTEGER');
      const attStmt = sqlite.prepare(`
        INSERT INTO attendance (
          employee_id, date, check_in, check_out, status, notes,
          total_hours, late_minutes, early_departure_minutes, overtime_minutes, branch_id
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(employee_id, date) DO UPDATE SET
          check_in = excluded.check_in,
          check_out = excluded.check_out,
          status = excluded.status,
          notes = excluded.notes,
          total_hours = excluded.total_hours,
          late_minutes = excluded.late_minutes,
          early_departure_minutes = excluded.early_departure_minutes,
          overtime_minutes = excluded.overtime_minutes,
          branch_id = COALESCE(excluded.branch_id, attendance.branch_id)
      `);

      for (const att of catalog.attendance) {
        const attDate = toSqliteDate(att.date);
        if (!att.employee_id || !attDate) continue;
        if (pendingAttKeys.has(`${Number(att.employee_id)}::${attDate}`)) continue;
        attStmt.run(
          att.employee_id,
          attDate,
          att.check_in ? String(att.check_in) : null,
          att.check_out ? String(att.check_out) : null,
          att.status || 'present',
          att.notes || null,
          Number(att.total_hours || 0),
          Math.round(Number(att.late_minutes || 0)),
          Math.round(Number(att.early_departure_minutes || 0)),
          Math.round(Number(att.overtime_minutes || 0)),
          att.branch_id || null
        );
      }
    }

    // 14. Employee Transactions
    if (Array.isArray(catalog.employee_transactions)) {
      ensureCol('employee_transactions', 'pending_sync', 'INTEGER DEFAULT 1');
      ensureCol('employee_transactions', 'payment_method', "TEXT DEFAULT 'cash'");
      ensureCol('employee_transactions', 'paid_from_drawer', 'INTEGER DEFAULT 0');
      ensureCol('employee_transactions', 'branch_id', 'INTEGER');
      const pendingEmpTx = getPendingSyncTracker('employee_transaction');
      try {
        const unsyncedEtRows = sqlite.prepare('SELECT id, offline_uuid FROM employee_transactions WHERE pending_sync = 1').all();
        for (const r of unsyncedEtRows) {
          if (r.id) pendingEmpTx.ids.add(Number(r.id));
          if (r.offline_uuid) pendingEmpTx.uuids.add(String(r.offline_uuid));
        }
      } catch {}
      const pendingBonusExps = getPendingSyncTracker('expense');
      const cleanStaleEtStmt = sqlite.prepare('DELETE FROM employee_transactions WHERE offline_uuid = ? AND id != ?');
      const etStmt = sqlite.prepare(`
        INSERT INTO employee_transactions (id, employee_id, type, amount, transaction_date, notes, payment_method, paid_from_drawer, branch_id, offline_uuid, pending_sync)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
        ON CONFLICT(id) DO UPDATE SET
          employee_id = excluded.employee_id,
          type = excluded.type,
          amount = excluded.amount,
          transaction_date = excluded.transaction_date,
          notes = excluded.notes,
          payment_method = excluded.payment_method,
          paid_from_drawer = excluded.paid_from_drawer,
          branch_id = COALESCE(excluded.branch_id, employee_transactions.branch_id),
          offline_uuid = COALESCE(excluded.offline_uuid, employee_transactions.offline_uuid),
          pending_sync = 0
      `);

      const incomingEtIds = new Set();
      for (const et of catalog.employee_transactions) {
        incomingEtIds.add(Number(et.id));
        if (pendingEmpTx.ids.has(Number(et.id)) || (et.offline_uuid && pendingEmpTx.uuids.has(String(et.offline_uuid)))) continue;
        if (et.offline_uuid && pendingBonusExps.uuids.has(String(et.offline_uuid))) continue;
        if (et.offline_uuid) {
          cleanStaleEtStmt.run(et.offline_uuid, et.id);
        }
        const etPaidFromDrawer = (et.paid_from_drawer === true || et.paid_from_drawer === 1) ? 1 : 0;
        etStmt.run(
          et.id,
          et.employee_id,
          et.type,
          Number(et.amount || 0),
          toSqliteDate(et.transaction_date),
          et.notes || null,
          et.payment_method || 'cash',
          etPaidFromDrawer,
          et.branch_id || null,
          et.offline_uuid || null
        );
      }

      try {
        const localEts = sqlite.prepare('SELECT id, offline_uuid, pending_sync FROM employee_transactions').all();
        const delEtStmt = sqlite.prepare('DELETE FROM employee_transactions WHERE id = ?');
        for (const letRow of localEts) {
          const isPending = Number(letRow.pending_sync) === 1
            || pendingEmpTx.ids.has(Number(letRow.id))
            || (letRow.offline_uuid && (pendingEmpTx.uuids.has(String(letRow.offline_uuid)) || pendingBonusExps.uuids.has(String(letRow.offline_uuid))));
          if (!isPending && !incomingEtIds.has(Number(letRow.id))) {
            delEtStmt.run(letRow.id);
          }
        }
      } catch {}
    }

    // 14a2. Customer Wallet Transactions
    if (Array.isArray(catalog.customer_wallet_transactions)) {
      ensureCol('customer_wallet_transactions', 'pending_sync', 'INTEGER DEFAULT 1');
      const pendingCwt = getPendingSyncTracker('customer_wallet_transaction');
      try {
        const unsyncedCwt = sqlite.prepare('SELECT id, offline_uuid FROM customer_wallet_transactions WHERE pending_sync = 1').all();
        for (const r of unsyncedCwt) {
          if (r.id) pendingCwt.ids.add(Number(r.id));
          if (r.offline_uuid) pendingCwt.uuids.add(String(r.offline_uuid));
        }
      } catch {}
      const cleanStaleCwtStmt = sqlite.prepare('DELETE FROM customer_wallet_transactions WHERE offline_uuid = ? AND id != ?');
      const cwtStmt = sqlite.prepare(`
        INSERT INTO customer_wallet_transactions (
          id, customer_id, type, direction, amount, balance_before, balance_after,
          payment_method, reference_type, reference_id, reference_uuid, branch_id,
          created_by, notes, offline_uuid, pending_sync, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, COALESCE(?, CURRENT_TIMESTAMP))
        ON CONFLICT(id) DO UPDATE SET
          customer_id = excluded.customer_id,
          type = excluded.type,
          direction = excluded.direction,
          amount = excluded.amount,
          balance_before = excluded.balance_before,
          balance_after = excluded.balance_after,
          payment_method = excluded.payment_method,
          reference_type = excluded.reference_type,
          reference_id = excluded.reference_id,
          reference_uuid = excluded.reference_uuid,
          branch_id = excluded.branch_id,
          created_by = excluded.created_by,
          notes = excluded.notes,
          offline_uuid = COALESCE(excluded.offline_uuid, customer_wallet_transactions.offline_uuid),
          pending_sync = 0,
          created_at = COALESCE(excluded.created_at, customer_wallet_transactions.created_at)
      `);
      const incomingCwtIds = new Set();
      for (const cwt of catalog.customer_wallet_transactions) {
        incomingCwtIds.add(Number(cwt.id));
        if (pendingCwt.ids.has(Number(cwt.id)) || (cwt.offline_uuid && pendingCwt.uuids.has(String(cwt.offline_uuid)))) continue;
        if (cwt.offline_uuid) cleanStaleCwtStmt.run(cwt.offline_uuid, cwt.id);
        cwtStmt.run(
          cwt.id,
          cwt.customer_id,
          cwt.type,
          cwt.direction,
          Number(cwt.amount || 0),
          Number(cwt.balance_before || 0),
          Number(cwt.balance_after || 0),
          cwt.payment_method || 'cash',
          cwt.reference_type || null,
          cwt.reference_id || null,
          cwt.reference_uuid || null,
          cwt.branch_id || null,
          cwt.created_by || null,
          cwt.notes || null,
          cwt.offline_uuid || null,
          toSqliteTimestamp(cwt.created_at)
        );
      }
      try {
        const localCwts = sqlite.prepare('SELECT id, offline_uuid, pending_sync FROM customer_wallet_transactions').all();
        const delCwtStmt = sqlite.prepare('DELETE FROM customer_wallet_transactions WHERE id = ?');
        for (const row of localCwts) {
          const isPending = Number(row.pending_sync) === 1
            || pendingCwt.ids.has(Number(row.id))
            || (row.offline_uuid && pendingCwt.uuids.has(String(row.offline_uuid)));
          if (!isPending && !incomingCwtIds.has(Number(row.id))) {
            delCwtStmt.run(row.id);
          }
        }
      } catch {}
    }

    // 14b. Employee Payroll Adjustments
    if (Array.isArray(catalog.employee_payroll_adjustments)) {
      ensureCol('employee_payroll_adjustments', 'basic_salary_override', 'REAL');
      const pendingAdj = getPendingSyncTracker('employee_payroll_adjustment');
      const adjStmt = sqlite.prepare(`
        INSERT INTO employee_payroll_adjustments (
          id, employee_id, month, basic_salary_override, work_days, allowed_leave_days, include_unused_leave_payout,
          unused_leave_amount_override, required_hours, overtime_amount_override, delay_deduction_override,
          absent_days_override, leave_days_override, half_days_override, penalty_days,
          manual_deductions_override, manual_bonuses_override, commissions, transportation_allowance,
          old_advances, previous_dues, external_debts, notes, updated_by, updated_at, offline_uuid, pending_sync
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
        ON CONFLICT(employee_id, month) DO UPDATE SET
          basic_salary_override = excluded.basic_salary_override,
          work_days = excluded.work_days,
          allowed_leave_days = excluded.allowed_leave_days,
          include_unused_leave_payout = excluded.include_unused_leave_payout,
          unused_leave_amount_override = excluded.unused_leave_amount_override,
          required_hours = excluded.required_hours,
          overtime_amount_override = excluded.overtime_amount_override,
          delay_deduction_override = excluded.delay_deduction_override,
          absent_days_override = excluded.absent_days_override,
          leave_days_override = excluded.leave_days_override,
          half_days_override = excluded.half_days_override,
          penalty_days = excluded.penalty_days,
          manual_deductions_override = excluded.manual_deductions_override,
          manual_bonuses_override = excluded.manual_bonuses_override,
          commissions = excluded.commissions,
          transportation_allowance = excluded.transportation_allowance,
          old_advances = excluded.old_advances,
          previous_dues = excluded.previous_dues,
          external_debts = excluded.external_debts,
          notes = excluded.notes,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at,
          offline_uuid = COALESCE(excluded.offline_uuid, employee_payroll_adjustments.offline_uuid),
          pending_sync = 0
      `);
      const incomingAdjKeys = new Set();
      for (const adj of catalog.employee_payroll_adjustments) {
        incomingAdjKeys.add(`${adj.employee_id}_${adj.month}`);
        if (pendingAdj.ids.has(Number(adj.id)) || (adj.offline_uuid && pendingAdj.uuids.has(String(adj.offline_uuid)))) continue;
        const incUnused = adj.include_unused_leave_payout === null || adj.include_unused_leave_payout === undefined
          ? null
          : ((adj.include_unused_leave_payout === true || adj.include_unused_leave_payout === 1) ? 1 : 0);
        adjStmt.run(
          adj.id,
          adj.employee_id,
          adj.month,
          adj.basic_salary_override ?? null,
          adj.work_days ?? null,
          adj.allowed_leave_days ?? null,
          incUnused,
          adj.unused_leave_amount_override ?? null,
          adj.required_hours ?? null,
          adj.overtime_amount_override ?? null,
          adj.delay_deduction_override ?? null,
          adj.absent_days_override ?? null,
          adj.leave_days_override ?? null,
          adj.half_days_override ?? null,
          Number(adj.penalty_days || 0),
          adj.manual_deductions_override ?? null,
          adj.manual_bonuses_override ?? null,
          Number(adj.commissions || 0),
          Number(adj.transportation_allowance || 0),
          Number(adj.old_advances || 0),
          Number(adj.previous_dues || 0),
          Number(adj.external_debts || 0),
          adj.notes || null,
          adj.updated_by || null,
          adj.updated_at || null,
          adj.offline_uuid || null
        );
      }

      try {
        const localAdjs = sqlite.prepare('SELECT id, employee_id, month, offline_uuid FROM employee_payroll_adjustments').all();
        const delAdjStmt = sqlite.prepare('DELETE FROM employee_payroll_adjustments WHERE id = ?');
        for (const la of localAdjs) {
          const isPending = pendingAdj.ids.has(Number(la.id)) || (la.offline_uuid && pendingAdj.uuids.has(String(la.offline_uuid)));
          if (!isPending && !incomingAdjKeys.has(`${la.employee_id}_${la.month}`)) {
            delAdjStmt.run(la.id);
          }
        }
      } catch {}
    }

    // 15. Tailoring Orders & Tailoring Payments
    if (Array.isArray(catalog.tailoring_orders)) {
      ensureCol('tailoring_orders', 'due_date', 'TEXT');
      ensureCol('tailoring_orders', 'pending_sync', 'INTEGER DEFAULT 1');
      ensureCol('tailoring_payments', 'payment_method', "TEXT DEFAULT 'cash'");
      ensureCol('tailoring_payments', 'offline_uuid', 'TEXT');
      ensureCol('tailoring_payments', 'pending_sync', 'INTEGER DEFAULT 1');

      try {
        const tailTableDef = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='tailoring_orders'").get();
        if (tailTableDef && tailTableDef.sql && /invoice_number\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(tailTableDef.sql)) {
          sqlite.exec(`
            CREATE TABLE tailoring_orders_new (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              invoice_number TEXT NOT NULL,
              customer_name TEXT NOT NULL,
              customer_phone TEXT NOT NULL,
              product_description TEXT NOT NULL,
              measurements TEXT NOT NULL,
              total_amount REAL NOT NULL DEFAULT 0,
              paid_amount REAL NOT NULL DEFAULT 0,
              remaining_amount REAL NOT NULL DEFAULT 0,
              payment_method TEXT NOT NULL DEFAULT 'cash',
              status TEXT NOT NULL DEFAULT 'pending',
              order_date TEXT DEFAULT CURRENT_TIMESTAMP,
              delivery_date TEXT,
              due_date TEXT,
              notes TEXT,
              seller_id INTEGER,
              branch_id INTEGER,
              created_by INTEGER,
              offline_uuid TEXT UNIQUE,
              pending_sync INTEGER DEFAULT 1,
              created_at TEXT DEFAULT CURRENT_TIMESTAMP
            );
            INSERT OR IGNORE INTO tailoring_orders_new SELECT
              id, invoice_number, customer_name, customer_phone, product_description, measurements,
              total_amount, paid_amount, remaining_amount, payment_method, status, order_date,
              delivery_date, due_date, notes, seller_id, branch_id, created_by, offline_uuid, pending_sync, created_at
            FROM tailoring_orders;
            DROP TABLE tailoring_orders;
            ALTER TABLE tailoring_orders_new RENAME TO tailoring_orders;
            CREATE INDEX IF NOT EXISTS idx_tailoring_orders_branch_inv ON tailoring_orders(branch_id, invoice_number);
          `);
        }
      } catch {}

      const pendingTailoring = getPendingSyncTracker('tailoring_order');
      const findTailByUuidStmt = sqlite.prepare('SELECT id FROM tailoring_orders WHERE offline_uuid = ? AND id != ?');
      const tailStmt = sqlite.prepare(`
        INSERT INTO tailoring_orders (
          id, invoice_number, customer_name, customer_phone, product_description, measurements,
          total_amount, paid_amount, remaining_amount, payment_method, status, order_date,
          delivery_date, due_date, notes, seller_id, branch_id, created_by, offline_uuid, pending_sync, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, ?, ?, ?, ?, 0, COALESCE(?, CURRENT_TIMESTAMP))
        ON CONFLICT(id) DO UPDATE SET
          invoice_number = excluded.invoice_number,
          customer_name = excluded.customer_name,
          customer_phone = excluded.customer_phone,
          product_description = excluded.product_description,
          measurements = excluded.measurements,
          total_amount = excluded.total_amount,
          paid_amount = excluded.paid_amount,
          remaining_amount = excluded.remaining_amount,
          payment_method = excluded.payment_method,
          status = excluded.status,
          order_date = COALESCE(excluded.order_date, tailoring_orders.order_date),
          delivery_date = excluded.delivery_date,
          due_date = excluded.due_date,
          notes = excluded.notes,
          seller_id = excluded.seller_id,
          branch_id = excluded.branch_id,
          created_by = excluded.created_by,
          offline_uuid = COALESCE(excluded.offline_uuid, tailoring_orders.offline_uuid),
          pending_sync = 0,
          created_at = COALESCE(excluded.created_at, tailoring_orders.created_at)
      `);

      const incomingTailIds = new Set();
      for (const to of catalog.tailoring_orders) {
        incomingTailIds.add(Number(to.id));
        if (pendingTailoring.ids.has(Number(to.id)) || (to.offline_uuid && pendingTailoring.uuids.has(String(to.offline_uuid)))) continue;
        if (to.offline_uuid) {
          const dupTail = findTailByUuidStmt.get(to.offline_uuid, to.id);
          if (dupTail) {
            sqlite.prepare('DELETE FROM tailoring_payments WHERE tailoring_order_id = ?').run(dupTail.id);
            sqlite.prepare('DELETE FROM tailoring_orders WHERE id = ?').run(dupTail.id);
          }
        }
        tailStmt.run(
          to.id,
          String(to.invoice_number || to.id),
          to.customer_name,
          to.customer_phone,
          to.product_description,
          toSqliteJson(to.measurements),
          Number(to.total_amount || 0),
          Number(to.paid_amount || 0),
          Number(to.remaining_amount || 0),
          to.payment_method || 'cash',
          to.status || 'pending',
          toSqliteTimestamp(to.order_date),
          toSqliteDate(to.delivery_date),
          toSqliteDate(to.due_date),
          to.notes || null,
          to.seller_id || null,
          to.branch_id || 1,
          to.created_by || null,
          to.offline_uuid || null,
          toSqliteTimestamp(to.created_at)
        );
      }

      // Remove tailoring orders deleted/cancelled on Central Server
      try {
        const localTails = sqlite.prepare('SELECT id, offline_uuid FROM tailoring_orders').all();
        const delTpStmt = sqlite.prepare('DELETE FROM tailoring_payments WHERE tailoring_order_id = ?');
        const delTailStmt = sqlite.prepare('DELETE FROM tailoring_orders WHERE id = ?');
        for (const lt of localTails) {
          const isPending = pendingTailoring.ids.has(Number(lt.id)) || (lt.offline_uuid && pendingTailoring.uuids.has(String(lt.offline_uuid)));
          if (!isPending && !incomingTailIds.has(Number(lt.id))) {
            delTpStmt.run(lt.id);
            delTailStmt.run(lt.id);
          }
        }
      } catch {}

      if (Array.isArray(catalog.tailoring_payments)) {
        const pmsByOrder = new Map();
        for (const pm of catalog.tailoring_payments) {
          const oid = Number(pm.tailoring_order_id);
          if (!pmsByOrder.has(oid)) pmsByOrder.set(oid, []);
          pmsByOrder.get(oid).push(pm);
        }
        const delTpByOrderStmt = sqlite.prepare('DELETE FROM tailoring_payments WHERE tailoring_order_id = ?');
        const cleanStaleTpUuidStmt = sqlite.prepare('DELETE FROM tailoring_payments WHERE offline_uuid = ? AND id != ?');
        const tpStmt = sqlite.prepare(`
          INSERT INTO tailoring_payments (id, tailoring_order_id, amount, branch_id, payment_date, is_remainder, payment_method, offline_uuid, pending_sync)
          VALUES (?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, 0)
          ON CONFLICT(id) DO UPDATE SET
            tailoring_order_id = excluded.tailoring_order_id,
            amount = excluded.amount,
            branch_id = excluded.branch_id,
            payment_date = COALESCE(excluded.payment_date, tailoring_payments.payment_date),
            is_remainder = excluded.is_remainder,
            payment_method = excluded.payment_method,
            offline_uuid = COALESCE(excluded.offline_uuid, tailoring_payments.offline_uuid),
            pending_sync = 0
        `);

        for (const to of catalog.tailoring_orders) {
          const oid = Number(to.id);
          if (pendingTailoring.ids.has(oid) || (to.offline_uuid && pendingTailoring.uuids.has(String(to.offline_uuid)))) continue;
          delTpByOrderStmt.run(oid);
          const list = pmsByOrder.get(oid) || [];
          for (const pm of list) {
            if (pm.offline_uuid) cleanStaleTpUuidStmt.run(pm.offline_uuid, pm.id);
            tpStmt.run(
              pm.id,
              oid,
              Number(pm.amount || 0),
              pm.branch_id || 1,
              toSqliteTimestamp(pm.payment_date),
              pm.is_remainder ? 1 : 0,
              pm.payment_method || 'cash',
              pm.offline_uuid || null
            );
          }
        }
      }
    }

    // 16. Alterations
    if (Array.isArray(catalog.alterations)) {
      ensureCol('alterations', 'offline_uuid', 'TEXT');
      ensureCol('alterations', 'order_item_id', 'INTEGER');
      ensureCol('alterations', 'product_size', 'TEXT');
      const pendingAlts = getPendingSyncTracker('alteration');
      const cleanStaleAltUuidStmt = sqlite.prepare('DELETE FROM alterations WHERE offline_uuid = ? AND id != ?');
      const altStmt = sqlite.prepare(`
        INSERT INTO alterations (id, order_id, customer_id, branch_id, description, status, due_date, created_at, inventory_id, offline_uuid, order_item_id, product_size)
        VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          order_id = excluded.order_id,
          customer_id = excluded.customer_id,
          branch_id = excluded.branch_id,
          description = excluded.description,
          status = excluded.status,
          due_date = excluded.due_date,
          inventory_id = excluded.inventory_id,
          offline_uuid = COALESCE(excluded.offline_uuid, alterations.offline_uuid),
          order_item_id = COALESCE(excluded.order_item_id, alterations.order_item_id),
          product_size = COALESCE(excluded.product_size, alterations.product_size)
      `);
      const incomingAltIds = new Set();
      for (const alt of catalog.alterations) {
        incomingAltIds.add(Number(alt.id));
        if (pendingAlts.ids.has(Number(alt.id)) || (alt.offline_uuid && pendingAlts.uuids.has(String(alt.offline_uuid)))) continue;
        if (alt.offline_uuid) cleanStaleAltUuidStmt.run(alt.offline_uuid, alt.id);
        altStmt.run(
          alt.id,
          alt.order_id || null,
          alt.customer_id || null,
          alt.branch_id || 1,
          alt.description || '',
          alt.status || 'pending',
          toSqliteDate(alt.due_date),
          toSqliteTimestamp(alt.created_at),
          alt.inventory_id || null,
          alt.offline_uuid || null,
          alt.order_item_id || null,
          alt.product_size || null
        );
      }
      try {
        const localAlts = sqlite.prepare('SELECT id, offline_uuid FROM alterations').all();
        const delAltStmt = sqlite.prepare('DELETE FROM alterations WHERE id = ?');
        for (const la of localAlts) {
          const isPending = pendingAlts.ids.has(Number(la.id)) || (la.offline_uuid && pendingAlts.uuids.has(String(la.offline_uuid)));
          if (!isPending && !incomingAltIds.has(Number(la.id))) {
            delAltStmt.run(la.id);
          }
        }
      } catch {}
    }

    // 17. Orders, Order Items, Order Payments
    if (Array.isArray(catalog.orders)) {
      ensureCol('orders', 'branch_invoice_number', 'TEXT');
      ensureCol('orders', 'invoice_discount', 'REAL DEFAULT 0');
      ensureCol('orders', 'invoice_discount_type', "TEXT DEFAULT 'amount'");
      ensureCol('orders', 'cash_amount', 'REAL DEFAULT 0');
      ensureCol('orders', 'card_amount', 'REAL DEFAULT 0');
      ensureCol('orders', 'wallet_amount', 'REAL DEFAULT 0');
      ensureCol('orders', 'bank_transfer_amount', 'REAL DEFAULT 0');
      ensureCol('orders', 'customer_credit_amount', 'REAL DEFAULT 0');
      ensureCol('orders', 'wallet_overpayment_amount', 'REAL DEFAULT 0');
      ensureCol('orders', 'payment_splits', 'TEXT');
      ensureCol('orders', 'pending_sync', 'INTEGER DEFAULT 1');
      ensureCol('order_items', 'size', 'TEXT');
      ensureCol('order_payments', 'offline_uuid', 'TEXT');
      ensureCol('order_payments', 'pending_sync', 'INTEGER DEFAULT 1');

      const pendingOrders = getPendingSyncTracker(['order', 'sale']);
      try {
        const localPendingOrds = sqlite.prepare('SELECT id, offline_uuid FROM orders WHERE pending_sync = 1').all();
        for (const lo of localPendingOrds) {
          if (lo.id) pendingOrders.ids.add(Number(lo.id));
          if (lo.offline_uuid) pendingOrders.uuids.add(String(lo.offline_uuid));
        }
      } catch {}
      const findOrdByUuidStmt = sqlite.prepare('SELECT id FROM orders WHERE offline_uuid = ? AND id != ?');
      const ordStmt = sqlite.prepare(`
        INSERT INTO orders (
          id, customer_id, seller_id, order_date, total_amount, paid_amount, change_amount,
          status, branch_id, payment_method, total_cost_price, profit,
          invoice_discount, invoice_discount_type, branch_invoice_number,
          cash_amount, card_amount, wallet_amount, bank_transfer_amount, customer_credit_amount, wallet_overpayment_amount, payment_splits,
          offline_uuid, order_source, pending_sync
        )
        VALUES (?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
        ON CONFLICT(id) DO UPDATE SET
          customer_id = excluded.customer_id,
          seller_id = excluded.seller_id,
          order_date = COALESCE(excluded.order_date, orders.order_date),
          total_amount = excluded.total_amount,
          paid_amount = excluded.paid_amount,
          change_amount = excluded.change_amount,
          status = excluded.status,
          branch_id = excluded.branch_id,
          payment_method = excluded.payment_method,
          total_cost_price = excluded.total_cost_price,
          profit = excluded.profit,
          invoice_discount = excluded.invoice_discount,
          invoice_discount_type = excluded.invoice_discount_type,
          branch_invoice_number = excluded.branch_invoice_number,
          cash_amount = excluded.cash_amount,
          card_amount = excluded.card_amount,
          wallet_amount = excluded.wallet_amount,
          bank_transfer_amount = excluded.bank_transfer_amount,
          customer_credit_amount = excluded.customer_credit_amount,
          wallet_overpayment_amount = excluded.wallet_overpayment_amount,
          payment_splits = excluded.payment_splits,
          offline_uuid = COALESCE(excluded.offline_uuid, orders.offline_uuid),
          order_source = excluded.order_source,
          pending_sync = 0
      `);

      for (const ord of catalog.orders) {
        if (pendingOrders.ids.has(Number(ord.id)) || (ord.offline_uuid && pendingOrders.uuids.has(String(ord.offline_uuid)))) continue;
        if (ord.offline_uuid) {
          const dupOrd = findOrdByUuidStmt.get(ord.offline_uuid, ord.id);
          if (dupOrd) {
            try { sqlite.prepare('DELETE FROM order_items WHERE order_id = ?').run(dupOrd.id); } catch {}
            try { sqlite.prepare('DELETE FROM order_payments WHERE order_id = ?').run(dupOrd.id); } catch {}
            try { sqlite.prepare('UPDATE returns SET order_id = ? WHERE order_id = ?').run(ord.id, dupOrd.id); } catch {}
            try { sqlite.prepare('UPDATE alterations SET order_id = ? WHERE order_id = ?').run(ord.id, dupOrd.id); } catch {}
            sqlite.prepare('DELETE FROM orders WHERE id = ?').run(dupOrd.id);
          }
        }
        ordStmt.run(
          ord.id,
          ord.customer_id || null,
          ord.seller_id || null,
          toSqliteTimestamp(ord.order_date),
          Number(ord.total_amount || 0),
          Number(ord.paid_amount || 0),
          Number(ord.change_amount || 0),
          ord.status || 'completed',
          ord.branch_id || 1,
          ord.payment_method || 'cash',
          Number(ord.total_cost_price || 0),
          Number(ord.profit || 0),
          Number(ord.invoice_discount || 0),
          ord.invoice_discount_type || 'amount',
          ord.branch_invoice_number !== null && ord.branch_invoice_number !== undefined ? String(ord.branch_invoice_number) : null,
          Number(ord.cash_amount || 0),
          Number(ord.card_amount || 0),
          Number(ord.wallet_amount || 0),
          Number(ord.bank_transfer_amount || 0),
          Number(ord.customer_credit_amount || 0),
          Number(ord.wallet_overpayment_amount || 0),
          toSqliteJson(ord.payment_splits),
          ord.offline_uuid || null,
          ord.order_source || 'pos'
        );
      }

      if (Array.isArray(catalog.order_items)) {
        const itemsByOrder = new Map();
        for (const oi of catalog.order_items) {
          const oid = Number(oi.order_id);
          if (!itemsByOrder.has(oid)) itemsByOrder.set(oid, []);
          itemsByOrder.get(oid).push(oi);
        }
        const delOiStmt = sqlite.prepare('DELETE FROM order_items WHERE order_id = ?');
        const oiStmt = sqlite.prepare(`
          INSERT INTO order_items (id, order_id, inventory_id, quantity, price_at_time, discount, discount_type, size)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            order_id = excluded.order_id,
            inventory_id = excluded.inventory_id,
            quantity = excluded.quantity,
            price_at_time = excluded.price_at_time,
            discount = excluded.discount,
            discount_type = excluded.discount_type,
            size = excluded.size
        `);
        for (const ord of catalog.orders) {
          const oid = Number(ord.id);
          if (pendingOrders.ids.has(oid) || (ord.offline_uuid && pendingOrders.uuids.has(String(ord.offline_uuid)))) continue;
          delOiStmt.run(oid);
          const list = itemsByOrder.get(oid) || [];
          for (const oi of list) {
            oiStmt.run(
              oi.id,
              oid,
              oi.inventory_id || null,
              Number(oi.quantity || 1),
              Number(oi.price_at_time || 0),
              Number(oi.discount || 0),
              oi.discount_type || 'amount',
              oi.size || null
            );
          }
        }
      }

      if (Array.isArray(catalog.order_payments)) {
        const pmsByOrder = new Map();
        for (const op of catalog.order_payments) {
          const oid = Number(op.order_id);
          if (!pmsByOrder.has(oid)) pmsByOrder.set(oid, []);
          pmsByOrder.get(oid).push(op);
        }
        const delOpStmt = sqlite.prepare('DELETE FROM order_payments WHERE order_id = ?');
        const cleanStaleOpUuidStmt = sqlite.prepare('DELETE FROM order_payments WHERE offline_uuid = ? AND id != ?');
        const opStmt = sqlite.prepare(`
          INSERT INTO order_payments (id, order_id, amount, payment_method, payment_date, branch_id, seller_id, notes, offline_uuid, pending_sync)
          VALUES (?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, ?, 0)
          ON CONFLICT(id) DO UPDATE SET
            order_id = excluded.order_id,
            amount = excluded.amount,
            payment_method = excluded.payment_method,
            payment_date = COALESCE(excluded.payment_date, order_payments.payment_date),
            branch_id = excluded.branch_id,
            seller_id = excluded.seller_id,
            notes = excluded.notes,
            offline_uuid = COALESCE(excluded.offline_uuid, order_payments.offline_uuid),
            pending_sync = 0
        `);
        for (const ord of catalog.orders) {
          const oid = Number(ord.id);
          if (pendingOrders.ids.has(oid) || (ord.offline_uuid && pendingOrders.uuids.has(String(ord.offline_uuid)))) continue;
          delOpStmt.run(oid);
          const list = pmsByOrder.get(oid) || [];
          for (const op of list) {
            if (op.offline_uuid) cleanStaleOpUuidStmt.run(op.offline_uuid, op.id);
            opStmt.run(
              op.id,
              oid,
              Number(op.amount || 0),
              op.payment_method || 'cash',
              toSqliteTimestamp(op.payment_date),
              op.branch_id || 1,
              op.seller_id || null,
              op.notes || null,
              op.offline_uuid || null
            );
          }
        }
      }
    }

    // 18. Returns & Return Items
    if (Array.isArray(catalog.returns)) {
      ensureCol('returns', 'refund_method', "TEXT DEFAULT 'cash'");
      ensureCol('returns', 'pending_sync', 'INTEGER DEFAULT 1');
      ensureCol('return_items', 'size', 'TEXT');
      ensureCol('return_items', 'discount', 'REAL DEFAULT 0');
      ensureCol('return_items', 'discount_type', "TEXT DEFAULT 'amount'");

      const pendingReturns = getPendingSyncTracker('return');
      const findRetByUuidStmt = sqlite.prepare('SELECT id FROM returns WHERE offline_uuid = ? AND id != ?');
      const retStmt = sqlite.prepare(`
        INSERT INTO returns (id, order_id, return_date, total_return_amount, reason, seller_id, branch_id, refund_method, offline_uuid, pending_sync)
        VALUES (?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, ?, ?, ?, 0)
        ON CONFLICT(id) DO UPDATE SET
          order_id = excluded.order_id,
          return_date = COALESCE(excluded.return_date, returns.return_date),
          total_return_amount = excluded.total_return_amount,
          reason = excluded.reason,
          seller_id = excluded.seller_id,
          branch_id = excluded.branch_id,
          refund_method = excluded.refund_method,
          offline_uuid = COALESCE(excluded.offline_uuid, returns.offline_uuid),
          pending_sync = 0
      `);

      for (const ret of catalog.returns) {
        if (pendingReturns.ids.has(Number(ret.id)) || (ret.offline_uuid && pendingReturns.uuids.has(String(ret.offline_uuid)))) continue;
        if (ret.offline_uuid) {
          const dupRet = findRetByUuidStmt.get(ret.offline_uuid, ret.id);
          if (dupRet) {
            try { sqlite.prepare('DELETE FROM return_items WHERE return_id = ?').run(dupRet.id); } catch {}
            sqlite.prepare('DELETE FROM returns WHERE id = ?').run(dupRet.id);
          }
        }
        retStmt.run(
          ret.id,
          ret.order_id || null,
          toSqliteTimestamp(ret.return_date),
          Number(ret.total_return_amount || 0),
          ret.reason || null,
          ret.seller_id || null,
          ret.branch_id || 1,
          ret.refund_method || 'cash',
          ret.offline_uuid || null
        );
      }

      if (Array.isArray(catalog.return_items)) {
        const riByRet = new Map();
        for (const ri of catalog.return_items) {
          const rid = Number(ri.return_id);
          if (!riByRet.has(rid)) riByRet.set(rid, []);
          riByRet.get(rid).push(ri);
        }
        const delRiStmt = sqlite.prepare('DELETE FROM return_items WHERE return_id = ?');
        const riStmt = sqlite.prepare(`
          INSERT INTO return_items (id, return_id, inventory_id, quantity, price_at_time, size, discount, discount_type)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            return_id = excluded.return_id,
            inventory_id = excluded.inventory_id,
            quantity = excluded.quantity,
            price_at_time = excluded.price_at_time,
            size = excluded.size,
            discount = excluded.discount,
            discount_type = excluded.discount_type
        `);
        for (const ret of catalog.returns) {
          const rid = Number(ret.id);
          if (pendingReturns.ids.has(rid) || (ret.offline_uuid && pendingReturns.uuids.has(String(ret.offline_uuid)))) continue;
          delRiStmt.run(rid);
          const list = riByRet.get(rid) || [];
          for (const ri of list) {
            riStmt.run(
              ri.id,
              rid,
              ri.inventory_id || null,
              Number(ri.quantity || 1),
              Number(ri.price_at_time || 0),
              ri.size || null,
              Number(ri.discount || 0),
              ri.discount_type || 'amount'
            );
          }
        }
      }
    }

    // 19. Rentals & Rental Payments
    if (Array.isArray(catalog.rentals)) {
      ensureCol('rentals', 'deposit', 'REAL DEFAULT 0');
      ensureCol('rentals', 'remaining', 'REAL DEFAULT 0');
      ensureCol('rentals', 'national_id', 'TEXT');
      ensureCol('rentals', 'id_card_guarantee', 'INTEGER DEFAULT 0');
      ensureCol('rentals', 'sale_order_id', 'INTEGER');
      ensureCol('rentals', 'actual_pickup_date', 'TEXT');
      ensureCol('rentals', 'is_prepared', 'INTEGER DEFAULT 0');
      ensureCol('rentals', 'prepared_at', 'TEXT');
      ensureCol('rentals', 'prepared_by', 'INTEGER');
      ensureCol('rentals', 'prep_notes', 'TEXT');
      ensureCol('rentals', 'cash_amount', 'REAL DEFAULT 0');
      ensureCol('rentals', 'card_amount', 'REAL DEFAULT 0');
      ensureCol('rentals', 'wallet_amount', 'REAL DEFAULT 0');
      ensureCol('rentals', 'bank_transfer_amount', 'REAL DEFAULT 0');
      ensureCol('rentals', 'customer_credit_amount', 'REAL DEFAULT 0');
      ensureCol('rentals', 'wallet_overpayment_amount', 'REAL DEFAULT 0');
      ensureCol('rentals', 'payment_splits', 'TEXT');
      ensureCol('rentals', 'custom_items', 'TEXT');
      ensureCol('rentals', 'pending_sync', 'INTEGER DEFAULT 1');
      ensureCol('rental_payments', 'offline_uuid', 'TEXT');
      ensureCol('rental_payments', 'pending_sync', 'INTEGER DEFAULT 1');

      const pendingRentals = getPendingSyncTracker(['rental', 'rental_status']);
      try {
        const localPendingRents = sqlite.prepare('SELECT id, offline_uuid FROM rentals WHERE pending_sync = 1').all();
        for (const lr of localPendingRents) {
          if (lr.id) pendingRentals.ids.add(Number(lr.id));
          if (lr.offline_uuid) pendingRentals.uuids.add(String(lr.offline_uuid));
        }
      } catch {}
      const findRentByUuidStmt = sqlite.prepare('SELECT id FROM rentals WHERE offline_uuid = ? AND id != ?');
      const rentStmt = sqlite.prepare(`
        INSERT INTO rentals (
          id, customer_id, inventory_id, rental_inventory_id, seller_id, branch_id,
          booking_date, pickup_date, return_date, actual_return_date, actual_pickup_date,
          total_price, deposit_amount, deposit, paid_amount, remaining_amount, remaining,
          status, notes, daily_fine, fine_amount, payment_method, national_id, id_card_guarantee,
          sale_order_id, offline_uuid, rental_group_uuid, is_prepared, prepared_at, prepared_by, prep_notes,
          cash_amount, card_amount, wallet_amount, bank_transfer_amount, customer_credit_amount, wallet_overpayment_amount, payment_splits, custom_items, pending_sync
        )
        VALUES (
          ?, ?, ?, ?, ?, ?,
          COALESCE(?, CURRENT_DATE), ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, 0
        )
        ON CONFLICT(id) DO UPDATE SET
          customer_id = excluded.customer_id,
          inventory_id = excluded.inventory_id,
          rental_inventory_id = excluded.rental_inventory_id,
          seller_id = excluded.seller_id,
          branch_id = excluded.branch_id,
          booking_date = COALESCE(excluded.booking_date, rentals.booking_date),
          pickup_date = excluded.pickup_date,
          return_date = excluded.return_date,
          actual_return_date = excluded.actual_return_date,
          actual_pickup_date = excluded.actual_pickup_date,
          total_price = excluded.total_price,
          deposit_amount = excluded.deposit_amount,
          deposit = excluded.deposit,
          paid_amount = excluded.paid_amount,
          remaining_amount = excluded.remaining_amount,
          remaining = excluded.remaining,
          status = excluded.status,
          notes = excluded.notes,
          daily_fine = excluded.daily_fine,
          fine_amount = excluded.fine_amount,
          payment_method = excluded.payment_method,
          national_id = excluded.national_id,
          id_card_guarantee = excluded.id_card_guarantee,
          sale_order_id = excluded.sale_order_id,
          offline_uuid = COALESCE(excluded.offline_uuid, rentals.offline_uuid),
          rental_group_uuid = excluded.rental_group_uuid,
          is_prepared = excluded.is_prepared,
          prepared_at = excluded.prepared_at,
          prepared_by = excluded.prepared_by,
          prep_notes = excluded.prep_notes,
          cash_amount = excluded.cash_amount,
          card_amount = excluded.card_amount,
          wallet_amount = excluded.wallet_amount,
          bank_transfer_amount = excluded.bank_transfer_amount,
          customer_credit_amount = excluded.customer_credit_amount,
          wallet_overpayment_amount = excluded.wallet_overpayment_amount,
          payment_splits = excluded.payment_splits,
          custom_items = excluded.custom_items,
          pending_sync = 0
      `);

      for (const r of catalog.rentals) {
        if (pendingRentals.ids.has(Number(r.id)) || (r.offline_uuid && pendingRentals.uuids.has(String(r.offline_uuid)))) continue;
        if (r.offline_uuid) {
          const dupR = findRentByUuidStmt.get(r.offline_uuid, r.id);
          if (dupR) {
            try { sqlite.prepare('DELETE FROM rental_payments WHERE rental_id = ?').run(dupR.id); } catch {}
            sqlite.prepare('DELETE FROM rentals WHERE id = ?').run(dupR.id);
          }
        }
        const depVal = Number(r.deposit ?? r.deposit_amount ?? 0);
        const remVal = Number(r.remaining ?? r.remaining_amount ?? 0);
        rentStmt.run(
          r.id,
          r.customer_id || null,
          r.inventory_id || null,
          r.rental_inventory_id || null,
          r.seller_id || null,
          r.branch_id || 1,
          toSqliteDate(r.booking_date),
          toSqliteDate(r.pickup_date) || toSqliteDate(new Date()),
          toSqliteDate(r.return_date) || toSqliteDate(new Date()),
          toSqliteDate(r.actual_return_date),
          toSqliteTimestamp(r.actual_pickup_date),
          Number(r.total_price || 0),
          depVal,
          depVal,
          Number(r.paid_amount || 0),
          remVal,
          remVal,
          r.status || 'booked',
          r.notes || null,
          Number(r.daily_fine ?? 50),
          Number(r.fine_amount || 0),
          r.payment_method || 'cash',
          r.national_id || null,
          r.id_card_guarantee ? 1 : 0,
          r.sale_order_id || null,
          r.offline_uuid || null,
          r.rental_group_uuid || null,
          r.is_prepared ? 1 : 0,
          toSqliteTimestamp(r.prepared_at),
          r.prepared_by || null,
          r.prep_notes || null,
          Number(r.cash_amount || 0),
          Number(r.card_amount || 0),
          Number(r.wallet_amount || 0),
          Number(r.bank_transfer_amount || 0),
          Number(r.customer_credit_amount || 0),
          Number(r.wallet_overpayment_amount || 0),
          toSqliteJson(r.payment_splits),
          toSqliteJson(r.custom_items)
        );
      }

      if (Array.isArray(catalog.rental_payments)) {
        const pmsByRental = new Map();
        for (const rp of catalog.rental_payments) {
          const rid = Number(rp.rental_id);
          if (!pmsByRental.has(rid)) pmsByRental.set(rid, []);
          pmsByRental.get(rid).push(rp);
        }
        const delRpStmt = sqlite.prepare('DELETE FROM rental_payments WHERE rental_id = ?');
        const cleanStaleRpUuidStmt = sqlite.prepare('DELETE FROM rental_payments WHERE offline_uuid = ? AND id != ?');
        const rpStmt = sqlite.prepare(`
          INSERT INTO rental_payments (id, rental_id, amount, payment_method, payment_date, branch_id, seller_id, notes, offline_uuid, pending_sync)
          VALUES (?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, ?, 0)
          ON CONFLICT(id) DO UPDATE SET
            rental_id = excluded.rental_id,
            amount = excluded.amount,
            payment_method = excluded.payment_method,
            payment_date = COALESCE(excluded.payment_date, rental_payments.payment_date),
            branch_id = excluded.branch_id,
            seller_id = excluded.seller_id,
            notes = excluded.notes,
            offline_uuid = COALESCE(excluded.offline_uuid, rental_payments.offline_uuid),
            pending_sync = 0
        `);
        for (const r of catalog.rentals) {
          const rid = Number(r.id);
          if (pendingRentals.ids.has(rid) || (r.offline_uuid && pendingRentals.uuids.has(String(r.offline_uuid)))) continue;
          delRpStmt.run(rid);
          const list = pmsByRental.get(rid) || [];
          for (const rp of list) {
            if (rp.offline_uuid) cleanStaleRpUuidStmt.run(rp.offline_uuid, rp.id);
            rpStmt.run(
              rp.id,
              rid,
              Number(rp.amount || 0),
              rp.payment_method || 'cash',
              toSqliteTimestamp(rp.payment_date),
              rp.branch_id || 1,
              rp.seller_id || null,
              rp.notes || null,
              rp.offline_uuid || null
            );
          }
        }
      }
    }

    // 20. Supplier Transactions & Supply Records
    const pendingSupOps = getPendingSyncTracker(['supplier_transaction', 'product', 'inventory']);
    const hasPendingSupOps = pendingSupOps.ids.size > 0 || pendingSupOps.uuids.size > 0;

    if (Array.isArray(catalog.supplier_transactions) && !hasPendingSupOps) {
      ensureCol('supplier_transactions', 'payment_method', "TEXT DEFAULT 'cash'");
      ensureCol('supplier_transactions', 'paid_from_drawer', 'INTEGER DEFAULT 1');
      ensureCol('supplier_transactions', 'branch_id', 'INTEGER');

      const stStmt = sqlite.prepare(`
        INSERT INTO supplier_transactions (id, supplier_id, branch_id, transaction_type, amount, payment_method, paid_from_drawer, transaction_date, notes, purchase_batch_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          supplier_id = excluded.supplier_id,
          branch_id = excluded.branch_id,
          transaction_type = excluded.transaction_type,
          amount = excluded.amount,
          payment_method = excluded.payment_method,
          paid_from_drawer = excluded.paid_from_drawer,
          transaction_date = COALESCE(excluded.transaction_date, supplier_transactions.transaction_date),
          notes = excluded.notes,
          purchase_batch_id = excluded.purchase_batch_id
      `);
      const incomingStIds = new Set();
      for (const st of catalog.supplier_transactions) {
        incomingStIds.add(Number(st.id));
        const syncMatch = String(st.notes || '').match(/\[SYNC-([^\]]+)\]/);
        if (syncMatch) {
          try {
            sqlite.prepare('DELETE FROM supplier_transactions WHERE notes LIKE ? AND id != ?').run(`%${syncMatch[0]}%`, st.id);
          } catch {}
        }
        stStmt.run(
          st.id,
          st.supplier_id || null,
          st.branch_id || null,
          st.transaction_type || 'payment',
          Number(st.amount || 0),
          st.payment_method || 'cash',
          st.paid_from_drawer === false || st.paid_from_drawer === 0 ? 0 : 1,
          toSqliteTimestamp(st.transaction_date),
          st.notes || null,
          st.purchase_batch_id || null
        );
      }
      try {
        const localSts = sqlite.prepare('SELECT id FROM supplier_transactions').all();
        const delStStmt = sqlite.prepare('DELETE FROM supplier_transactions WHERE id = ?');
        for (const lst of localSts) {
          if (!incomingStIds.has(Number(lst.id))) {
            delStStmt.run(lst.id);
          }
        }
      } catch {}
    }

    if (Array.isArray(catalog.supply_records) && !hasPendingSupOps) {
      ensureCol('supply_records', 'supplier_transaction_id', 'INTEGER');
      const srStmt = sqlite.prepare(`
        INSERT INTO supply_records (id, supplier_id, inventory_id, branch_id, quantity, supply_date, cost_price, notes, purchase_batch_id, supplier_transaction_id)
        VALUES (?, ?, ?, ?, ?, COALESCE(?, CURRENT_DATE), ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          supplier_id = excluded.supplier_id,
          inventory_id = excluded.inventory_id,
          branch_id = excluded.branch_id,
          quantity = excluded.quantity,
          supply_date = COALESCE(excluded.supply_date, supply_records.supply_date),
          cost_price = excluded.cost_price,
          notes = excluded.notes,
          purchase_batch_id = excluded.purchase_batch_id,
          supplier_transaction_id = excluded.supplier_transaction_id
      `);
      const incomingSrIds = new Set();
      for (const sr of catalog.supply_records) {
        incomingSrIds.add(Number(sr.id));
        srStmt.run(
          sr.id,
          sr.supplier_id || null,
          sr.inventory_id || null,
          sr.branch_id || 1,
          Number(sr.quantity || 0),
          toSqliteDate(sr.supply_date),
          Number(sr.cost_price || 0),
          sr.notes || null,
          sr.purchase_batch_id || null,
          sr.supplier_transaction_id || null
        );
      }
      try {
        const localSrs = sqlite.prepare('SELECT id FROM supply_records').all();
        const delSrStmt = sqlite.prepare('DELETE FROM supply_records WHERE id = ?');
        for (const lsr of localSrs) {
          if (!incomingSrIds.has(Number(lsr.id))) {
            delSrStmt.run(lsr.id);
          }
        }
      } catch {}
    }

    // 21. Worn Products
    if (Array.isArray(catalog.worn_products)) {
      ensureCol('worn_products', 'occurred_at', 'TEXT');
      ensureCol('worn_products', 'reported_by', 'INTEGER');
      ensureCol('worn_products', 'status', "TEXT DEFAULT 'reported'");
      ensureCol('worn_products', 'pending_sync', 'INTEGER DEFAULT 1');
      ensureCol('worn_products', 'color_name', 'TEXT');
      ensureCol('worn_products', 'size_name', 'TEXT');
      ensureCol('worn_products', 'sizes_data', 'TEXT');
      ensureCol('worn_products', 'deduct_stock', 'INTEGER DEFAULT 1');

      const pendingWorn = getPendingSyncTracker('worn_product');
      const cleanStaleWpStmt = sqlite.prepare('DELETE FROM worn_products WHERE offline_uuid = ? AND id != ?');
      const wpStmt = sqlite.prepare(`
        INSERT INTO worn_products (
          id, product_type, inventory_id, rental_inventory_id, branch_id, quantity,
          condition, reason, estimated_loss, notes, reported_by, occurred_at, status,
          created_by, created_at, offline_uuid, pending_sync, color_name, size_name, sizes_data, deduct_stock
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_DATE), ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, 0, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          product_type = excluded.product_type,
          inventory_id = excluded.inventory_id,
          rental_inventory_id = excluded.rental_inventory_id,
          branch_id = excluded.branch_id,
          quantity = excluded.quantity,
          condition = excluded.condition,
          reason = excluded.reason,
          estimated_loss = excluded.estimated_loss,
          notes = excluded.notes,
          reported_by = excluded.reported_by,
          occurred_at = COALESCE(excluded.occurred_at, worn_products.occurred_at),
          status = excluded.status,
          offline_uuid = COALESCE(excluded.offline_uuid, worn_products.offline_uuid),
          color_name = excluded.color_name,
          size_name = excluded.size_name,
          sizes_data = excluded.sizes_data,
          deduct_stock = excluded.deduct_stock,
          pending_sync = 0
      `);
      for (const wp of catalog.worn_products) {
        if (pendingWorn.ids.has(Number(wp.id)) || (wp.offline_uuid && pendingWorn.uuids.has(String(wp.offline_uuid)))) continue;
        if (wp.offline_uuid) cleanStaleWpStmt.run(wp.offline_uuid, wp.id);
        wpStmt.run(
          wp.id,
          wp.product_type || 'sales',
          wp.inventory_id || null,
          wp.rental_inventory_id || null,
          wp.branch_id || 1,
          Number(wp.quantity || 1),
          wp.condition || 'worn',
          wp.reason || null,
          Number(wp.estimated_loss || 0),
          wp.notes || null,
          wp.reported_by || null,
          toSqliteDate(wp.occurred_at),
          wp.status || 'recorded',
          wp.created_by ?? wp.reported_by ?? null,
          toSqliteTimestamp(wp.created_at),
          wp.offline_uuid || null,
          wp.color_name || null,
          wp.size_name || null,
          toSqliteJson(wp.sizes_data),
          wp.deduct_stock === false || wp.deduct_stock === 0 ? 0 : 1
        );
      }
    }

    // 22. Stock Transfers
    if (Array.isArray(catalog.stock_transfers)) {
      ensureCol('stock_transfers', 'updated_at', 'TEXT');
      ensureCol('stock_transfers', 'sizes_data', 'TEXT');
      ensureCol('stock_transfers', 'created_by', 'INTEGER');
      ensureCol('stock_transfers', 'sender_id', 'INTEGER');
      ensureCol('stock_transfers', 'received_by', 'INTEGER');
      ensureCol('stock_transfers', 'sender_name', 'TEXT');
      ensureCol('stock_transfers', 'received_by_name', 'TEXT');
      ensureCol('stock_transfers', 'created_by_name', 'TEXT');
      ensureCol('stock_transfers', 'notes', 'TEXT');
      ensureCol('stock_transfers', 'priority', "TEXT DEFAULT 'normal'");
      ensureCol('stock_transfers', 'offline_uuid', 'TEXT');

      const pendingTransfers = getPendingSyncTracker('stock_transfer');
      const cleanStaleTrUuidStmt = sqlite.prepare('DELETE FROM stock_transfers WHERE offline_uuid = ? AND id != ?');
      const trStmt = sqlite.prepare(`
        INSERT INTO stock_transfers (
          id, inventory_id, from_branch_id, to_branch_id, quantity, transfer_date,
          status, updated_at, sizes_data, created_by, sender_id, received_by,
          sender_name, received_by_name, created_by_name, notes, priority, offline_uuid
        )
        VALUES (?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          inventory_id = excluded.inventory_id,
          from_branch_id = excluded.from_branch_id,
          to_branch_id = excluded.to_branch_id,
          quantity = excluded.quantity,
          transfer_date = COALESCE(excluded.transfer_date, stock_transfers.transfer_date),
          status = excluded.status,
          updated_at = excluded.updated_at,
          sizes_data = excluded.sizes_data,
          created_by = excluded.created_by,
          sender_id = excluded.sender_id,
          received_by = excluded.received_by,
          sender_name = excluded.sender_name,
          received_by_name = excluded.received_by_name,
          created_by_name = excluded.created_by_name,
          notes = excluded.notes,
          priority = excluded.priority,
          offline_uuid = COALESCE(excluded.offline_uuid, stock_transfers.offline_uuid)
      `);
      const incomingTrIds = new Set();
      for (const tr of catalog.stock_transfers) {
        incomingTrIds.add(Number(tr.id));
        if (pendingTransfers.ids.has(Number(tr.id)) || (tr.offline_uuid && pendingTransfers.uuids.has(String(tr.offline_uuid)))) continue;
        if (tr.offline_uuid) cleanStaleTrUuidStmt.run(tr.offline_uuid, tr.id);
        trStmt.run(
          tr.id,
          tr.inventory_id || null,
          tr.from_branch_id || null,
          tr.to_branch_id || null,
          Number(tr.quantity || 0),
          toSqliteTimestamp(tr.transfer_date),
          tr.status || 'completed',
          toSqliteTimestamp(tr.updated_at),
          toSqliteJson(tr.sizes_data),
          tr.created_by || null,
          tr.sender_id || null,
          tr.received_by || null,
          tr.sender_name || null,
          tr.received_by_name || null,
          tr.created_by_name || null,
          tr.notes || null,
          tr.priority || 'normal',
          tr.offline_uuid || null
        );
      }
      try {
        const localTrs = sqlite.prepare('SELECT id, offline_uuid FROM stock_transfers').all();
        const delTrStmt = sqlite.prepare('DELETE FROM stock_transfers WHERE id = ?');
        for (const ltr of localTrs) {
          const isPending = pendingTransfers.ids.has(Number(ltr.id)) || (ltr.offline_uuid && pendingTransfers.uuids.has(String(ltr.offline_uuid)));
          if (!isPending && !incomingTrIds.has(Number(ltr.id))) {
            delTrStmt.run(ltr.id);
          }
        }
      } catch {}
    }

    const importedAt = new Date().toISOString();
    lastCatalogImportedAt = importedAt;

    return {
      ok: true,
      imported_at: importedAt,
      counts: {
        users: catalog.users?.length || 0,
        inventory: catalog.inventory?.length || 0,
        customers: catalog.customers?.length || 0,
        branches: catalog.branches?.length || 0,
        expenses: catalog.expenses?.length || 0,
        orders: catalog.orders?.length || 0,
        rentals: catalog.rentals?.length || 0,
        tailoring_orders: catalog.tailoring_orders?.length || 0,
      }
    };
  };

  if ((!targetSqlite || targetSqlite === db.sqlite) && typeof db.transaction === 'function') {
    return await db.transaction(async (tx) => {
      const activeSqlite = tx.sqlite || baseSqlite;
      return executeImport(activeSqlite);
    });
  }

  baseSqlite.exec('BEGIN IMMEDIATE;');
  try {
    const res = executeImport(baseSqlite);
    baseSqlite.exec('COMMIT;');
    return res;
  } catch (err) {
    try { baseSqlite.exec('ROLLBACK;'); } catch {}
    console.error('Failed to import catalog into branch SQLite:', err);
    throw err;
  }
}

async function pullCatalogFromCentral() {
  if (!config.SYNC_SERVER_URL) {
    return { ok: false, error: 'SYNC_SERVER_URL is not configured' };
  }

  const url = `${config.SYNC_SERVER_URL}/api/sync/catalog?branch_id=${config.BRANCH_ID || ''}`;
  console.log(`[Sync] Pulling latest catalog from central: ${url}`);
  const response = await fetchWithTimeout(url, {
    method: 'GET',
    headers: {
      'Accept': 'application/json',
      ...(config.SYNC_API_KEY ? { 'x-sync-key': config.SYNC_API_KEY } : {}),
    },
  }, 25000);

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Catalog pull failed (${response.status}): ${errText.slice(0, 300)}`);
  }

  const catalog = await response.json();
  const importResult = await importCatalogIntoBranch(catalog);
  if (catalog?.timestamp) {
    lastTransfersDeltaAt = catalog.timestamp;
  }
  console.log(`[Sync] Successfully imported catalog at ${importResult.imported_at}:`, importResult.counts);

  return importResult;
}

async function exportTransfersDelta(since = null) {
  const serverTime = new Date().toISOString();
  let transfersRes;
  if (since && !Number.isNaN(Date.parse(since))) {
    // 30s safety window for clock skew / uncommitted inflight transactions
    const safeSince = new Date(Date.parse(since) - 30000).toISOString();
    transfersRes = await db.query(
      `SELECT id, inventory_id, from_branch_id, to_branch_id, quantity, transfer_date, status, updated_at,
              sizes_data, created_by, sender_id, received_by, sender_name, received_by_name, created_by_name,
              notes, COALESCE(priority, 'normal') AS priority, offline_uuid
       FROM stock_transfers
       WHERE COALESCE(updated_at, transfer_date) >= $1::timestamptz
       ORDER BY COALESCE(updated_at, transfer_date) DESC, id DESC
       LIMIT 200`,
      [safeSince]
    );
  } else {
    transfersRes = await db.query(
      `SELECT id, inventory_id, from_branch_id, to_branch_id, quantity, transfer_date, status, updated_at,
              sizes_data, created_by, sender_id, received_by, sender_name, received_by_name, created_by_name,
              notes, COALESCE(priority, 'normal') AS priority, offline_uuid
       FROM stock_transfers
       ORDER BY COALESCE(updated_at, transfer_date) DESC, id DESC
       LIMIT 100`
    );
  }

  const transfers = transfersRes.rows || [];
  const invIds = Array.from(new Set(transfers.map((t) => Number(t.inventory_id)).filter((id) => Number.isInteger(id) && id > 0)));
  let inventoryBranches = [];
  let inventorySizes = [];
  if (invIds.length > 0) {
    const [ibRes, isRes] = await Promise.all([
      db.query(
        'SELECT inventory_id, branch_id, stock_level FROM inventory_branches WHERE inventory_id = ANY($1::int[])',
        [invIds]
      ),
      db.query(
        'SELECT id, inventory_id, size_id, size_name, color_name, barcode, stock_level, branch_id FROM inventory_sizes WHERE inventory_id = ANY($1::int[])',
        [invIds]
      ),
    ]);
    inventoryBranches = ibRes.rows || [];
    inventorySizes = isRes.rows || [];
  }

  return {
    server_time: serverTime,
    stock_transfers: transfers,
    inventory_branches: inventoryBranches,
    inventory_sizes: inventorySizes,
  };
}

async function importTransfersDeltaIntoBranch(delta, targetSqlite = null) {
  const baseSqlite = targetSqlite || db.sqlite;
  if (!baseSqlite || !delta) return { ok: false, updated: 0 };

  const transfers = Array.isArray(delta.stock_transfers) ? delta.stock_transfers : [];
  const invBranches = Array.isArray(delta.inventory_branches) ? delta.inventory_branches : [];
  const invSizes = Array.isArray(delta.inventory_sizes) ? delta.inventory_sizes : [];

  if (transfers.length === 0 && invBranches.length === 0 && invSizes.length === 0) {
    return { ok: true, updated: 0 };
  }

  const toTs = (val) => {
    if (val === null || val === undefined || val === '') return null;
    if (val instanceof Date) return val.toISOString();
    return String(val);
  };
  const toJson = (val) => {
    if (val === null || val === undefined) return null;
    if (typeof val === 'string') return val;
    try { return JSON.stringify(val); } catch { return null; }
  };

  const applyDelta = (sqlite) => {
    const pendingTransferIds = new Set();
    const pendingTransferUuids = new Set();
    try {
      const pendingRows = sqlite.prepare(
        "SELECT entity_id, payload FROM sync_queue WHERE entity_type = 'stock_transfer' AND status IN ('pending', 'processing', 'retry', 'failed')"
      ).all();
      for (const r of pendingRows) {
        if (r.entity_id) pendingTransferIds.add(Number(r.entity_id));
        try {
          const p = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
          if (p?.id) pendingTransferIds.add(Number(p.id));
          if (p?.offline_uuid) pendingTransferUuids.add(String(p.offline_uuid));
        } catch {}
      }
    } catch {}

    const cleanUuidStmt = sqlite.prepare('DELETE FROM stock_transfers WHERE offline_uuid = ? AND id != ?');
    const trStmt = sqlite.prepare(`
      INSERT INTO stock_transfers (
        id, inventory_id, from_branch_id, to_branch_id, quantity, transfer_date,
        status, updated_at, sizes_data, created_by, sender_id, received_by,
        sender_name, received_by_name, created_by_name, notes, priority, offline_uuid
      )
      VALUES (?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        inventory_id = excluded.inventory_id,
        from_branch_id = excluded.from_branch_id,
        to_branch_id = excluded.to_branch_id,
        quantity = excluded.quantity,
        transfer_date = COALESCE(excluded.transfer_date, stock_transfers.transfer_date),
        status = excluded.status,
        updated_at = excluded.updated_at,
        sizes_data = excluded.sizes_data,
        created_by = excluded.created_by,
        sender_id = excluded.sender_id,
        received_by = excluded.received_by,
        sender_name = excluded.sender_name,
        received_by_name = excluded.received_by_name,
        created_by_name = excluded.created_by_name,
        notes = excluded.notes,
        priority = excluded.priority,
        offline_uuid = COALESCE(excluded.offline_uuid, stock_transfers.offline_uuid)
    `);

    for (const tr of transfers) {
      if (pendingTransferIds.has(Number(tr.id)) || (tr.offline_uuid && pendingTransferUuids.has(String(tr.offline_uuid)))) {
        continue;
      }
      if (tr.offline_uuid) cleanUuidStmt.run(tr.offline_uuid, tr.id);
      trStmt.run(
        tr.id,
        tr.inventory_id || null,
        tr.from_branch_id || null,
        tr.to_branch_id || null,
        Number(tr.quantity || 0),
        toTs(tr.transfer_date),
        tr.status || 'completed',
        toTs(tr.updated_at),
        toJson(tr.sizes_data),
        tr.created_by || null,
        tr.sender_id || null,
        tr.received_by || null,
        tr.sender_name || null,
        tr.received_by_name || null,
        tr.created_by_name || null,
        tr.notes || null,
        tr.priority || 'normal',
        tr.offline_uuid || null
      );
    }

    const ibStmt = sqlite.prepare(`
      INSERT INTO inventory_branches (inventory_id, branch_id, stock_level)
      VALUES (?, ?, ?)
      ON CONFLICT(inventory_id, branch_id) DO UPDATE SET stock_level = excluded.stock_level
    `);
    const affectedInvIds = new Set();
    for (const ib of invBranches) {
      ibStmt.run(ib.inventory_id, ib.branch_id, Number(ib.stock_level || 0));
      if (ib.inventory_id) affectedInvIds.add(Number(ib.inventory_id));
    }

    const isStmt = sqlite.prepare(`
      INSERT INTO inventory_sizes (id, inventory_id, size_id, size_name, color_name, barcode, stock_level, branch_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        size_id = excluded.size_id,
        size_name = excluded.size_name,
        color_name = excluded.color_name,
        barcode = excluded.barcode,
        stock_level = excluded.stock_level,
        branch_id = excluded.branch_id
    `);
    for (const sz of invSizes) {
      isStmt.run(
        sz.id,
        sz.inventory_id,
        sz.size_id || null,
        sz.size_name || '',
        sz.color_name || '',
        sz.barcode || null,
        Number(sz.stock_level || 0),
        sz.branch_id || 1
      );
      if (sz.inventory_id) affectedInvIds.add(Number(sz.inventory_id));
    }

    const updInvStmt = sqlite.prepare(
      'UPDATE inventory SET stock_level = COALESCE((SELECT SUM(stock_level) FROM inventory_branches WHERE inventory_id = ?), 0) WHERE id = ?'
    );
    for (const invId of affectedInvIds) {
      updInvStmt.run(invId, invId);
    }

    if (transfers.length > 0 || affectedInvIds.size > 0) {
      lastCatalogImportedAt = new Date().toISOString();
    }
    return { ok: true, updated: transfers.length };
  };

  if ((!targetSqlite || targetSqlite === db.sqlite) && typeof db.transaction === 'function') {
    return await db.transaction(async (tx) => applyDelta(tx.sqlite || baseSqlite));
  }
  baseSqlite.exec('BEGIN IMMEDIATE;');
  try {
    const res = applyDelta(baseSqlite);
    baseSqlite.exec('COMMIT;');
    return res;
  } catch (err) {
    try { baseSqlite.exec('ROLLBACK;'); } catch {}
    throw err;
  }
}

async function pullTransfersDeltaFromCentral() {
  if (!config.IS_BRANCH_MODE || !config.SYNC_SERVER_URL) {
    return { ok: false, updated: 0 };
  }
  const sinceParam = lastTransfersDeltaAt ? `&since=${encodeURIComponent(lastTransfersDeltaAt)}` : '';
  const url = `${config.SYNC_SERVER_URL}/api/sync/transfers-delta?branch_id=${encodeURIComponent(config.BRANCH_ID || '')}${sinceParam}`;
  const response = await fetchWithTimeout(url, {
    method: 'GET',
    headers: {
      'Accept': 'application/json',
      ...(config.SYNC_API_KEY ? { 'x-sync-key': config.SYNC_API_KEY } : {}),
    },
  }, 8000);
  if (!response.ok) return { ok: false, updated: 0 };
  const delta = await response.json();
  if (delta?.server_time) {
    lastTransfersDeltaAt = delta.server_time;
  }
  if (!Array.isArray(delta?.stock_transfers) || delta.stock_transfers.length === 0) {
    return { ok: true, updated: 0 };
  }
  return await importTransfersDeltaIntoBranch(delta);
}

async function pushUrgentTransferQueue() {
  if (!config.IS_BRANCH_MODE || !config.SYNC_SERVER_URL) {
    return { synced: 0, failed: 0 };
  }
  if (isUrgentTransferPushActive) {
    return { synced: 0, failed: 0, skipped: true };
  }
  isUrgentTransferPushActive = true;
  try {
    const { rows } = await db.query(
      `SELECT * FROM sync_queue
       WHERE entity_type = 'stock_transfer' AND (status = 'pending' OR (status = 'failed' AND attempts < $1))
       ORDER BY created_at ASC
       LIMIT 30`,
      [MAX_SYNC_ATTEMPTS]
    );
    let synced = 0;
    let failed = 0;
    for (const op of rows) {
      if (inFlightSyncOpIds.has(op.id)) continue;
      inFlightSyncOpIds.add(op.id);
      try {
        let opPayload = op.payload;
        if (typeof opPayload === 'string') {
          try { opPayload = JSON.parse(opPayload); } catch {}
        }
        const response = await fetchWithTimeout(`${config.SYNC_SERVER_URL}/api/sync/apply`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(config.SYNC_API_KEY ? { 'x-sync-key': config.SYNC_API_KEY } : {}),
          },
          body: JSON.stringify({
            operation_uuid: op.operation_uuid,
            entity_type: op.entity_type,
            action: op.action,
            entity_id: op.entity_id,
            branch_id: op.branch_id,
            payload: opPayload,
          }),
        }, 10000);
        if (!response.ok) {
          failed += 1;
          continue;
        }
        await db.query("UPDATE sync_queue SET status = 'synced', synced_at = CURRENT_TIMESTAMP, last_error = NULL WHERE id = $1", [op.id]);
        synced += 1;
      } catch {
        failed += 1;
      } finally {
        inFlightSyncOpIds.delete(op.id);
      }
    }
    if (synced > 0) {
      await pullTransfersDeltaFromCentral().catch(() => {});
    }
    return { synced, failed };
  } finally {
    isUrgentTransferPushActive = false;
  }
}

let syncIntervalHandle = null;
let transfersDeltaIntervalHandle = null;
let isSyncCycleActive = false;
let pendingFollowUpSync = false;
let lastCatalogPull = 0;
let lastImageSync = 0;
let lastCatalogImportedAt = null;

async function checkCentralConnectivity(timeoutMs = 5000) {
  const targetUrl = config.SYNC_SERVER_URL || process.env.SYNC_SERVER_URL;
  if (!targetUrl) {
    const res = { ok: false, reason: 'unconfigured', message: 'لم يتم ضبط رابط السيرفر المركزي (SYNC_SERVER_URL)' };
    cachedCentralConnectivity = { checked_at: Date.now(), online: false, reason: res.reason, message: res.message };
    return res;
  }

  try {
    const pingUrl = config.BRANCH_ID
      ? `${targetUrl}/api/sync/ping?branch_id=${encodeURIComponent(config.BRANCH_ID)}`
      : `${targetUrl}/api/sync/ping`;
    const pingRes = await fetchWithTimeout(pingUrl, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        ...(config.SYNC_API_KEY ? { 'x-sync-key': config.SYNC_API_KEY } : {}),
        ...(config.BRANCH_ID ? { 'x-branch-id': String(config.BRANCH_ID) } : {}),
      },
    }, timeoutMs);

    if (pingRes.status === 503) {
      const res = { ok: false, reason: 'server_db_down', message: 'السيرفر المركزي متاح لكن قاعدة بياناته غير متصلة' };
      cachedCentralConnectivity = { checked_at: Date.now(), online: false, reason: res.reason, message: res.message };
      return res;
    }

    if (pingRes.status === 401 || pingRes.status === 403) {
      const res = { ok: false, reason: 'auth_failed', message: 'خطأ في المصادقة: مفتاح المزامنة (SYNC_API_KEY) غير صالح أو مرفوض' };
      cachedCentralConnectivity = { checked_at: Date.now(), online: false, reason: res.reason, message: res.message };
      return res;
    }

    if (!pingRes.ok) {
      const res = { ok: false, reason: 'server_error', message: `السيرفر المركزي أعاد رمز خطأ (${pingRes.status})` };
      cachedCentralConnectivity = { checked_at: Date.now(), online: false, reason: res.reason, message: res.message };
      return res;
    }

    let pingData = null;
    try {
      pingData = await pingRes.json();
    } catch {}

    if (pingData && pingData.ok === false) {
      const res = { ok: false, reason: 'server_db_down', message: pingData.error || 'قاعدة بيانات السيرفر غير متاحة' };
      cachedCentralConnectivity = { checked_at: Date.now(), online: false, reason: res.reason, message: res.message };
      return res;
    }

    const res = {
      ok: true,
      serverTime: pingData?.time,
      system_reset_token: pingData?.system_reset_token || null,
    };
    cachedCentralConnectivity = { checked_at: Date.now(), online: true, reason: 'connected', message: '' };
    return res;
  } catch (err) {
    const isTimeout = err.name === 'TimeoutError' || err.name === 'AbortError'
      || err.code === 'ETIMEDOUT' || err.cause?.code === 'ETIMEDOUT'
      || err.message?.includes('timed out') || err.message?.includes('timeout');
    if (isTimeout) {
      const res = { ok: false, reason: 'timeout', message: 'انتهت مهلة الاتصال بالسيرفر المركزي' };
      cachedCentralConnectivity = { checked_at: Date.now(), online: false, reason: res.reason, message: res.message };
      return res;
    }
    const isRefused = err.code === 'ECONNREFUSED' || err.cause?.code === 'ECONNREFUSED';
    if (isRefused) {
      const res = { ok: false, reason: 'unreachable', message: 'تعذر الاتصال بالسيرفر المركزي (أوفلاين - الاتصال مرفوض)' };
      cachedCentralConnectivity = { checked_at: Date.now(), online: false, reason: res.reason, message: res.message };
      return res;
    }
    const isDns = err.code === 'ENOTFOUND' || err.cause?.code === 'ENOTFOUND';
    if (isDns) {
      const res = { ok: false, reason: 'unreachable', message: 'تعذر الاتصال بالسيرفر المركزي (أوفلاين - خطأ DNS)' };
      cachedCentralConnectivity = { checked_at: Date.now(), online: false, reason: res.reason, message: res.message };
      return res;
    }
    const res = { ok: false, reason: 'unreachable', message: 'تعذر الاتصال بالسيرفر المركزي (أوفلاين)' };
    cachedCentralConnectivity = { checked_at: Date.now(), online: false, reason: res.reason, message: res.message };
    return res;
  }
}

async function wipeBranchLocalData(newResetToken = null, targetSqlite = null) {
  const sqlite = targetSqlite || db.sqlite;
  if (!sqlite) {
    console.warn('[Sync] Cannot wipe branch local data: SQLite instance unavailable');
    return false;
  }

  console.warn('[Sync] ⚠️ Performing COMPLETE BRANCH LOCAL DATA RESET to match central server...');

  sqlite.exec('PRAGMA foreign_keys = OFF;');
  sqlite.exec('BEGIN IMMEDIATE;');
  try {
    const tablesToWipe = [
      'orders',
      'order_items',
      'order_payments',
      'returns',
      'return_items',
      'rentals',
      'rental_payments',
      'tailoring_orders',
      'tailoring_payments',
      'alterations',
      'expenses',
      'attendance',
      'employee_payroll_adjustments',
      'employee_transactions',
      'stock_transfers',
      'supplier_transactions',
      'supply_records',
      'worn_products',
      'sync_queue',
      'notification_reads',
      'inventory',
      'inventory_branches',
      'inventory_sizes',
      'rental_inventory',
      'rental_inventory_branches',
      'customers',
      'suppliers',
      'employees',
    ];

    for (const table of tablesToWipe) {
      try {
        sqlite.exec(`DELETE FROM ${table};`);
      } catch {}
    }

    // Delete non-admin users
    try {
      sqlite.exec("DELETE FROM users WHERE role != 'admin';");
    } catch {}

    // Reset sqlite_sequence for wiped tables
    try {
      const quoted = tablesToWipe.map((t) => `'${t}'`).join(', ');
      sqlite.exec(`DELETE FROM sqlite_sequence WHERE name IN (${quoted});`);
    } catch {}

    // Update system_reset_token in SQLite settings
    if (newResetToken) {
      sqlite.prepare("INSERT INTO settings (key, value) VALUES ('system_reset_token', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(newResetToken);
    }

    sqlite.exec('COMMIT;');
  } catch (err) {
    try { sqlite.exec('ROLLBACK;'); } catch {}
    console.error('[Sync] Error during branch local wipe:', err);
    throw err;
  } finally {
    sqlite.exec('PRAGMA foreign_keys = ON;');
  }

  // Invalidate cached auth sessions
  try {
    const authService = require('../auth/auth.service');
    if (typeof authService.invalidateUserCache === 'function') {
      authService.invalidateUserCache();
    }
  } catch {}

  console.log('[Sync] ✅ Branch local data wiped successfully. Synchronized with reset token:', newResetToken);
  return true;
}

async function runSyncCycle({ isManual = false, limit = 50 } = {}) {
  if (!config.IS_BRANCH_MODE) {
    return { ok: true, isMaster: true, message: 'النظام يعمل كخادم مركزي رئيسي' };
  }

  if (isSyncCycleActive) {
    pendingFollowUpSync = true;
    return { ok: false, inProgress: true, message: 'عملية المزامنة جارية بالفعل...' };
  }

  isSyncCycleActive = true;
  try {
    // 0. Auto-repair any blocked operations with invalid foreign keys
    try {
      await repairAndReviveDeadLetterOperations();
    } catch (e) {
      console.warn('[Sync] Dead-letter repair error:', e.message);
    }

    // 1. Check central server connectivity & health
    const connCheck = await checkCentralConnectivity(isManual ? 15000 : 8000);
    if (!connCheck.ok) {
      return connCheck;
    }

    // 1.5. Detect Central Server Reset before pushing any offline operations
    const serverResetToken = connCheck.system_reset_token;
    if (serverResetToken && serverResetToken !== 'initial' && db.sqlite) {
      let localResetToken = null;
      try {
        const tokenRow = db.sqlite.prepare("SELECT value FROM settings WHERE key = 'system_reset_token'").get();
        localResetToken = tokenRow?.value || null;
      } catch {}

      if (localResetToken !== serverResetToken) {
        console.warn(`[Sync] Central Server Reset detected (local: ${localResetToken}, server: ${serverResetToken}). Resetting branch database...`);
        await wipeBranchLocalData(serverResetToken);
        const pullRes = await pullCatalogFromCentral();
        lastCatalogPull = Date.now();
        return {
          ok: true,
          reset: true,
          message: 'تم تصفير ومزامنة بيانات الفرع بالكامل لمطابقة السيرفر الرئيسي',
          catalog: pullRes,
        };
      }
    }

    // 2. Push pending offline operations (drain in batches up to 10 rounds)
    let pushResult = { synced: 0, failed: 0 };
    try {
      for (let round = 0; round < 10; round += 1) {
        const batchRes = await runSync(limit);
        pushResult.synced += Number(batchRes?.synced || 0);
        pushResult.failed += Number(batchRes?.failed || 0);
        if (!batchRes || Number(batchRes.synced || 0) < limit) break;
      }
    } catch (err) {
      if (err.isAuthError) {
        return {
          ok: false,
          reason: 'auth_failed',
          message: 'خطأ في المصادقة: مفتاح المزامنة غير صالح أو مرفوض من السيرفر',
        };
      }
    }

    // 3. Pull catalog from central
    let pullResult = null;
    let pullError = null;
    const shouldPull = isManual || pushResult.synced > 0 || (Date.now() - lastCatalogPull > 5 * 1000);

    if (shouldPull) {
      try {
        pullResult = await pullCatalogFromCentral();
        lastCatalogPull = Date.now();
      } catch (err) {
        pullError = err;
      }
    }

    // 3.5. Bidirectional image sync (throttled to every 60s unless manual)
    let imageSyncResult = null;
    const shouldSyncImages = isManual || (Date.now() - lastImageSync > 60 * 1000);
    if (shouldSyncImages) {
      try {
        imageSyncResult = await uploadSyncHelpers.syncImagesWithCentral({
          db,
          fetchFn: (u, o) => fetchWithTimeout(u, o, Math.max(config.SYNC_FETCH_TIMEOUT_MS, 30000)),
          serverUrl: config.SYNC_SERVER_URL,
          apiKey: config.SYNC_API_KEY,
          pullOnly: false,
        });
        lastImageSync = Date.now();
      } catch (imgErr) {
        console.warn('[Sync] Bidirectional image sync warning:', imgErr.message);
      }
    }

    // Determine pending remaining operations
    let pendingRemaining = 0;
    try {
      const pendingRes = await db.query("SELECT COUNT(*) AS count FROM sync_queue WHERE status = 'pending'");
      pendingRemaining = Number(pendingRes.rows[0]?.count || 0);
    } catch {}

    if (pullError && pushResult.synced === 0 && pushResult.failed === 0) {
      if (pullError.message?.includes('401') || pullError.message?.includes('403')) {
        return {
          ok: false,
          reason: 'auth_failed',
          message: 'خطأ في المصادقة أثناء سحب الأصناف (مفتاح المزامنة غير صالح)',
        };
      }
      return {
        ok: false,
        reason: 'pull_failed',
        message: `فشل تحديث الأصناف من السيرفر: ${pullError.message}`,
      };
    }

    if (pullError && pushResult.synced > 0) {
      return {
        ok: false,
        partial: true,
        pushed: { ...pushResult, pending: pendingRemaining },
        reason: 'pull_failed',
        message: `تم رفع ${pushResult.synced} عملية لكن تعذر تحديث الأصناف`,
      };
    }

    if (pushResult.failed > 0) {
      return {
        ok: false,
        partial: true,
        pushed: { ...pushResult, pending: pendingRemaining },
        pulled: pullResult,
        reason: 'push_failed',
        message: `تم رفع ${pushResult.synced} عملية وفشلت ${pushResult.failed} عملية`,
      };
    }

    let summaryMessage = 'تمت المزامنة بنجاح!';
    if (pushResult.synced > 0) {
      summaryMessage = `تمت المزامنة بنجاح (تم رفع ${pushResult.synced} عملية وتحديث البيانات)`;
    } else if (pullResult) {
      summaryMessage = `البيانات محدثة (تم مزامنة الأصناف بنجاح)`;
    } else {
      summaryMessage = `البيانات محدثة بالكامل مع السيرفر الرئيسي`;
    }

    return {
      ok: true,
      pushed: { ...pushResult, pending: pendingRemaining },
      pulled: pullResult,
      images: imageSyncResult,
      message: summaryMessage,
      synced_at: new Date().toISOString(),
    };
  } finally {
    isSyncCycleActive = false;
    if (pendingFollowUpSync) {
      pendingFollowUpSync = false;
      const followUpTimer = setTimeout(() => {
        runSyncCycle({ isManual: false, limit: 50 }).catch(() => {});
      }, 300);
      if (typeof followUpTimer.unref === 'function') {
        followUpTimer.unref();
      }
    }
  }
}

function startBackgroundSyncWorker(intervalMs = 12000) {
  if (!config.IS_BRANCH_MODE || !config.SYNC_SERVER_URL) {
    console.log(`[Sync Worker] Background sync disabled (Mode: ${config.IS_BRANCH_MODE ? 'Branch' : 'Master'}, Server: ${config.SYNC_SERVER_URL || 'None'})`);
    return;
  }

  if (syncIntervalHandle) {
    clearInterval(syncIntervalHandle);
  }
  if (transfersDeltaIntervalHandle) {
    clearInterval(transfersDeltaIntervalHandle);
  }

  console.log(`📡 [Sync Worker] Background auto-sync worker started (Interval: ${Math.round(intervalMs / 1000)}s, Transfer-Delta: 4s, Central: ${config.SYNC_SERVER_URL})`);

  const runCycle = async () => {
    try {
      const res = await runSyncCycle({ isManual: false, limit: 50 });
      if (res.ok && res.pushed?.synced > 0) {
        console.log(`[Sync Worker] Pushed ${res.pushed.synced} offline operations to central server.`);
      }
    } catch (e) {
      // background worker never throws unhandled
    }
  };

  // Run first cycle 2 seconds after startup
  setTimeout(runCycle, 2000);

  syncIntervalHandle = setInterval(runCycle, intervalMs);
  transfersDeltaIntervalHandle = setInterval(() => {
    if (isSyncCycleActive) return;
    pullTransfersDeltaFromCentral().catch(() => {});
  }, 4000);
  if (typeof transfersDeltaIntervalHandle.unref === 'function') {
    transfersDeltaIntervalHandle.unref();
  }
}

function saveEnvKeyValue(envFilePath, updates) {
  let content = '';
  if (fs.existsSync(envFilePath)) {
    try {
      content = fs.readFileSync(envFilePath, 'utf8');
    } catch {}
  }
  let lines = content.split(/\r?\n/);
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined || value === null) continue;
    let found = false;
    lines = lines.map(line => {
      const trimmed = line.trim();
      if (trimmed.startsWith(`${key}=`) || trimmed.startsWith(`${key} =`)) {
        found = true;
        return `${key}=${value}`;
      }
      return line;
    });
    if (!found) {
      lines.push(`${key}=${value}`);
    }
  }
  try {
    const dir = path.dirname(envFilePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(envFilePath, lines.join('\n'), 'utf8');
    return true;
  } catch (err) {
    console.warn(`[Sync] Could not write to ${envFilePath}:`, err.message);
    return false;
  }
}

async function getSyncDiagnostics() {
  const startTime = Date.now();
  let conn = { ok: false, reason: 'unreachable', message: '' };
  let latencyMs = null;
  if (config.IS_BRANCH_MODE) {
    conn = await checkCentralConnectivity(8000);
    latencyMs = Date.now() - startTime;
  } else {
    conn = { ok: true, reason: 'master', message: 'النظام يعمل كخادم مركزي رئيسي' };
  }

  let queueCounts = { pending: 0, failed: 0, synced: 0, dead_letter: 0 };
  try {
    const res = await db.query(`
      SELECT status, COUNT(*) AS count
      FROM sync_queue
      GROUP BY status
    `);
    for (const r of res.rows) {
      queueCounts[r.status] = Number(r.count || 0);
    }
  } catch {}

  const local = (config.IS_BRANCH_MODE && !config.IS_SYNC_TARGET)
    ? offlineStore.status()
    : { pending: 0, failed: 0, last_synced_at: null };

  let lastErrorRecord = null;
  try {
    const errRes = await db.query(`
      SELECT entity_type, action, last_error, created_at
      FROM sync_queue
      WHERE last_error IS NOT NULL AND status IN ('pending', 'failed', 'dead_letter')
      ORDER BY id DESC
      LIMIT 1
    `);
    if (errRes.rows.length) {
      lastErrorRecord = errRes.rows[0];
    }
  } catch (err) {
    console.warn('[Sync Diagnostics] Error fetching last error record:', err.message);
  }

  return {
    is_branch_mode: Boolean(config.IS_BRANCH_MODE),
    server_url: config.SYNC_SERVER_URL || '',
    branch_id: config.BRANCH_ID || '',
    online: Boolean(conn.ok),
    connectivity_reason: conn.reason || (conn.ok ? 'connected' : 'unreachable'),
    connectivity_message: conn.message || '',
    latency_ms: conn.ok ? latencyMs : null,
    queue: {
      pending: Number(queueCounts.pending || 0) + Number(local.pending || 0),
      failed: Number(queueCounts.failed || 0) + Number(local.failed || 0) + Number(queueCounts.dead_letter || 0),
      dead_letter: Number(queueCounts.dead_letter || 0),
      synced: Number(queueCounts.synced || 0),
      last_error: lastErrorRecord?.last_error || null,
      last_error_entity: lastErrorRecord ? `${lastErrorRecord.entity_type} (${lastErrorRecord.action})` : null,
    },
    server_time: conn.serverTime || null,
    client_time: new Date().toISOString(),
  };
}

async function configureSyncServer({ serverUrl, branchId, syncApiKey } = {}) {
  let normalizedUrl = String(serverUrl || '').trim();
  if (!normalizedUrl) {
    throw new Error('رابط السيرفر مطلوب');
  }

  if (!/^https?:\/\//i.test(normalizedUrl)) {
    normalizedUrl = `http://${normalizedUrl}`;
  }

  try {
    const parsed = new URL(normalizedUrl);
    if (!parsed.port && parsed.protocol.startsWith('http')) {
      parsed.port = '6253';
      normalizedUrl = parsed.origin;
    }
  } catch {
    // URL parsing fallback
  }

  normalizedUrl = normalizedUrl.replace(/\/+$/, '');

  const effectiveKey = (syncApiKey && String(syncApiKey).trim()) || config.SYNC_API_KEY || '';

  let testPingOk = false;
  let testMessage = '';
  let testReason = 'unreachable';
  try {
    const pingRes = await fetchWithTimeout(`${normalizedUrl}/api/sync/ping`, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        ...(effectiveKey ? { 'x-sync-key': effectiveKey } : {}),
      },
    }, 8000);

    if (pingRes.status === 200) {
      testPingOk = true;
      testReason = 'connected';
      testMessage = 'تم الاتصال بالسيرفر المركزي بنجاح';
    } else if (pingRes.status === 401 || pingRes.status === 403) {
      testReason = 'auth_failed';
      testMessage = 'السيرفر المركزي متاح لكن مفتاح المزامنة (SYNC_API_KEY) غير صالح';
    } else if (pingRes.status === 503) {
      testReason = 'server_db_down';
      testMessage = 'السيرفر المركزي متاح لكن قاعدة بياناته غير متصلة';
    } else {
      testReason = 'server_error';
      testMessage = `السيرفر أعاد رمز خطأ (${pingRes.status})`;
    }
  } catch (err) {
    testReason = 'unreachable';
    testMessage = err.message?.includes('timeout')
      ? 'انتهت مهلة الاتصال بالرابط المحدد (تأكد من الـ IP وعمل الراوتر)'
      : 'تعذر الاتصال بالرابط المحدد (تأكد من فتح المنفذ 6253 في الراوتر وصحة الرابط)';
  }

  config.SYNC_SERVER_URL = normalizedUrl;
  process.env.SYNC_SERVER_URL = normalizedUrl;

  const updates = {
    SYNC_SERVER_URL: normalizedUrl,
  };

  if (branchId !== undefined && branchId !== null && String(branchId).trim() !== '') {
    const cleanBranchId = String(branchId).trim();
    config.BRANCH_ID = cleanBranchId;
    process.env.BRANCH_ID = cleanBranchId;
    updates.BRANCH_ID = cleanBranchId;
  }

  if (syncApiKey && String(syncApiKey).trim()) {
    const cleanKey = String(syncApiKey).trim();
    config.SYNC_API_KEY = cleanKey;
    process.env.SYNC_API_KEY = cleanKey;
    updates.SYNC_API_KEY = cleanKey;
  }

  cachedCentralConnectivity = {
    checked_at: Date.now(),
    online: testPingOk,
    reason: testReason,
    message: testMessage,
  };

  const dataEnv = path.join(config.dataDir, '.env');
  saveEnvKeyValue(dataEnv, updates);

  if (config.appRoot && config.appRoot !== config.dataDir) {
    const appEnv = path.join(config.appRoot, '.env');
    saveEnvKeyValue(appEnv, updates);
  }

  return {
    ok: true,
    server_url: normalizedUrl,
    branch_id: config.BRANCH_ID,
    test_ping: testPingOk,
    connectivity_reason: testReason,
    message: testPingOk
      ? 'تم حفظ الإعدادات والاتصال بالسيرفر المركزي بنجاح! 🚀'
      : `تم حفظ الإعدادات، ولكن: ${testMessage}`,
  };
}

async function getDeadLetterQueue({ limit = 50, offset = 0 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  const { rows } = await db.query(
    `SELECT id, operation_uuid, entity_type, action, entity_id, branch_id, payload, attempts, last_error, created_at, synced_at
     FROM sync_queue
     WHERE status = 'dead_letter'
     ORDER BY id DESC
     LIMIT $1 OFFSET $2`,
    [safeLimit, safeOffset]
  );
  const countRes = await db.query("SELECT COUNT(*) AS total FROM sync_queue WHERE status = 'dead_letter'");
  return {
    items: rows,
    total: Number(countRes.rows[0]?.total || 0),
    limit: safeLimit,
    offset: safeOffset,
  };
}

async function requeueDeadLetter(operationIdOrAll = 'all') {
  if (operationIdOrAll === 'all' || !operationIdOrAll) {
    const res = await db.query(
      "UPDATE sync_queue SET status = 'pending', attempts = 0, last_error = NULL WHERE status = 'dead_letter'"
    );
    return { requeued: res.rowCount || 0 };
  } else {
    const res = await db.query(
      "UPDATE sync_queue SET status = 'pending', attempts = 0, last_error = NULL WHERE id = $1 AND status = 'dead_letter'",
      [operationIdOrAll]
    );
    return { requeued: res.rowCount || 0 };
  }
}

module.exports = {
  queueSyncOperation,
  applyOperation,
  getSyncStatus,
  runSync,
  pruneSyncedQueue,
  exportCatalogForBranch,
  importCatalogIntoBranch,
  pullCatalogFromCentral,
  exportTransfersDelta,
  importTransfersDeltaIntoBranch,
  pullTransfersDeltaFromCentral,
  pushUrgentTransferQueue,
  touchServerMutation,
  checkCentralConnectivity,
  runSyncCycle,
  wipeBranchLocalData,
  startBackgroundSyncWorker,
  getSyncDiagnostics,
  configureSyncServer,
  getDeadLetterQueue,
  requeueDeadLetter,
  repairAndReviveDeadLetterOperations,
  isSyncActive: () => isSyncCycleActive,
  MAX_SYNC_ATTEMPTS,
  resolveSupplierForSync,
  resolveSupplierId,
};

