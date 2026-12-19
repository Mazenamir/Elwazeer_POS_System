const config = require('../../config/env');
const db = require('../../database/connection');
const syncService = require('./sync.service');
const uploadSyncHelpers = require('./upload-sync.helpers');
const notificationsService = require('../notifications/notifications.service');
const errorLogger = require('../../core/error-logger');
const { normalizeServerError } = require('../../middleware/error.middleware');

async function ping(req, res) {
  const branchId = req.query?.branch_id || req.headers['x-branch-id'];
  if (branchId) {
    notificationsService.recordHeartbeat(branchId, 'online');
  }

  const dbStart = Date.now();
  let dbOk = false;
  try {
    dbOk = await db.isPrimaryDbAvailable();
  } catch {}
  const dbMs = Date.now() - dbStart;

  if (!dbOk) {
    return res.status(503).json({
      ok: false,
      error: 'Database unavailable',
      target: config.IS_SYNC_TARGET,
      db_ms: dbMs,
      time: new Date().toISOString(),
    });
  }

  let systemResetToken = null;
  try {
    const sRes = await db.query("SELECT value FROM settings WHERE key = 'system_reset_token'");
    systemResetToken = sRes.rows[0]?.value || null;
  } catch {}

  res.json({
    ok: true,
    target: config.IS_SYNC_TARGET,
    time: new Date().toISOString(),
    db_ms: dbMs,
    system_reset_token: systemResetToken,
    last_mutation_at: typeof syncService.getLastServerMutationAt === 'function'
      ? syncService.getLastServerMutationAt()
      : null,
  });
}

async function apply(req, res, next) {
  const expectedKey = process.env.SYNC_API_KEY || config.SYNC_API_KEY;
  if (!expectedKey) {
    return res.status(403).json({ error: 'Sync endpoint is disabled: SYNC_API_KEY not configured' });
  }
  if (req.headers['x-sync-key'] !== expectedKey) {
    return res.status(401).json({ error: 'Invalid sync key' });
  }

  const operation = req.body;
  if (!operation || !operation.operation_uuid || !operation.entity_type || !operation.payload) {
    return res.status(400).json({ error: 'Invalid sync operation' });
  }

  if (operation.branch_id) {
    notificationsService.recordHeartbeat(operation.branch_id, 'online');
  }

  try {
    const applyResult = await syncService.applyOperation(operation);
    if (applyResult && (applyResult.success === false || applyResult.not_found === true)) {
      const errCode = applyResult.error || (applyResult.not_found ? 'ENTITY_NOT_FOUND_ON_CENTRAL' : 'SYNC_APPLY_CONFLICT');
      errorLogger.logError({
        source: 'sync',
        level: 'warn',
        code: errCode,
        statusCode: 409,
        message: `تعارض عند تطبيق عملية مزامنة (${operation.entity_type} / ${operation.action})`,
        rawMessage: errCode,
        method: 'POST',
        path: '/api/sync/apply',
        branchId: operation.branch_id || null,
        details: {
          operation_uuid: operation.operation_uuid,
          entity_type: operation.entity_type,
          action: operation.action,
          entity_id: operation.entity_id,
          result: applyResult,
        },
      });
      return res.status(409).json({
        success: false,
        not_found: Boolean(applyResult.not_found),
        error: errCode,
        operation_uuid: operation.operation_uuid,
      });
    }
    res.json({ success: true, operation_uuid: operation.operation_uuid });
  } catch (err) {
    console.error('Sync apply failed:', err);
    const errorId = errorLogger.logError({
      source: 'sync',
      level: 'error',
      code: err?.code || 'SYNC_APPLY_FAILED',
      statusCode: 400,
      message: `فشل تطبيق عملية مزامنة (${operation.entity_type} / ${operation.action})`,
      rawMessage: err?.message || null,
      method: 'POST',
      path: '/api/sync/apply',
      branchId: operation.branch_id || null,
      stack: err?.stack || null,
      details: {
        operation_uuid: operation.operation_uuid,
        entity_type: operation.entity_type,
        action: operation.action,
        entity_id: operation.entity_id,
      },
    });
    res.status(400).json({ error: err.message, errorId });
  }
}

async function getStatus(req, res, next) {
  try {
    const status = await syncService.getSyncStatus();
    res.json(status);
  } catch (err) {
    next(err);
  }
}

async function run(req, res, next) {
  try {
    if (typeof syncService.isSyncActive === 'function' && syncService.isSyncActive()) {
      return res.status(409).json({ ok: false, inProgress: true, message: 'عملية المزامنة جارية بالفعل...' });
    }
    const result = await syncService.runSync(req.body?.limit);
    res.json(result);
  } catch (err) {
    next(err);
  }
}

