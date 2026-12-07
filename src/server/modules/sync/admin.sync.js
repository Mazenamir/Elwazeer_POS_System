const fs = require('fs');
const path = require('path');
const db = require('../../database/connection');
const config = require('../../config/env');
const offlineStore = require('./offline.store');
const { fetchWithTimeout } = require('./sync.utils');
const {
  state,
  isCircuitOpen,
  getCircuitBreakerState,
} = require('./sync.state');
const { checkCentralConnectivity } = require('./worker.sync');

async function getCachedOrFreshConnectivity(maxAgeMs = 15000) {
  const now = Date.now();
  if (state.cachedCentralConnectivity.checked_at > 0 && (now - state.cachedCentralConnectivity.checked_at < maxAgeMs || isCircuitOpen())) {
    return state.cachedCentralConnectivity;
  }
  const check = await checkCentralConnectivity(3000);
  return state.cachedCentralConnectivity.checked_at > 0 ? state.cachedCentralConnectivity : {
    checked_at: now,
    online: Boolean(check.ok),
    reason: check.reason || (check.ok ? 'connected' : 'unreachable'),
    message: check.message || '',
  };
}

async function getSyncStatus({ cachedOnly = true } = {}) {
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
    if (cachedOnly) {
      connectivity = state.cachedCentralConnectivity.checked_at > 0
        ? state.cachedCentralConnectivity
        : { online: false, reason: 'checking', message: 'جاري فحص الاتصال بالسيرفر المركزي...' };
    } else {
      connectivity = await getCachedOrFreshConnectivity(15000);
    }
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
    last_synced_at: lastSyncedAt || local.last_synced_at || state.lastServerMutationAt,
    last_catalog_imported_at: state.lastCatalogImportedAt,
    last_server_activity_at: state.lastServerMutationAt,
    local_store_path: local.path,
  };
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
    network_latency_ms: conn.ok ? latencyMs : null,
    server_db_ms: conn.ok && typeof conn.server_db_ms === 'number' ? conn.server_db_ms : null,
    circuit_breaker: getCircuitBreakerState(),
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

  state.cachedCentralConnectivity = {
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
  getCachedOrFreshConnectivity,
  getSyncStatus,
  getSyncDiagnostics,
  configureSyncServer,
  getDeadLetterQueue,
  requeueDeadLetter,
};
