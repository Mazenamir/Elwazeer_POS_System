const crypto = require('crypto');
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

async function applyInventoryOperation(tx, operation, payload) {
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
            const { adjustInventoryStock } = require('../../inventory/inventory.helpers');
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
          const { adjustInventoryStock } = require('../../inventory/inventory.helpers');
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
  return null;
}

module.exports = applyInventoryOperation;
