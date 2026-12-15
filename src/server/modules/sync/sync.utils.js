const db = require('../../database/connection');
const config = require('../../config/env');
const { getInitialsFromName } = require('../../../shared/utils/string');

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
  if (cleanBc) {
    try {
      const byBc = await tx.query('SELECT id FROM inventory WHERE barcode = $1 ORDER BY is_deleted ASC, id ASC LIMIT 1', [cleanBc]);
      if (byBc.rows.length) return byBc.rows[0].id;
      const bySizeBc = await tx.query('SELECT inventory_id FROM inventory_sizes WHERE barcode = $1 ORDER BY id ASC LIMIT 1', [cleanBc]);
      if (bySizeBc.rows.length) return bySizeBc.rows[0].inventory_id;
    } catch {}
  }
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

async function resolveCustomerId(tx, customerId, customerUuid, customerPhone, customerName, branchId = 1) {
  if (customerUuid) {
    const byUuid = await tx.query('SELECT id FROM customers WHERE offline_uuid = $1 LIMIT 1', [String(customerUuid)]);
    if (byUuid.rows.length) return byUuid.rows[0].id;
  }
  const cleanPhone = customerPhone ? String(customerPhone).trim() : '';
  if (cleanPhone) {
    const byPhone = await tx.query('SELECT id FROM customers WHERE phone = $1 LIMIT 1', [cleanPhone]);
    if (byPhone.rows.length) return byPhone.rows[0].id;
  }
  const cleanName = customerName ? String(customerName).trim() : '';
  if (cleanName) {
    const byName = await tx.query('SELECT id FROM customers WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) ORDER BY id ASC LIMIT 1', [cleanName]);
    if (byName.rows.length) return byName.rows[0].id;
  }
  const numericId = toPositiveIntOrNull(customerId);
  if (numericId && !customerUuid) {
    const byId = await tx.query('SELECT id FROM customers WHERE id = $1 LIMIT 1', [numericId]);
    if (byId.rows.length) return byId.rows[0].id;
  }
  return null;
}

async function resolveBranchIdForSync(tx, candidateBranchId, fallbackBranchId = 1) {
  const candidates = [
    toPositiveIntOrNull(candidateBranchId),
    toPositiveIntOrNull(fallbackBranchId),
    1,
  ].filter((v, idx, arr) => v !== null && arr.indexOf(v) === idx);

  for (const bId of candidates) {
    try {
      const check = await tx.query('SELECT id FROM branches WHERE id = $1 LIMIT 1', [bId]);
      if (check.rows && check.rows.length > 0) return Number(check.rows[0].id);
    } catch {}
  }

  try {
    const firstBranch = await tx.query('SELECT id FROM branches ORDER BY id ASC LIMIT 1');
    if (firstBranch.rows && firstBranch.rows.length > 0) return Number(firstBranch.rows[0].id);
  } catch {}

  return toPositiveIntOrNull(fallbackBranchId) || toPositiveIntOrNull(candidateBranchId) || 1;
}

module.exports = {
  parseSyncBool,
  toPositiveIntOrNull,
  sanitizeAttendanceSyncPayload,
  timeoutError,
  fetchWithTimeout,
  getOrCreateSalesInventoryForRental,
  pruneSyncedQueue,
  normalizeSummarySizeCut,
  resolveSizeId,
  resolveColorId,
  normalizeArabicName,
  resolveInventoryIdForSync,
  resolveSupplierId,
  findSupplierByIdentity,
  resolveSupplierForSync,
  resolveUserId,
  resolveEmployeeForSync,
  resolveCustomerId,
  resolveBranchIdForSync,
};
