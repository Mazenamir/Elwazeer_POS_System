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

async function resolveRentalInventoryIdForSync(tx, candidateId, barcode, name, sizeCut, color) {
  const cleanBc = barcode ? String(barcode).trim() : '';
  const cleanName = name ? String(name).trim() : '';
  const cleanSize = sizeCut ? String(sizeCut).trim() : '';
  const cleanColor = color ? String(color).trim() : '';

  if (cleanBc) {
    const byBarcode = await tx.query(
      'SELECT id FROM rental_inventory WHERE barcode = $1 ORDER BY is_deleted ASC, id ASC LIMIT 1',
      [cleanBc]
    );
    if (byBarcode.rows.length) return byBarcode.rows[0].id;
  }

  const numId = Number(candidateId);
  if (numId && !Number.isNaN(numId) && numId > 0) {
    const byId = await tx.query('SELECT id, barcode, name FROM rental_inventory WHERE id = $1 LIMIT 1', [numId]);
    if (byId.rows.length) {
      const row = byId.rows[0];
      const rowBc = row.barcode ? String(row.barcode).trim() : '';
      if ((!cleanBc || !rowBc || rowBc === cleanBc) && (!cleanName || String(row.name || '').trim().toLowerCase() === cleanName.toLowerCase())) {
        return row.id;
      }
    }
  }

  if (cleanName) {
    if (cleanSize || cleanColor) {
      const byExactVariant = await tx.query(
        `SELECT id FROM rental_inventory
         WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))
           AND ($2 = '' OR LOWER(TRIM(COALESCE(size_cut, ''))) = LOWER(TRIM($2)))
           AND ($3 = '' OR LOWER(TRIM(COALESCE(color, ''))) = LOWER(TRIM($3)))
           AND is_deleted = FALSE
         ORDER BY id ASC LIMIT 1`,
        [cleanName, cleanSize, cleanColor]
      );
      if (byExactVariant.rows.length) return byExactVariant.rows[0].id;
    }
    const byName = await tx.query(
      'SELECT id FROM rental_inventory WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) AND is_deleted = FALSE ORDER BY id ASC LIMIT 1',
      [cleanName]
    );
    if (byName.rows.length) return byName.rows[0].id;
  }
  return null;
}

async function adjustRentalBranchStock(tx, rentalInvId, branchId, delta) {
  const rId = Number(rentalInvId);
  const bId = Number(branchId);
  const d = Number(delta || 0);
  if (!Number.isInteger(rId) || rId <= 0 || !Number.isInteger(bId) || bId <= 0 || d === 0) return;
  if (d < 0) {
    await tx.query(
      `INSERT INTO rental_inventory_branches (rental_inventory_id, branch_id, stock_level)
       VALUES ($1, $2, 0)
       ON CONFLICT (rental_inventory_id, branch_id)
       DO UPDATE SET stock_level = GREATEST(0, COALESCE(rental_inventory_branches.stock_level, 0) + $3)`,
      [rId, bId, d]
    );
  } else {
    await tx.query(
      `INSERT INTO rental_inventory_branches (rental_inventory_id, branch_id, stock_level)
       VALUES ($1, $2, $3)
       ON CONFLICT (rental_inventory_id, branch_id)
       DO UPDATE SET stock_level = COALESCE(rental_inventory_branches.stock_level, 0) + $3`,
      [rId, bId, d]
    );
  }
}

