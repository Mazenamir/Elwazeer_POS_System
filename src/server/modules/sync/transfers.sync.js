const db = require('../../database/connection');
const config = require('../../config/env');
const { fetchWithTimeout } = require('./sync.utils');
const {
  MAX_SYNC_ATTEMPTS,
  inFlightSyncOpIds,
  state,
  isCircuitOpen,
} = require('./sync.state');

async function exportTransfersDelta(since = null) {
  const serverTime = new Date().toISOString();
  let transfersRes;
  if (since && !Number.isNaN(Date.parse(since))) {
    // 30s safety window for clock skew / uncommitted inflight transactions
    const safeSince = new Date(Date.parse(since) - 30000).toISOString();
    transfersRes = await db.query(
      `SELECT id, inventory_id,
              COALESCE(inventory_type, CASE WHEN rental_inventory_id IS NOT NULL THEN 'rental' ELSE 'sales' END) AS inventory_type,
              rental_inventory_id,
              from_branch_id, to_branch_id, quantity, transfer_date, status, updated_at,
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
      `SELECT id, inventory_id,
              COALESCE(inventory_type, CASE WHEN rental_inventory_id IS NOT NULL THEN 'rental' ELSE 'sales' END) AS inventory_type,
              rental_inventory_id,
              from_branch_id, to_branch_id, quantity, transfer_date, status, updated_at,
              sizes_data, created_by, sender_id, received_by, sender_name, received_by_name, created_by_name,
              notes, COALESCE(priority, 'normal') AS priority, offline_uuid
       FROM stock_transfers
       ORDER BY COALESCE(updated_at, transfer_date) DESC, id DESC
       LIMIT 100`
    );
  }

  const transfers = transfersRes.rows || [];
  const invIds = Array.from(new Set(transfers.map((t) => Number(t.inventory_id)).filter((id) => Number.isInteger(id) && id > 0)));
  const rentalInvIds = Array.from(new Set(transfers.map((t) => Number(t.rental_inventory_id)).filter((id) => Number.isInteger(id) && id > 0)));
  let inventoryBranches = [];
  let inventorySizes = [];
  let rentalInventoryBranches = [];
  const queries = [];
  if (invIds.length > 0) {
    queries.push(
      db.query(
        'SELECT inventory_id, branch_id, stock_level FROM inventory_branches WHERE inventory_id = ANY($1::int[])',
        [invIds]
      ).then((r) => { inventoryBranches = r.rows || []; }),
      db.query(
        'SELECT id, inventory_id, size_id, size_name, color_name, barcode, stock_level, branch_id FROM inventory_sizes WHERE inventory_id = ANY($1::int[])',
        [invIds]
      ).then((r) => { inventorySizes = r.rows || []; })
    );
  }
  if (rentalInvIds.length > 0) {
    queries.push(
      db.query(
        'SELECT rental_inventory_id, branch_id, stock_level FROM rental_inventory_branches WHERE rental_inventory_id = ANY($1::int[])',
        [rentalInvIds]
      ).then((r) => { rentalInventoryBranches = r.rows || []; })
    );
  }
  if (queries.length > 0) {
    await Promise.all(queries);
  }

  return {
    server_time: serverTime,
    stock_transfers: transfers,
    inventory_branches: inventoryBranches,
    inventory_sizes: inventorySizes,
    rental_inventory_branches: rentalInventoryBranches,
  };
}

async function importTransfersDeltaIntoBranch(delta, targetSqlite = null) {
  const baseSqlite = targetSqlite || db.sqlite;
  if (!baseSqlite || !delta) return { ok: false, updated: 0 };

  const transfers = Array.isArray(delta.stock_transfers) ? delta.stock_transfers : [];
  const invBranches = Array.isArray(delta.inventory_branches) ? delta.inventory_branches : [];
  const invSizes = Array.isArray(delta.inventory_sizes) ? delta.inventory_sizes : [];
  const rentalInvBranches = Array.isArray(delta.rental_inventory_branches) ? delta.rental_inventory_branches : [];

  if (transfers.length === 0 && invBranches.length === 0 && invSizes.length === 0 && rentalInvBranches.length === 0) {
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
    const pendingInvIds = new Set();
    const pendingRentalInvIds = new Set();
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
          if (p?.inventory_type === 'rental' && p?.rental_inventory_id) {
            pendingRentalInvIds.add(Number(p.rental_inventory_id));
          } else if (p?.inventory_id) {
            pendingInvIds.add(Number(p.inventory_id));
          }
        } catch {}
      }
    } catch {}

    const cleanUuidStmt = sqlite.prepare('DELETE FROM stock_transfers WHERE offline_uuid = ? AND id != ?');
    const trStmt = sqlite.prepare(`
      INSERT INTO stock_transfers (
        id, inventory_id, inventory_type, rental_inventory_id, from_branch_id, to_branch_id, quantity, transfer_date,
        status, updated_at, sizes_data, created_by, sender_id, received_by,
        sender_name, received_by_name, created_by_name, notes, priority, offline_uuid
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        inventory_id = excluded.inventory_id,
        inventory_type = excluded.inventory_type,
        rental_inventory_id = excluded.rental_inventory_id,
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
      const trType = tr.inventory_type === 'rental' || (tr.rental_inventory_id && !tr.inventory_id) ? 'rental' : 'sales';
      trStmt.run(
        tr.id,
        tr.inventory_id || null,
        trType,
        tr.rental_inventory_id || null,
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
      if (pendingInvIds.has(Number(ib.inventory_id))) continue;
      ibStmt.run(ib.inventory_id, ib.branch_id, Number(ib.stock_level || 0));
      if (ib.inventory_id) affectedInvIds.add(Number(ib.inventory_id));
    }

    const delConflictingSizeStmt = sqlite.prepare(`
      DELETE FROM inventory_sizes
      WHERE id != ?
        AND inventory_id = ?
        AND LOWER(TRIM(COALESCE(size_name, ''))) = LOWER(TRIM(COALESCE(?, '')))
        AND LOWER(TRIM(COALESCE(color_name, ''))) = LOWER(TRIM(COALESCE(?, '')))
        AND COALESCE(branch_id, 1) = COALESCE(?, 1)
    `);
    const isStmt = sqlite.prepare(`
      INSERT INTO inventory_sizes (id, inventory_id, size_id, size_name, color_name, barcode, stock_level, branch_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        inventory_id = excluded.inventory_id,
        size_id = excluded.size_id,
        size_name = excluded.size_name,
        color_name = excluded.color_name,
        barcode = excluded.barcode,
        stock_level = excluded.stock_level,
        branch_id = excluded.branch_id
    `);
    for (const sz of invSizes) {
      if (pendingInvIds.has(Number(sz.inventory_id))) continue;
      const sName = String(sz.size_name ?? '');
      const cName = String(sz.color_name ?? '');
      const bId = sz.branch_id || 1;
      delConflictingSizeStmt.run(sz.id, sz.inventory_id, sName, cName, bId);
      try {
        isStmt.run(
          sz.id,
          sz.inventory_id,
          sz.size_id || null,
          sName,
          cName,
          sz.barcode || null,
          Number(sz.stock_level || 0),
          bId
        );
      } catch (szErr) {
        if (String(szErr.message).includes('UNIQUE')) {
          const conflicting = sqlite.prepare(
            'SELECT id, inventory_id, size_name, color_name, branch_id FROM inventory_sizes WHERE id = ? OR (inventory_id = ? AND COALESCE(branch_id,1) = ?)'
          ).all(sz.id, sz.inventory_id, bId);
          console.error('[transfers.sync] size unique conflict:', { incoming: sz, conflicting });
        }
        throw szErr;
      }
      if (sz.inventory_id) affectedInvIds.add(Number(sz.inventory_id));
    }

    const updInvStmt = sqlite.prepare(
      'UPDATE inventory SET stock_level = COALESCE((SELECT SUM(stock_level) FROM inventory_branches WHERE inventory_id = ?), 0) WHERE id = ?'
    );
    for (const invId of affectedInvIds) {
      updInvStmt.run(invId, invId);
    }

    const ribStmt = sqlite.prepare(`
      INSERT INTO rental_inventory_branches (rental_inventory_id, branch_id, stock_level)
      VALUES (?, ?, ?)
      ON CONFLICT(rental_inventory_id, branch_id) DO UPDATE SET stock_level = excluded.stock_level
    `);
    const affectedRentalInvIds = new Set();
    for (const rib of rentalInvBranches) {
      if (!rib.rental_inventory_id || !rib.branch_id) continue;
      if (pendingRentalInvIds.has(Number(rib.rental_inventory_id))) continue;
      ribStmt.run(rib.rental_inventory_id, rib.branch_id, Number(rib.stock_level || 0));
      affectedRentalInvIds.add(Number(rib.rental_inventory_id));
    }
    if (affectedRentalInvIds.size > 0) {
      const updRentalInvStmt = sqlite.prepare(
        'UPDATE rental_inventory SET stock_level = COALESCE((SELECT SUM(stock_level) FROM rental_inventory_branches WHERE rental_inventory_id = ?), 0) WHERE id = ?'
      );
      for (const rId of affectedRentalInvIds) {
        try { updRentalInvStmt.run(rId, rId); } catch {}
      }
    }

    if (transfers.length > 0 || affectedInvIds.size > 0 || affectedRentalInvIds.size > 0) {
      state.lastCatalogImportedAt = new Date().toISOString();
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
  if (state.isTransfersDeltaActive || isCircuitOpen() || (state.cachedCentralConnectivity.checked_at > 0 && !state.cachedCentralConnectivity.online)) {
    return { ok: false, updated: 0, skipped: true };
  }
  state.isTransfersDeltaActive = true;
  try {
    const sinceParam = state.lastTransfersDeltaAt ? `&since=${encodeURIComponent(state.lastTransfersDeltaAt)}` : '';
    const url = `${config.SYNC_SERVER_URL}/api/sync/transfers-delta?branch_id=${encodeURIComponent(config.BRANCH_ID || '')}${sinceParam}`;
    const response = await fetchWithTimeout(url, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        ...(config.SYNC_API_KEY ? { 'x-sync-key': config.SYNC_API_KEY } : {}),
      },
    }, 6000);
    if (!response.ok) return { ok: false, updated: 0 };
    const delta = await response.json();
    if (delta?.server_time) {
      state.lastTransfersDeltaAt = delta.server_time;
    }
    const hasTransfers = Array.isArray(delta?.stock_transfers) && delta.stock_transfers.length > 0;
    const hasRentalBranches = Array.isArray(delta?.rental_inventory_branches) && delta.rental_inventory_branches.length > 0;
    if (!hasTransfers && !hasRentalBranches) {
      return { ok: true, updated: 0 };
    }
    return await importTransfersDeltaIntoBranch(delta);
  } finally {
    state.isTransfersDeltaActive = false;
  }
}

async function pushUrgentTransferQueue() {
  if (!config.IS_BRANCH_MODE || !config.SYNC_SERVER_URL) {
    return { synced: 0, failed: 0 };
  }
  if (state.isUrgentTransferPushActive) {
    return { synced: 0, failed: 0, skipped: true };
  }
  state.isUrgentTransferPushActive = true;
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
    state.isUrgentTransferPushActive = false;
  }
}

module.exports = {
  exportTransfersDelta,
  importTransfersDeltaIntoBranch,
  pullTransfersDeltaFromCentral,
  pushUrgentTransferQueue,
};