async function runCycle(req, res, next) {
  try {
    if (typeof syncService.isSyncActive === 'function' && syncService.isSyncActive()) {
      return res.status(409).json({ ok: false, inProgress: true, message: 'عملية المزامنة جارية بالفعل...' });
    }
    const result = await syncService.runSyncCycle({ isManual: true, limit: req.body?.limit });
    res.json(result);
  } catch (err) {
    console.error('Sync cycle failed:', err);
    const norm = normalizeServerError(err);
    let errorId = null;
    if (norm.shouldLog) {
      errorId = errorLogger.logError({
        source: 'server',
        level: norm.statusCode >= 500 ? 'error' : 'warn',
        code: norm.code,
        statusCode: norm.statusCode,
        message: norm.message,
        rawMessage: err?.message || null,
        method: req?.method || null,
        path: req?.originalUrl || req?.url || '/api/sync/cycle',
        userId: req?.user?.id || null,
        username: req?.user?.username || null,
        branchId: req?.user?.branch_id || null,
        stack: err?.stack || null,
        details: {
          pgCode: err?.code || null,
          pgDetail: err?.detail || null,
        },
      });
    }
    res.status(norm.statusCode).json({
      ok: false,
      code: norm.code,
      error: norm.message,
      message: norm.message,
      ...(errorId ? { errorId } : {}),
    });
  }
}

async function getDeadLetter(req, res, next) {
  try {
    const { limit, offset } = req.query || {};
    const result = await syncService.getDeadLetterQueue({ limit, offset });
    res.json(result);
  } catch (err) {
    next(err);
  }
}

async function retryDeadLetter(req, res, next) {
  try {
    const { id } = req.body || {};
    const result = await syncService.requeueDeadLetter(id || 'all');
    res.json({ ok: true, ...result });
  } catch (err) {
    next(err);
  }
}

async function getCatalog(req, res, next) {
  const expectedKey = process.env.SYNC_API_KEY || config.SYNC_API_KEY;
  if (!expectedKey) {
    return res.status(403).json({ error: 'Sync endpoint is disabled: SYNC_API_KEY not configured' });
  }
  if (req.headers['x-sync-key'] !== expectedKey) {
    return res.status(401).json({ error: 'Invalid sync key' });
  }

  try {
    if (req.query?.branch_id) {
      notificationsService.recordHeartbeat(req.query.branch_id, 'online');
    }
    const snapshot = await syncService.exportCatalogWithMeta(req.query?.branch_id);
    if (snapshot.etag) {
      res.set('ETag', snapshot.etag);
      const ifNoneMatch = req.headers['if-none-match'];
      if (ifNoneMatch && ifNoneMatch.trim() === snapshot.etag) {
        return res.status(304).end();
      }
    }
    res.type('application/json').send(snapshot.json);
  } catch (err) {
    console.error('Export catalog failed:', err);
    res.status(500).json({ error: err.message });
  }
}

async function getTransfersDelta(req, res) {
  try {
    if (req.query?.branch_id) {
      notificationsService.recordHeartbeat(req.query.branch_id, 'online');
    }
    const delta = await syncService.exportTransfersDelta(req.query?.since || null);
    res.json(delta);
  } catch (err) {
    console.error('Export transfers delta failed:', err);
    res.status(500).json({ error: err.message });
  }
}

async function pull(req, res, next) {
  try {
    const result = await syncService.pullCatalogFromCentral({ force: true });
    res.json(result);
  } catch (err) {
    console.error('Pull catalog failed:', err);
    res.status(500).json({ error: err.message });
  }
}

async function getDiagnostics(req, res, next) {
  try {
    const diag = await syncService.getSyncDiagnostics();
    res.json(diag);
  } catch (err) {
    next(err);
  }
}

async function configure(req, res, next) {
  const syncKey = req.headers?.['x-sync-key'];
  const expectedKey = process.env.SYNC_API_KEY || config.SYNC_API_KEY;
  const isKeyValid = Boolean(syncKey && expectedKey && syncKey === expectedKey);
  const isAdmin = Boolean(req.user && req.user.role === 'admin');

  if (!isKeyValid && !isAdmin && !req.isSyncKeyAuthenticated) {
    return res.status(req.user ? 403 : 401).json({ error: 'Unauthorized: Admin privilege or sync key required' });
  }

  try {
    const result = await syncService.configureSyncServer(req.body);
    res.json(result);
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message, message: err.message });
  }
}

async function getUploadManifest(req, res, next) {
  try {
    await uploadSyncHelpers.repairLegacyImagePaths(db);
    const files = uploadSyncHelpers.listLocalUploadImages();
    res.json({ ok: true, files });
  } catch (err) {
    next(err);
  }
}

async function getUploadFile(req, res, next) {
  try {
    const filePath = uploadSyncHelpers.resolveExistingUploadFile(req.query?.path);
    if (!filePath) {
      return res.status(404).json({ error: 'Image file not found' });
    }
    return res.sendFile(filePath);
  } catch (err) {
    next(err);
  }
}

async function pushUploadFile(req, res, next) {
  try {
    const { path: relPath, data_base64: dataBase64 } = req.body || {};
    if (!relPath || !dataBase64 || typeof dataBase64 !== 'string') {
      return res.status(400).json({ error: 'Missing path or data_base64' });
    }
    const cleanB64 = dataBase64.replace(/^data:image\/[a-zA-Z0-9+]+;base64,/, '');
    const buffer = Buffer.from(cleanB64, 'base64');
    const saved = uploadSyncHelpers.saveUploadedImageBuffer(relPath, buffer);
    res.json(saved);
  } catch (err) {
    if (err.statusCode === 400) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
}

module.exports = {
  ping,
  apply,
  getCatalog,
  getTransfersDelta,
  pull,
  getStatus,
  run,
  runCycle,
  getDiagnostics,
  configure,
  getDeadLetter,
  retryDeadLetter,
  getUploadManifest,
  getUploadFile,
  pushUploadFile,
};

