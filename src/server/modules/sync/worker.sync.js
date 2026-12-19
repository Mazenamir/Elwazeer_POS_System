const db = require('../../database/connection');
const config = require('../../config/env');
const { sanitizeSyncPayload } = require('../../../shared/utils/sanitize');
const { getSupplierSyncRef } = require('../../database/sync.helpers');
const offlineStore = require('./offline.store');
const uploadSyncHelpers = require('./upload-sync.helpers');
const errorLogger = require('../../core/error-logger');
const {
  toPositiveIntOrNull,
  sanitizeAttendanceSyncPayload,
  fetchWithTimeout,
  pruneSyncedQueue,
  normalizeSummarySizeCut,
} = require('./sync.utils');
const {
  MAX_SYNC_ATTEMPTS,
  CATALOG_PULL_INTERVAL_MS,
  DEAD_LETTER_REPAIR_INTERVAL_MS,
  inFlightSyncOpIds,
  state,
  recordConnectivitySuccess,
  recordConnectivityFailure,
  isCircuitOpen,
  getCircuitBreakerState,
} = require('./sync.state');
const { pullCatalogFromCentral } = require('./catalog/catalog.import');
const { pullTransfersDeltaFromCentral } = require('./transfers.sync');

async function repairAndReviveDeadLetterOperations({ force = false } = {}) {
  const isBranch = Boolean(config.IS_BRANCH_MODE || db._isBranchMode || process.env.APP_MODE === 'branch');
  if (!isBranch) return;

  const now = Date.now();
  if (!force && state.lastDeadLetterRepairAt > 0 && (now - state.lastDeadLetterRepairAt) < DEAD_LETTER_REPAIR_INTERVAL_MS) {
    return;
  }
  state.lastDeadLetterRepairAt = now;

  try {
    const hasFailedRes = await db.query(
      "SELECT 1 FROM sync_queue WHERE status IN ('failed', 'dead_letter') OR last_error IS NOT NULL LIMIT 1"
    );
    if (!hasFailedRes.rows || hasFailedRes.rows.length === 0) return;
    const { rows } = await db.query(`
      SELECT id, payload, last_error, entity_type
      FROM sync_queue
      WHERE (status IN ('failed', 'dead_letter') OR last_error IS NOT NULL)
        AND (
          entity_type IN ('product', 'inventory', 'supplier', 'supplier_transaction', 'attendance', 'employee_transaction', 'employee_payroll_adjustment', 'expense', 'worn_product', 'tailoring_order', 'stock_transfer', 'rental', 'rental_status', 'order', 'sale', 'customer')
          OR last_error LIKE '%inventory_size_id_fkey%'
          OR last_error LIKE '%supplier_transactions_supplier_id_fkey%'
          OR last_error LIKE '%employee_id_fkey%'
          OR last_error LIKE '%customers_branch_id_fkey%'
          OR last_error LIKE '%branch_id_fkey%'
          OR last_error LIKE '%invalid input syntax%'
          OR last_error LIKE '%foreign key constraint%'
          OR last_error LIKE '%tailoring_orders_invoice_number_key%'
          OR last_error LIKE '%Missing tailoring order data%'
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

async function runSync(requestedLimit = 50) {
  if (!config.SYNC_SERVER_URL) {
    const err = new Error('SYNC_SERVER_URL is not configured');
    err.statusCode = 400;
    throw err;
  }

  const isStandaloneRun = !state.isSyncCycleActive;
  if (isStandaloneRun) {
    state.isSyncCycleActive = true;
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
          rental_status: 'rentals',
          worn_product: 'worn_products',
        };
        const targetTbl = pendingTableMap[op.entity_type];
        if (targetTbl === 'rentals') {
          try {
            let groupUuid = opPayload?.rental_group_uuid || opPayload?.sold_group_uuid || null;
            if (!groupUuid) {
              const gLookup = await db.query('SELECT rental_group_uuid FROM rentals WHERE id = $1 LIMIT 1', [op.entity_id]);
              groupUuid = gLookup.rows[0]?.rental_group_uuid || null;
            }
            const remainingOpsRes = await db.query(
              `SELECT id, entity_id, payload FROM sync_queue
               WHERE id != $1
                 AND entity_type IN ('rental', 'rental_status')
                 AND status IN ('pending', 'failed')`,
              [op.id]
            );
            const hasPendingForGroup = (remainingOpsRes.rows || []).some((row) => {
              if (Number(row.entity_id) === Number(op.entity_id)) return true;
              if (!groupUuid) return false;
              let rp = row.payload;
              if (typeof rp === 'string') {
                try { rp = JSON.parse(rp); } catch { rp = null; }
              }
              return rp && (
                rp.rental_group_uuid === groupUuid
                || rp.orig_group_uuid === groupUuid
                || rp.sold_group_uuid === groupUuid
                || rp.rental?.rental_group_uuid === groupUuid
              );
            });
            if (!hasPendingForGroup) {
              if (groupUuid) {
                await db.query(
                  'UPDATE rentals SET pending_sync = 0 WHERE id = $1 OR (rental_group_uuid IS NOT NULL AND rental_group_uuid = $2)',
                  [op.entity_id, groupUuid]
                );
              } else {
                await db.query('UPDATE rentals SET pending_sync = 0 WHERE id = $1', [op.entity_id]);
              }
            }
          } catch {}
        } else if (targetTbl) {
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
      state.isSyncCycleActive = false;
    }
  }
}

async function checkCentralConnectivity(timeoutMs = 5000) {
  const targetUrl = config.SYNC_SERVER_URL || process.env.SYNC_SERVER_URL;
  if (!targetUrl) {
    const res = { ok: false, reason: 'unconfigured', message: 'لم يتم ضبط رابط السيرفر المركزي (SYNC_SERVER_URL)' };
    state.cachedCentralConnectivity = { checked_at: Date.now(), online: false, reason: res.reason, message: res.message, latency_ms: null, server_db_ms: null, last_mutation_at: null };
    return res;
  }

  const startMs = Date.now();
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
    const latencyMs = Date.now() - startMs;

    if (pingRes.status === 503) {
      recordConnectivityFailure();
      const res = { ok: false, reason: 'server_db_down', message: 'السيرفر المركزي متاح لكن قاعدة بياناته غير متصلة', latency_ms: latencyMs };
      state.cachedCentralConnectivity = { checked_at: Date.now(), online: false, reason: res.reason, message: res.message, latency_ms: latencyMs, server_db_ms: null, last_mutation_at: null };
      return res;
    }

    if (pingRes.status === 401 || pingRes.status === 403) {
      recordConnectivityFailure();
      const res = { ok: false, reason: 'auth_failed', message: 'خطأ في المصادقة: مفتاح المزامنة (SYNC_API_KEY) غير صالح أو مرفوض', latency_ms: latencyMs };
      state.cachedCentralConnectivity = { checked_at: Date.now(), online: false, reason: res.reason, message: res.message, latency_ms: latencyMs, server_db_ms: null, last_mutation_at: null };
      return res;
    }

    if (!pingRes.ok) {
      recordConnectivityFailure();
      const res = { ok: false, reason: 'server_error', message: `السيرفر المركزي أعاد رمز خطأ (${pingRes.status})`, latency_ms: latencyMs };
      state.cachedCentralConnectivity = { checked_at: Date.now(), online: false, reason: res.reason, message: res.message, latency_ms: latencyMs, server_db_ms: null, last_mutation_at: null };
      return res;
    }

    let pingData = null;
    try {
      pingData = await pingRes.json();
    } catch {}

    if (pingData && pingData.ok === false) {
      recordConnectivityFailure();
      const res = { ok: false, reason: 'server_db_down', message: pingData.error || 'قاعدة بيانات السيرفر غير متاحة', latency_ms: latencyMs, server_db_ms: pingData?.db_ms ?? null };
      state.cachedCentralConnectivity = { checked_at: Date.now(), online: false, reason: res.reason, message: res.message, latency_ms: latencyMs, server_db_ms: pingData?.db_ms ?? null, last_mutation_at: null };
      return res;
    }

    recordConnectivitySuccess();
    const res = {
      ok: true,
      serverTime: pingData?.time,
      system_reset_token: pingData?.system_reset_token || null,
      last_mutation_at: pingData?.last_mutation_at || null,
      latency_ms: latencyMs,
      server_db_ms: typeof pingData?.db_ms === 'number' ? pingData.db_ms : null,
    };
    state.cachedCentralConnectivity = {
      checked_at: Date.now(),
      online: true,
      reason: 'connected',
      message: '',
      latency_ms: latencyMs,
      server_db_ms: res.server_db_ms,
      last_mutation_at: res.last_mutation_at,
    };
    return res;
  } catch (err) {
    recordConnectivityFailure();
    const isTimeout = err.name === 'TimeoutError' || err.name === 'AbortError'
      || err.code === 'ETIMEDOUT' || err.cause?.code === 'ETIMEDOUT'
      || err.message?.includes('timed out') || err.message?.includes('timeout');
    if (isTimeout) {
      const res = { ok: false, reason: 'timeout', message: 'انتهت مهلة الاتصال بالسيرفر المركزي' };
      state.cachedCentralConnectivity = { checked_at: Date.now(), online: false, reason: res.reason, message: res.message, latency_ms: null, server_db_ms: null, last_mutation_at: null };
      return res;
    }
    const isRefused = err.code === 'ECONNREFUSED' || err.cause?.code === 'ECONNREFUSED';
    if (isRefused) {
      const res = { ok: false, reason: 'unreachable', message: 'تعذر الاتصال بالسيرفر المركزي (أوفلاين - الاتصال مرفوض)' };
      state.cachedCentralConnectivity = { checked_at: Date.now(), online: false, reason: res.reason, message: res.message, latency_ms: null, server_db_ms: null, last_mutation_at: null };
      return res;
    }
    const isDns = err.code === 'ENOTFOUND' || err.cause?.code === 'ENOTFOUND';
    if (isDns) {
      const res = { ok: false, reason: 'unreachable', message: 'تعذر الاتصال بالسيرفر المركزي (أوفلاين - خطأ DNS)' };
      state.cachedCentralConnectivity = { checked_at: Date.now(), online: false, reason: res.reason, message: res.message, latency_ms: null, server_db_ms: null, last_mutation_at: null };
      return res;
    }
    const res = { ok: false, reason: 'unreachable', message: 'تعذر الاتصال بالسيرفر المركزي (أوفلاين)' };
    state.cachedCentralConnectivity = { checked_at: Date.now(), online: false, reason: res.reason, message: res.message, latency_ms: null, server_db_ms: null, last_mutation_at: null };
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

  state.lastCatalogEtag = null;
  console.log('[Sync] ✅ Branch local data wiped successfully. Synchronized with reset token:', newResetToken);
  return true;
}

async function runSyncCycle({ isManual = false, limit = 50 } = {}) {
  if (!config.IS_BRANCH_MODE) {
    return { ok: true, isMaster: true, message: 'النظام يعمل كخادم مركزي رئيسي' };
  }

  if (!isManual && isCircuitOpen()) {
    return {
      ok: false,
      skipped: true,
      reason: state.cachedCentralConnectivity.reason || 'offline_backoff',
      message: state.cachedCentralConnectivity.message || 'السيرفر غير متاح حالياً (وضع أوفلاين آمن)',
      circuit_breaker: getCircuitBreakerState(),
    };
  }

  if (state.isSyncCycleActive) {
    state.pendingFollowUpSync = true;
    return { ok: false, inProgress: true, message: 'عملية المزامنة جارية بالفعل...' };
  }

  state.isSyncCycleActive = true;
  try {
    // 0. Auto-repair any blocked operations with invalid foreign keys
    try {
      await repairAndReviveDeadLetterOperations({ force: isManual });
    } catch (e) {
      console.warn('[Sync] Dead-letter repair error:', e.message);
    }

    // 1. Check central server connectivity & health
    const connCheck = await checkCentralConnectivity(isManual ? 10000 : 5000);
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
        console.warn(`[Sync] Central Server Reset detected (local: ${localResetToken}, server: ${serverResetToken}). Performing atomic catalog download + branch reset...`);
        const pullRes = await pullCatalogFromCentral({
          force: true,
          fullReset: true,
          expectedResetToken: serverResetToken,
        });
        try {
          const authService = require('../auth/auth.service');
          if (typeof authService.invalidateUserCache === 'function') {
            authService.invalidateUserCache();
          }
        } catch {}
        state.lastCatalogPull = Date.now();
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

    // 3. Pull catalog from central (smartly throttled to 60s unless manual, pushed ops, or central mutated)
    let pullResult = null;
    let pullError = null;
    const centralMutated = Boolean(
      connCheck.last_mutation_at && connCheck.last_mutation_at !== state.lastSeenServerMutationAt
    );
    const shouldPull = isManual
      || pushResult.synced > 0
      || state.lastCatalogPull === 0
      || centralMutated
      || (Date.now() - state.lastCatalogPull > CATALOG_PULL_INTERVAL_MS);

    if (shouldPull) {
      try {
        pullResult = await pullCatalogFromCentral({ force: isManual });
        state.lastCatalogPull = Date.now();
        if (connCheck.last_mutation_at) {
          state.lastSeenServerMutationAt = connCheck.last_mutation_at;
        }
      } catch (err) {
        pullError = err;
      }
    }

    // 3.5. Bidirectional image sync (throttled to every 60s unless manual)
    let imageSyncResult = null;
    const shouldSyncImages = isManual || (Date.now() - state.lastImageSync > 60 * 1000);
    if (shouldSyncImages) {
      try {
        imageSyncResult = await uploadSyncHelpers.syncImagesWithCentral({
          db,
          fetchFn: (u, o) => fetchWithTimeout(u, o, Math.max(config.SYNC_FETCH_TIMEOUT_MS, 30000)),
          serverUrl: config.SYNC_SERVER_URL,
          apiKey: config.SYNC_API_KEY,
          pullOnly: false,
        });
        state.lastImageSync = Date.now();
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
    state.isSyncCycleActive = false;
    if (state.pendingFollowUpSync) {
      state.pendingFollowUpSync = false;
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

  if (state.syncIntervalHandle) {
    clearInterval(state.syncIntervalHandle);
  }
  if (state.transfersDeltaIntervalHandle) {
    clearInterval(state.transfersDeltaIntervalHandle);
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

  state.syncIntervalHandle = setInterval(runCycle, intervalMs);
  state.transfersDeltaIntervalHandle = setInterval(() => {
    if (state.isSyncCycleActive) return;
    pullTransfersDeltaFromCentral().catch(() => {});
  }, 4000);
  if (typeof state.transfersDeltaIntervalHandle.unref === 'function') {
    state.transfersDeltaIntervalHandle.unref();
  }
}


module.exports = {
  repairAndReviveDeadLetterOperations,
  runSync,
  checkCentralConnectivity,
  wipeBranchLocalData,
  runSyncCycle,
  startBackgroundSyncWorker,
};