async function applyTransferOperation(tx, operation, payload) {
    if (operation.entity_type === 'stock_transfer') {
      const isRentalPayload = String(payload.inventory_type || '').toLowerCase() === 'rental'
        || (Boolean(payload.rental_inventory_id) && !payload.inventory_id);
      const rentalInvId = (isRentalPayload || payload.rental_inventory_id)
        ? await resolveRentalInventoryIdForSync(
            tx,
            payload.rental_inventory_id || payload.inventory_id,
            payload.rental_inventory_barcode || payload.barcode || payload.inventory_barcode || null,
            payload.rental_inventory_name || payload.inventory_name || null,
            payload.size_cut || null,
            payload.color || null
          )
        : null;
      const invId = !isRentalPayload && payload.inventory_id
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

      if (isRequest && isRentalPayload) {
        if (!rentalInvId) {
          return { success: false, not_found: true, error: 'RENTAL_INVENTORY_NOT_FOUND_ON_CENTRAL' };
        }
        if (fromBranch && toBranch && qty > 0) {
          if (transferUuid) {
            const existingReq = await tx.query('SELECT id FROM stock_transfers WHERE offline_uuid = $1 LIMIT 1', [transferUuid]);
            if (existingReq.rows.length) {
              return { success: true, id: existingReq.rows[0].id, deduplicated: true };
            }
          }
          const createdBy = await resolveUserId(tx, payload.created_by);
          const reqPriority = payload.priority === 'urgent' ? 'urgent' : 'normal';
          const reqNotes = payload.notes ? String(payload.notes) : null;
          const insReq = await tx.query(
            `INSERT INTO stock_transfers (inventory_id, inventory_type, rental_inventory_id, from_branch_id, to_branch_id, quantity, status, sizes_data, created_by, created_by_name, notes, priority, offline_uuid, updated_at)
             VALUES (NULL, 'rental', $1, $2, $3, $4, 'requested', NULL, $5, $6, $7, $8, $9, CURRENT_TIMESTAMP)
             RETURNING id`,
            [rentalInvId, fromBranch, toBranch, qty, createdBy, payload.created_by_name || null, reqNotes, reqPriority, transferUuid]
          );
          return { success: true, id: insReq.rows[0]?.id };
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
          `INSERT INTO stock_transfers (inventory_id, inventory_type, rental_inventory_id, from_branch_id, to_branch_id, quantity, status, sizes_data, created_by, created_by_name, notes, priority, offline_uuid, updated_at)
           VALUES ($1, 'sales', NULL, $2, $3, $4, 'requested', $5, $6, $7, $8, $9, $10, CURRENT_TIMESTAMP)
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
        if (!reqRow && isRentalPayload && rentalInvId && fromBranch && toBranch) {
          const byTuple = await tx.query(
            "SELECT * FROM stock_transfers WHERE rental_inventory_id = $1 AND from_branch_id = $2 AND to_branch_id = $3 AND status = 'requested' ORDER BY id DESC LIMIT 1 FOR UPDATE",
            [rentalInvId, fromBranch, toBranch]
          );
          if (byTuple.rows.length) reqRow = byTuple.rows[0];
        }
        if (!reqRow && !isRentalPayload && invId && fromBranch && toBranch) {
          const byTuple = await tx.query(
            "SELECT * FROM stock_transfers WHERE inventory_id = $1 AND from_branch_id = $2 AND to_branch_id = $3 AND status = 'requested' ORDER BY id DESC LIMIT 1 FOR UPDATE",
            [invId, fromBranch, toBranch]
          );
          if (byTuple.rows.length) reqRow = byTuple.rows[0];
        }
        if (reqRow) {
          const effIsRental = isRentalPayload
            || String(reqRow.inventory_type || '').toLowerCase() === 'rental'
            || (Boolean(reqRow.rental_inventory_id) && !reqRow.inventory_id);
          const effFromBranch = fromBranch || reqRow.from_branch_id;
          const effQty = qty > 0 ? qty : Number(reqRow.quantity || 0);
          if (effIsRental) {
            const effRentalInvId = rentalInvId || reqRow.rental_inventory_id;
            if (effRentalInvId && effFromBranch && effQty > 0) {
              await adjustRentalBranchStock(tx, effRentalInvId, effFromBranch, -effQty);
              const senderId = await resolveUserId(tx, payload.sender_id);
              await tx.query(
                "UPDATE stock_transfers SET status = 'pending', sender_id = $1, sender_name = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3",
                [senderId, payload.sender_name || null, reqRow.id]
              );
            }
            return { success: true };
          }
          const effInvId = invId || reqRow.inventory_id;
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

      // Handle rental inventory transfer / create / receive
      if (isRentalPayload && qty > 0) {
        if (operation.action === 'transfer' || operation.action === 'create') {
          if (!rentalInvId) {
            return { success: false, not_found: true, error: 'RENTAL_INVENTORY_NOT_FOUND_ON_CENTRAL' };
          }
          if (transferUuid) {
            const existingTr = await tx.query('SELECT id FROM stock_transfers WHERE offline_uuid = $1 LIMIT 1', [transferUuid]);
            if (existingTr.rows.length) {
              return { success: true, id: existingTr.rows[0].id, deduplicated: true };
            }
          }
          if (fromBranch) {
            await adjustRentalBranchStock(tx, rentalInvId, fromBranch, -qty);
          }
          if (isDirect && toBranch) {
            await adjustRentalBranchStock(tx, rentalInvId, toBranch, qty);
          }
          try {
            const createdBy = await resolveUserId(tx, payload.created_by || payload.sender_id);
            const senderId = await resolveUserId(tx, payload.sender_id);
            const receivedBy = isDirect ? await resolveUserId(tx, payload.received_by || payload.sender_id) : null;
            const receivedByName = isDirect ? (payload.received_by_name || payload.sender_name || null) : null;
            await tx.query(
              `INSERT INTO stock_transfers (inventory_id, inventory_type, rental_inventory_id, from_branch_id, to_branch_id, quantity, status, sizes_data, created_by, created_by_name, sender_id, sender_name, received_by, received_by_name, offline_uuid, updated_at)
               VALUES (NULL, 'rental', $1, $2, $3, $4, $5, NULL, $6, $7, $8, $9, $10, $11, $12, CURRENT_TIMESTAMP)`,
              [rentalInvId, fromBranch, toBranch, qty, isDirect ? 'completed' : 'pending', createdBy, payload.created_by_name || payload.sender_name || null, senderId, payload.sender_name || null, receivedBy, receivedByName, transferUuid]
            );
          } catch (err) {
            console.warn('[Sync] Non-critical warning inserting rental stock_transfers:', err.message);
          }
          return { success: true };
        }
      }

      if (isReceive && toBranch && qty > 0) {
        let matchedRow = null;
        if (transferUuid) {
          const byUuid = await tx.query("SELECT id, status, inventory_type, inventory_id, rental_inventory_id FROM stock_transfers WHERE offline_uuid = $1 LIMIT 1 FOR UPDATE", [transferUuid]);
          if (byUuid.rows.length) {
            if (byUuid.rows[0].status === 'received') {
              return { success: true, id: byUuid.rows[0].id, deduplicated: true };
            }
            matchedRow = byUuid.rows[0];
          }
        }
        if (!matchedRow && (payload.id || operation.entity_id)) {
          const byId = await tx.query("SELECT id, status, inventory_type, inventory_id, rental_inventory_id FROM stock_transfers WHERE id = $1 LIMIT 1 FOR UPDATE", [payload.id || operation.entity_id]);
          if (byId.rows.length && byId.rows[0].status === 'pending') {
            matchedRow = byId.rows[0];
          }
        }
        const effIsRental = isRentalPayload
          || (matchedRow && (String(matchedRow.inventory_type || '').toLowerCase() === 'rental' || (Boolean(matchedRow.rental_inventory_id) && !matchedRow.inventory_id)));

        if (effIsRental) {
          const effRentalInvId = rentalInvId || matchedRow?.rental_inventory_id;
          if (!effRentalInvId) {
            return { success: false, not_found: true, error: 'RENTAL_INVENTORY_NOT_FOUND_ON_CENTRAL' };
          }
          await adjustRentalBranchStock(tx, effRentalInvId, toBranch, qty);
          try {
            const receivedBy = await resolveUserId(tx, payload.received_by);
            const transferId = (matchedRow && matchedRow.status === 'pending' ? matchedRow.id : null) || payload.id || operation.entity_id;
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
                   WHERE rental_inventory_id = $3 AND from_branch_id = $4 AND to_branch_id = $5 AND status = 'pending'
                   ORDER BY id ASC LIMIT 1
                 )`,
                [receivedBy, payload.received_by_name || null, effRentalInvId, fromBranch, toBranch]
              );
            }
          } catch (err) {
            console.warn('[Sync] Non-critical warning updating rental stock_transfers:', err.message);
          }
          return { success: true };
        }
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
              `INSERT INTO stock_transfers (inventory_id, inventory_type, rental_inventory_id, from_branch_id, to_branch_id, quantity, status, sizes_data, created_by, created_by_name, sender_id, sender_name, received_by, received_by_name, offline_uuid, updated_at)
               VALUES ($1, 'sales', NULL, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, CURRENT_TIMESTAMP)`,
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
  return null;
}

module.exports = applyTransferOperation;
