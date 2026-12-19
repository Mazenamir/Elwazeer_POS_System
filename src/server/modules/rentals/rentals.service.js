const db = require('../../database/connection');
const config = require('../../config/env');
const { CAIRO_DATE_SQL, CAIRO_NOW_SQL, DEFAULT_RENTAL_FINE_PER_DAY } = require('../../../shared/constants/system');
const { hasInventoryAdminAccess, hasInventoryAllBranchesAccess, isBranchScopedUser } = require('../../../shared/constants/permissions');
const { dateOnly, daysBetween, getDatabaseCairoNow } = require('../../../shared/utils/date');
const { likePattern, newUuid, getInitialsFromName } = require('../../../shared/utils/string');
const { clampInt, roundCurrency } = require('../../../shared/utils/numbers');
const { parsePagination, appendPagination, paginatedPayload } = require('../../../shared/utils/pagination');
const { normalizeBarcodeInput, getAvailableBarcode, assertBarcodeAvailable, generateUniqueBarcode, adjustInventoryStock, resolveCategoryQuery } = require('../inventory/inventory.helpers');
const { queueSyncOperation, logActivity } = require('../../database/sync.helpers');
const {
  getRentalAvailability,
  getRentalGroupRows,
  getOrCreateSalesInventoryForRental,
  recalculateCustomerTotalSpent,
  allocateNextRentalBranchInvoiceNumber,
} = require('./rentals.helpers');
const { normalizePaymentMethod } = require('../reports/reports.helpers');
const { applyWalletMutationPg } = require('../customers/customers.service');
const { hasBranchAccess, validateBranchAccess, resolveEffectiveBranchId, getUserAuthorizedBranchIds, isBranchRentalsEnabled } = require('../../middleware/branchScope.middleware');
const { saveBase64ImageIfPresent } = require('../../middleware/upload.middleware');

async function markRentalsPendingSyncIfBranch(tx, rentalIds) {
  const isBranch = Boolean(config.IS_BRANCH_MODE || tx?._isBranchMode || tx?.sqlite);
  if (!isBranch || !Array.isArray(rentalIds) || rentalIds.length === 0) return;
  try {
    await tx.query('UPDATE rentals SET pending_sync = 1 WHERE id = ANY($1::int[])', [rentalIds]);
  } catch {}
}

function touchSyncActivity() {
  if (config.IS_BRANCH_MODE || db.sqlite) return;
  try {
    const { touchServerMutation } = require('../sync/sync.state');
    if (typeof touchServerMutation === 'function') {
      touchServerMutation();
    }
  } catch {}
}

let _pgHasRemainingAmountCol = null;
async function hasRentalsRemainingAmountCol(tx) {
  if (tx?.sqlite || db.sqlite) return true;
  if (_pgHasRemainingAmountCol !== null) return _pgHasRemainingAmountCol;
  try {
    const r = await tx.query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'rentals' AND column_name = 'remaining_amount' LIMIT 1"
    );
    _pgHasRemainingAmountCol = r.rows.length > 0;
  } catch {
    _pgHasRemainingAmountCol = false;
  }
  return _pgHasRemainingAmountCol;
}

function resolveTargetRentalBranch(body, branchStocks, user) {
  const firstStockBranch = Array.isArray(branchStocks) && branchStocks[0]?.branch_id;
  const requestedBranchId = Number(body?.branch_id || firstStockBranch || user?.branch_id || config.BRANCH_ID || 1) || 1;
  if (isBranchScopedUser(user)) {
    return hasBranchAccess(user, requestedBranchId)
      ? requestedBranchId
      : (Number(user?.branch_id) || Number(config.BRANCH_ID) || 1);
  }
  return requestedBranchId;
}

async function resolveRentalBarcode(tx, candidateBarcode, fallbackPrefix = 'RENT') {
  let clean = candidateBarcode ? normalizeBarcodeInput(candidateBarcode) : null;
  if (clean) {
    try {
      await assertBarcodeAvailable(tx, clean);
      return clean;
    } catch {
      // Collision with an existing item or size variant: generate a fresh independent rental barcode
    }
  }
  return generateUniqueBarcode(tx, { prefix: fallbackPrefix });
}

async function findExistingRentalInventoryRow(tx, { name, category, sizeCut, color }) {
  const { rows } = await tx.query(
    `SELECT * FROM rental_inventory
     WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))
       AND COALESCE(LOWER(TRIM(category)), '') = COALESCE(LOWER(TRIM($2)), '')
       AND COALESCE(LOWER(TRIM(size_cut)), '') = COALESCE(LOWER(TRIM($3)), '')
       AND COALESCE(LOWER(TRIM(color)), '') = COALESCE(LOWER(TRIM($4)), '')
       AND is_deleted = FALSE
     LIMIT 1`,
    [name, category || '', sizeCut || '', color || '']
  );
  return rows[0] || null;
}

async function upsertRentalBranchStock(tx, rentalInventoryId, branchId, quantity, { increment = false } = {}) {
  const qty = Math.max(0, Number(quantity) || 0);
  const conflictClause = increment
    ? 'ON CONFLICT (rental_inventory_id, branch_id) DO UPDATE SET stock_level = rental_inventory_branches.stock_level + $3'
    : 'ON CONFLICT (rental_inventory_id, branch_id) DO UPDATE SET stock_level = $3';
  await tx.query(
    `INSERT INTO rental_inventory_branches (rental_inventory_id, branch_id, stock_level)
     VALUES ($1, $2, $3)
     ${conflictClause}`,
    [rentalInventoryId, Number(branchId), qty]
  );
}

function isValidIsoDate(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

async function listRentalInventory(query = {}, user = null, req = null) {
  const pagination = parsePagination(req || { query }, 60, 10000, true);
  const canViewAllBranches = hasInventoryAllBranchesAccess(user);
  const targetRentalBranchId = (!canViewAllBranches && user?.branch_id)
    ? user.branch_id
    : (query.branch_id && query.branch_id !== 'all' ? query.branch_id : null);

  let branchJoinFilter = '';
  const params = [];
  const where = ['ri.is_deleted = FALSE'];
  let branchParamIdx = null;

  if (targetRentalBranchId) {
    params.push(targetRentalBranchId);
    branchParamIdx = params.length;
    branchJoinFilter = `AND rib.branch_id = $${branchParamIdx}`;
    const stockFilter = (query.stock_status === 'in_stock' || query.only_branch === 'true' || query.branch_only === 'true')
      ? 'AND rib_filter.stock_level > 0'
      : '';
    where.push(`EXISTS (
      SELECT 1 FROM rental_inventory_branches rib_filter
      WHERE rib_filter.rental_inventory_id = ri.id
        AND rib_filter.branch_id = $${branchParamIdx}
        ${stockFilter}
    )`);
    where.push(`(
      COALESCE((SELECT allowed_gender FROM branches WHERE id = $${branchParamIdx}), 'both') = 'both'
      OR COALESCE(ri.gender, 'both') = 'both'
      OR ri.gender = (SELECT allowed_gender FROM branches WHERE id = $${branchParamIdx})
    )`);
  }

  if (query.stock_status && query.stock_status !== 'all') {
    if (query.stock_status === 'in_stock') {
      if (!targetRentalBranchId) {
        where.push('EXISTS (SELECT 1 FROM rental_inventory_branches rib_s WHERE rib_s.rental_inventory_id = ri.id AND rib_s.stock_level > 0)');
      }
    } else if (query.stock_status === 'out_of_stock') {
      if (branchParamIdx) {
        where.push(`COALESCE((SELECT SUM(rib_s.stock_level) FROM rental_inventory_branches rib_s WHERE rib_s.rental_inventory_id = ri.id AND rib_s.branch_id = $${branchParamIdx}), 0) <= 0`);
      } else {
        where.push(`COALESCE((SELECT SUM(rib_s.stock_level) FROM rental_inventory_branches rib_s WHERE rib_s.rental_inventory_id = ri.id), 0) <= 0`);
      }
    }
  }

  if (query.search) {
    params.push(likePattern(query.search));
    where.push(`(
      ri.name ILIKE $${params.length}
      OR ri.barcode ILIKE $${params.length}
      OR CAST(ri.id AS text) ILIKE $${params.length}
      OR ri.category ILIKE $${params.length}
      OR ri.color ILIKE $${params.length}
      OR ri.size_cut ILIKE $${params.length}
    )`);
  }

  if (query.name) {
    params.push(likePattern(query.name));
    where.push(`ri.name ILIKE $${params.length}`);
  }
  if (query.barcode) {
    params.push(likePattern(query.barcode));
    where.push(`ri.barcode ILIKE $${params.length}`);
  }
  const catQuery = resolveCategoryQuery(query.category);
  if (catQuery) {
    if (catQuery.type === 'suits') {
      where.push(`(ri.category ILIKE '%SUIT%' OR ri.category ILIKE '%بدل%')`);
    } else if (catQuery.type === 'other') {
      where.push(`(ri.category IS NULL OR TRIM(ri.category) = '' OR LOWER(TRIM(ri.category)) IN ('أخرى', 'اخري', 'other', 'uncategorized'))`);
    } else if (catQuery.type === 'in') {
      const placeholders = catQuery.values.map((v) => {
        params.push(v);
        return `LOWER($${params.length})`;
      }).join(', ');
      where.push(`LOWER(TRIM(ri.category)) IN (${placeholders})`);
    } else {
      params.push(catQuery.value);
      where.push(`LOWER(TRIM(ri.category)) = LOWER(TRIM($${params.length}))`);
    }
  }
  if (query.color) {
    params.push(likePattern(query.color));
    where.push(`ri.color ILIKE $${params.length}`);
  }
  if (query.size) {
    params.push(likePattern(query.size));
    where.push(`ri.size_cut ILIKE $${params.length}`);
  }

  const whereClause = `WHERE ${where.join(' AND ')}`;

  const stockLevelExpr = branchParamIdx
    ? `COALESCE((SELECT SUM(rib_s.stock_level) FROM rental_inventory_branches rib_s WHERE rib_s.rental_inventory_id = ri.id AND rib_s.branch_id = $${branchParamIdx}), 0)::int`
    : `COALESCE((SELECT SUM(rib_s.stock_level) FROM rental_inventory_branches rib_s WHERE rib_s.rental_inventory_id = ri.id), 0)::int`;

  const totalStockExpr = `COALESCE((SELECT SUM(rib_tot.stock_level) FROM rental_inventory_branches rib_tot WHERE rib_tot.rental_inventory_id = ri.id), 0)::int`;

  const branchStocksExpr = `COALESCE((SELECT json_agg(json_build_object('branch_id', rib_all.branch_id, 'stock_level', rib_all.stock_level)) FROM rental_inventory_branches rib_all WHERE rib_all.rental_inventory_id = ri.id), '[]'::json)`;

  let orderBy = 'ORDER BY ri.id DESC';
  if (query.sort === 'price_desc') {
    orderBy = 'ORDER BY (ri.price IS NULL), CAST(ri.price AS numeric) DESC, ri.id DESC';
  } else if (query.sort === 'price_asc') {
    orderBy = 'ORDER BY (ri.price IS NULL), CAST(ri.price AS numeric) ASC, ri.id DESC';
  } else if (query.sort === 'name_asc') {
    orderBy = 'ORDER BY TRIM(ri.name) ASC, ri.id DESC';
  } else if (query.sort === 'name_desc') {
    orderBy = 'ORDER BY TRIM(ri.name) DESC, ri.id DESC';
  } else if (query.sort === 'stock_desc') {
    orderBy = `ORDER BY ${stockLevelExpr} DESC, ri.id DESC`;
  } else if (query.sort === 'stock_asc') {
    orderBy = `ORDER BY ${stockLevelExpr} ASC, ri.id DESC`;
  } else if (query.sort === 'oldest') {
    orderBy = 'ORDER BY ri.id ASC';
  } else if (query.sort === 'latest') {
    orderBy = 'ORDER BY ri.id DESC';
  }

  let selectQuery = `
    SELECT ri.*, 
           ${stockLevelExpr} as stock_level,
           ${totalStockExpr} as total_stock,
           ${branchStocksExpr} as branch_stocks
    FROM rental_inventory ri
    ${whereClause}
    ${orderBy}
  `;

  const countQuery = `SELECT COUNT(*)::int as total FROM rental_inventory ri ${whereClause}`;
  const queryParams = [...params];

  if (pagination.enabled) {
    selectQuery = appendPagination(selectQuery, queryParams, pagination);
    const [dataRes, countRes] = await Promise.all([
      db.query(selectQuery, queryParams),
      db.query(countQuery, params),
    ]);
    return paginatedPayload(dataRes.rows, countRes.rows[0]?.total || 0, pagination);
  }

  const { rows } = await db.query(selectQuery, queryParams);
  return paginatedPayload(rows, rows.length, { page: 1, limit: rows.length, total: rows.length });
}

async function createRentalInventory(body, user) {
  let { name, category, size_cut, color, barcode, image_url, branch_stocks, stock_level, price, rental_price, gender, sizes } = body || {};
  if (typeof image_url === 'string') {
    image_url = saveBase64ImageIfPresent(image_url.trim());
  }
  if (typeof sizes === 'string') {
    try { sizes = JSON.parse(sizes); } catch { sizes = null; }
  }
  if (typeof branch_stocks === 'string') {
    try { branch_stocks = JSON.parse(branch_stocks); } catch { branch_stocks = null; }
  }
  barcode = normalizeBarcodeInput(barcode);
  const itemPrice = Number(price ?? rental_price ?? 0) || 0;
  const itemGender = gender || 'both';

  const targetBranch = resolveTargetRentalBranch(body, branch_stocks, user);
  const hasExplicitBranchStocks = !isBranchScopedUser(user) && Array.isArray(branch_stocks) && branch_stocks.length > 0;
  const singleFallbackQty = Math.max(0, Number(stock_level) || 0);

  if (!hasExplicitBranchStocks) {
    branch_stocks = [{ branch_id: targetBranch, stock_level: singleFallbackQty }];
  } else {
    branch_stocks = branch_stocks
      .filter((bs) => bs && bs.branch_id)
      .map((bs) => ({ branch_id: Number(bs.branch_id), stock_level: Math.max(0, Number(bs.stock_level) || 0) }));
  }

  if (targetBranch) {
    if (!await isBranchRentalsEnabled(targetBranch)) {
      const err = new Error('قسم التأجير معطل في هذا الفرع');
      err.statusCode = 400;
      throw err;
    }
  }

  const item = await db.transaction(async (tx) => {
    if (Array.isArray(sizes) && sizes.length > 0) {
      const createdItems = [];
      for (const s of sizes) {
        const sQty = Math.max(0, Number(s?.stock_level ?? s?.stock ?? 0) || 0);
        const sName = String(s?.size_name || s?.size || size_cut || '').trim();
        const sColor = String(s?.color_name || s?.color || color || '').trim();
        const sBarcode = await resolveRentalBarcode(tx, s?.barcode, 'RENT');

        const { rows } = await tx.query(
          `INSERT INTO rental_inventory (name, category, size_cut, color, barcode, price, image_url, gender) 
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
          [name, category, sName, sColor, sBarcode, itemPrice, image_url, itemGender]
        );
        const newItem = rows[0];

        // Each size variant is its own rental piece; its branch stock MUST come strictly
        // from that size's stock_level, never from the summed product-level branch_stocks.
        const itemBranchStocks = Array.isArray(s?.branch_stocks) && s.branch_stocks.length > 0
          ? s.branch_stocks
              .filter((bs) => bs && bs.branch_id)
              .map((bs) => ({ branch_id: Number(bs.branch_id), stock_level: Math.max(0, Number(bs.stock_level) || 0) }))
          : [{ branch_id: targetBranch, stock_level: sQty }];

        for (const bs of itemBranchStocks) {
          await upsertRentalBranchStock(tx, newItem.id, bs.branch_id, bs.stock_level);
        }

        const targetStockEntry = itemBranchStocks.find((bs) => Number(bs.branch_id) === Number(targetBranch));
        const itemTargetQty = targetStockEntry ? targetStockEntry.stock_level : sQty;

        await queueSyncOperation(tx, null, 'rental_inventory', 'create', newItem.id, targetBranch, {
          ...newItem,
          stock_level: itemTargetQty,
          branch_stocks: itemBranchStocks,
        });

        createdItems.push({
          ...newItem,
          stock_level: itemTargetQty,
          branch_stocks: itemBranchStocks,
        });
      }

      const firstItem = createdItems[0];
      return {
        ...firstItem,
        created_items: createdItems,
        total_created: createdItems.length,
      };
    }

    if (barcode) {
      await assertBarcodeAvailable(tx, barcode);
    } else {
      barcode = await generateUniqueBarcode(tx, { prefix: 'RENT' });
    }

    const { rows } = await tx.query(
      `INSERT INTO rental_inventory (name, category, size_cut, color, barcode, price, image_url, gender) 
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [name, category, size_cut, color, barcode, itemPrice, image_url, itemGender]
    );
    const newItem = rows[0];

    const finalBranchStocks = isBranchScopedUser(user)
      ? [{ branch_id: targetBranch, stock_level: singleFallbackQty }]
      : (Array.isArray(branch_stocks) ? branch_stocks : []);

    for (const bs of finalBranchStocks) {
      if (bs.branch_id) {
        await upsertRentalBranchStock(tx, newItem.id, bs.branch_id, bs.stock_level);
      }
    }

    const targetStockEntry = finalBranchStocks.find((bs) => Number(bs.branch_id) === Number(targetBranch));
    const resolvedQty = targetStockEntry ? targetStockEntry.stock_level : singleFallbackQty;

    await queueSyncOperation(tx, null, 'rental_inventory', 'create', newItem.id, targetBranch, {
      ...newItem,
      stock_level: resolvedQty,
      branch_stocks: finalBranchStocks,
    });

    const hydratedItem = {
      ...newItem,
      stock_level: resolvedQty,
      branch_stocks: finalBranchStocks,
    };
    return {
      ...hydratedItem,
      created_items: [hydratedItem],
      total_created: 1,
    };
  });

  touchSyncActivity();
  if (user) {
    await logActivity(
      user.id,
      user.username,
      'إضافة منتج تأجير',
      `تم إضافة "${name}" للمخزون التأجيري`,
      'RentalInventory',
      user.role === 'branch_user' ? user.branch_id : null
    );
  }

  return item;
}

async function checkAvailability(id, branchId, pickupDate, returnDate, user) {
  let b_id = resolveEffectiveBranchId(user, branchId);
  if (isBranchScopedUser(user) && user.branch_id) {
    b_id = user.branch_id;
  }

  if (!b_id || !pickupDate || !returnDate) {
    const err = new Error('Missing branch_id, pickup_date, or return_date');
    err.statusCode = 400;
    throw err;
  }
  const cleanPickup = dateOnly(pickupDate);
  const cleanReturn = dateOnly(returnDate);
  if (!isValidIsoDate(cleanPickup) || !isValidIsoDate(cleanReturn)) {
    const err = new Error('صيغة التاريخ غير صالحة. الصيغة المطلوبة YYYY-MM-DD');
    err.statusCode = 400;
    throw err;
  }
  if (cleanReturn < cleanPickup) {
    const err = new Error('تاريخ الإرجاع يجب أن يكون في نفس يوم الاستلام أو بعده');
    err.statusCode = 400;
    throw err;
  }
  if (daysBetween(cleanPickup, cleanReturn) > 365) {
    const err = new Error('لا يمكن أن تتجاوز مدة الحجز سنة واحدة (365 يوماً)');
    err.statusCode = 400;
    throw err;
  }

  const itemRes = await db.query('SELECT id FROM rental_inventory WHERE id = $1 AND is_deleted = FALSE', [id]);
  if (itemRes.rows.length === 0) {
    const err = new Error('منتج التأجير غير موجود أو تم حذفه');
    err.statusCode = 404;
    throw err;
  }

  return getRentalAvailability(db, id, b_id, cleanPickup, cleanReturn);
}

async function updateRentalInventory(id, body, user) {
  if (!hasInventoryAdminAccess(user)) {
    const err = new Error('Inventory admin only');
    err.statusCode = 403;
    throw err;
  }

  let { name, category, size_cut, color, barcode, image_url, branch_stocks, stock_level, price, rental_price } = body || {};
  if (typeof image_url === 'string') {
    image_url = saveBase64ImageIfPresent(image_url.trim());
  }
  barcode = normalizeBarcodeInput(barcode);
  const itemPrice = Number(price ?? rental_price ?? 0) || 0;

  if (isBranchScopedUser(user)) {
    const ownStock = Array.isArray(branch_stocks)
      ? branch_stocks.find((bs) => Number(bs.branch_id) === Number(user.branch_id))
      : null;
    const effStock = ownStock ? ownStock.stock_level : (stock_level !== undefined && stock_level !== null ? Number(stock_level) : 0);
    branch_stocks = [{ branch_id: user.branch_id, stock_level: effStock }];
  } else if ((stock_level !== undefined && stock_level !== null && stock_level !== '') && (!branch_stocks || !branch_stocks.length)) {
    const effectiveBranchId = Number(body?.branch_id || user?.branch_id || config.BRANCH_ID || 1);
    branch_stocks = [{ branch_id: effectiveBranchId, stock_level: Number(stock_level) || 0 }];
  }

  if (barcode) {
    const existingRental = await db.query(
      'SELECT id FROM rental_inventory WHERE barcode = $1 AND id != $2 AND is_deleted = FALSE',
      [barcode, id]
    );
    if (existingRental.rows.length > 0) {
      const err = new Error('هذا الباركود مستخدم بالفعل لمنتج تأجير آخر');
      err.statusCode = 400;
      throw err;
    }
    const existingInventory = await db.query(
      'SELECT id FROM inventory WHERE barcode = $1 AND is_deleted = FALSE',
      [barcode]
    );
    if (existingInventory.rows.length > 0) {
      const err = new Error('هذا الباركود مستخدم بالفعل في المخزون العادي');
      err.statusCode = 400;
      throw err;
    }
  }

  const item = await db.transaction(async (tx) => {
    await assertBarcodeAvailable(tx, barcode, { rentalInventoryId: id });
    const safeImageUrl = image_url !== undefined ? image_url : null;
    const { rows } = await tx.query(
      `UPDATE rental_inventory 
       SET name=$1, category=$2, size_cut=$3, color=$4, barcode=$5, price=$6, image_url=COALESCE($7, image_url) 
       WHERE id=$8 RETURNING *`,
      [name, category, size_cut, color, barcode, itemPrice, safeImageUrl, id]
    );

    if (branch_stocks && Array.isArray(branch_stocks)) {
      for (const bs of branch_stocks) {
        if (bs.branch_id) {
          await tx.query(
            `INSERT INTO rental_inventory_branches (rental_inventory_id, branch_id, stock_level) VALUES ($1, $2, $3)
             ON CONFLICT (rental_inventory_id, branch_id) DO UPDATE SET stock_level = $3`,
            [id, bs.branch_id, bs.stock_level]
          );
        }
      }
    }
    await queueSyncOperation(tx, null, 'rental_inventory', 'update', id, user?.branch_id || 1, {
      ...rows[0],
      id: Number(id),
      branch_stocks: Array.isArray(branch_stocks) ? branch_stocks : [],
    });
    return rows[0];
  });

  touchSyncActivity();
  if (user) {
    await logActivity(user.id, user.username, 'تعديل منتج تأجير', `تم تعديل "${name}"`, 'RentalInventory');
  }

  return item;
}

async function deleteRentalInventory(id, user) {
  if (!hasInventoryAdminAccess(user)) {
    const err = new Error('Admin only');
    err.statusCode = 403;
    throw err;
  }

  if (config.IS_BRANCH_MODE) {
    db.sqlite.prepare('UPDATE rental_inventory SET is_deleted = 1 WHERE id = ?').run(id);
    try {
      await queueSyncOperation(db, null, 'rental_inventory', 'delete', id, user?.branch_id || config.BRANCH_ID || 1, {
        id,
        is_deleted: true
      });
    } catch (e) {
      console.warn('Failed to queue rental inventory delete sync:', e.message);
    }
  } else {
    await db.query('UPDATE rental_inventory SET is_deleted = TRUE WHERE id = $1', [id]);
    touchSyncActivity();
  }
  if (user) {
    await logActivity(user.id, user.username, 'حذف منتج تأجير', `تم حذف المنتج #${id}`, 'RentalInventory');
  }
  return { success: true };
}

async function moveVariantToRental(tx, {
  invItem,
  transferredItemName,
  targetCategory,
  targetImage,
  targetGender,
  effectiveRentalPrice,
  fromBranch,
  toBranch,
  moveQty,
  sizeCut,
  colorName,
  suggestedBarcodeSeed = null,
}) {
  const existingRental = await findExistingRentalInventoryRow(tx, {
    name: transferredItemName,
    category: targetCategory,
    sizeCut,
    color: colorName,
  });

  let rId;
  if (existingRental) {
    rId = existingRental.id;
    if (effectiveRentalPrice > 0 && Number(existingRental.price) === 0) {
      await tx.query('UPDATE rental_inventory SET price = $1 WHERE id = $2', [effectiveRentalPrice, rId]);
    }
  } else {
    const newBarcode = await resolveRentalBarcode(tx, suggestedBarcodeSeed, 'RENT');
    const insRes = await tx.query(
      `INSERT INTO rental_inventory (name, category, size_cut, color, barcode, price, image_url, gender)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [transferredItemName, targetCategory, sizeCut, colorName, newBarcode, effectiveRentalPrice, targetImage, targetGender]
    );
    rId = insRes.rows[0].id;
  }

  await adjustInventoryStock(tx, {
    inventoryId: invItem.id,
    branchId: fromBranch,
    quantityDelta: -moveQty,
    size: sizeCut,
    color: colorName,
  });

  await upsertRentalBranchStock(tx, rId, toBranch, moveQty, { increment: true });

  const createdOrUpdated = await tx.query('SELECT * FROM rental_inventory WHERE id = $1', [rId]);
  const rentalRow = createdOrUpdated.rows[0] || {
    id: rId,
    name: transferredItemName,
    category: targetCategory,
    size_cut: sizeCut,
    color: colorName,
    price: effectiveRentalPrice,
    image_url: targetImage,
    gender: targetGender,
  };

  await queueSyncOperation(tx, null, 'rental_inventory', 'transfer_from_sales', rId, fromBranch, {
    inventory_id: invItem.id,
    product_barcode: invItem.barcode,
    from_branch: fromBranch,
    to_branch: toBranch,
    quantity: moveQty,
    size: sizeCut,
    color: colorName,
    rental_item: rentalRow,
  });

  return {
    ...rentalRow,
    stock_level: moveQty,
    transferred_qty: moveQty,
  };
}

async function transferFromSales(body, user) {
  let {
    inventory_id,
    from_branch,
    to_branch,
    quantity,
    branch_id,
    rental_price,
    price,
    transfer_mode,
    transfer_all,
    size,
    size_name,
    part_type,
    color,
    sizes,
    name: overrideName,
    category: overrideCategory,
    image_url: overrideImageUrl,
    gender: overrideGender,
  } = body || {};

  if (typeof sizes === 'string') {
    try { sizes = JSON.parse(sizes); } catch { sizes = null; }
  }

  from_branch = Number(from_branch || resolveEffectiveBranchId(user, branch_id)) || 1;
  to_branch = Number(to_branch || from_branch || resolveEffectiveBranchId(user, branch_id)) || from_branch;
  quantity = Number(quantity) > 0 ? Number(quantity) : 1;
  const effectiveRentalPrice = Number(price ?? rental_price ?? 0) || 0;

  if (!inventory_id) {
    const err = new Error('بيانات الصنف المطلوب تحويله غير صالحة أو مفقودة');
    err.statusCode = 400;
    throw err;
  }

  if (isBranchScopedUser(user)) {
    if (!hasBranchAccess(user, from_branch) || !hasBranchAccess(user, to_branch)) {
      const err = new Error('غير مسموح بالتحويل لفرع آخر');
      err.statusCode = 403;
      throw err;
    }
  }

  if (to_branch && !(await isBranchRentalsEnabled(to_branch))) {
    const err = new Error('قسم التأجير معطل في هذا الفرع');
    err.statusCode = 400;
    throw err;
  }

  let transferredItemName = '';
  const createdItems = [];

  await db.transaction(async (tx) => {
    const invRes = await tx.query('SELECT * FROM inventory WHERE id = $1', [inventory_id]);
    if (invRes.rows.length === 0) {
      const err = new Error('الصنف غير موجود بالمخزون أو تم حذفه');
      err.statusCode = 404;
      throw err;
    }
    const invItem = invRes.rows[0];

    const baseName = String(overrideName || invItem.name || '').trim() || invItem.name;
    const targetCategory = overrideCategory !== undefined && overrideCategory !== null && String(overrideCategory).trim()
      ? String(overrideCategory).trim()
      : invItem.category;
    const targetImage = overrideImageUrl !== undefined && overrideImageUrl !== null && String(overrideImageUrl).trim()
      ? saveBase64ImageIfPresent(String(overrideImageUrl).trim())
      : invItem.image_url;
    const targetGender = overrideGender || invItem.gender || 'both';

    const effectivePart = part_type && part_type !== 'بدلة كاملة' ? String(part_type).trim() : null;
    transferredItemName = effectivePart ? `${baseName} (${effectivePart})` : baseName;
    const effectiveSize = String(size || size_name || '').trim();
    const explicitColor = color !== undefined && color !== null ? String(color).trim() : '';
    const effectiveColor = explicitColor || String(invItem.color || '').trim();

    if (Array.isArray(sizes) && sizes.length > 0) {
      const requestedEntries = sizes
        .map((s) => ({
          size_name: String(s?.size_name || s?.size || '').trim(),
          color_name: String(s?.color_name || s?.color || effectiveColor || '').trim(),
          quantity: Math.max(0, Number(s?.quantity ?? s?.stock_level ?? s?.stock ?? 0) || 0),
        }))
        .filter((s) => s.size_name && s.quantity > 0);

      if (requestedEntries.length === 0) {
        const err = new Error('يرجى تحديد كمية صالحة لمقاس واحد على الأقل للتحويل للتأجير');
        err.statusCode = 400;
        throw err;
      }

      const allSizesRes = await tx.query(
        'SELECT id, size_name, color_name, size_id, stock_level FROM inventory_sizes WHERE inventory_id = $1 AND branch_id = $2 ORDER BY id ASC FOR UPDATE',
        [inventory_id, from_branch]
      );
      const branchSizes = allSizesRes.rows;

      if (branchSizes.length > 0) {
        const remainingMap = new Map(branchSizes.map((r) => [r.id, Math.max(0, Number(r.stock_level || 0))]));
        for (const entry of requestedEntries) {
          const sizeMatched = branchSizes.filter(
            (r) => String(r.size_name || '').trim().toLowerCase() === entry.size_name.toLowerCase()
          );
          let matchingRows = sizeMatched;
          if (entry.color_name) {
            const exactColorRows = sizeMatched.filter(
              (r) => String(r.color_name || '').trim().toLowerCase() === entry.color_name.toLowerCase()
            );
            matchingRows = exactColorRows.length > 0
              ? exactColorRows
              : sizeMatched.filter((r) => !String(r.color_name || '').trim());
          }
          const avail = matchingRows.reduce((sum, r) => sum + (remainingMap.get(r.id) || 0), 0);
          if (avail < entry.quantity) {
            const label = entry.color_name ? `${entry.size_name} / ${entry.color_name}` : entry.size_name;
            const err = new Error(`رصيد المقاس (${label}) في الفرع هو (${avail} قطعة) فقط، ولا يكفي لتحويل (${entry.quantity} قطعة)`);
            err.statusCode = 400;
            throw err;
          }
          let left = entry.quantity;
          for (const r of matchingRows) {
            if (left <= 0) break;
            const cur = remainingMap.get(r.id) || 0;
            const take = Math.min(cur, left);
            remainingMap.set(r.id, cur - take);
            left -= take;
          }
          entry.sizeId = matchingRows[0]?.size_id || null;
        }
      } else {
        const stockRes = await tx.query(
          'SELECT stock_level FROM inventory_branches WHERE inventory_id = $1 AND branch_id = $2 FOR UPDATE',
          [inventory_id, from_branch]
        );
        const currentStock = stockRes.rows.length > 0 ? Number(stockRes.rows[0].stock_level) : 0;
        const totalRequested = requestedEntries.reduce((sum, e) => sum + e.quantity, 0);
        if (currentStock < totalRequested) {
          const err = new Error(`الرصيد المتوفر بالمخزن (${currentStock} قطعة) غير كافٍ لتحويل (${totalRequested} قطعة)`);
          err.statusCode = 400;
          throw err;
        }
      }

      for (const entry of requestedEntries) {
        const seed = invItem.barcode && entry.sizeId ? normalizeBarcodeInput(`${invItem.barcode}${entry.sizeId}`) : null;
        const moved = await moveVariantToRental(tx, {
          invItem,
          transferredItemName,
          targetCategory,
          targetImage,
          targetGender,
          effectiveRentalPrice,
          fromBranch: from_branch,
          toBranch: to_branch,
          moveQty: entry.quantity,
          sizeCut: entry.size_name,
          colorName: entry.color_name,
          suggestedBarcodeSeed: seed,
        });
        createdItems.push(moved);
      }
    } else if (transfer_mode === 'full_suit' && !effectiveSize) {
      const sizesRes = await tx.query(
        'SELECT * FROM inventory_sizes WHERE inventory_id = $1 AND branch_id = $2 AND stock_level > 0 ORDER BY id ASC FOR UPDATE',
        [inventory_id, from_branch]
      );
      if (sizesRes.rows.length > 0) {
        for (const sr of sizesRes.rows) {
          const srStock = Number(sr.stock_level || 0);
          const moveQty = transfer_all ? srStock : Math.min(srStock, quantity);
          if (moveQty <= 0) continue;

          const sName = sr.size_name || invItem.size_cut;
          const sColor = sr.color_name || effectiveColor;
          const seed = invItem.barcode ? normalizeBarcodeInput(`${invItem.barcode}${sr.size_id || 9}`) : null;
          const moved = await moveVariantToRental(tx, {
            invItem,
            transferredItemName,
            targetCategory,
            targetImage,
            targetGender,
            effectiveRentalPrice,
            fromBranch: from_branch,
            toBranch: to_branch,
            moveQty,
            sizeCut: sName,
            colorName: sColor,
            suggestedBarcodeSeed: seed,
          });
          createdItems.push(moved);
        }
        if (createdItems.length === 0) {
          const err = new Error('لا توجد كميات متوفرة للتحويل في الفرع المحدد');
          err.statusCode = 400;
          throw err;
        }
      } else {
        const stockRes = await tx.query(
          'SELECT stock_level FROM inventory_branches WHERE inventory_id = $1 AND branch_id = $2 FOR UPDATE',
          [inventory_id, from_branch]
        );
        const currentStock = stockRes.rows.length > 0 ? Number(stockRes.rows[0].stock_level) : 0;
        const moveQty = transfer_all ? currentStock : quantity;
        if (moveQty <= 0 || currentStock < moveQty) {
          const err = new Error(`الرصيد المتوفر بالمخزن (${currentStock} قطعة) غير كافٍ لتحويل (${moveQty || quantity} قطعة)`);
          err.statusCode = 400;
          throw err;
        }
        const seed = invItem.barcode ? normalizeBarcodeInput(`${invItem.barcode}9`) : null;
        const moved = await moveVariantToRental(tx, {
          invItem,
          transferredItemName,
          targetCategory,
          targetImage,
          targetGender,
          effectiveRentalPrice,
          fromBranch: from_branch,
          toBranch: to_branch,
          moveQty,
          sizeCut: invItem.size_cut,
          colorName: effectiveColor,
          suggestedBarcodeSeed: seed,
        });
        createdItems.push(moved);
      }
    } else {
      const targetSize = effectiveSize || invItem.size_cut;

      if (effectiveSize) {
        let sizeSql = 'SELECT stock_level FROM inventory_sizes WHERE inventory_id = $1 AND branch_id = $2 AND LOWER(TRIM(size_name)) = LOWER(TRIM($3))';
        const sizeParams = [inventory_id, from_branch, effectiveSize];
        if (explicitColor) {
          sizeParams.push(explicitColor);
          sizeSql += ` AND LOWER(TRIM(COALESCE(color_name, ''))) = LOWER(TRIM($${sizeParams.length}))`;
        }
        sizeSql += ' FOR UPDATE';
        const sizeStockRes = await tx.query(sizeSql, sizeParams);
        const sizeStock = sizeStockRes.rows.reduce((sum, r) => sum + Number(r.stock_level || 0), 0);
        if (sizeStock < quantity) {
          const label = explicitColor ? `${effectiveSize} / ${explicitColor}` : effectiveSize;
          const err = new Error(`رصيد المقاس (${label}) في الفرع هو (${sizeStock} قطعة) فقط، ولا يكفي لتحويل (${quantity} قطعة)`);
          err.statusCode = 400;
          throw err;
        }
      } else {
        const stockRes = await tx.query(
          'SELECT stock_level FROM inventory_branches WHERE inventory_id = $1 AND branch_id = $2 FOR UPDATE',
          [inventory_id, from_branch]
        );
        const currentStock = stockRes.rows.length > 0 ? Number(stockRes.rows[0].stock_level) : 0;
        if (currentStock < quantity) {
          const err = new Error(`الرصيد المتوفر بالمخزن (${currentStock} قطعة) غير كافٍ لتحويل (${quantity} قطعة)`);
          err.statusCode = 400;
          throw err;
        }
      }

      const seed = invItem.barcode ? normalizeBarcodeInput(`${invItem.barcode}${effectiveSize || '9'}`) : null;
      const moved = await moveVariantToRental(tx, {
        invItem,
        transferredItemName,
        targetCategory,
        targetImage,
        targetGender,
        effectiveRentalPrice,
        fromBranch: from_branch,
        toBranch: to_branch,
        moveQty: quantity,
        sizeCut: targetSize,
        colorName: effectiveColor,
        suggestedBarcodeSeed: seed,
      });
      createdItems.push(moved);
    }

    if (user) {
      const totalLoggedQty = createdItems.reduce((sum, it) => sum + Number(it.transferred_qty || 0), 0) || quantity;
      await logActivity(
        user.id,
        user.username,
        'تحويل للمخزون التأجيري',
        `تم تحويل ${totalLoggedQty} قطعة من "${transferredItemName}" ${effectiveSize ? `(مقاس ${effectiveSize})` : ''} لمخزون التأجير`,
        'RentalInventory',
        from_branch
      );
    }
  });

  touchSyncActivity();
  const totalTransferred = createdItems.reduce((sum, it) => sum + Number(it.transferred_qty || 0), 0);

  return {
    success: true,
    message: `تم تحويل ${totalTransferred || quantity} قطعة من "${transferredItemName}" إلى مخزون التأجير بنجاح! ✨`,
    created_items: createdItems,
    total_transferred: totalTransferred,
  };
}

async function getRentalsSummary(branchIdOrQuery, user) {
  const branchId = (branchIdOrQuery && typeof branchIdOrQuery === 'object') ? branchIdOrQuery.branch_id : branchIdOrQuery;
  const params = [];
  const where = [];

  if (user && isBranchScopedUser(user)) {
    const authIds = getUserAuthorizedBranchIds(user);
    if (branchId && branchId !== 'all' && hasBranchAccess(user, branchId)) {
      params.push(Number(branchId));
      where.push(`branch_id = $${params.length}`);
    } else if (Array.isArray(authIds) && authIds.length > 0) {
      const ph = authIds.map((bid) => { params.push(Number(bid)); return `$${params.length}`; }).join(', ');
      where.push(`branch_id IN (${ph})`);
    } else {
      params.push(Number(user.branch_id || config.BRANCH_ID || 1));
      where.push(`branch_id = $${params.length}`);
    }
  } else if (branchId && branchId !== 'all') {
    params.push(Number(branchId));
    where.push(`branch_id = $${params.length}`);
  }

  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { rows } = await db.query(
    `SELECT status, 
            COUNT(*)::int as count,
            COUNT(CASE WHEN status = 'returned' AND remaining > 0 THEN 1 END)::int as returned_debt_count,
            COUNT(CASE WHEN status = 'returned' AND (remaining IS NULL OR remaining <= 0) THEN 1 END)::int as returned_settled_count,
            COUNT(CASE WHEN status = 'booked' AND pickup_date >= ${CAIRO_DATE_SQL} THEN 1 END)::int as upcoming_count,
            COUNT(CASE WHEN status = 'booked' AND pickup_date = ${CAIRO_DATE_SQL} THEN 1 END)::int as today_pickups_count,
            COUNT(CASE WHEN status = 'active' AND return_date = ${CAIRO_DATE_SQL} THEN 1 END)::int as today_returns_count,
            COUNT(CASE WHEN (status = 'booked' AND pickup_date = ${CAIRO_DATE_SQL}) OR (status = 'active' AND return_date = ${CAIRO_DATE_SQL}) THEN 1 END)::int as today_actions_count
     FROM (
       SELECT COALESCE(rental_group_uuid::text, id::text) as rental_group_key, 
              MIN(status) as status,
              MIN(pickup_date) as pickup_date,
              MIN(return_date) as return_date,
              SUM(COALESCE(remaining, 0)) as remaining
       FROM rentals
       ${whereClause}
       GROUP BY rental_group_key
     ) grouped_rentals
     GROUP BY status`,
    params
  );

  const summary = {
    booked: 0,
    active: 0,
    active_suits_count: 0,
    returned: 0,
    sold: 0,
    cancelled: 0,
    returned_debt: 0,
    returned_settled: 0,
    upcoming: 0,
    today_pickups: 0,
    today_returns: 0,
    today_actions: 0,
  };
  rows.forEach((row) => {
    summary[row.status] = row.count;
    if (row.status === 'returned') {
      summary.returned_debt = row.returned_debt_count || 0;
      summary.returned_settled = row.returned_settled_count || 0;
    }
    if (row.status === 'booked') {
      summary.upcoming += (row.upcoming_count || 0);
    }
    summary.today_pickups += (row.today_pickups_count || 0);
    summary.today_returns += (row.today_returns_count || 0);
    summary.today_actions += (row.today_actions_count || 0);
  });

  // Count individual physical suits/pieces currently out with customers (status = 'active')
  const suitsWhere = [...where, "status = 'active'", 'rental_inventory_id IS NOT NULL'];
  const suitsRes = await db.query(
    `SELECT COUNT(*)::int AS cnt FROM rentals WHERE ${suitsWhere.join(' AND ')}`,
    params
  );
  summary.active_suits_count = Number(suitsRes.rows[0]?.cnt || 0);
  return summary;
}

async function listRentals(query = {}, user = null, req = null) {
  const pagination = parsePagination(req || { query }, 50, 200, true);

  const selectFrom = `
    FROM (
      SELECT r.*,
             COALESCE(r.rental_group_uuid::text, r.id::text) as rental_group_key,
             c.name as customer_name,
             c.phone as customer_phone,
             ri.name as inventory_name,
             ri.category as inventory_category,
             ri.barcode as inventory_barcode,
             ri.color as inventory_color,
             ri.size_cut as inventory_size,
             ri.image_url as image_url,
             b.name as branch_name,
             GREATEST((r.return_date::date - r.pickup_date::date), 0) as rental_days,
             CASE
                WHEN r.status = 'active' AND ${CAIRO_DATE_SQL} > r.return_date
                THEN (${CAIRO_DATE_SQL} - r.return_date)
                WHEN r.status = 'returned' AND r.actual_return_date > r.return_date
                THEN (r.actual_return_date - r.return_date)
               ELSE 0
             END as delay_days,
             CASE
                WHEN r.status = 'active' AND ${CAIRO_DATE_SQL} > r.return_date
                THEN (${CAIRO_DATE_SQL} - r.return_date) * COALESCE(r.daily_fine, $1::numeric)
               ELSE COALESCE(r.fine_amount, 0)
             END as suggested_fine,
             e.name as seller_name,
             ep.name as prep_employee_name,
             r.is_prepared,
             r.prepared_at,
             r.prep_notes,
             so.branch_invoice_number as sale_branch_invoice_number,
             so.total_amount as sale_total_amount,
             so.order_date as sale_order_date,
             so.payment_method as sale_payment_method,
             so.paid_amount as sale_paid_amount,
             GREATEST(COALESCE(so.total_amount, 0) - COALESCE(so.paid_amount, 0), 0) as sale_remaining_amount,
             so.change_amount as sale_change_amount
      FROM rentals r
      LEFT JOIN customers c ON r.customer_id = c.id
      LEFT JOIN rental_inventory ri ON r.rental_inventory_id = ri.id
      LEFT JOIN branches b ON r.branch_id = b.id
      LEFT JOIN employees e ON r.seller_id = e.id
      LEFT JOIN employees ep ON r.prepared_by = ep.id
      LEFT JOIN orders so ON r.sale_order_id = so.id
  `;

  const params = [DEFAULT_RENTAL_FINE_PER_DAY];
  const where = ['$1::numeric IS NOT NULL'];

  if (user && isBranchScopedUser(user)) {
    const authIds = getUserAuthorizedBranchIds(user);
    if (query.branch_id && query.branch_id !== 'all' && hasBranchAccess(user, query.branch_id)) {
      params.push(Number(query.branch_id));
      where.push(`r.branch_id = $${params.length}`);
    } else if (Array.isArray(authIds) && authIds.length > 0) {
      const ph = authIds.map((bid) => { params.push(Number(bid)); return `$${params.length}`; }).join(', ');
      where.push(`r.branch_id IN (${ph})`);
    } else {
      params.push(Number(user.branch_id || config.BRANCH_ID || 1));
      where.push(`r.branch_id = $${params.length}`);
    }
  } else if (query.branch_id && query.branch_id !== 'all') {
    params.push(Number(query.branch_id));
    where.push(`r.branch_id = $${params.length}`);
  }

  const effectiveFromDate = query.fromDate || query.from_date || query.start_date || null;
  const effectiveToDate = query.toDate || query.to_date || query.end_date || null;
  const rawDateField = String(query.dateField || query.date_field || 'pickup_date').trim();
  const isBookingDateFilter = rawDateField === 'booking_date';

  const isUpcomingFilter = !isBookingDateFilter && (query.status === 'upcoming' || query.filter === 'upcoming' || query.upcoming === 'true');
  const isTodayFilter = !isBookingDateFilter && (query.status === 'today' || query.filter === 'today' || query.tab === 'today');

  const having = [];
  if (isUpcomingFilter) {
    where.push(`r.status = 'booked' AND r.pickup_date >= ${CAIRO_DATE_SQL}`);
  } else if (query.status === 'today_pickup' || (isTodayFilter && query.today_type === 'pickup')) {
    where.push(`r.status = 'booked' AND r.pickup_date = ${CAIRO_DATE_SQL}`);
  } else if (query.status === 'today_return' || (isTodayFilter && query.today_type === 'return')) {
    where.push(`r.status = 'active' AND r.return_date = ${CAIRO_DATE_SQL}`);
  } else if (isTodayFilter) {
    where.push(`((r.status = 'booked' AND r.pickup_date = ${CAIRO_DATE_SQL}) OR (r.status = 'active' AND r.return_date = ${CAIRO_DATE_SQL}))`);
  } else if (query.status === 'returned_debt') {
    where.push(`r.status = 'returned'`);
    having.push(`SUM(COALESCE(remaining, 0)) > 0`);
  } else if (query.status === 'returned_settled') {
    where.push(`r.status = 'returned'`);
    having.push(`SUM(COALESCE(remaining, 0)) <= 0`);
  } else if (query.status && query.status !== 'all') {
    const mappedStatus = (isBookingDateFilter && query.status === 'upcoming')
      ? 'booked'
      : ((isBookingDateFilter && (query.status === 'today_pickup' || query.status === 'today')) ? null : query.status);
    if (mappedStatus) {
      params.push(mappedStatus);
      where.push(`r.status = $${params.length}`);
    }
  }
  if (query.invoice_number !== undefined && query.invoice_number !== null && String(query.invoice_number).trim() !== '') {
    const cleanInv = String(query.invoice_number).trim().replace(/^RNT-/i, '').replace(/^#/i, '').trim();
    if (cleanInv) {
      params.push(cleanInv);
      where.push(`(CAST(COALESCE(r.branch_invoice_number, r.id) AS TEXT) = $${params.length} OR CAST(r.id AS TEXT) = $${params.length})`);
    }
  }
  if (query.search) {
    params.push(likePattern(query.search));
    const pIdx = params.length;
    where.push(`(
      c.name ILIKE $${pIdx}
      OR c.phone ILIKE $${pIdx}
      OR r.id::text ILIKE $${pIdx}
      OR COALESCE(r.branch_invoice_number, r.id)::text ILIKE $${pIdx}
      OR ri.name ILIKE $${pIdx}
      OR ri.barcode ILIKE $${pIdx}
      OR (
        r.rental_group_uuid IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM rentals r_s
          LEFT JOIN rental_inventory ri_s ON r_s.rental_inventory_id = ri_s.id
          WHERE r_s.rental_group_uuid = r.rental_group_uuid
            AND (ri_s.name ILIKE $${pIdx} OR ri_s.barcode ILIKE $${pIdx})
        )
      )
    )`);
  }
  if (query.id) {
    params.push(likePattern(query.id));
    where.push(`(r.id::text ILIKE $${params.length} OR COALESCE(r.branch_invoice_number, r.id)::text ILIKE $${params.length})`);
  }
  if (query.name) {
    params.push(likePattern(query.name));
    where.push(`c.name ILIKE $${params.length}`);
  }
  if (query.phone) {
    params.push(likePattern(query.phone));
    where.push(`c.phone ILIKE $${params.length}`);
  }
  if (query.national_id) {
    params.push(likePattern(query.national_id));
    where.push(`r.national_id ILIKE $${params.length}`);
  }
  const dateColumn = rawDateField === 'return_date'
    ? 'r.return_date::date'
    : (rawDateField === 'booking_date' ? 'r.booking_date::date' : 'r.pickup_date::date');
  if (effectiveFromDate) {
    params.push(dateOnly(effectiveFromDate));
    where.push(`${dateColumn} >= $${params.length}::date`);
  }
  if (effectiveToDate) {
    params.push(dateOnly(effectiveToDate));
    where.push(`${dateColumn} <= $${params.length}::date`);
  }

  const whereClause = ` WHERE ${where.join(' AND ')}`;
  const havingClause = having.length ? ` HAVING ${having.join(' AND ')}` : '';
  const groupedWhereClause = `${whereClause}
    ) rental_rows
    GROUP BY rental_group_key
    ${havingClause}
  `;

  let queryStr = `
    SELECT
      MIN(id) as id,
      COALESCE(MIN(branch_invoice_number), MIN(id)) as branch_invoice_number,
      rental_group_key,
      MIN(rental_group_uuid::text) as rental_group_uuid,
      MIN(customer_id) as customer_id,
      MIN(customer_name) as customer_name,
      MIN(customer_phone) as customer_phone,
      MIN(national_id) as national_id,
      MIN(branch_id) as branch_id,
      MIN(branch_name) as branch_name,
      MIN(booking_date::text) as booking_date,
      MIN(pickup_date::text) as pickup_date,
      MIN(return_date::text) as return_date,
      MAX(actual_return_date::text) as actual_return_date,
      MIN(status) as status,
      SUM(COALESCE(total_price, 0)) as total_price,
      SUM(COALESCE(deposit, 0)) as deposit,
      SUM(COALESCE(remaining, 0)) as remaining,
      SUM(COALESCE(fine_amount, 0)) as fine_amount,
      BOOL_OR(COALESCE(id_card_guarantee, false)) as id_card_guarantee,
      MAX(notes) as notes,
      MAX(daily_fine) as daily_fine,
      MIN(payment_method) as payment_method,
      MIN(payment_splits::text) as payment_splits,
      MIN(custom_items::text) as custom_items,
      SUM(COALESCE(paid_amount, 0)) as paid_amount,
      SUM(COALESCE(cash_amount, 0)) as cash_amount,
      SUM(COALESCE(card_amount, 0)) as card_amount,
      SUM(COALESCE(wallet_amount, 0)) as wallet_amount,
      SUM(COALESCE(bank_transfer_amount, 0)) as bank_transfer_amount,
      MIN(seller_id) as seller_id,
      MIN(seller_name) as seller_name,
      MIN(sale_order_id) as sale_order_id,
      MIN(sale_branch_invoice_number) as sale_branch_invoice_number,
      MIN(sale_total_amount) as sale_total_amount,
      MIN(sale_order_date) as sale_order_date,
      MIN(sale_payment_method) as sale_payment_method,
      MIN(sale_paid_amount) as sale_paid_amount,
      MIN(sale_remaining_amount) as sale_remaining_amount,
      MIN(sale_change_amount) as sale_change_amount,
      MAX(rental_days) as rental_days,
      MAX(delay_days) as delay_days,
      SUM(COALESCE(suggested_fine, 0)) as suggested_fine,
      MIN(inventory_name) as inventory_name,
      MIN(inventory_category) as inventory_category,
      MIN(inventory_barcode) as inventory_barcode,
      MIN(inventory_color) as inventory_color,
      MIN(inventory_size) as inventory_size,
      MIN(image_url) as image_url,
      COUNT(*)::int as item_count,
      ARRAY_AGG(id ORDER BY id) as rental_ids,
      JSON_AGG(JSON_BUILD_OBJECT(
        'id', id,
        'rental_id', id,
        'rental_inventory_id', rental_inventory_id,
        'product_name', inventory_name,
        'name', inventory_name,
        'product_category', inventory_category,
        'category', inventory_category,
        'barcode', inventory_barcode,
        'color', inventory_color,
        'size', inventory_size,
        'size_cut', inventory_size,
        'image_url', image_url,
        'status', status,
        'price', total_price,
        'rental_price', total_price,
        'deposit', deposit
      ) ORDER BY id) as items
    ${selectFrom}
    ${groupedWhereClause}
    ${isUpcomingFilter ? 'ORDER BY MIN(pickup_date) ASC, COALESCE(MIN(branch_invoice_number), MIN(id)) DESC' : 'ORDER BY COALESCE(MIN(branch_invoice_number), MIN(id)) DESC, MIN(id) DESC'}
  `;

  const countQuery = `
    SELECT COUNT(*)::int as total
    FROM (
      SELECT rental_group_key
      ${selectFrom}
      ${groupedWhereClause}
    ) grouped_rentals
  `;

  const queryParams = [...params];

  const attachSettlementPayments = async (rowsToEnrich) => {
    if (!rowsToEnrich || rowsToEnrich.length === 0) return rowsToEnrich;
    const allIds = [];
    for (const r of rowsToEnrich) {
      if (Array.isArray(r.rental_ids) && r.rental_ids.length > 0) {
        r.rental_ids.forEach((rid) => { if (rid) allIds.push(Number(rid)); });
      } else if (r.id) {
        allIds.push(Number(r.id));
      }
    }
    const uniqueIds = Array.from(new Set(allIds.filter((n) => Number.isFinite(n) && n > 0)));
    if (uniqueIds.length === 0) return rowsToEnrich;

    const pmtByRentalId = new Map();
    try {
      const ph = uniqueIds.map((_, idx) => `$${idx + 1}`).join(', ');
      const { rows: pmtRows } = await db.query(
        `SELECT id, rental_id, amount, payment_method, COALESCE(payment_type, 'settlement') AS payment_type, payment_date, notes
         FROM rental_payments
         WHERE rental_id IN (${ph})
         ORDER BY id ASC`,
        uniqueIds
      );
      for (const p of pmtRows || []) {
        const rid = Number(p.rental_id);
        if (!pmtByRentalId.has(rid)) pmtByRentalId.set(rid, []);
        pmtByRentalId.get(rid).push(p);
      }
    } catch {}

    return rowsToEnrich.map((r) => {
      const rIds = Array.isArray(r.rental_ids) && r.rental_ids.length > 0 ? r.rental_ids.map(Number) : [Number(r.id)];
      const pmts = [];
      for (const rid of rIds) {
        const list = pmtByRentalId.get(rid);
        if (list) pmts.push(...list);
      }
      const settlementPmts = pmts.filter((p) => (p.payment_type || 'settlement') === 'settlement' && Number(p.amount || 0) > 0);
      const settlementTotal = roundCurrency(settlementPmts.reduce((s, p) => s + Number(p.amount || 0), 0));
      const totalPaid = roundCurrency(Number(r.paid_amount || 0));
      const initialDepositPaid = Math.max(0, roundCurrency(totalPaid - settlementTotal));
      let settlementMethod = 'cash';
      if (settlementPmts.length > 0) {
        const methods = Array.from(new Set(settlementPmts.map((p) => normalizePaymentMethod(p.payment_method || 'cash'))));
        settlementMethod = methods.length === 1 ? methods[0] : 'split';
      }
      return {
        ...r,
        booking_date: r.booking_date ? dateOnly(r.booking_date) : null,
        settlement_payments: settlementPmts,
        pickup_paid_amount: settlementTotal,
        pickup_payment_method: settlementMethod,
        initial_booking_paid: initialDepositPaid,
      };
    });
  };

  const normalizeRentalRows = (rawRows) => {
    return (rawRows || []).map((r) => {
      let customArr = [];
      if (r.custom_items) {
        try {
          customArr = typeof r.custom_items === 'string' ? JSON.parse(r.custom_items) : r.custom_items;
        } catch {}
      }
      let itemsList = r.items;
      if (typeof itemsList === 'string') {
        try { itemsList = JSON.parse(itemsList); } catch {}
      }
      let rentalIds = r.rental_ids;
      if (typeof rentalIds === 'string') {
        try { rentalIds = JSON.parse(rentalIds); } catch {}
      }
      const baseItems = Array.isArray(itemsList) ? itemsList.filter((it) => it && (it.rental_inventory_id || it.product_name)) : [];
      const allItems = [...baseItems, ...(Array.isArray(customArr) ? customArr : [])];
      let splits = null;
      if (r.payment_splits) {
        try {
          splits = typeof r.payment_splits === 'string' ? JSON.parse(r.payment_splits) : r.payment_splits;
        } catch {}
      }
      return {
        ...r,
        rental_ids: rentalIds,
        inventory_name: r.inventory_name || allItems[0]?.name || allItems[0]?.product_name || 'قطعة تأجير',
        booking_date: r.booking_date ? dateOnly(r.booking_date) : null,
        pickup_date: dateOnly(r.pickup_date),
        return_date: dateOnly(r.return_date),
        actual_return_date: r.actual_return_date ? dateOnly(r.actual_return_date) : null,
        items: allItems,
        item_count: allItems.length,
        custom_items: customArr,
        payment_splits: splits,
      };
    });
  };

  if (pagination.enabled) {
    queryStr = appendPagination(queryStr, queryParams, pagination);
    const [dataRes, countRes] = await Promise.all([
      db.query(queryStr, queryParams),
      db.query(countQuery, params),
    ]);
    const normalized = await attachSettlementPayments(normalizeRentalRows(dataRes.rows));
    return paginatedPayload(normalized, countRes.rows[0]?.total || 0, pagination);
  }

  const { rows } = await db.query(queryStr, queryParams);
  return await attachSettlementPayments(normalizeRentalRows(rows));
}

async function createRental(body, user, req) {
  let {
    customer_name,
    customer_phone,
    national_id,
    rental_inventory_id,
    branch_id,
    pickup_date,
    return_date,
    total_price,
    deposit,
    paid_amount,
    remaining,
    notes,
    id_card_guarantee,
    daily_fine,
    seller_id,
    payment_method,
    payment_splits,
    custom_items,
    offline_uuid,
    rental_group_uuid,
  } = body || {};

  const targetBranch = branch_id || user?.branch_id;
  if (targetBranch) {
    const { isBranchRentalsEnabled } = require('../../middleware/branchScope.middleware');
    if (!await isBranchRentalsEnabled(targetBranch)) {
      const err = new Error('قسم التأجير معطل في هذا الفرع');
      err.statusCode = 400;
      throw err;
    }
  }

  const customItemsList = Array.isArray(custom_items)
    ? custom_items
    : (Array.isArray(body?.items) ? body.items.filter((it) => it && (it.is_custom || (!it.rental_inventory_id && !it.id))) : []);

  const requestedItems = Array.isArray(body?.items) && body.items.length
    ? body.items.flatMap((item) => {
      const itemId = Number(item?.rental_inventory_id ?? item?.id);
      if (!itemId || item.is_custom) return [];
      const quantity = clampInt(item?.quantity, 1, 1, 100);
      return Array.from({ length: quantity }, () => itemId);
    })
    : (rental_inventory_id ? [Number(rental_inventory_id)] : (Array.isArray(body?.rental_item_ids) ? body.rental_item_ids.map(Number) : []));

  let rentalItemIds = requestedItems.filter(Number.isInteger).filter((id) => id > 0);
  if (!rentalItemIds.length && customItemsList.length > 0) {
    rentalItemIds = [null];
  }

  // Calculate Payment Method & Splits Breakdown
  let cashAmount = 0;
  let cardAmount = 0;
  let walletAmount = 0;
  let bankTransferAmount = 0;
  let paymentSplitsJson = null;

  const totalPaid = Math.max(0, Number(paid_amount !== undefined ? paid_amount : (deposit || 0)));
  const saveChangeToWallet = Boolean(body?.save_change_to_wallet);
  let customerCreditAmount = 0;

  if (payment_method === 'split') {
    let splits = payment_splits;
    if (typeof splits === 'string') {
      try { splits = JSON.parse(splits); } catch { splits = []; }
    }
    if (Array.isArray(splits) && splits.length > 0) {
      const cleanSplits = [];
      for (const s of splits) {
        const amt = Math.max(0, Number(s.amount || 0));
        const normM = normalizePaymentMethod(s.method || s.id);
        cleanSplits.push({ method: normM, amount: amt });
        if (normM === 'cash') cashAmount += amt;
        else if (normM === 'card') cardAmount += amt;
        else if (normM === 'wallet') walletAmount += amt;
        else if (normM === 'bank_transfer') bankTransferAmount += amt;
        else if (normM === 'customer_credit') customerCreditAmount += amt;
      }
      paymentSplitsJson = JSON.stringify(cleanSplits);
    }
  } else {
    const normM = normalizePaymentMethod(payment_method);
    if (normM === 'cash') cashAmount = totalPaid;
    else if (normM === 'card') cardAmount = totalPaid;
    else if (normM === 'wallet') walletAmount = totalPaid;
    else if (normM === 'bank_transfer') bankTransferAmount = totalPaid;
    else if (normM === 'customer_credit') customerCreditAmount = totalPaid;
  }

  const rentalOfflineUuid = newUuid(offline_uuid);
  const rentalGroupUuid = newUuid(rental_group_uuid);




  const b_id = resolveEffectiveBranchId(user, branch_id);

  if (!config.IS_BRANCH_MODE && !(await db.isPrimaryDbAvailable())) {
    const err = new Error('قاعدة البيانات غير متاحة حالياً. يرجى المحاولة بعد قليل.');
    err.statusCode = 503;
    err.retry_after = 30;
    err.code = 'DB_UNAVAILABLE';
    throw err;
  }

  const normalizedCustomerName = typeof customer_name === 'string' ? customer_name.trim() : '';
  if (!normalizedCustomerName || !customer_phone || (!rentalItemIds.length && !customItemsList.length) || !pickup_date || !return_date) {
    const err = new Error('Missing required rental data');
    err.statusCode = 400;
    throw err;
  }
  const cleanPickupDate = dateOnly(pickup_date);
  const cleanReturnDate = dateOnly(return_date);
  if (!isValidIsoDate(cleanPickupDate) || !isValidIsoDate(cleanReturnDate)) {
    const err = new Error('صيغة التاريخ غير صالحة. الصيغة المطلوبة YYYY-MM-DD');
    err.statusCode = 400;
    throw err;
  }
  if (cleanReturnDate < cleanPickupDate) {
    const err = new Error('تاريخ الإرجاع يجب أن يكون في نفس يوم الاستلام أو بعده');
    err.statusCode = 400;
    throw err;
  }
  if (daysBetween(cleanPickupDate, cleanReturnDate) > 365) {
    const err = new Error('لا يمكن أن تتجاوز مدة الحجز سنة واحدة (365 يوماً)');
    err.statusCode = 400;
    throw err;
  }

  let sellerName = null;
  if (seller_id) {
    const sellerRes = await db.query('SELECT name, branch_id, branch_scope, branch_ids FROM employees WHERE id = $1', [seller_id]);
    if (sellerRes.rows.length === 0) {
      const err = new Error('Seller not found');
      err.statusCode = 400;
      throw err;
    }
    const sellerRow = sellerRes.rows[0];
    let sellerAllowed = Number(sellerRow.branch_id) === Number(b_id) || sellerRow.branch_scope === 'all';
    if (!sellerAllowed && sellerRow.branch_scope === 'selected') {
      try {
        const parsedIds = typeof sellerRow.branch_ids === 'string' ? JSON.parse(sellerRow.branch_ids) : sellerRow.branch_ids;
        if (Array.isArray(parsedIds) && parsedIds.map(Number).includes(Number(b_id))) {
          sellerAllowed = true;
        }
      } catch {}
    }
    if (!sellerAllowed) {
      const err = new Error('Seller does not belong to this branch');
      err.statusCode = 400;
      throw err;
    }
    sellerName = sellerRow.name;
  }

  const rental = await db.transaction(async (tx) => {
    const requestedCounts = new Map();
    for (const itemId of rentalItemIds) {
      requestedCounts.set(itemId, (requestedCounts.get(itemId) || 0) + 1);
    }

    // Pre-sort rental item IDs ascending to strictly prevent deadlocks (filter out custom null items)
    const sortedItemIds = Array.from(requestedCounts.keys()).filter((id) => id !== null && id !== undefined).sort((a, b) => a - b);

    const inventoryMetaById = new Map();
    if (sortedItemIds.length > 0) {
      const existingItems = await tx.query(
        'SELECT id, name, barcode, size_cut, color FROM rental_inventory WHERE id = ANY($1::int[]) AND is_deleted = FALSE',
        [sortedItemIds]
      );
      if (existingItems.rows.length !== sortedItemIds.length) {
        const foundIds = new Set(existingItems.rows.map((r) => Number(r.id)));
        const missing = sortedItemIds.filter((id) => !foundIds.has(Number(id)));
        const err = new Error(`أحد منتجات التأجير غير موجود أو تم حذفه (معرف: ${missing.join(', ')})`);
        err.statusCode = 404;
        throw err;
      }
      existingItems.rows.forEach((row) => {
        inventoryMetaById.set(Number(row.id), {
          name: row.name,
          barcode: row.barcode,
          size_cut: row.size_cut,
          color: row.color,
        });
      });
    }

    for (const itemId of sortedItemIds) {
      const requestedQuantity = requestedCounts.get(itemId);
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`rental_booking_item:${itemId}:${b_id}`]);
      const availability = await getRentalAvailability(tx, itemId, b_id, cleanPickupDate, cleanReturnDate, { lockStockRow: true });
      if (availability.available < requestedQuantity) {
        const err = new Error('هذا المنتج غير متاح في الفترة المحددة. اختر تاريخ بعد رجوع الحجز السابق أو منتج آخر.');
        err.statusCode = 400;
        throw err;
      }
    }

    // 1. Handle Customer with concurrency lock
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`customer-phone:${customer_phone}`]);

    let customerId;
    const existingCustomer = await tx.query(
      'SELECT id, national_id FROM customers WHERE phone = $1 AND branch_id = $2 FOR UPDATE',
      [customer_phone, b_id]
    );

    if (existingCustomer.rows.length > 0) {
      customerId = existingCustomer.rows[0].id;
      if (national_id && !existingCustomer.rows[0].national_id) {
        await tx.query('UPDATE customers SET national_id = $1 WHERE id = $2', [national_id, customerId]);
      }
    } else {
      const initials = getInitialsFromName(normalizedCustomerName);
      const customerOfflineUuid = newUuid();
      try {
        const newCust = await tx.query(
          `INSERT INTO customers (name, initials, phone, national_id, join_date, total_spent, status, branch_id, offline_uuid) 
           VALUES ($1, $2, $3, $4, ${CAIRO_DATE_SQL}, 0, $5, $6, $7) RETURNING id`,
          [normalizedCustomerName, initials, customer_phone, national_id, 'نشط', b_id, customerOfflineUuid]
        );
        customerId = newCust.rows[0].id;
      } catch (insertErr) {
        const retryCust = await tx.query(
          'SELECT id, national_id FROM customers WHERE phone = $1 AND branch_id = $2 FOR UPDATE',
          [customer_phone, b_id]
        );
        if (retryCust.rows.length) {
          customerId = retryCust.rows[0].id;
          if (national_id && !retryCust.rows[0].national_id) {
            await tx.query('UPDATE customers SET national_id = $1 WHERE id = $2', [national_id, customerId]);
          }
        } else {
          throw insertErr;
        }
      }
    }

    // 2. Create one booked row per item. Financial totals live on the first row only
    const cairoNow = await getDatabaseCairoNow(tx);
    const bookingDate = body?.booking_date || cairoNow.iso_local || new Date().toISOString();
    const branchInvoiceNumber = await allocateNextRentalBranchInvoiceNumber(tx, b_id);

    const createdRentals = [];
    for (let index = 0; index < rentalItemIds.length; index += 1) {
      const itemId = rentalItemIds[index];
      const itemMeta = itemId ? inventoryMetaById.get(Number(itemId)) : null;
      const itemOfflineUuid = index === 0 ? rentalOfflineUuid : newUuid();
      const itemTotal = index === 0 ? Math.max(0, roundCurrency(Number(total_price || 0))) : 0;
      const rawPaid = index === 0 ? Math.max(0, roundCurrency(totalPaid)) : 0;
      const itemWalletOverpayment = (index === 0 && saveChangeToWallet && rawPaid > itemTotal)
        ? roundCurrency(rawPaid - itemTotal)
        : 0;
      const itemPaid = index === 0 ? (itemWalletOverpayment > 0 ? itemTotal : rawPaid) : 0;
      const itemDeposit = index === 0 ? Math.max(0, roundCurrency(Number(deposit !== undefined ? Math.min(Number(deposit || 0), itemPaid) : itemPaid))) : 0;
      const itemRemaining = index === 0 ? Math.max(0, roundCurrency(Number(remaining !== undefined ? remaining : (itemTotal - itemPaid)))) : 0;
      const itemCash = index === 0 ? cashAmount : 0;
      const itemCard = index === 0 ? cardAmount : 0;
      const itemWallet = index === 0 ? walletAmount : 0;
      const itemBank = index === 0 ? bankTransferAmount : 0;
      const itemCustomerCredit = index === 0 ? customerCreditAmount : 0;
      const itemSplits = index === 0 ? paymentSplitsJson : null;
      const itemCustom = index === 0 && customItemsList.length > 0 ? JSON.stringify(customItemsList) : null;

      const { rows } = await tx.query(
        `INSERT INTO rentals (
           customer_id, rental_inventory_id, branch_id, branch_invoice_number, pickup_date, return_date,
           total_price, national_id, deposit, remaining, paid_amount,
           id_card_guarantee, notes, status, daily_fine, seller_id,
           payment_method, payment_splits, cash_amount, card_amount,
           wallet_amount, bank_transfer_amount, customer_credit_amount, wallet_overpayment_amount, custom_items,
           rental_group_uuid, offline_uuid, booking_date
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10, $11,
           $12, $13, 'booked', $14, $15,
           $16, $17, $18, $19,
           $20, $21, $22, $23, $24,
           $25, $26, $27
         ) RETURNING *`,
        [
          customerId,
          itemId,
          b_id,
          branchInvoiceNumber,
          cleanPickupDate,
          cleanReturnDate,
          itemTotal,
          national_id,
          itemDeposit,
          itemRemaining,
          itemPaid,
          Boolean(id_card_guarantee),
          notes,
          Number(daily_fine || 0),
          seller_id || null,
          payment_method || 'cash',
          itemSplits,
          itemCash,
          itemCard,
          itemWallet,
          itemBank,
          itemCustomerCredit,
          itemWalletOverpayment,
          itemCustom,
          rentalGroupUuid,
          itemOfflineUuid,
          bookingDate,
        ]
      );
      createdRentals.push(rows[0]);

      if (index === 0 && itemCustomerCredit > 0 && customerId) {
        const debitTx = await applyWalletMutationPg(tx, {
          customerId,
          type: 'payment',
          direction: 'debit',
          amount: itemCustomerCredit,
          paymentMethod: 'customer_credit',
          referenceType: 'rental',
          referenceId: rows[0].id,
          referenceUuid: itemOfflineUuid,
          branchId: b_id,
          createdBy: user?.id || null,
          notes: `دفع من رصيد المحفظة - حجز إيجار #${rows[0].id}`,
        });
        if (debitTx) {
          await queueSyncOperation(tx, req, 'customer_wallet_transaction', 'create', debitTx.id, b_id, {
            ...debitTx,
            customer_phone,
            customer_name: normalizedCustomerName,
          });
        }
      }

      if (index === 0 && itemWalletOverpayment > 0 && customerId) {
        const creditTx = await applyWalletMutationPg(tx, {
          customerId,
          type: 'overpayment',
          direction: 'credit',
          amount: itemWalletOverpayment,
          paymentMethod: payment_method === 'split' ? 'cash' : (payment_method || 'cash'),
          referenceType: 'rental',
          referenceId: rows[0].id,
          referenceUuid: itemOfflineUuid,
          branchId: b_id,
          createdBy: user?.id || null,
          notes: `ترحيل باقي حجز إيجار #${rows[0].id} إلى المحفظة`,
        });
        if (creditTx) {
          await queueSyncOperation(tx, req, 'customer_wallet_transaction', 'create', creditTx.id, b_id, {
            ...creditTx,
            customer_phone,
            customer_name: normalizedCustomerName,
          });
        }
      }

      await queueSyncOperation(tx, req, 'rental', 'create', rows[0].id, b_id, {
        offline_uuid: itemOfflineUuid,
        customer: { name: normalizedCustomerName, phone: customer_phone, national_id, branch_id: b_id },
        rental: {
          rental_inventory_id: itemId,
          rental_inventory_barcode: itemMeta?.barcode || null,
          rental_inventory_name: itemMeta?.name || null,
          rental_inventory_size_cut: itemMeta?.size_cut || null,
          rental_inventory_color: itemMeta?.color || null,
          branch_id: b_id,
          branch_invoice_number: branchInvoiceNumber,
          pickup_date: cleanPickupDate,
          return_date: cleanReturnDate,
          total_price: itemTotal,
          national_id,
          deposit: itemDeposit,
          paid_amount: itemPaid,
          remaining: itemRemaining,
          id_card_guarantee: Boolean(id_card_guarantee),
          notes,
          daily_fine: Number(daily_fine || 0),
          seller_id: seller_id || null,
          payment_method: payment_method || 'cash',
          payment_splits: itemSplits,
          cash_amount: itemCash,
          card_amount: itemCard,
          wallet_amount: itemWallet,
          bank_transfer_amount: itemBank,
          customer_credit_amount: itemCustomerCredit,
          wallet_overpayment_amount: itemWalletOverpayment,
          custom_items: itemCustom,
          rental_group_uuid: rentalGroupUuid,
          booking_date: bookingDate,
        },
      });
    }

    await recalculateCustomerTotalSpent(tx, customerId);

    if (user) {
      await logActivity(
        user.id,
        user.username,
        'حجز إيجار جديد',
        `حجز ${createdRentals.length} منتج للعميل ${customer_name} (فاتورة فرع #${branchInvoiceNumber} / #${createdRentals[0].id})`,
        'Rental',
        b_id
      );
    }

    return {
      ...createdRentals[0],
      seller_name: sellerName || null,
      rentals: createdRentals.map((r) => ({ ...r, seller_name: sellerName || null })),
    };
  });

  touchSyncActivity();
  return rental;
}

async function pickupRental(id, user) {
  await db.transaction(async (tx) => {
    const rentals = await getRentalGroupRows(tx, id, { forUpdate: true });
    const branchId = rentals[0].branch_id;

    if (user && !hasBranchAccess(user, branchId)) {
      const err = new Error('Unauthorized');
      err.statusCode = 403;
      throw err;
    }

    if (rentals.some((r) => r.status !== 'booked')) {
      const err = new Error('Rental is not booked');
      err.statusCode = 400;
      throw err;
    }

    // Pre-sort items ascending to acquire locks in consistent order
    const sortedRentals = [...rentals].sort((a, b) => Number(a.rental_inventory_id || 0) - Number(b.rental_inventory_id || 0));

    for (const rental of sortedRentals) {
      if (!rental.rental_inventory_id) continue;
      const stockCheck = await tx.query(
        'SELECT stock_level FROM rental_inventory_branches WHERE rental_inventory_id = $1 AND branch_id = $2 FOR UPDATE',
        [rental.rental_inventory_id, rental.branch_id]
      );
      if (!stockCheck.rows.length || Number(stockCheck.rows[0].stock_level) < 1) {
        const err = new Error('Insufficient stock for rental item');
        err.statusCode = 400;
        throw err;
      }
      await tx.query(
        'UPDATE rental_inventory_branches SET stock_level = stock_level - 1 WHERE rental_inventory_id = $1 AND branch_id = $2',
        [rental.rental_inventory_id, rental.branch_id]
      );
    }

    await tx.query("UPDATE rentals SET status = 'active', actual_pickup_date = CURRENT_TIMESTAMP WHERE id = ANY($1::int[])", [rentals.map((r) => r.id)]);
    await markRentalsPendingSyncIfBranch(tx, rentals.map((r) => r.id));

    await queueSyncOperation(tx, null, 'rental_status', 'pickup', rentals[0].id, branchId, {
      id: rentals[0].id,
      rental_id: rentals[0].id,
      offline_uuid: rentals[0].offline_uuid || null,
      rental_group_uuid: rentals[0].rental_group_uuid || null,
      rental_ids: rentals.map((r) => r.id),
      rental_inventory_ids: rentals.map((r) => r.rental_inventory_id).filter(Boolean),
      branch_id: branchId,
      status: 'active',
    });

    if (user) {
      await logActivity(
        user.id,
        user.username,
        'استلام إيجار',
        `تم تسليم الحجز #${id} (${rentals.length} منتج) للعميل`,
        'Rental',
        branchId
      );
    }
  });

  touchSyncActivity();
  return { success: true };
}

async function cancelRental(id, bodyOrUser = {}, maybeUser = null, maybeReq = null) {
  let body = {};
  let user = maybeUser;
  let req = maybeReq;
  if (bodyOrUser && (bodyOrUser.username || bodyOrUser.role || bodyOrUser.branch_scope) && !maybeUser) {
    user = bodyOrUser;
    req = maybeReq;
  } else if (bodyOrUser && typeof bodyOrUser === 'object') {
    body = bodyOrUser;
  }

  await db.transaction(async (tx) => {
    const rentals = await getRentalGroupRows(tx, id, { forUpdate: true });
    const primary = rentals[0];
    const branchId = primary.branch_id;
    const contractNo = primary.branch_invoice_number || primary.id;

    if (user && !hasBranchAccess(user, branchId)) {
      const err = new Error('Unauthorized');
      err.statusCode = 403;
      throw err;
    }

    if (rentals.some((r) => r.status !== 'booked')) {
      const err = new Error('لا يمكن إلغاء الحجز بعد تسجيل الاستلام');
      err.statusCode = 400;
      throw err;
    }

    const { rows: custRows } = await tx.query('SELECT name FROM customers WHERE id = $1 LIMIT 1', [primary.customer_id]);
    const customerName = custRows[0]?.name || 'عميل';

    // Total actually collected on this booking (initial paid + any settlement payments)
    const { rows: pmtSumRows } = await tx.query(
      `SELECT COALESCE(SUM(amount), 0) AS settled_sum
       FROM rental_payments
       WHERE rental_id = ANY($1::int[])`,
      [rentals.map((r) => r.id)]
    );
    const totalPaidOnContract = roundCurrency(Number(primary.paid_amount || primary.deposit || 0));
    const hasExplicitRefund = body.refund_amount !== undefined && body.refund_amount !== null && body.refund_amount !== '';
    const rawRefund = hasExplicitRefund
      ? Math.max(0, roundCurrency(Number(body.refund_amount || 0)))
      : totalPaidOnContract;
    const refundAmount = Math.min(rawRefund, Math.max(totalPaidOnContract, Number(pmtSumRows[0]?.settled_sum || 0)));
    const refundMethod = normalizePaymentMethod(body.refund_method || primary.payment_method || 'cash');
    const safeRefundMethod = refundMethod === 'split' ? 'cash' : refundMethod;
    const cancelNotes = String(body.notes || '').trim();
    const refundNote = `مرتجع إلغاء حجز إيجار عقد #${contractNo} - العميل ${customerName}${cancelNotes ? ` (${cancelNotes})` : ''}`;

    await tx.query(
      `UPDATE rentals
       SET status = 'cancelled',
           notes = CASE WHEN $2 <> '' THEN TRIM(COALESCE(notes, '') || ' | ' || $2) ELSE notes END
       WHERE id = ANY($1::int[])`,
      [rentals.map((r) => r.id), cancelNotes ? `[إلغاء الحجز: ${cancelNotes}]` : '[تم إلغاء الحجز]']
    );
    await markRentalsPendingSyncIfBranch(tx, rentals.map((r) => r.id));

    let refundOfflineUuid = null;
    if (refundAmount > 0) {
      refundOfflineUuid = newUuid();
      const cairoNow = await getDatabaseCairoNow(tx);
      const refundDate = cairoNow.iso_local || new Date().toISOString();
      await tx.query(
        `INSERT INTO rental_payments (rental_id, amount, payment_method, payment_type, payment_date, branch_id, seller_id, notes, offline_uuid)
         VALUES ($1, $2, $3, 'cancellation_refund', COALESCE($4::timestamp, ${CAIRO_NOW_SQL}), $5, $6, $7, $8)`,
        [primary.id, -refundAmount, safeRefundMethod, refundDate, branchId, user?.employee_id || primary.seller_id || null, refundNote, refundOfflineUuid]
      );
    }

    await recalculateCustomerTotalSpent(tx, primary.customer_id);

    if (user) {
      await logActivity(
        user.id,
        user.username,
        'إلغاء حجز إيجار',
        `تم إلغاء الحجز #${contractNo} (${rentals.length} منتج)${refundAmount > 0 ? ` مع رد مبلغ ${refundAmount} ج.م (${safeRefundMethod})` : ''}`,
        'Rental',
        branchId
      );
    }

    const cairoNowSync = await getDatabaseCairoNow(tx);
    await queueSyncOperation(tx, req, 'rental_status', 'cancel', primary.id, branchId, {
      id: primary.id,
      rental_id: primary.id,
      rental_offline_uuid: primary.offline_uuid || null,
      rental_group_uuid: primary.rental_group_uuid || null,
      rental_ids: rentals.map((r) => r.id),
      refund_amount: refundAmount,
      refund_method: safeRefundMethod,
      refund_notes: refundNote,
      refund_offline_uuid: refundOfflineUuid,
      refund_date: cairoNowSync.iso_local || new Date().toISOString(),
      seller_id: user?.employee_id || primary.seller_id || null,
    });
  });

  touchSyncActivity();
  return { success: true };
}

async function returnRental(id, bodyOrFine, user, req) {
  let options = {};
  if (typeof bodyOrFine === 'object' && bodyOrFine !== null) {
    options = bodyOrFine;
  } else if (typeof bodyOrFine === 'number') {
    options = { fine_per_day: bodyOrFine };
  }

  let calculatedFine = 0;
  let remainingAfterReturn = 0;
  let finalPaymentMethod = 'cash';
  let newPaidAmount = 0;
  let depositRefund = 0;
  let depositRefundMethod = 'cash';

  await db.transaction(async (tx) => {
    const rentals = await getRentalGroupRows(tx, id, { forUpdate: true });
    const branchId = rentals[0].branch_id;

    if (user && !hasBranchAccess(user, branchId)) {
      const err = new Error('Unauthorized');
      err.statusCode = 403;
      throw err;
    }

    if (rentals.some((r) => r.status !== 'active')) {
      const err = new Error('Rental is not active');
      err.statusCode = 400;
      throw err;
    }

    // 1. Calculate Fine
    if (options.fine !== undefined && options.fine !== null && options.fine !== '') {
      calculatedFine = Math.max(0, roundCurrency(Number(options.fine)));
    } else {
      const cairoNow = await getDatabaseCairoNow(tx);
      const delayDays = daysBetween(rentals[0].return_date, options.actual_return_date || cairoNow.date);
      const perDay = Number(rentals[0].daily_fine || options.fine_per_day || DEFAULT_RENTAL_FINE_PER_DAY);
      calculatedFine = Math.max(0, roundCurrency(delayDays * perDay));
    }

    // 2. Handle Remaining Settlement
    const currentRemaining = Number(rentals[0].remaining || 0);
    const depositAmount = Number(rentals[0].deposit || 0);
    let noteAppend = '';
    let collectedAmtOnReturn = 0;
    let collectedPaymentsOnReturn = [];
    finalPaymentMethod = rentals[0].payment_method || 'cash';
    newPaidAmount = Number(rentals[0].paid_amount || 0) || depositAmount;
    let currentCash = Number(rentals[0].cash_amount || 0);
    let currentCard = Number(rentals[0].card_amount || 0);
    let currentWallet = Number(rentals[0].wallet_amount || 0);
    let currentBank = Number(rentals[0].bank_transfer_amount || 0);
    let finalSplitsJson = rentals[0].payment_splits ? (typeof rentals[0].payment_splits === 'object' ? JSON.stringify(rentals[0].payment_splits) : rentals[0].payment_splits) : null;

    if (currentRemaining > 0) {
      const allowedActions = ['collect', 'deduct_deposit', 'debt'];
      let action = options.settlement_action;
      if (!action && typeof bodyOrFine === 'number') {
        action = 'debt';
      }
      if (!action || !allowedActions.includes(action)) {
        const err = new Error('الرجاء اختيار طريقة تسوية المبلغ المتبقي (تحصيل نقدي، خصم من التأمين، أو تسجيل كدين خالص)');
        err.statusCode = 400;
        throw err;
      }

      if (action === 'collect') {
        const paid = options.paid_amount !== undefined
          ? roundCurrency(Number(options.paid_amount))
          : currentRemaining;
        if (!Number.isFinite(paid) || paid <= 0) {
          const err = new Error('يرجى تحديد المبلغ المحصل من العميل بشكل صحيح (أكبر من الصفر)');
          err.statusCode = 400;
          throw err;
        }
        if (paid > currentRemaining) {
          const err = new Error(`المبلغ المحصل (${paid} ج.م) لا يمكن أن يتجاوز المتبقي المطلوب (${currentRemaining} ج.م)`);
          err.statusCode = 400;
          throw err;
        }
        remainingAfterReturn = Math.max(0, roundCurrency(currentRemaining - paid));
        const method = options.payment_method || 'نقدي';
        noteAppend = `[تم تحصيل ${paid} ج.م من المتبقي عند الإرجاع (${method})]`;

        newPaidAmount = roundCurrency(newPaidAmount + paid);

        if (currentCash === 0 && currentCard === 0 && currentWallet === 0 && currentBank === 0 && (newPaidAmount - paid) > 0) {
          const oldMethod = normalizePaymentMethod(rentals[0].payment_method || 'cash');
          if (oldMethod === 'card') currentCard = newPaidAmount - paid;
          else if (oldMethod === 'bank_transfer') currentBank = newPaidAmount - paid;
          else if (oldMethod === 'wallet') currentWallet = newPaidAmount - paid;
          else currentCash = newPaidAmount - paid;
        }

        if (Array.isArray(options.payment_splits) && options.payment_splits.length > 0) {
          for (const s of options.payment_splits) {
            const m = normalizePaymentMethod(s.method || s.payment_method || s.id || 'cash');
            const a = roundCurrency(Number(s.amount || 0));
            if (a > 0) {
              collectedPaymentsOnReturn.push({ method: m, amount: a });
            }
            if (m === 'card') currentCard += a;
            else if (m === 'bank_transfer') currentBank += a;
            else if (m === 'wallet') currentWallet += a;
            else currentCash += a;
          }
        } else {
          const normMethod = normalizePaymentMethod(options.payment_method || 'cash');
          if (paid > 0) {
            collectedPaymentsOnReturn.push({ method: normMethod, amount: paid });
          }
          if (normMethod === 'card') currentCard += paid;
          else if (normMethod === 'bank_transfer') currentBank += paid;
          else if (normMethod === 'wallet') currentWallet += paid;
          else currentCash += paid;
        }
        collectedAmtOnReturn = paid;

        const positiveBuckets = [];
        if (currentCash > 0) positiveBuckets.push({ method: 'cash', amount: roundCurrency(currentCash) });
        if (currentCard > 0) positiveBuckets.push({ method: 'card', amount: roundCurrency(currentCard) });
        if (currentBank > 0) positiveBuckets.push({ method: 'bank_transfer', amount: roundCurrency(currentBank) });
        if (currentWallet > 0) positiveBuckets.push({ method: 'wallet', amount: roundCurrency(currentWallet) });

        if (positiveBuckets.length > 1) {
          finalPaymentMethod = 'split';
          finalSplitsJson = JSON.stringify(positiveBuckets);
        } else if (positiveBuckets.length === 1) {
          finalPaymentMethod = positiveBuckets[0].method;
          finalSplitsJson = null;
        }
      } else if (action === 'deduct_deposit') {
        const availableDeposit = Math.max(0, roundCurrency(depositAmount - calculatedFine));
        if (availableDeposit <= 0) {
          const err = new Error('لا يوجد مبلغ تأمين متاح للخصم منه بعد احتساب الغرامات');
          err.statusCode = 400;
          throw err;
        }
        const deducted = Math.min(availableDeposit, currentRemaining);
        remainingAfterReturn = Math.max(0, roundCurrency(currentRemaining - deducted));
        depositRefund = Math.max(0, roundCurrency(availableDeposit - deducted));
        noteAppend = `[تم خصم ${deducted} ج.م من التأمين لسداد المتبقي عند الإرجاع]`;
      } else if (action === 'debt') {
        remainingAfterReturn = currentRemaining;
        noteAppend = `[تم تسجيل المتبقي (${currentRemaining} ج.م) كدين خالص على العميل عند الإرجاع]`;
      }
    } else {
      remainingAfterReturn = 0;
      if (options.settlement_action === 'deduct_deposit' || options.deduct_fine_from_deposit || options.refund_deposit) {
        depositRefund = Math.max(0, roundCurrency(depositAmount - calculatedFine));
      }
    }

    depositRefundMethod = normalizePaymentMethod(options.deposit_refund_method || options.refund_method || 'cash');

    if (options.settlement_action === 'deduct_deposit' || options.deduct_fine_from_deposit || options.refund_deposit) {
      if (calculatedFine > 0) {
        noteAppend = noteAppend ? `${noteAppend} [تم خصم غرامة ${calculatedFine} ج.م من التأمين]` : `[تم خصم غرامة ${calculatedFine} ج.م من التأمين]`;
      }
      if (depositRefund > 0 && options.refund_deposit !== false) {
        noteAppend = noteAppend ? `${noteAppend} [تم استرداد متبقي التأمين ${depositRefund} ج.م (${depositRefundMethod})]` : `[تم استرداد متبقي التأمين ${depositRefund} ج.م (${depositRefundMethod})]`;
        if (depositRefundMethod === 'cash') {
          const expUuid = newUuid();
          const expRes = await tx.query(
            `INSERT INTO expenses
              (branch_id, category, amount, expense_date, notes, payment_method, created_by, offline_uuid)
             VALUES ($1, 'مرتجع تأمين', $2, ${CAIRO_DATE_SQL}, $3, 'cash', $4, $5)
             RETURNING id`,
            [branchId, depositRefund, `استرداد متبقي تأمين عقد إيجار #${rentals[0].id}`, user?.id || 1, expUuid]
          );
          await queueSyncOperation(tx, req, 'expense', 'create', expRes.rows[0].id, branchId, {
            id: expRes.rows[0].id,
            branch_id: branchId,
            category: 'مرتجع تأمين',
            amount: depositRefund,
            payment_method: 'cash',
            notes: `استرداد متبقي تأمين عقد إيجار #${rentals[0].id}`,
            offline_uuid: expUuid,
          });
        }
      }
    } else if (calculatedFine > 0) {
      const fineMethod = normalizePaymentMethod(options.fine_payment_method || options.payment_method || 'cash');
      const fineMethodLabel = fineMethod === 'card' ? 'فيزا' : (fineMethod === 'bank_transfer' ? 'انستاباي' : 'نقدي');
      noteAppend = noteAppend ? `${noteAppend} [تم تحصيل غرامة ${calculatedFine} ج.م (${fineMethodLabel})]` : `[تم تحصيل غرامة ${calculatedFine} ج.م (${fineMethodLabel})]`;
    }

    if (options.notes && typeof options.notes === 'string' && options.notes.trim()) {
      noteAppend = noteAppend ? `${noteAppend} - ${options.notes.trim()}` : options.notes.trim();
    }

    const explicitReturnDate = options.actual_return_date ? dateOnly(options.actual_return_date) : null;

    const hasRemAmtCol = await hasRentalsRemainingAmountCol(tx);
    await tx.query(
      `UPDATE rentals
       SET status = 'returned',
           actual_return_date = COALESCE($13::date, ${CAIRO_DATE_SQL}),
           fine_amount = CASE WHEN id = $2 THEN $1 ELSE 0 END,
           remaining = CASE WHEN id = $2 THEN $4 ELSE 0 END,
           ${hasRemAmtCol ? 'remaining_amount = CASE WHEN id = $2 THEN $4 ELSE 0 END,' : ''}
           paid_amount = CASE WHEN id = $2 THEN $6 ELSE paid_amount END,
           cash_amount = CASE WHEN id = $2 THEN $7 ELSE cash_amount END,
           card_amount = CASE WHEN id = $2 THEN $8 ELSE card_amount END,
           wallet_amount = CASE WHEN id = $2 THEN $9 ELSE wallet_amount END,
           bank_transfer_amount = CASE WHEN id = $2 THEN $10 ELSE bank_transfer_amount END,
           payment_method = CASE WHEN id = $2 THEN $11 ELSE payment_method END,
           payment_splits = CASE WHEN id = $2 THEN $12 ELSE payment_splits END,
           notes = CASE 
             WHEN id = $2 AND $5 <> '' THEN TRIM(COALESCE(notes, '') || ' ' || $5)
             ELSE notes
           END
       WHERE id = ANY($3::int[])`,
      [
        calculatedFine,
        rentals[0].id,
        rentals.map((r) => r.id),
        remainingAfterReturn,
        noteAppend,
        newPaidAmount,
        currentCash,
        currentCard,
        currentWallet,
        currentBank,
        finalPaymentMethod,
        finalSplitsJson,
        explicitReturnDate,
      ]
    );
    await markRentalsPendingSyncIfBranch(tx, rentals.map((r) => r.id));

    const rentalInvIds = rentals.map((r) => r.rental_inventory_id).filter(Boolean);
    const invMetaMap = new Map();
    if (rentalInvIds.length > 0) {
      const { rows: invMetaRows } = await tx.query(
        'SELECT id, barcode, name, size_cut, color FROM rental_inventory WHERE id = ANY($1::int[])',
        [rentalInvIds]
      );
      invMetaRows.forEach((m) => invMetaMap.set(Number(m.id), m));
    }

    for (const rental of rentals) {
      if (!rental.rental_inventory_id) continue;
      await tx.query(
        'UPDATE rental_inventory_branches SET stock_level = stock_level + 1 WHERE rental_inventory_id = $1 AND branch_id = $2',
        [rental.rental_inventory_id, rental.branch_id]
      );
    }

    const syncSettledPayments = [];
    const cairoReturnNow = await getDatabaseCairoNow(tx);
    if (collectedPaymentsOnReturn.length > 0) {
      for (const cp of collectedPaymentsOnReturn) {
        const spUuid = newUuid();
        await tx.query(
          `INSERT INTO rental_payments (rental_id, amount, payment_method, payment_type, payment_date, branch_id, seller_id, notes, offline_uuid)
           VALUES ($1, $2, $3, 'settlement', COALESCE($4::timestamp, ${CAIRO_NOW_SQL}), $5, $6, $7, $8)`,
          [rentals[0].id, cp.amount, cp.method, cairoReturnNow.iso_local || null, branchId, user?.employee_id || rentals[0].seller_id || null, noteAppend, spUuid]
        );
        syncSettledPayments.push({
          amount: cp.amount,
          payment_method: cp.method,
          payment_type: 'settlement',
          payment_date: cairoReturnNow.iso_local || null,
          notes: noteAppend,
          offline_uuid: spUuid,
        });
      }
    }

    await queueSyncOperation(tx, req, 'rental', 'update', rentals[0].id, branchId, {
      id: rentals[0].id,
      offline_uuid: rentals[0].offline_uuid || null,
      rental_group_uuid: rentals[0].rental_group_uuid || null,
      rental_ids: rentals.map((r) => r.id),
      rental_inventory_ids: rentalInvIds,
      rental_inventory_items: rentalInvIds.map((iid) => {
        const meta = invMetaMap.get(Number(iid)) || {};
        return {
          id: iid,
          rental_inventory_id: iid,
          barcode: meta.barcode || null,
          name: meta.name || null,
          size_cut: meta.size_cut || null,
          color: meta.color || null,
        };
      }),
      status: 'returned',
      actual_return_date: options.actual_return_date || cairoReturnNow.date,
      fine_amount: calculatedFine,
      remaining: remainingAfterReturn,
      paid_amount: newPaidAmount,
      cash_amount: currentCash,
      card_amount: currentCard,
      wallet_amount: currentWallet,
      bank_transfer_amount: currentBank,
      payment_method: finalPaymentMethod,
      payment_splits: finalSplitsJson,
      ...(syncSettledPayments.length > 0
        ? {
            settled_payments: syncSettledPayments,
            settled_payment_amount: collectedAmtOnReturn,
            settled_payment_method: syncSettledPayments.length === 1 ? syncSettledPayments[0].payment_method : finalPaymentMethod,
            settled_payment_notes: noteAppend,
            seller_id: user?.employee_id || rentals[0].seller_id || null,
          }
        : {}),
    });

    await recalculateCustomerTotalSpent(tx, rentals[0].customer_id);

    if (user) {
      await logActivity(
        user.id,
        user.username,
        'إرجاع إيجار',
        `تم إرجاع الحجز #${id} (${rentals.length} منتج) مع غرامة ${calculatedFine} ج.م ومتبقي ${remainingAfterReturn} ج.م`,
        'Rental',
        branchId
      );
    }
  });

  touchSyncActivity();
  return { success: true, fine: calculatedFine, fine_amount: calculatedFine, remaining: remainingAfterReturn, paid_amount: newPaidAmount, payment_method: finalPaymentMethod, deposit_refund: depositRefund, deposit_refund_method: depositRefundMethod };
}

async function settleRentalPayment(id, body, user, req) {
  const { paid_amount, payment_method, payment_splits, notes } = body || {};
  const pay = roundCurrency(Number(paid_amount));
  if (!Number.isFinite(pay) || pay <= 0) {
    const err = new Error('المبلغ المدفوع يجب أن يكون أكبر من الصفر');
    err.statusCode = 400;
    throw err;
  }

  let updatedRemaining = 0;
  let finalPaymentMethod = 'cash';
  let newPaidAmount = 0;

  await db.transaction(async (tx) => {
    const rentals = await getRentalGroupRows(tx, id, { forUpdate: true });
    const branchId = rentals[0].branch_id;

    if (user && !hasBranchAccess(user, branchId)) {
      const err = new Error('Unauthorized');
      err.statusCode = 403;
      throw err;
    }

    const currentRemaining = Number(rentals[0].remaining || 0);
    if (currentRemaining <= 0) {
      const err = new Error('هذا الحجز مسدد بالكامل بالفعل ولا يوجد متبقي');
      err.statusCode = 400;
      throw err;
    }

    if (pay > currentRemaining) {
      const err = new Error(`المبلغ المدفوع (${pay}) أكبر من المتبقي المطلوب (${currentRemaining})`);
      err.statusCode = 400;
      throw err;
    }

    updatedRemaining = Math.max(0, roundCurrency(currentRemaining - pay));

    const r0 = rentals[0];
    const prevPaid = Number(r0.paid_amount || 0) || Number(r0.deposit || 0);
    newPaidAmount = roundCurrency(prevPaid + pay);

    let currentCash = Number(r0.cash_amount || 0);
    let currentCard = Number(r0.card_amount || 0);
    let currentWallet = Number(r0.wallet_amount || 0);
    let currentBank = Number(r0.bank_transfer_amount || 0);
    let currentCustomerCredit = Number(r0.customer_credit_amount || 0);
    let addedCustomerCredit = 0;

    // If older record had no breakdown initialized, seed it from prevPaid
    if (currentCash === 0 && currentCard === 0 && currentWallet === 0 && currentBank === 0 && currentCustomerCredit === 0 && prevPaid > 0) {
      const oldMethod = normalizePaymentMethod(r0.payment_method || 'cash');
      if (oldMethod === 'card') currentCard = prevPaid;
      else if (oldMethod === 'bank_transfer') currentBank = prevPaid;
      else if (oldMethod === 'wallet') currentWallet = prevPaid;
      else if (oldMethod === 'customer_credit') currentCustomerCredit = prevPaid;
      else currentCash = prevPaid;
    }

    const settlementEntries = [];
    if (Array.isArray(payment_splits) && payment_splits.length > 0) {
      for (const s of payment_splits) {
        const m = normalizePaymentMethod(s.method || s.payment_method || s.id || 'cash');
        const a = roundCurrency(Number(s.amount || 0));
        if (a > 0) settlementEntries.push({ method: m, amount: a });
        if (m === 'card') currentCard += a;
        else if (m === 'bank_transfer') currentBank += a;
        else if (m === 'wallet') currentWallet += a;
        else if (m === 'customer_credit') {
          currentCustomerCredit += a;
          addedCustomerCredit += a;
        }
        else currentCash += a;
      }
    } else {
      const normMethod = normalizePaymentMethod(payment_method || 'cash');
      if (pay > 0) settlementEntries.push({ method: normMethod, amount: pay });
      if (normMethod === 'card') currentCard += pay;
      else if (normMethod === 'bank_transfer') currentBank += pay;
      else if (normMethod === 'wallet') currentWallet += pay;
      else if (normMethod === 'customer_credit') {
        currentCustomerCredit += pay;
        addedCustomerCredit += pay;
      }
      else currentCash += pay;
    }

    if (addedCustomerCredit > 0 && r0.customer_id) {
      const debitTx = await applyWalletMutationPg(tx, {
        customerId: r0.customer_id,
        type: 'payment',
        direction: 'debit',
        amount: addedCustomerCredit,
        paymentMethod: 'customer_credit',
        referenceType: 'rental_payment',
        referenceId: r0.id,
        referenceUuid: r0.offline_uuid || null,
        branchId: r0.branch_id,
        createdBy: user?.id || null,
        notes: `سداد متبقي إيجار #${r0.id} من رصيد المحفظة`,
      });
      if (debitTx) {
        await queueSyncOperation(tx, req, 'customer_wallet_transaction', 'create', debitTx.id, r0.branch_id, debitTx);
      }
    }

    const positiveBuckets = [];
    if (currentCash > 0) positiveBuckets.push({ method: 'cash', amount: roundCurrency(currentCash) });
    if (currentCard > 0) positiveBuckets.push({ method: 'card', amount: roundCurrency(currentCard) });
    if (currentBank > 0) positiveBuckets.push({ method: 'bank_transfer', amount: roundCurrency(currentBank) });
    if (currentWallet > 0) positiveBuckets.push({ method: 'wallet', amount: roundCurrency(currentWallet) });
    if (currentCustomerCredit > 0) positiveBuckets.push({ method: 'customer_credit', amount: roundCurrency(currentCustomerCredit) });

    let finalSplitsJson = null;
    if (positiveBuckets.length > 1) {
      finalPaymentMethod = 'split';
      finalSplitsJson = JSON.stringify(positiveBuckets);
    } else if (positiveBuckets.length === 1) {
      finalPaymentMethod = positiveBuckets[0].method;
      finalSplitsJson = null;
    } else {
      finalPaymentMethod = normalizePaymentMethod(r0.payment_method || 'cash');
    }

    const methodStr = payment_method || 'نقدي';
    const noteMsg = `[سداد دفعة من المتبقي: ${pay} ج.م (${methodStr})${notes ? ` - ${notes}` : ''}]`;
    const updatedNotes = [r0.notes, noteMsg].filter((s) => s && String(s).trim()).join(' ').trim();

    const hasRemAmtCol = await hasRentalsRemainingAmountCol(tx);
    await tx.query(
      `UPDATE rentals
       SET remaining = CASE WHEN id = $1 THEN $2 ELSE 0 END,
           ${hasRemAmtCol ? 'remaining_amount = CASE WHEN id = $1 THEN $2 ELSE 0 END,' : ''}
           paid_amount = CASE WHEN id = $1 THEN $4 ELSE paid_amount END,
           cash_amount = CASE WHEN id = $1 THEN $5 ELSE cash_amount END,
           card_amount = CASE WHEN id = $1 THEN $6 ELSE card_amount END,
           wallet_amount = CASE WHEN id = $1 THEN $7 ELSE wallet_amount END,
           bank_transfer_amount = CASE WHEN id = $1 THEN $8 ELSE bank_transfer_amount END,
           customer_credit_amount = CASE WHEN id = $1 THEN $12 ELSE customer_credit_amount END,
           payment_method = CASE WHEN id = $1 THEN $9 ELSE payment_method END,
           payment_splits = CASE WHEN id = $1 THEN $10 ELSE payment_splits END,
           notes = TRIM(COALESCE(notes, '') || ' ' || $3)
       WHERE id = ANY($11::int[])`,
      [
        rentals[0].id,
        updatedRemaining,
        noteMsg,
        newPaidAmount,
        currentCash,
        currentCard,
        currentWallet,
        currentBank,
        finalPaymentMethod,
        finalSplitsJson,
        rentals.map((r) => r.id),
        currentCustomerCredit,
      ]
    );
    await markRentalsPendingSyncIfBranch(tx, rentals.map((r) => r.id));

    const cairoSettleNow = await getDatabaseCairoNow(tx);
    const syncSettledPayments = [];
    for (const se of settlementEntries) {
      const spUuid = newUuid();
      await tx.query(
        `INSERT INTO rental_payments (rental_id, amount, payment_method, payment_type, payment_date, branch_id, seller_id, notes, offline_uuid)
         VALUES ($1, $2, $3, 'settlement', COALESCE($4::timestamp, ${CAIRO_NOW_SQL}), $5, $6, $7, $8)`,
        [rentals[0].id, se.amount, se.method, cairoSettleNow.iso_local || null, branchId, user?.employee_id || rentals[0].seller_id, noteMsg, spUuid]
      );
      syncSettledPayments.push({
        amount: se.amount,
        payment_method: se.method,
        payment_type: 'settlement',
        payment_date: cairoSettleNow.iso_local || null,
        notes: noteMsg,
        offline_uuid: spUuid,
      });
    }

    await queueSyncOperation(tx, req, 'rental', 'update', rentals[0].id, branchId, {
      id: rentals[0].id,
      offline_uuid: rentals[0].offline_uuid || null,
      rental_group_uuid: rentals[0].rental_group_uuid || null,
      rental_ids: rentals.map((r) => r.id),
      remaining: updatedRemaining,
      remaining_amount: updatedRemaining,
      paid_amount: newPaidAmount,
      cash_amount: currentCash,
      card_amount: currentCard,
      wallet_amount: currentWallet,
      bank_transfer_amount: currentBank,
      customer_credit_amount: currentCustomerCredit,
      notes: updatedNotes,
      payment_method: finalPaymentMethod,
      payment_splits: finalSplitsJson,
      settled_payments: syncSettledPayments,
      settled_payment_amount: pay,
      settled_payment_method: settlementEntries[0]?.method || normalizePaymentMethod(payment_method || 'cash'),
      settled_payment_notes: noteMsg,
      seller_id: user?.employee_id || rentals[0].seller_id || null,
    });

    await recalculateCustomerTotalSpent(tx, rentals[0].customer_id);

    if (user) {
      await logActivity(
        user.id,
        user.username,
        'سداد متبقي إيجار',
        `تم سداد ${pay} ج.م للحجز #${id} (${finalPaymentMethod})، المتبقي الحالي: ${updatedRemaining} ج.م`,
        'Rental',
        branchId
      );
    }
  });

  touchSyncActivity();
  return { success: true, remaining: updatedRemaining, paid_amount: newPaidAmount, payment_method: finalPaymentMethod };
}

function allocateProportionalShares(totalMap, ratio) {
  const sold = {};
  const remaining = {};
  for (const [key, val] of Object.entries(totalMap)) {
    const num = Math.max(0, roundCurrency(Number(val || 0)));
    const soldShare = ratio <= 0 ? 0 : (ratio >= 1 ? num : Math.min(num, roundCurrency(num * ratio)));
    sold[key] = soldShare;
    remaining[key] = Math.max(0, roundCurrency(num - soldShare));
  }
  return { sold, remaining };
}

async function sellRental(id, sellPriceOrBody, paymentMethodOrUser, offlineUuidOrReq, maybeUser, maybeReq) {
  let body = {};
  let user = maybeUser;
  let req = maybeReq;

  if (typeof sellPriceOrBody === 'object' && sellPriceOrBody !== null) {
    body = sellPriceOrBody;
    if (maybeUser === undefined) {
      user = paymentMethodOrUser || null;
      req = offlineUuidOrReq || null;
    }
  } else {
    body = {
      sell_price: sellPriceOrBody,
      payment_method: paymentMethodOrUser,
      offline_uuid: offlineUuidOrReq,
    };
  }

  const price = roundCurrency(Number(body.sell_price ?? body.price ?? body.sellPrice));
  if (!Number.isFinite(price) || price <= 0) {
    const err = new Error('سعر البيع غير صحيح');
    err.statusCode = 400;
    throw err;
  }

  let createdOrderId;
  let finalPaymentMethod;
  let soldItems = [];
  let soldBranchId = null;
  let soldSellerId = null;
  let soldBranchInvoiceNumber = null;
  let deductedPaid = 0;
  let netAmountDue = price;
  let paidNow = price;
  let totalOrderPaid = price;
  let remainingAfterSale = 0;
  let soldBucketsPayload = null;
  let remBucketsPayload = null;
  let isPartial = false;
  let paymentSplitsJson = null;
  let r_cash = 0;
  let r_card = 0;
  let r_wallet = 0;
  let r_bank = 0;
  let r_customer_credit = 0;

  await db.transaction(async (tx) => {
    const rentals = await getRentalGroupRows(tx, id, { forUpdate: true });
    const primary = rentals[0];
    soldBranchId = primary.branch_id;
    soldSellerId = primary.seller_id || null;
    soldBranchInvoiceNumber = primary.branch_invoice_number || primary.id;

    if (user && !hasBranchAccess(user, primary.branch_id)) {
      const err = new Error('Unauthorized');
      err.statusCode = 403;
      throw err;
    }

    let allCustomItems = [];
    if (primary.custom_items) {
      try {
        const parsed = typeof primary.custom_items === 'string' ? JSON.parse(primary.custom_items) : primary.custom_items;
        if (Array.isArray(parsed)) allCustomItems = parsed;
      } catch {}
    }

    const hasExplicitSelection = Array.isArray(body.selected_rental_ids) || Array.isArray(body.selected_custom_indices);
    let selectedRows;
    let unselectedRows;
    let selectedCustomItems;
    let remainingCustomItems;

    if (hasExplicitSelection) {
      const selectedIdSet = new Set(
        (Array.isArray(body.selected_rental_ids) ? body.selected_rental_ids : [])
          .map(Number)
          .filter((n) => Number.isFinite(n) && n > 0)
      );
      selectedRows = rentals.filter((r) => selectedIdSet.has(Number(r.id)));
      unselectedRows = rentals.filter((r) => !selectedIdSet.has(Number(r.id)));

      const selectedCustomIdxSet = new Set(
        (Array.isArray(body.selected_custom_indices) ? body.selected_custom_indices : [])
          .map(Number)
          .filter((n) => Number.isInteger(n) && n >= 0)
      );
      selectedCustomItems = allCustomItems.filter((_, idx) => selectedCustomIdxSet.has(idx));
      remainingCustomItems = allCustomItems.filter((_, idx) => !selectedCustomIdxSet.has(idx));
    } else {
      selectedRows = rentals;
      unselectedRows = [];
      selectedCustomItems = allCustomItems;
      remainingCustomItems = [];
    }

    const selectedInventoryRows = selectedRows.filter((r) => r.rental_inventory_id);
    if (selectedRows.length === 0 && selectedCustomItems.length === 0) {
      const err = new Error('يرجى اختيار قطعة واحدة على الأقل لتحويلها للبيع');
      err.statusCode = 400;
      throw err;
    }

    if (selectedRows.some((r) => !['active', 'booked'].includes(r.status))) {
      const err = new Error('لا يمكن تحويل هذا الحجز للبيع (الحالة الحالية لا تسمح بذلك)');
      err.statusCode = 400;
      throw err;
    }

    if (selectedRows.length > 0 && selectedInventoryRows.length === 0 && selectedCustomItems.length === 0) {
      const err = new Error('Rental inventory item not found');
      err.statusCode = 404;
      throw err;
    }

    isPartial = unselectedRows.length > 0 || remainingCustomItems.length > 0;
    const bookedSelectedInvRows = selectedInventoryRows.filter((r) => r.status === 'booked');
    const wasBooked = bookedSelectedInvRows.length > 0;

    // Deduct branch rental stock only for selected items that are still 'booked'
    if (wasBooked) {
      const sortedForStock = [...bookedSelectedInvRows].sort((a, b) => Number(a.rental_inventory_id) - Number(b.rental_inventory_id));
      for (const r of sortedForStock) {
        const stockCheck = await tx.query(
          'SELECT stock_level FROM rental_inventory_branches WHERE rental_inventory_id = $1 AND branch_id = $2 FOR UPDATE',
          [r.rental_inventory_id, r.branch_id]
        );
        if (!stockCheck.rows.length || Number(stockCheck.rows[0].stock_level) < 1) {
          const err = new Error('رصيد إحدى القطع غير كافٍ في مخزون التأجير لتحويلها للبيع');
          err.statusCode = 400;
          throw err;
        }
        await tx.query(
          'UPDATE rental_inventory_branches SET stock_level = stock_level - 1 WHERE rental_inventory_id = $1 AND branch_id = $2',
          [r.rental_inventory_id, r.branch_id]
        );
      }
    }

    // Load rental inventory metadata for selected inventory rows
    const uniqueInvIds = Array.from(new Set(selectedInventoryRows.map((r) => Number(r.rental_inventory_id))));
    const invMetaMap = new Map();
    if (uniqueInvIds.length > 0) {
      const { rows: metaRows } = await tx.query(
        'SELECT id, name, category, size_cut, color, barcode, price FROM rental_inventory WHERE id = ANY($1::int[])',
        [uniqueInvIds]
      );
      metaRows.forEach((m) => invMetaMap.set(Number(m.id), m));
    }

    // Distribute sell_price proportionally across selected items so item prices sum to sell_price
    const rawItems = [
      ...selectedInventoryRows.map((r) => {
        const meta = invMetaMap.get(Number(r.rental_inventory_id)) || {};
        return {
          rental_id: r.id,
          rental_inventory_id: Number(r.rental_inventory_id),
          name: meta.name || 'قطعة تأجير',
          category: meta.category || '',
          size: meta.size_cut || '',
          color: meta.color || '',
          barcode: meta.barcode || '',
          base_price: Math.max(0, Number(meta.price || 0)),
          is_custom: false,
        };
      }),
      ...selectedCustomItems.map((ci) => ({
        rental_id: primary.id,
        rental_inventory_id: null,
        name: ci.name || ci.product_name || 'ملحق إضافي',
        category: ci.category || 'إكسسوار',
        size: ci.size || '',
        color: ci.color || '',
        barcode: '',
        base_price: Math.max(0, Number(ci.price || 0)),
        is_custom: true,
      })),
    ];

    const totalBaseWeight = rawItems.reduce((s, it) => s + it.base_price, 0);
    let allocatedSoFar = 0;
    soldItems = rawItems.map((it, idx) => {
      let itemPrice;
      if (idx === rawItems.length - 1) {
        itemPrice = Math.max(0, roundCurrency(price - allocatedSoFar));
      } else if (totalBaseWeight > 0) {
        itemPrice = roundCurrency((it.base_price / totalBaseWeight) * price);
      } else {
        itemPrice = roundCurrency(price / rawItems.length);
      }
      allocatedSoFar = roundCurrency(allocatedSoFar + itemPrice);
      return {
        ...it,
        quantity: 1,
        price: itemPrice,
      };
    });

    // Deduct previously paid rental deposit/payments so cash drawer never double-counts
    const alreadyPaid = roundCurrency(Number(primary.paid_amount ?? primary.deposit ?? 0));
    const defaultDeduct = isPartial ? 0 : Math.min(price, alreadyPaid);
    const hasExplicitDeduct = body.deduct_paid_amount !== undefined && body.deduct_paid_amount !== null && body.deduct_paid_amount !== '';
    const requestedDeduct = hasExplicitDeduct ? roundCurrency(Number(body.deduct_paid_amount)) : defaultDeduct;
    if (!Number.isFinite(requestedDeduct) || requestedDeduct < 0) {
      const err = new Error('قيمة الخصم من المدفوع مسبقاً غير صالحة');
      err.statusCode = 400;
      throw err;
    }
    deductedPaid = Math.min(price, alreadyPaid, Math.max(0, requestedDeduct));
    netAmountDue = Math.max(0, roundCurrency(price - deductedPaid));

    // Support partial payment / deferred pickup via optional paid_now (defaults to netAmountDue)
    const hasExplicitPaidNow = body.paid_now !== undefined && body.paid_now !== null && body.paid_now !== '';
    paidNow = hasExplicitPaidNow ? roundCurrency(Number(body.paid_now)) : netAmountDue;
    if (!Number.isFinite(paidNow) || paidNow < 0 || paidNow > netAmountDue + 0.01) {
      const err = new Error(`المبلغ المدفوع الآن (${paidNow}) يجب أن يكون بين 0 والصافي المطلوب (${netAmountDue})`);
      err.statusCode = 400;
      throw err;
    }
    paidNow = Math.min(netAmountDue, Math.max(0, paidNow));
    totalOrderPaid = Math.min(price, roundCurrency(deductedPaid + paidNow));
    remainingAfterSale = Math.max(0, roundCurrency(netAmountDue - paidNow));

    // Calculate payment breakdown strictly for paidNow collected now (no double-counting prior deposit)
    const rawMethod = body.payment_method ?? body.paymentMethod;
    r_cash = 0;
    r_card = 0;
    r_wallet = 0;
    r_bank = 0;
    r_customer_credit = 0;
    paymentSplitsJson = null;

    if (paidNow > 0) {
      if (rawMethod === 'split') {
        let splits = body.payment_splits;
        if (typeof splits === 'string') {
          try { splits = JSON.parse(splits); } catch { splits = []; }
        }
        const cleanSplits = Array.isArray(splits)
          ? splits
              .map((s) => ({
                method: normalizePaymentMethod(s.method || s.payment_method || s.id || 'cash'),
                amount: roundCurrency(Number(s.amount || 0)),
              }))
              .filter((s) => Number.isFinite(s.amount) && s.amount > 0)
          : [];

        if (cleanSplits.length === 0) {
          const err = new Error('يرجى إدخال تفاصيل الدفع المجزأ بشكل صحيح');
          err.statusCode = 400;
          throw err;
        }
        const splitsSum = roundCurrency(cleanSplits.reduce((s, x) => s + x.amount, 0));
        if (Math.abs(splitsSum - paidNow) > 0.05) {
          const err = new Error(`مجموع مبالغ الدفع المجزأ (${splitsSum}) لا يساوي المبلغ المدفوع الآن (${paidNow})`);
          err.statusCode = 400;
          throw err;
        }

        for (const s of cleanSplits) {
          if (s.method === 'card') r_card = roundCurrency(r_card + s.amount);
          else if (s.method === 'wallet') r_wallet = roundCurrency(r_wallet + s.amount);
          else if (s.method === 'bank_transfer') r_bank = roundCurrency(r_bank + s.amount);
          else if (s.method === 'customer_credit') r_customer_credit = roundCurrency(r_customer_credit + s.amount);
          else r_cash = roundCurrency(r_cash + s.amount);
        }

        finalPaymentMethod = cleanSplits.length === 1 ? cleanSplits[0].method : 'split';
        paymentSplitsJson = cleanSplits.length > 1 ? JSON.stringify(cleanSplits) : null;
      } else {
        const normM = normalizePaymentMethod(rawMethod || primary.payment_method || 'cash');
        finalPaymentMethod = normM === 'split' ? 'cash' : normM;
        if (finalPaymentMethod === 'card') r_card = paidNow;
        else if (finalPaymentMethod === 'wallet') r_wallet = paidNow;
        else if (finalPaymentMethod === 'bank_transfer') r_bank = paidNow;
        else if (finalPaymentMethod === 'customer_credit') r_customer_credit = paidNow;
        else r_cash = paidNow;
      }
    } else {
      const normM = normalizePaymentMethod(rawMethod || primary.payment_method || 'cash');
      finalPaymentMethod = normM === 'split' ? 'cash' : normM;
    }

    const orderOfflineUuid = newUuid(body.offline_uuid);
    const branchInvNoStr = String(soldBranchInvoiceNumber);
    const orderResult = await tx.query(
      `INSERT INTO orders (
        customer_id, total_amount, order_date, branch_id, payment_method, seller_id,
        paid_amount, change_amount, order_source, branch_invoice_number, offline_uuid,
        cash_amount, card_amount, wallet_amount, bank_transfer_amount, customer_credit_amount, payment_splits
      )
       VALUES ($1, $2, ${CAIRO_NOW_SQL}, $3, $4, $5, $6, 0, 'rental_sale', $14, $7, $8, $9, $10, $11, $12, $13)
       RETURNING id`,
      [
        primary.customer_id,
        price,
        primary.branch_id,
        finalPaymentMethod,
        primary.seller_id || null,
        totalOrderPaid,
        orderOfflineUuid,
        r_cash,
        r_card,
        r_wallet,
        r_bank,
        r_customer_credit,
        paymentSplitsJson,
        branchInvNoStr,
      ]
    );
    createdOrderId = orderResult.rows[0].id;

    if (r_customer_credit > 0 && primary.customer_id) {
      const debitTx = await applyWalletMutationPg(tx, {
        customerId: primary.customer_id,
        type: 'payment',
        direction: 'debit',
        amount: r_customer_credit,
        paymentMethod: 'customer_credit',
        referenceType: 'order',
        referenceId: createdOrderId,
        referenceUuid: orderOfflineUuid,
        branchId: primary.branch_id,
        createdBy: user?.id || null,
        notes: `دفع من رصيد المحفظة - تحويل حجز إيجار #${soldBranchInvoiceNumber} لبيع`,
      });
      if (debitTx) {
        await queueSyncOperation(tx, req, 'customer_wallet_transaction', 'create', debitTx.id, primary.branch_id, debitTx);
      }
    }

    // Create order_items for EVERY selected inventory suit
    const inventorySoldItems = soldItems.filter((it) => it.rental_inventory_id);
    for (const it of inventorySoldItems) {
      const salesInventoryId = await getOrCreateSalesInventoryForRental(tx, it.rental_inventory_id, it.price);
      await tx.query(
        'INSERT INTO order_items (order_id, inventory_id, quantity, price_at_time, size, color) VALUES ($1, $2, $3, $4, $5, $6)',
        [createdOrderId, salesInventoryId, 1, it.price, it.size || null, it.color || null]
      );
    }

    let soldGroupUuid = primary.rental_group_uuid || null;
    let remainingRentalTotal = null;
    let remainingRentalPaid = null;
    let remainingRentalBalance = null;
    const origGroupUuid = primary.rental_group_uuid || newUuid();
    const hasRemAmtCol = await hasRentalsRemainingAmountCol(tx);

    if (!isPartial) {
      await tx.query(
        `UPDATE rentals
         SET status = 'sold',
             actual_return_date = ${CAIRO_DATE_SQL},
             total_price = CASE WHEN id = $2 THEN $1 ELSE 0 END,
             remaining = 0,
             ${hasRemAmtCol ? 'remaining_amount = 0,' : ''}
             sale_order_id = $3
         WHERE id = ANY($4::int[])`,
        [price, primary.id, createdOrderId, rentals.map((r) => r.id)]
      );
    } else {
      const origTotal = roundCurrency(Number(primary.total_price || 0));
      const totalItemsCount = Math.max(1, rentals.filter((r) => r.rental_inventory_id).length + allCustomItems.length);
      const unselectedItemsCount = unselectedRows.filter((r) => r.rental_inventory_id).length + remainingCustomItems.length;

      const hasExplicitRemTotal = body.remaining_rental_total !== undefined && body.remaining_rental_total !== null && body.remaining_rental_total !== '';
      remainingRentalTotal = hasExplicitRemTotal
        ? Math.max(0, roundCurrency(Number(body.remaining_rental_total)))
        : (unselectedRows.length === 0 && remainingCustomItems.length === 0
            ? 0
            : roundCurrency(origTotal * (unselectedItemsCount / totalItemsCount)));

      // Seed payment channel buckets if older row lacked breakdown
      let origCash = Number(primary.cash_amount || 0);
      let origCard = Number(primary.card_amount || 0);
      let origWallet = Number(primary.wallet_amount || 0);
      let origBank = Number(primary.bank_transfer_amount || 0);
      let origCustCredit = Number(primary.customer_credit_amount || 0);
      if (origCash === 0 && origCard === 0 && origWallet === 0 && origBank === 0 && origCustCredit === 0 && alreadyPaid > 0) {
        const om = normalizePaymentMethod(primary.payment_method || 'cash');
        if (om === 'card') origCard = alreadyPaid;
        else if (om === 'wallet') origWallet = alreadyPaid;
        else if (om === 'bank_transfer') origBank = alreadyPaid;
        else if (om === 'customer_credit') origCustCredit = alreadyPaid;
        else origCash = alreadyPaid;
      }

      const deductRatio = alreadyPaid > 0 ? Math.min(1, Math.max(0, deductedPaid / alreadyPaid)) : 0;
      const { sold: soldBuckets, remaining: remBuckets } = allocateProportionalShares(
        {
          paid_amount: alreadyPaid,
          deposit: Number(primary.deposit || 0),
          cash_amount: origCash,
          card_amount: origCard,
          wallet_amount: origWallet,
          bank_transfer_amount: origBank,
          customer_credit_amount: origCustCredit,
        },
        deductRatio
      );
      // Guarantee exact sum match for paid_amount
      soldBuckets.paid_amount = deductedPaid;
      remBuckets.paid_amount = Math.max(0, roundCurrency(alreadyPaid - deductedPaid));
      soldBucketsPayload = soldBuckets;
      remBucketsPayload = remBuckets;

      remainingRentalPaid = remBuckets.paid_amount;
      remainingRentalBalance = Math.max(0, roundCurrency(remainingRentalTotal - remainingRentalPaid));

      if (unselectedRows.length > 0) {
        const remainingPrimary = unselectedRows[0];
        const remCustomJson = remainingCustomItems.length > 0 ? JSON.stringify(remainingCustomItems) : null;
        await tx.query(
          `UPDATE rentals
           SET rental_group_uuid = $1,
               total_price = $2,
               paid_amount = $3,
               deposit = $4,
               remaining = $5,
               ${hasRemAmtCol ? 'remaining_amount = $5,' : ''}
               cash_amount = $6,
               card_amount = $7,
               wallet_amount = $8,
               bank_transfer_amount = $9,
               customer_credit_amount = $10,
               custom_items = $11
           WHERE id = $12`,
          [
            origGroupUuid,
            remainingRentalTotal,
            remBuckets.paid_amount,
            remBuckets.deposit,
            remainingRentalBalance,
            remBuckets.cash_amount,
            remBuckets.card_amount,
            remBuckets.wallet_amount,
            remBuckets.bank_transfer_amount,
            remBuckets.customer_credit_amount,
            remCustomJson,
            remainingPrimary.id,
          ]
        );
        const remSecondaryIds = unselectedRows.slice(1).map((r) => r.id);
        if (remSecondaryIds.length > 0) {
          await tx.query(
            `UPDATE rentals
             SET rental_group_uuid = $1,
                 total_price = 0,
                 paid_amount = 0,
                 deposit = 0,
                 remaining = 0,
                 ${hasRemAmtCol ? 'remaining_amount = 0,' : ''}
                 cash_amount = 0,
                 card_amount = 0,
                 wallet_amount = 0,
                 bank_transfer_amount = 0,
                 customer_credit_amount = 0,
                 custom_items = NULL
             WHERE id = ANY($2::int[])`,
            [origGroupUuid, remSecondaryIds]
          );
        }
        if (primary.id !== remainingPrimary.id && remBuckets.paid_amount >= soldBuckets.paid_amount) {
          await tx.query('UPDATE rental_payments SET rental_id = $1 WHERE rental_id = $2', [remainingPrimary.id, primary.id]);
        }
      }

      if (selectedRows.length > 0) {
        soldGroupUuid = newUuid();
        const soldPrimary = selectedRows[0];
        const soldCustomJson = selectedCustomItems.length > 0 ? JSON.stringify(selectedCustomItems) : null;
        await tx.query(
          `UPDATE rentals
           SET status = 'sold',
               actual_return_date = ${CAIRO_DATE_SQL},
               rental_group_uuid = $1,
               total_price = $2,
               paid_amount = $3,
               deposit = $4,
               remaining = 0,
               ${hasRemAmtCol ? 'remaining_amount = 0,' : ''}
               cash_amount = $5,
               card_amount = $6,
               wallet_amount = $7,
               bank_transfer_amount = $8,
               customer_credit_amount = $9,
               custom_items = $10,
               sale_order_id = $11
           WHERE id = $12`,
          [
            soldGroupUuid,
            price,
            soldBuckets.paid_amount,
            soldBuckets.deposit,
            soldBuckets.cash_amount,
            soldBuckets.card_amount,
            soldBuckets.wallet_amount,
            soldBuckets.bank_transfer_amount,
            soldBuckets.customer_credit_amount,
            soldCustomJson,
            createdOrderId,
            soldPrimary.id,
          ]
        );
        const soldSecondaryIds = selectedRows.slice(1).map((r) => r.id);
        if (soldSecondaryIds.length > 0) {
          await tx.query(
            `UPDATE rentals
             SET status = 'sold',
                 actual_return_date = ${CAIRO_DATE_SQL},
                 rental_group_uuid = $1,
                 total_price = 0,
                 paid_amount = 0,
                 deposit = 0,
                 remaining = 0,
                 ${hasRemAmtCol ? 'remaining_amount = 0,' : ''}
                 cash_amount = 0,
                 card_amount = 0,
                 wallet_amount = 0,
                 bank_transfer_amount = 0,
                 customer_credit_amount = 0,
                 custom_items = NULL,
                 sale_order_id = $2
             WHERE id = ANY($3::int[])`,
            [soldGroupUuid, createdOrderId, soldSecondaryIds]
          );
        }
      }
    }

    await markRentalsPendingSyncIfBranch(tx, rentals.map((r) => r.id));

    await recalculateCustomerTotalSpent(tx, primary.customer_id);

    if (user) {
      await logActivity(
        user.id,
        user.username,
        'تحويل إيجار لبيع',
        `تم تحويل ${isPartial ? 'جزء من الحجز' : 'الحجز'} #${soldBranchInvoiceNumber} (${soldItems.length} قطعة) إلى بيع بقيمة ${price} ج.م (مخصوم ${deductedPaid} ج.م، الصافي المحصل ${netAmountDue} ج.م - طلب #${createdOrderId})`,
        'Rental',
        primary.branch_id
      );
    }

    await queueSyncOperation(tx, req, 'rental_status', 'sell', primary.id, primary.branch_id, {
      rental_id: primary.id,
      rental_offline_uuid: primary.offline_uuid,
      rental_group_uuid: primary.rental_group_uuid || origGroupUuid,
      orig_group_uuid: origGroupUuid,
      sold_group_uuid: soldGroupUuid,
      is_partial: isPartial,
      rental_ids: rentals.map((r) => r.id),
      selected_rental_ids: selectedRows.map((r) => r.id),
      selected_offline_uuids: selectedRows.map((r) => r.offline_uuid).filter(Boolean),
      was_booked: wasBooked,
      sell_price: price,
      branch_invoice_number: String(soldBranchInvoiceNumber),
      deducted_paid: deductedPaid,
      deducted_paid_amount: deductedPaid,
      net_amount_due: netAmountDue,
      paid_now: paidNow,
      paid_amount: totalOrderPaid,
      remaining_amount: remainingAfterSale,
      remaining_rental_total: remainingRentalTotal,
      remaining_rental_paid: remainingRentalPaid,
      remaining_rental_balance: remainingRentalBalance,
      sold_rental_buckets: soldBucketsPayload,
      remaining_rental_buckets: remBucketsPayload,
      remaining_custom_items: remainingCustomItems,
      selected_custom_items: selectedCustomItems,
      payment_method: finalPaymentMethod,
      payment_splits: paymentSplitsJson ? JSON.parse(paymentSplitsJson) : null,
      cash_amount: r_cash,
      card_amount: r_card,
      wallet_amount: r_wallet,
      bank_transfer_amount: r_bank,
      customer_credit_amount: r_customer_credit,
      items: soldItems,
      order_offline_uuid: orderOfflineUuid,
      order_date: new Date().toISOString(),
    });
  });

  touchSyncActivity();
  return {
    success: true,
    orderId: createdOrderId,
    order_id: createdOrderId,
    branch_invoice_number: String(soldBranchInvoiceNumber || id),
    invoice_number: `RENT#${soldBranchInvoiceNumber || id}`,
    branch_id: soldBranchId,
    seller_id: soldSellerId,
    sell_price: price,
    deducted_paid: deductedPaid,
    deducted_paid_amount: deductedPaid,
    net_amount_due: netAmountDue,
    paid_now: paidNow,
    paid_amount: totalOrderPaid,
    remaining_amount: remainingAfterSale,
    is_partial: isPartial,
    payment_method: finalPaymentMethod,
    payment_splits: paymentSplitsJson ? JSON.parse(paymentSplitsJson) : null,
    cash_amount: r_cash,
    card_amount: r_card,
    wallet_amount: r_wallet,
    bank_transfer_amount: r_bank,
    customer_credit_amount: r_customer_credit,
    items: soldItems,
    order_date: new Date().toISOString(),
  };
}

async function updateRentalStatus(id, newStatus, options = {}, user = null, req = null) {
  const allowedStatuses = ['booked', 'active', 'returned', 'cancelled'];
  if (!allowedStatuses.includes(newStatus)) {
    const err = new Error('الحالة المحددة غير صالحة');
    err.statusCode = 400;
    throw err;
  }

  await db.transaction(async (tx) => {
    const rentals = await getRentalGroupRows(tx, id, { forUpdate: true });
    if (!rentals.length) {
      const err = new Error('الحجز غير موجود');
      err.statusCode = 404;
      throw err;
    }
    const branchId = rentals[0].branch_id;
    if (user && !hasBranchAccess(user, branchId)) {
      const err = new Error('Unauthorized');
      err.statusCode = 403;
      throw err;
    }

    const currentStatus = rentals[0].status;
    if (currentStatus === 'sold') {
      const err = new Error('لا يمكن تغيير حالة عقد تم تحويله لبيع نهائي');
      err.statusCode = 400;
      throw err;
    }
    if (currentStatus === newStatus) {
      return;
    }

    // Physical stock adjustments based on store presence
    // 'active' means item is with customer (physically out of store)
    // 'booked', 'returned', 'cancelled' mean item is physically in store
    const wasInStore = currentStatus !== 'active';
    const willBeInStore = newStatus !== 'active';

    if (wasInStore && !willBeInStore) {
      // Transitioning to 'active': decrement physical stock
      for (const rental of rentals) {
        if (!rental.rental_inventory_id) continue;
        await tx.query(
          'UPDATE rental_inventory_branches SET stock_level = GREATEST(0, stock_level - 1) WHERE rental_inventory_id = $1 AND branch_id = $2',
          [rental.rental_inventory_id, rental.branch_id]
        );
      }
    } else if (!wasInStore && willBeInStore) {
      // Transitioning back to store: increment physical stock
      for (const rental of rentals) {
        if (!rental.rental_inventory_id) continue;
        await tx.query(
          'UPDATE rental_inventory_branches SET stock_level = stock_level + 1 WHERE rental_inventory_id = $1 AND branch_id = $2',
          [rental.rental_inventory_id, rental.branch_id]
        );
      }
    }

    const noteAppend = options.notes && typeof options.notes === 'string' && options.notes.trim()
      ? ` [تعديل الحالة إلى "${newStatus}": ${options.notes.trim()}]`
      : ` [تعديل الحالة إلى "${newStatus}"]`;

    let returnDateSql = '';
    if (newStatus === 'returned') {
      returnDateSql = `, actual_return_date = ${CAIRO_DATE_SQL}`;
    } else if (newStatus === 'booked' || newStatus === 'active') {
      returnDateSql = ', actual_return_date = NULL';
    }

    await tx.query(
      `UPDATE rentals
       SET status = $1,
           notes = TRIM(COALESCE(notes, '') || $2)
           ${returnDateSql}
       WHERE id = ANY($3::int[])`,
      [newStatus, noteAppend, rentals.map((r) => r.id)]
    );
    await markRentalsPendingSyncIfBranch(tx, rentals.map((r) => r.id));

    if (currentStatus === 'cancelled' || newStatus === 'cancelled') {
      await recalculateCustomerTotalSpent(tx, rentals[0].customer_id);
    }

    if (user) {
      await logActivity(
        user.id,
        user.username,
        'تعديل حالة حجز',
        `تم تعديل حالة الحجز #${rentals[0].branch_invoice_number || id} (${rentals.length} منتج) من "${currentStatus}" إلى "${newStatus}"`,
        'Rental',
        branchId
      );
    }

    await queueSyncOperation(tx, req, 'rental_status', 'update', rentals[0].id, branchId, {
      id: rentals[0].id,
      rental_id: rentals[0].id,
      rental_offline_uuid: rentals[0].offline_uuid || null,
      rental_group_uuid: rentals[0].rental_group_uuid || null,
      rental_ids: rentals.map((r) => r.id),
      status: newStatus,
      notes: noteAppend,
    });
  });

  touchSyncActivity();
  return { success: true, newStatus };
}

async function handleScanAction(body = {}, user = null) {
  const rawCode = String(body.barcode || '').trim();
  if (!rawCode) {
    const err = new Error('الرجاء إدخال أو مسح الباركود');
    err.statusCode = 400;
    throw err;
  }

  const isCashierOrBranch = user && isBranchScopedUser(user);
  let targetBranchId = isCashierOrBranch && user.branch_id
    ? user.branch_id
    : (body.branch_id && body.branch_id !== 'all' ? Number(body.branch_id) : (config.IS_BRANCH_MODE ? resolveEffectiveBranchId(user) : (user?.branch_id || null)));

  const cleanId = rawCode.replace(/^RNT-/i, '').replace(/^#/i, '').trim();
  const isNumericId = /^\d+$/.test(cleanId);

  // Search rentals matching code (order by active status first: booked -> active -> others)
  let branchFilter = '';
  const searchParams = [rawCode];
  if (targetBranchId) {
    searchParams.push(targetBranchId);
    branchFilter = `AND r.branch_id = $${searchParams.length}`;
  }

  let idFilter = '';
  if (isNumericId) {
    searchParams.push(parseInt(cleanId, 10));
    idFilter = `OR r.id = $${searchParams.length} OR r.branch_invoice_number = $${searchParams.length}`;
  }

  const matchingRentals = await db.query(`
    SELECT r.*,
           c.name as customer_name,
           c.phone as customer_phone,
           ri.name as inventory_name,
           ri.category as inventory_category,
           ri.barcode as inventory_barcode,
           ri.color as inventory_color,
           ri.size_cut as inventory_size,
           b.name as branch_name,
           e.name as seller_name
    FROM rentals r
    LEFT JOIN customers c ON r.customer_id = c.id
    LEFT JOIN rental_inventory ri ON r.rental_inventory_id = ri.id
    LEFT JOIN branches b ON r.branch_id = b.id
    LEFT JOIN employees e ON r.seller_id = e.id
    WHERE (
      ri.barcode = $1
      OR r.offline_uuid::text = $1
      ${idFilter}
      OR c.phone = $1
    )
    ${branchFilter}
    ORDER BY 
      CASE 
        WHEN r.status = 'booked' THEN 1
        WHEN r.status = 'active' THEN 2
        ELSE 3
      END ASC,
      r.id DESC
    LIMIT 5
  `, searchParams);

  if (matchingRentals.rows.length === 0) {
    // Check if the barcode belongs to a rental inventory item without active reservation
    const invCheck = await db.query(
      'SELECT id, name, category, barcode, size_cut, color FROM rental_inventory WHERE barcode = $1 AND is_deleted IS NOT TRUE LIMIT 1',
      [rawCode]
    );
    if (invCheck.rows.length > 0) {
      const it = invCheck.rows[0];
      return {
        success: false,
        action: 'inventory_item',
        message: `القطعة "${it.name}" (${it.size_cut || ''} - ${it.color || ''}) متوفرة بالمخزن ولا يوجد حجز نشط أو معلق لها حالياً`,
        item: it,
      };
    }

    return {
      success: false,
      action: 'not_found',
      message: `عفواً، لم يتم العثور على حجز أو بدلة بهذا الباركود (${rawCode})`,
    };
  }

  let target = matchingRentals.rows[0];
  if (target.rental_group_uuid) {
    const groupRes = await db.query(
      `SELECT r.*,
              c.name as customer_name,
              c.phone as customer_phone,
              ri.name as inventory_name,
              ri.category as inventory_category,
              ri.barcode as inventory_barcode,
              ri.color as inventory_color,
              ri.size_cut as inventory_size,
              b.name as branch_name,
              e.name as seller_name
       FROM rentals r
       LEFT JOIN customers c ON r.customer_id = c.id
       LEFT JOIN rental_inventory ri ON r.rental_inventory_id = ri.id
       LEFT JOIN branches b ON r.branch_id = b.id
       LEFT JOIN employees e ON r.seller_id = e.id
       WHERE r.rental_group_uuid = $1
       ORDER BY r.id ASC`,
      [target.rental_group_uuid]
    );
    if (groupRes.rows.length > 0) {
      const grp = groupRes.rows;
      const primary = grp[0];
      target = {
        ...primary,
        total_price: roundCurrency(grp.reduce((s, x) => s + Number(x.total_price || 0), 0)),
        deposit: roundCurrency(grp.reduce((s, x) => s + Number(x.deposit || 0), 0)),
        paid_amount: roundCurrency(grp.reduce((s, x) => s + Number(x.paid_amount || 0), 0)),
        remaining: roundCurrency(grp.reduce((s, x) => s + Number(x.remaining || 0), 0)),
        item_count: grp.length,
        inventory_name: grp.map((x) => x.inventory_name).filter(Boolean).join(' + ') || primary.inventory_name,
      };
    }
  }
  const remaining = Number(target.remaining || 0);

  // Case 1: Status is BOOKED (Pickup flow)
  if (target.status === 'booked') {
    if (remaining <= 0) {
      // Direct pickup with 0 clicks!
      await pickupRental(target.id, user);
      return {
        success: true,
        action: 'picked_up',
        message: `تم تسليم البدلة "${target.inventory_name || target.id}" للعميل (${target.customer_name || ''}) بنجاح! 👗`,
        rental: {
          ...target,
          status: 'active',
        },
        requiresPayment: false,
      };
    } else {
      // Requires remaining collection before releasing suit
      return {
        success: true,
        action: 'requires_payment',
        type: 'pickup',
        message: `البدلة محجوزة للعميل (${target.customer_name}) ومتبقي عليها (${remaining} ج.م) يجب سدادها قبل الاستلام`,
        remaining: remaining,
        deposit: Number(target.deposit || 0),
        total_price: Number(target.total_price || 0),
        rental: target,
        requiresPayment: true,
      };
    }
  }

  // Case 2: Status is ACTIVE (Return flow)
  if (target.status === 'active') {
    const cairoNow = await getDatabaseCairoNow(db);
    const delayDays = daysBetween(target.return_date, cairoNow.date);
    const perDay = Number(target.daily_fine || DEFAULT_RENTAL_FINE_PER_DAY);
    const calculatedFine = delayDays > 0 ? Math.max(0, roundCurrency(delayDays * perDay)) : 0;

    if (remaining <= 0 && calculatedFine <= 0) {
      // Direct return with 0 clicks!
      await returnRental(
        target.id,
        { settlement_action: 'collect', paid_amount: 0, fine: 0, notes: 'إرجاع فوري بالباركود' },
        user
      );
      return {
        success: true,
        action: 'returned',
        message: `تم إرجاع البدلة "${target.inventory_name || target.id}" وإعادتها لمخزن الفرع بنجاح! ✨`,
        rental: {
          ...target,
          status: 'returned',
        },
        requiresPayment: false,
      };
    } else {
      // Requires settling remaining or fine
      return {
        success: true,
        action: 'requires_payment',
        type: 'return',
        message: `إرجاع بدلة مع تسوية حساب (متبقي: ${remaining} ج.م${calculatedFine > 0 ? ` + غرامة تأخير: ${calculatedFine} ج.م` : ''})`,
        remaining: remaining,
        fine: calculatedFine,
        suggested_fine: calculatedFine,
        delay_days: delayDays > 0 ? delayDays : 0,
        rental: target,
        requiresPayment: true,
      };
    }
  }

  // Case 3: Already completed or cancelled
  return {
    success: true,
    action: 'info',
    message: `العقد #${target.id} منتهي مسبقاً (الحالة: ${target.status === 'returned' ? 'مسترجع بالكامل' : (target.status === 'sold' ? 'محول لبيع' : 'ملغي')})`,
    rental: target,
    requiresPayment: false,
  };
}

async function setRentalPrepared(id, body = {}, user = null) {
  const isPrepared = body.is_prepared !== false;
  const isPrepVal = config.IS_BRANCH_MODE ? (isPrepared ? 1 : 0) : Boolean(isPrepared);
  const notes = body.notes || body.prep_notes || null;
  let preparedBy = body.prepared_by ? Number(body.prepared_by) : null;

  if (!preparedBy && user?.employee_id) {
    preparedBy = user.employee_id;
  }
  if (!preparedBy && user?.id) {
    const empMatch = await db.query('SELECT id FROM employees WHERE branch_id = $1 ORDER BY id LIMIT 1', [resolveEffectiveBranchId(user)]);
    if (empMatch.rows.length > 0) preparedBy = empMatch.rows[0].id;
  }

  const result = await db.query(`
    UPDATE rentals
    SET is_prepared = $1,
        prepared_at = CASE WHEN ${isPrepared ? '1=1' : '1=0'} THEN ${CAIRO_NOW_SQL} ELSE NULL END,
        prepared_by = CASE WHEN ${isPrepared ? '1=1' : '1=0'} THEN COALESCE($2, prepared_by) ELSE NULL END,
        prep_notes = COALESCE($3, prep_notes)
    WHERE id = $4 OR rental_group_uuid = (SELECT rental_group_uuid FROM rentals WHERE id = $4 AND rental_group_uuid IS NOT NULL)
    RETURNING id, is_prepared, prepared_at, prepared_by, branch_id, offline_uuid, rental_group_uuid
  `, [isPrepVal, preparedBy, notes, id]);

  if (result.rows.length === 0) {
    const err = new Error('الحجز غير موجود');
    err.statusCode = 404;
    throw err;
  }

  try {
    const targetRow = result.rows.find((r) => Number(r.id) === Number(id)) || result.rows[0];
    await queueSyncOperation(db, null, 'rental_status', 'prepare', id, targetRow.branch_id, {
      id: targetRow.id,
      rental_id: targetRow.id,
      rental_offline_uuid: targetRow.offline_uuid || null,
      rental_group_uuid: targetRow.rental_group_uuid || null,
      is_prepared: Boolean(isPrepared),
      prepared_at: targetRow.prepared_at || null,
      prepared_by: targetRow.prepared_by || null,
      prep_notes: notes,
    });
  } catch (e) {
    console.warn('Failed to queue rental prepare sync:', e.message);
  }

  if (user) {
    await logActivity(
      user.id,
      user.username,
      'تجهيز إيجار',
      isPrepared ? `تم تجهيز البدلة للحجز #${id} وجاهزة بالجراب` : `تم إلغاء تجهيز الحجز #${id}`,
      'Rental',
      result.rows[0].branch_id
    );
  }

  touchSyncActivity();
  const fullRow = await db.query(`
    SELECT r.id, r.is_prepared, r.prepared_at, r.prepared_by, ep.name as prep_employee_name, r.prep_notes
    FROM rentals r
    LEFT JOIN employees ep ON r.prepared_by = ep.id
    WHERE r.id = $1
  `, [id]);

  return {
    success: true,
    message: isPrepared ? 'تم تسجيل البدلة كـ "جاهزة بالجراب للاستلام" بنجاح! 👔✅' : 'تم إلغاء حالة التجهيز',
    rental: fullRow.rows[0]
  };
}

async function getRentalPreparationList(query = {}, user = null) {
  const isCashierOrBranch = user && isBranchScopedUser(user);
  let branchId = isCashierOrBranch && user.branch_id
    ? user.branch_id
    : (query.branch_id && query.branch_id !== 'all'
        ? Number(query.branch_id)
        : (query.branch_id === 'all' ? null : (config.IS_BRANCH_MODE ? resolveEffectiveBranchId(user) : null)));

  let branchFilter = '';
  const params = [];
  if (branchId) {
    params.push(branchId);
    branchFilter = `AND r.branch_id = $${params.length}`;
  }

  let dateFilter = `AND r.pickup_date >= ${CAIRO_DATE_SQL} AND r.pickup_date <= (${CAIRO_DATE_SQL} + INTERVAL '1 day')`;
  if (query.all_upcoming === 'true') {
    dateFilter = `AND r.pickup_date >= ${CAIRO_DATE_SQL}`;
  } else if (query.date) {
    params.push(query.date);
    dateFilter = `AND r.pickup_date = $${params.length}::date`;
  }

  const { rows } = await db.query(`
    SELECT r.id,
           r.branch_invoice_number,
           r.booking_date,
           r.rental_group_uuid,
           r.customer_id,
           c.name as customer_name,
           c.phone as customer_phone,
           ri.id as rental_inventory_id,
           ri.name as inventory_name,
           ri.category as inventory_category,
           ri.barcode as inventory_barcode,
           ri.color as inventory_color,
           ri.size_cut as inventory_size,
           r.pickup_date,
           r.return_date,
           r.status,
           r.total_price,
           r.deposit,
           r.remaining,
           r.is_prepared,
           r.prepared_at,
           r.prep_notes,
           ep.name as prep_employee_name,
           e.name as seller_name,
           b.name as branch_name,
           r.custom_items
    FROM rentals r
    LEFT JOIN customers c ON r.customer_id = c.id
    LEFT JOIN rental_inventory ri ON r.rental_inventory_id = ri.id
    LEFT JOIN branches b ON r.branch_id = b.id
    LEFT JOIN employees e ON r.seller_id = e.id
    LEFT JOIN employees ep ON r.prepared_by = ep.id
    WHERE r.status = 'booked'
      ${dateFilter}
      ${branchFilter}
    ORDER BY r.is_prepared ASC, r.pickup_date ASC, r.id ASC
  `, params);

  const groupedMap = new Map();
  for (const row of rows) {
    const groupKey = row.rental_group_uuid ? String(row.rental_group_uuid) : `single_${row.id}`;
    let customArr = [];
    if (row.custom_items) {
      try {
        customArr = typeof row.custom_items === 'string' ? JSON.parse(row.custom_items) : row.custom_items;
      } catch {
        customArr = [];
      }
    }

    const rowItem = row.rental_inventory_id || row.inventory_name
      ? {
          id: row.id,
          rental_id: row.id,
          rental_inventory_id: row.rental_inventory_id,
          name: row.inventory_name || 'قطعة تأجير',
          product_name: row.inventory_name || 'قطعة تأجير',
          category: row.inventory_category || '',
          barcode: row.inventory_barcode || '',
          color: row.inventory_color || '',
          size: row.inventory_size || '',
          size_cut: row.inventory_size || '',
          is_custom: false,
        }
      : null;

    if (!groupedMap.has(groupKey)) {
      groupedMap.set(groupKey, {
        ...row,
        suit_name: row.inventory_name || 'بدلة تأجير',
        color: row.inventory_color || '',
        size: row.inventory_size || '',
        prepared_by_name: row.prep_employee_name || null,
        items: [
          ...(rowItem ? [rowItem] : []),
          ...(Array.isArray(customArr) ? customArr : []),
        ],
      });
    } else {
      const existing = groupedMap.get(groupKey);
      existing.total_price = Number(existing.total_price || 0) + Number(row.total_price || 0);
      existing.deposit = Number(existing.deposit || 0) + Number(row.deposit || 0);
      existing.remaining = Number(existing.remaining || 0) + Number(row.remaining || 0);
      existing.is_prepared = Boolean(existing.is_prepared && row.is_prepared);
      if (rowItem) existing.items.push(rowItem);
      if (Array.isArray(customArr) && customArr.length > 0) {
        for (const ci of customArr) {
          if (ci && !existing.items.some((x) => x.is_custom && x.name === ci.name && x.price === ci.price)) {
            existing.items.push(ci);
          }
        }
      }
    }
  }

  const groupedRows = Array.from(groupedMap.values());
  const total = groupedRows.length;
  const preparedCount = groupedRows.filter((r) => r.is_prepared).length;
  const unpreparedCount = total - preparedCount;

  return {
    success: true,
    summary: {
      total,
      preparedCount,
      unpreparedCount,
    },
    items: groupedRows
  };
}

async function getRentalHistoryLedger(query = {}, user = null) {
  const isCashierOrBranch = user && isBranchScopedUser(user);
  let branchId = isCashierOrBranch && user.branch_id
    ? user.branch_id
    : (query.branch_id && query.branch_id !== 'all'
        ? Number(query.branch_id)
        : (query.branch_id === 'all' ? null : (config.IS_BRANCH_MODE ? resolveEffectiveBranchId(user) : null)));

  const cairoNow = await getDatabaseCairoNow(db);
  const startDate = query.start_date || query.from_date || cairoNow.date;
  const endDate = query.end_date || query.to_date || cairoNow.date;

  const params = [startDate, endDate];
  let branchFilter = '';
  if (branchId) {
    params.push(branchId);
    branchFilter = `AND r.branch_id = $${params.length}`;
  }

  let statusFilter = "AND r.status IN ('active', 'returned', 'sold')";
  if (query.status === 'all') {
    statusFilter = '';
  } else if (query.status) {
    params.push(query.status);
    statusFilter = `AND r.status = $${params.length}`;
  }

  const { rows: rawRows } = await db.query(`
    SELECT r.id,
           COALESCE(r.branch_invoice_number, r.id) AS branch_invoice_number,
           r.rental_group_uuid,
           r.customer_id,
           c.name as customer_name,
           c.phone as customer_phone,
           ri.id as rental_inventory_id,
           ri.name as inventory_name,
           ri.barcode as inventory_barcode,
           ri.color as inventory_color,
           ri.size_cut as inventory_size,
           r.booking_date,
           r.pickup_date,
           r.return_date,
           r.actual_return_date,
           r.status,
           r.total_price,
           r.deposit,
           r.paid_amount,
           r.remaining,
           r.fine_amount,
           r.payment_method,
           r.cash_amount,
           r.card_amount,
           r.wallet_amount,
           r.bank_transfer_amount,
           r.payment_splits,
           r.custom_items,
           e.name as seller_name,
           b.name as branch_name,
           r.notes
    FROM rentals r
    LEFT JOIN customers c ON r.customer_id = c.id
    LEFT JOIN rental_inventory ri ON r.rental_inventory_id = ri.id
    LEFT JOIN branches b ON r.branch_id = b.id
    LEFT JOIN employees e ON r.seller_id = e.id
    WHERE (
      (r.pickup_date >= $1::date AND r.pickup_date <= $2::date)
      OR (r.actual_return_date >= $1::date AND r.actual_return_date <= $2::date)
      OR (r.booking_date >= $1::date AND r.booking_date <= $2::date)
    )
    ${statusFilter}
    ${branchFilter}
    ORDER BY COALESCE(r.branch_invoice_number, r.id) DESC, r.id DESC
  `, params);

  const groupedLedgerMap = new Map();
  for (const row of rawRows) {
    const grpKey = row.rental_group_uuid ? String(row.rental_group_uuid) : `single_${row.id}`;
    const itemDesc = row.inventory_name ? `${row.inventory_name}${row.inventory_size ? ` (${row.inventory_size})` : ''}` : null;
    if (!groupedLedgerMap.has(grpKey)) {
      groupedLedgerMap.set(grpKey, {
        ...row,
        branch_invoice_number: row.branch_invoice_number || row.id,
        booking_date: row.booking_date ? dateOnly(row.booking_date) : null,
        pickup_date: row.pickup_date ? dateOnly(row.pickup_date) : null,
        return_date: row.return_date ? dateOnly(row.return_date) : null,
        actual_return_date: row.actual_return_date ? dateOnly(row.actual_return_date) : null,
        item_names: itemDesc ? [itemDesc] : [],
        barcodes: row.inventory_barcode ? [row.inventory_barcode] : [],
        item_count: itemDesc ? 1 : 0,
      });
    } else {
      const existing = groupedLedgerMap.get(grpKey);
      if (itemDesc) existing.item_names.push(itemDesc);
      if (row.inventory_barcode) existing.barcodes.push(row.inventory_barcode);
      existing.item_count += itemDesc ? 1 : 0;
      existing.total_price = roundCurrency(Number(existing.total_price || 0) + Number(row.total_price || 0));
      existing.deposit = roundCurrency(Number(existing.deposit || 0) + Number(row.deposit || 0));
      existing.paid_amount = roundCurrency(Number(existing.paid_amount || 0) + Number(row.paid_amount || 0));
      existing.remaining = roundCurrency(Number(existing.remaining || 0) + Number(row.remaining || 0));
      existing.fine_amount = roundCurrency(Number(existing.fine_amount || 0) + Number(row.fine_amount || 0));
      existing.cash_amount = roundCurrency(Number(existing.cash_amount || 0) + Number(row.cash_amount || 0));
      existing.card_amount = roundCurrency(Number(existing.card_amount || 0) + Number(row.card_amount || 0));
      existing.wallet_amount = roundCurrency(Number(existing.wallet_amount || 0) + Number(row.wallet_amount || 0));
      existing.bank_transfer_amount = roundCurrency(Number(existing.bank_transfer_amount || 0) + Number(row.bank_transfer_amount || 0));
      if (row.id < existing.id) {
        existing.id = row.id;
        existing.branch_invoice_number = row.branch_invoice_number || row.id;
        if (row.payment_method) existing.payment_method = row.payment_method;
        if (row.payment_splits) existing.payment_splits = row.payment_splits;
      }
    }
  }

  const rows = Array.from(groupedLedgerMap.values()).map((r) => ({
    ...r,
    inventory_name: r.item_names.length > 0 ? r.item_names.join(' + ') : (r.inventory_name || 'بدلة تأجير'),
    inventory_barcode: r.barcodes.join(' , '),
  }));

  const summary = {
    total_count: rows.length,
    total_contract_value: rows.reduce((s, r) => s + Number(r.total_price || 0), 0),
    total_paid: rows.reduce((s, r) => s + Number(r.paid_amount || r.deposit || 0), 0),
    total_remaining: rows.reduce((s, r) => s + Number(r.remaining || 0), 0),
    total_fines: rows.reduce((s, r) => s + Number(r.fine_amount || 0), 0),
    total_cash: rows.reduce((s, r) => {
      if (Number(r.cash_amount) > 0) return s + Number(r.cash_amount);
      if (r.payment_method === 'cash') return s + Number(r.paid_amount || r.deposit || 0);
      return s;
    }, 0),
    total_electronic: rows.reduce((s, r) => {
      const elec = Number(r.card_amount || 0) + Number(r.bank_transfer_amount || 0) + Number(r.wallet_amount || 0);
      if (elec > 0) return s + elec;
      if (['card', 'visa', 'bank_transfer', 'instapay', 'wallet'].includes(r.payment_method)) {
        return s + Number(r.paid_amount || r.deposit || 0);
      }
      return s;
    }, 0),
  };

  return {
    success: true,
    startDate,
    endDate,
    summary,
    items: rows
  };
}

async function getRentalMetadata(branchId = null) {
  const bId = branchId && branchId !== 'all' ? parseInt(branchId, 10) : null;
  const params = [];
  let query = '';

  if (bId) {
    params.push(bId);
    query = `
      SELECT COALESCE(NULLIF(TRIM(ri.category), ''), 'أخرى') as cat, count(DISTINCT ri.id)::int as count
      FROM rental_inventory ri
      JOIN rental_inventory_branches rib ON rib.rental_inventory_id = ri.id AND rib.branch_id = $1 AND rib.stock_level > 0
      WHERE ri.is_deleted = FALSE
      GROUP BY COALESCE(NULLIF(TRIM(ri.category), ''), 'أخرى')
      HAVING count(DISTINCT ri.id) > 0
      ORDER BY count DESC
    `;
  } else {
    query = `
      SELECT COALESCE(NULLIF(TRIM(ri.category), ''), 'أخرى') as cat, count(*)::int as count
      FROM rental_inventory ri
      WHERE ri.is_deleted = FALSE
      GROUP BY COALESCE(NULLIF(TRIM(ri.category), ''), 'أخرى')
      HAVING count(*) > 0
      ORDER BY count DESC
    `;
  }

  const { rows } = await db.query(query, params);
  const categoryCounts = {};
  let totalAll = 0;
  let totalSuits = 0;

  rows.forEach((r) => {
    const c = Number(r.count);
    if (c > 0) {
      categoryCounts[r.cat] = c;
      totalAll += c;
      if (r.cat.toLowerCase().includes('suit') || r.cat.includes('بدل')) {
        totalSuits += c;
      }
    }
  });

  categoryCounts['الكل'] = totalAll;
  categoryCounts['كل التصنيفات'] = totalAll;
  categoryCounts['كل الأصناف'] = totalAll;
  categoryCounts['all'] = totalAll;

  if (totalSuits > 0) {
    categoryCounts['بدل'] = totalSuits;
    categoryCounts['بدل (جميع الأنواع)'] = totalSuits;
    categoryCounts['بدل (جميع الانواع)'] = totalSuits;
  }
  if (categoryCounts['أخرى'] && categoryCounts['أخرى'] > 0) {
    categoryCounts['بدون تصنيف / أخرى'] = categoryCounts['أخرى'];
    categoryCounts['بدون تصنيف'] = categoryCounts['أخرى'];
  }
  if (categoryCounts['FORMAL SUIT'] && categoryCounts['FORMAL SUIT'] > 0) {
    categoryCounts['بدل رسمية'] = categoryCounts['FORMAL SUIT'];
    categoryCounts['بدل رسمية (FORMAL SUIT)'] = categoryCounts['FORMAL SUIT'];
  }
  if (categoryCounts['TUXEDO SUIT'] && categoryCounts['TUXEDO SUIT'] > 0) {
    categoryCounts['بدل سموكن'] = categoryCounts['TUXEDO SUIT'];
    categoryCounts['بدل سموكن (TUXEDO SUIT)'] = categoryCounts['TUXEDO SUIT'];
  }
  if (categoryCounts['SUIT'] && categoryCounts['SUIT'] > 0) {
    categoryCounts['بدل عادية'] = categoryCounts['SUIT'];
    categoryCounts['بدل عادية (SUIT)'] = categoryCounts['SUIT'];
  }
  if (categoryCounts['CASUAL SUIT'] && categoryCounts['CASUAL SUIT'] > 0) {
    categoryCounts['بدل كاجوال'] = categoryCounts['CASUAL SUIT'];
    categoryCounts['بدل كاجوال (CASUAL SUIT)'] = categoryCounts['CASUAL SUIT'];
  }
  if (categoryCounts['KIDS'] && categoryCounts['KIDS'] > 0) {
    categoryCounts['أطفال'] = categoryCounts['KIDS'];
    categoryCounts['أطفال (KIDS)'] = categoryCounts['KIDS'];
  }
  if (categoryCounts['WALLET'] && categoryCounts['WALLET'] > 0) {
    categoryCounts['محافظ'] = categoryCounts['WALLET'];
    categoryCounts['محافظ (WALLET)'] = categoryCounts['WALLET'];
  }

  const activeCats = rows.map((r) => r.cat).filter(Boolean);
  const uniqueCats = Array.from(new Set([
    ...(totalSuits > 0 ? ['بدل'] : []),
    ...activeCats,
  ]));

  return {
    categories: uniqueCats,
    categoryCounts,
    total: totalAll,
  };
}


async function addRentalItems(id, body, user) {
  const { items, custom_items, extra_price, extra_deposit, notes } = body || {};

  return await db.transaction(async (tx) => {
    const rentals = await getRentalGroupRows(tx, id, { forUpdate: true });
    if (!rentals || rentals.length === 0) {
      const err = new Error('عقد التأجير غير موجود');
      err.statusCode = 404;
      throw err;
    }

    const mainRental = rentals[0];
    const b_id = mainRental.branch_id;
    if (user && !hasBranchAccess(user, b_id)) {
      const err = new Error('Unauthorized');
      err.statusCode = 403;
      throw err;
    }

    if (['cancelled', 'returned', 'sold'].includes(mainRental.status)) {
      const err = new Error('لا يمكن إضافة قطع لعقد ملغي أو مسترجع أو محول لبيع');
      err.statusCode = 400;
      throw err;
    }

    let groupUuid = mainRental.rental_group_uuid;
    if (!groupUuid) {
      groupUuid = newUuid();
      await tx.query('UPDATE rentals SET rental_group_uuid = $1 WHERE id = $2', [groupUuid, mainRental.id]);
      mainRental.rental_group_uuid = groupUuid;
    }

    let existingCustom = [];
    if (typeof mainRental.custom_items === 'string' && mainRental.custom_items.trim()) {
      try { existingCustom = JSON.parse(mainRental.custom_items); } catch {}
    } else if (Array.isArray(mainRental.custom_items)) {
      existingCustom = [...mainRental.custom_items];
    }

    let addedPrice = 0;
    const incomingCustom = Array.isArray(custom_items) ? custom_items : [];
    for (const c of incomingCustom) {
      const cName = c.name || c.title;
      if (!cName) continue;
      const cPrice = Math.max(0, Number(c.price || 0));
      addedPrice += cPrice;
      existingCustom.push({
        id: c.id || `custom_${Date.now()}_${Math.random().toString(36).substr(2, 4)}`,
        name: cName,
        category: c.category || 'إكسسوار',
        price: cPrice,
        is_custom: true,
        added_at: new Date().toISOString(),
      });
    }

    const incomingInvItems = Array.isArray(items) ? items : [];
    const addedInventoryItemsSync = [];
    for (const inv of incomingInvItems) {
      const invId = Number(inv.id || inv.rental_inventory_id);
      if (!invId) continue;
      const invPrice = Math.max(0, Number(inv.price || inv.rental_price || 0));
      addedPrice += invPrice;

      const avail = await getRentalAvailability(tx, invId, b_id, mainRental.pickup_date, mainRental.return_date, { lockStockRow: true });
      if (avail.available < 1) {
        const err = new Error(`القطعة #${invId} غير متاحة في فترة الحجز المحددة`);
        err.statusCode = 400;
        throw err;
      }

      const { rows: invItemMeta } = await tx.query('SELECT barcode, name, size_cut, color FROM rental_inventory WHERE id = $1 LIMIT 1', [invId]);
      const itemOfflineUuid = newUuid();
      await tx.query(
        `INSERT INTO rentals (
           customer_id, rental_inventory_id, branch_id, branch_invoice_number, pickup_date, return_date,
           total_price, national_id, deposit, remaining, paid_amount,
           id_card_guarantee, notes, status, daily_fine, seller_id,
           payment_method, rental_group_uuid, offline_uuid, booking_date
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           0, $7, 0, 0, 0,
           $8, $9, $10, $11, $12,
           $13, $14, $15, $16
         )`,
        [
          mainRental.customer_id,
          invId,
          b_id,
          mainRental.branch_invoice_number || null,
          mainRental.pickup_date,
          mainRental.return_date,
          mainRental.national_id,
          mainRental.id_card_guarantee,
          notes ? `[إضافة ملحقة]: ${notes}` : null,
          mainRental.status,
          mainRental.daily_fine,
          mainRental.seller_id,
          mainRental.payment_method,
          mainRental.rental_group_uuid,
          itemOfflineUuid,
          mainRental.booking_date || null,
        ]
      );

      if (mainRental.status === 'active') {
        await tx.query(
          'UPDATE rental_inventory_branches SET stock_level = GREATEST(0, stock_level - 1) WHERE rental_inventory_id = $1 AND branch_id = $2',
          [invId, b_id]
        );
      }

      addedInventoryItemsSync.push({
        rental_inventory_id: invId,
        barcode: invItemMeta[0]?.barcode || null,
        name: invItemMeta[0]?.name || null,
        size_cut: invItemMeta[0]?.size_cut || null,
        color: invItemMeta[0]?.color || null,
        offline_uuid: itemOfflineUuid,
        price: invPrice,
        status: mainRental.status,
      });
    }

    if (extra_price !== undefined && extra_price !== null && Number(extra_price) > 0) {
      addedPrice = Math.max(addedPrice, Number(extra_price));
    }

    const currentTotal = Number(mainRental.total_price || 0);
    const currentRemaining = Number(mainRental.remaining || 0);
    const currentDeposit = Number(mainRental.deposit || 0);
    const extraDepNum = Math.max(0, roundCurrency(Number(extra_deposit || 0)));

    const newTotal = roundCurrency(currentTotal + addedPrice);
    const newRemaining = Math.max(0, roundCurrency(currentRemaining + addedPrice - extraDepNum));
    const newDeposit = extraDepNum > 0 ? roundCurrency(currentDeposit + extraDepNum) : currentDeposit;
    const prevPaid = Number(mainRental.paid_amount || 0) || currentDeposit;
    const newPaid = extraDepNum > 0 ? roundCurrency(prevPaid + extraDepNum) : prevPaid;
    const extraMethod = normalizePaymentMethod(body?.payment_method || 'cash');
    const newCashAmt = extraDepNum > 0 && extraMethod === 'cash'
      ? roundCurrency(Number(mainRental.cash_amount || 0) + extraDepNum)
      : Number(mainRental.cash_amount || 0);
    const newCardAmt = extraDepNum > 0 && extraMethod === 'card'
      ? roundCurrency(Number(mainRental.card_amount || 0) + extraDepNum)
      : Number(mainRental.card_amount || 0);
    const newWalletAmt = extraDepNum > 0 && extraMethod === 'wallet'
      ? roundCurrency(Number(mainRental.wallet_amount || 0) + extraDepNum)
      : Number(mainRental.wallet_amount || 0);
    const newBankAmt = extraDepNum > 0 && extraMethod === 'bank_transfer'
      ? roundCurrency(Number(mainRental.bank_transfer_amount || 0) + extraDepNum)
      : Number(mainRental.bank_transfer_amount || 0);

    const updatedNotes = notes
      ? `${mainRental.notes ? mainRental.notes + ' | ' : ''}[إضافة قطع إضافية: +${addedPrice} ج.م - ${notes}]`
      : mainRental.notes;

    await tx.query(
      `UPDATE rentals
       SET total_price = $1,
           remaining = $2,
           deposit = $3,
           paid_amount = $4,
           cash_amount = $5,
           card_amount = $6,
           wallet_amount = $7,
           bank_transfer_amount = $8,
           custom_items = $9,
           notes = $10
       WHERE id = $11`,
      [newTotal, newRemaining, newDeposit, newPaid, newCashAmt, newCardAmt, newWalletAmt, newBankAmt, JSON.stringify(existingCustom), updatedNotes, mainRental.id]
    );

    let extraDepositPaymentSync = null;
    if (extraDepNum > 0) {
      const extraPmtUuid = newUuid();
      const extraPmtNotes = `[عربون إضافي عند إضافة قطع: ${extraDepNum} ج.م]`;
      await tx.query(
        `INSERT INTO rental_payments (rental_id, amount, payment_method, payment_type, payment_date, branch_id, seller_id, notes, offline_uuid)
         VALUES ($1, $2, $3, 'settlement', ${CAIRO_NOW_SQL}, $4, $5, $6, $7)`,
        [mainRental.id, extraDepNum, extraMethod, b_id, user?.employee_id || mainRental.seller_id || null, extraPmtNotes, extraPmtUuid]
      );
      extraDepositPaymentSync = {
        amount: extraDepNum,
        payment_method: extraMethod,
        payment_type: 'settlement',
        notes: extraPmtNotes,
        offline_uuid: extraPmtUuid,
      };
    }

    await markRentalsPendingSyncIfBranch(tx, rentals.map((r) => r.id));

    await queueSyncOperation(tx, null, 'rental', 'add_items', mainRental.id, b_id, {
      id: mainRental.id,
      offline_uuid: mainRental.offline_uuid || null,
      rental_group_uuid: mainRental.rental_group_uuid || null,
      branch_invoice_number: mainRental.branch_invoice_number || null,
      total_price: newTotal,
      remaining: newRemaining,
      deposit: newDeposit,
      paid_amount: newPaid,
      cash_amount: newCashAmt,
      card_amount: newCardAmt,
      wallet_amount: newWalletAmt,
      bank_transfer_amount: newBankAmt,
      custom_items: JSON.stringify(existingCustom),
      notes: updatedNotes,
      added_inventory_ids: addedInventoryItemsSync.map((it) => it.rental_inventory_id),
      added_inventory_items: addedInventoryItemsSync,
      extra_payment: extraDepositPaymentSync,
    });

    await recalculateCustomerTotalSpent(tx, mainRental.customer_id);

    if (user) {
      await logActivity(
        user.id,
        user.username,
        'إضافة قطع لحجز تأجير',
        `تم إضافة قطع/ملحقات بقيمة ${addedPrice} ج.م للحجز #${id}`,
        'Rental',
        b_id
      );
    }

    touchSyncActivity();
    return {
      success: true,
      rental_id: id,
      new_total: newTotal,
      new_remaining: newRemaining,
      added_price: addedPrice,
      custom_items: existingCustom,
      message: `تم إضافة القطع والملحقات بنجاح! تم تحديث الإجمالي إلى (${newTotal} ج.م) والمتبقي إلى (${newRemaining} ج.م) ✨`,
    };
  });
}

async function updateRental(id, body = {}, user = null, req = null) {
  const result = await db.transaction(async (tx) => {
    const existingRows = await getRentalGroupRows(tx, id, { forUpdate: true });
    const primary = existingRows[0];
    const branchId = Number(primary.branch_id || 1);

    if (user && !hasBranchAccess(user, branchId)) {
      const err = new Error('Unauthorized');
      err.statusCode = 403;
      throw err;
    }

    if (!['booked', 'active'].includes(primary.status)) {
      const err = new Error('لا يمكن تعديل عقد إيجار تم إرجاعه أو بيعه أو إلغاؤه');
      err.statusCode = 400;
      throw err;
    }

    const cleanPickupDate = body.pickup_date ? dateOnly(body.pickup_date) : dateOnly(primary.pickup_date);
    const cleanReturnDate = body.return_date ? dateOnly(body.return_date) : dateOnly(primary.return_date);
    if (!isValidIsoDate(cleanPickupDate) || !isValidIsoDate(cleanReturnDate)) {
      const err = new Error('صيغة التاريخ غير صالحة. الصيغة المطلوبة YYYY-MM-DD');
      err.statusCode = 400;
      throw err;
    }
    if (cleanReturnDate < cleanPickupDate) {
      const err = new Error('تاريخ الإرجاع يجب أن يكون في نفس يوم الاستلام أو بعده');
      err.statusCode = 400;
      throw err;
    }
    if (daysBetween(cleanPickupDate, cleanReturnDate) > 365) {
      const err = new Error('لا يمكن أن تتجاوز مدة الحجز سنة واحدة (365 يوماً)');
      err.statusCode = 400;
      throw err;
    }

    // Validate seller if updated
    const nextSellerId = body.seller_id !== undefined ? (body.seller_id ? Number(body.seller_id) : null) : primary.seller_id;
    if (nextSellerId) {
      const sellerRes = await tx.query('SELECT id, branch_id, branch_scope, branch_ids FROM employees WHERE id = $1', [nextSellerId]);
      if (sellerRes.rows.length === 0) {
        const err = new Error('Seller not found');
        err.statusCode = 400;
        throw err;
      }
      const sellerRow = sellerRes.rows[0];
      let sellerAllowed = Number(sellerRow.branch_id) === branchId || sellerRow.branch_scope === 'all';
      if (!sellerAllowed && sellerRow.branch_scope === 'selected') {
        try {
          const parsedIds = typeof sellerRow.branch_ids === 'string' ? JSON.parse(sellerRow.branch_ids) : sellerRow.branch_ids;
          if (Array.isArray(parsedIds) && parsedIds.map(Number).includes(branchId)) sellerAllowed = true;
        } catch {}
      }
      if (!sellerAllowed) {
        const err = new Error('Seller does not belong to this branch');
        err.statusCode = 400;
        throw err;
      }
    }

    // Parse updated custom items
    let nextCustomItems = [];
    if (body.custom_items !== undefined) {
      if (Array.isArray(body.custom_items)) {
        nextCustomItems = body.custom_items;
      } else if (typeof body.custom_items === 'string' && body.custom_items.trim()) {
        try { nextCustomItems = JSON.parse(body.custom_items); } catch { nextCustomItems = []; }
      }
    } else if (primary.custom_items) {
      try {
        nextCustomItems = typeof primary.custom_items === 'string' ? JSON.parse(primary.custom_items) : primary.custom_items;
      } catch { nextCustomItems = []; }
    }
    if (!Array.isArray(nextCustomItems)) nextCustomItems = [];

    // Parse updated inventory item IDs
    let nextItemIds;
    if (body.rental_inventory_ids !== undefined || body.items !== undefined) {
      const rawList = Array.isArray(body.rental_inventory_ids)
        ? body.rental_inventory_ids
        : (Array.isArray(body.items) ? body.items.map((it) => (typeof it === 'object' ? (it.rental_inventory_id ?? it.id) : it)) : []);
      nextItemIds = rawList
        .map((x) => (x !== null && x !== undefined && x !== '' ? Number(x) : null))
        .filter((x) => x !== null && !Number.isNaN(x) && x > 0);
    } else {
      nextItemIds = existingRows.map((r) => r.rental_inventory_id).filter((x) => x !== null && x !== undefined).map(Number);
    }

    if (nextItemIds.length === 0 && nextCustomItems.length === 0) {
      const err = new Error('لا يمكن حذف جميع القطع من الفاتورة؛ استخدم إلغاء الحجز بدلاً من ذلك');
      err.statusCode = 400;
      throw err;
    }

    const oldItemCounts = new Map();
    for (const r of existingRows) {
      if (r.rental_inventory_id) {
        const iid = Number(r.rental_inventory_id);
        oldItemCounts.set(iid, (oldItemCounts.get(iid) || 0) + 1);
      }
    }
    const newItemCounts = new Map();
    for (const iid of nextItemIds) {
      newItemCounts.set(iid, (newItemCounts.get(iid) || 0) + 1);
    }

    const sortedNewIds = Array.from(newItemCounts.keys()).sort((a, b) => a - b);
    const inventoryMetaById = new Map();
    if (sortedNewIds.length > 0) {
      const invRes = await tx.query(
        'SELECT id, name, barcode FROM rental_inventory WHERE id = ANY($1::int[]) AND is_deleted = FALSE',
        [sortedNewIds]
      );
      if (invRes.rows.length !== sortedNewIds.length) {
        const err = new Error('أحد منتجات التأجير المحددة غير موجود أو تم حذفه');
        err.statusCode = 404;
        throw err;
      }
      invRes.rows.forEach((row) => inventoryMetaById.set(Number(row.id), { name: row.name, barcode: row.barcode }));

      const existingIds = existingRows.map((r) => r.id);
      for (const itemId of sortedNewIds) {
        const qtyNeeded = newItemCounts.get(itemId);
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`rental_booking_item:${itemId}:${branchId}`]);
        const availability = await getRentalAvailability(tx, itemId, branchId, cleanPickupDate, cleanReturnDate, {
          lockStockRow: true,
          excludeGroupUuid: primary.rental_group_uuid || null,
          excludeRentalIds: existingIds,
        });
        if (availability.available < qtyNeeded) {
          const itemLabel = inventoryMetaById.get(itemId)?.name || `#${itemId}`;
          const err = new Error(`المنتج "${itemLabel}" غير متاح في الفترة المحددة (${cleanPickupDate} إلى ${cleanReturnDate})`);
          err.statusCode = 400;
          throw err;
        }
      }
    }

    // If rental is already active (picked up), adjust physical branch stock for added/removed items
    if (primary.status === 'active') {
      const allTouchedIds = new Set([...oldItemCounts.keys(), ...newItemCounts.keys()]);
      for (const itemId of Array.from(allTouchedIds).sort((a, b) => a - b)) {
        const diff = (oldItemCounts.get(itemId) || 0) - (newItemCounts.get(itemId) || 0);
        // diff > 0 means items were removed -> return to stock (+diff)
        // diff < 0 means items were added -> deduct from stock (diff)
        if (diff !== 0) {
          await tx.query(
            `UPDATE rental_inventory_branches
             SET stock_level = GREATEST(0, COALESCE(stock_level, 0) + $1)
             WHERE rental_inventory_id = $2 AND branch_id = $3`,
            [diff, itemId, branchId]
          );
        }
      }
    }

    // Financial & payment calculation (supports separated booking deposit vs pickup settlement payments)
    const nextTotal = body.total_price !== undefined
      ? Math.max(0, roundCurrency(Number(body.total_price || 0)))
      : roundCurrency(Number(primary.total_price || 0));

    const hasSeparatedPayments =
      body.deposit_amount !== undefined ||
      body.deposit_payment_method !== undefined ||
      body.pickup_paid_amount !== undefined ||
      body.pickup_payment_method !== undefined;

    let nextPaid;
    let nextDeposit;
    let nextPaymentMethod = body.payment_method !== undefined ? (body.payment_method || 'cash') : (primary.payment_method || 'cash');
    let nextSplitsJson = primary.payment_splits || null;
    let cashAmount = Number(primary.cash_amount || 0);
    let cardAmount = Number(primary.card_amount || 0);
    let walletAmount = Number(primary.wallet_amount || 0);
    let bankTransferAmount = Number(primary.bank_transfer_amount || 0);
    let customerCreditAmount = Number(primary.customer_credit_amount || 0);
    let syncSettlementPayments = false;
    const settlementPaymentsForSync = [];

    if (hasSeparatedPayments) {
      const bookingPaidNum = Math.max(0, roundCurrency(Number(
        body.deposit_amount !== undefined ? body.deposit_amount : (body.paid_amount !== undefined ? body.paid_amount : primary.deposit || 0)
      )));
      const bookingMethodRaw = String(body.deposit_payment_method || body.payment_method || primary.payment_method || 'cash').trim().toLowerCase();
      const bookingMethod = bookingMethodRaw === 'split' ? 'split' : normalizePaymentMethod(bookingMethodRaw);

      const pickupPaidNum = Math.max(0, roundCurrency(Number(body.pickup_paid_amount ?? 0)));
      const pickupMethodRaw = String(body.pickup_payment_method || 'cash').trim().toLowerCase();
      const pickupMethod = pickupMethodRaw === 'split' ? 'split' : normalizePaymentMethod(pickupMethodRaw);

      nextDeposit = Math.max(0, roundCurrency(Number(body.insurance_deposit !== undefined ? body.insurance_deposit : (body.deposit !== undefined ? body.deposit : bookingPaidNum))));
      nextPaid = roundCurrency(bookingPaidNum + pickupPaidNum);

      cashAmount = 0;
      cardAmount = 0;
      walletAmount = 0;
      bankTransferAmount = 0;
      customerCreditAmount = 0;

      const addBucket = (method, amt) => {
        if (amt <= 0) return;
        if (method === 'card') cardAmount = roundCurrency(cardAmount + amt);
        else if (method === 'bank_transfer') bankTransferAmount = roundCurrency(bankTransferAmount + amt);
        else if (method === 'wallet') walletAmount = roundCurrency(walletAmount + amt);
        else if (method === 'customer_credit') customerCreditAmount = roundCurrency(customerCreditAmount + amt);
        else cashAmount = roundCurrency(cashAmount + amt);
      };

      let cleanDepositSplits = [];
      if (bookingMethod === 'split' && Array.isArray(body.deposit_splits)) {
        cleanDepositSplits = body.deposit_splits
          .map((s) => ({ method: normalizePaymentMethod(s.method || 'cash'), amount: roundCurrency(Number(s.amount || 0)) }))
          .filter((s) => Number.isFinite(s.amount) && s.amount > 0);
      }
      if (bookingMethod === 'split' && cleanDepositSplits.length > 0) {
        const depSplitsSum = roundCurrency(cleanDepositSplits.reduce((sum, s) => sum + s.amount, 0));
        if (bookingPaidNum > 0 && Math.abs(depSplitsSum - bookingPaidNum) > 0.05) {
          const err = new Error(`مجموع تقسيم العربون (${depSplitsSum}) يجب أن يساوي قيمة العربون (${bookingPaidNum})`);
          err.statusCode = 400;
          throw err;
        }
        for (const s of cleanDepositSplits) addBucket(s.method, s.amount);
      } else {
        const safeBookingMethod = bookingMethod === 'split' ? 'cash' : bookingMethod;
        addBucket(safeBookingMethod, bookingPaidNum);
      }

      let cleanPickupSplits = [];
      if (pickupMethod === 'split' && Array.isArray(body.pickup_splits)) {
        cleanPickupSplits = body.pickup_splits
          .map((s) => ({ method: normalizePaymentMethod(s.method || 'cash'), amount: roundCurrency(Number(s.amount || 0)) }))
          .filter((s) => Number.isFinite(s.amount) && s.amount > 0);
      }
      if (pickupMethod === 'split' && cleanPickupSplits.length > 0) {
        const pickSplitsSum = roundCurrency(cleanPickupSplits.reduce((sum, s) => sum + s.amount, 0));
        if (pickupPaidNum > 0 && Math.abs(pickSplitsSum - pickupPaidNum) > 0.05) {
          const err = new Error(`مجموع تقسيم دفعة الاستلام (${pickSplitsSum}) يجب أن يساوي قيمة دفعة الاستلام (${pickupPaidNum})`);
          err.statusCode = 400;
          throw err;
        }
        for (const s of cleanPickupSplits) addBucket(s.method, s.amount);
      } else {
        const safePickupMethod = pickupMethod === 'split' ? 'cash' : pickupMethod;
        addBucket(safePickupMethod, pickupPaidNum);
      }

      const channelBuckets = [];
      if (cashAmount > 0) channelBuckets.push({ method: 'cash', amount: cashAmount });
      if (cardAmount > 0) channelBuckets.push({ method: 'card', amount: cardAmount });
      if (bankTransferAmount > 0) channelBuckets.push({ method: 'bank_transfer', amount: bankTransferAmount });
      if (walletAmount > 0) channelBuckets.push({ method: 'wallet', amount: walletAmount });
      if (customerCreditAmount > 0) channelBuckets.push({ method: 'customer_credit', amount: customerCreditAmount });

      if (channelBuckets.length > 1) {
        nextPaymentMethod = 'split';
        nextSplitsJson = JSON.stringify(channelBuckets);
      } else if (channelBuckets.length === 1) {
        nextPaymentMethod = channelBuckets[0].method;
        nextSplitsJson = null;
      } else {
        nextPaymentMethod = bookingMethod === 'split' ? 'cash' : bookingMethod;
        nextSplitsJson = null;
      }

      // Sync rental_payments (settlements) with pickupPaidNum (supporting split pickup payments)
      const existingSettRowsRes = await tx.query(
        "SELECT id, payment_date FROM rental_payments WHERE rental_id = $1 AND COALESCE(payment_type, 'settlement') = 'settlement' ORDER BY id ASC",
        [primary.id]
      );
      const preservedDate = existingSettRowsRes.rows[0]?.payment_date || null;
      await tx.query(
        "DELETE FROM rental_payments WHERE rental_id = $1 AND COALESCE(payment_type, 'settlement') = 'settlement'",
        [primary.id]
      );
      syncSettlementPayments = true;
      if (pickupPaidNum > 0) {
        const contractDisplayNo = primary.branch_invoice_number || primary.id;
        const spNotes = `مبلغ الاستلام المعدل عقد #${contractDisplayNo}`;
        const rowsToInsert = (pickupMethod === 'split' && cleanPickupSplits.length > 0)
          ? cleanPickupSplits
          : [{ method: pickupMethod === 'split' ? 'cash' : pickupMethod, amount: pickupPaidNum }];

        for (const spRow of rowsToInsert) {
          const spUuid = newUuid();
          await tx.query(
            `INSERT INTO rental_payments (rental_id, amount, payment_method, payment_type, payment_date, branch_id, seller_id, notes, offline_uuid)
             VALUES ($1, $2, $3, 'settlement', COALESCE($4::timestamp, ${CAIRO_NOW_SQL}), $5, $6, $7, $8)`,
            [primary.id, spRow.amount, spRow.method, preservedDate, branchId, nextSellerId || primary.seller_id || null, spNotes, spUuid]
          );
          settlementPaymentsForSync.push({
            amount: spRow.amount,
            payment_method: spRow.method,
            payment_type: 'settlement',
            payment_date: preservedDate,
            seller_id: nextSellerId || primary.seller_id || null,
            notes: spNotes,
            offline_uuid: spUuid,
          });
        }
      }
    } else {
      nextPaid = body.paid_amount !== undefined
        ? Math.max(0, roundCurrency(Number(body.paid_amount || 0)))
        : roundCurrency(Number(primary.paid_amount || 0));
      nextDeposit = body.deposit !== undefined
        ? Math.max(0, roundCurrency(Math.min(Number(body.deposit || 0), nextPaid)))
        : Math.min(roundCurrency(Number(primary.deposit || 0)), nextPaid);

      const paymentChanged = body.payment_method !== undefined || body.payment_splits !== undefined || body.paid_amount !== undefined;
      if (paymentChanged) {
        cashAmount = 0;
        cardAmount = 0;
        walletAmount = 0;
        bankTransferAmount = 0;
        customerCreditAmount = 0;
        let parsedSplits = null;
        if (Array.isArray(body.payment_splits) && body.payment_splits.length > 0) {
          parsedSplits = body.payment_splits;
        } else if (typeof body.payment_splits === 'string' && body.payment_splits.trim()) {
          try { parsedSplits = JSON.parse(body.payment_splits); } catch {}
        }

        if (Array.isArray(parsedSplits) && parsedSplits.length > 0) {
          const cleanSplits = parsedSplits
            .map((s) => ({ method: normalizePaymentMethod(s.method || 'cash'), amount: roundCurrency(Number(s.amount || 0)) }))
            .filter((s) => s.amount > 0);
          for (const s of cleanSplits) {
            if (s.method === 'cash') cashAmount = roundCurrency(cashAmount + s.amount);
            else if (s.method === 'card') cardAmount = roundCurrency(cardAmount + s.amount);
            else if (s.method === 'wallet') walletAmount = roundCurrency(walletAmount + s.amount);
            else if (s.method === 'bank_transfer') bankTransferAmount = roundCurrency(bankTransferAmount + s.amount);
            else if (s.method === 'customer_credit') customerCreditAmount = roundCurrency(customerCreditAmount + s.amount);
          }
          nextPaymentMethod = cleanSplits.length === 1 ? cleanSplits[0].method : 'split';
          nextSplitsJson = JSON.stringify(cleanSplits);
        } else {
          const normM = normalizePaymentMethod(nextPaymentMethod);
          if (normM === 'cash') cashAmount = nextPaid;
          else if (normM === 'card') cardAmount = nextPaid;
          else if (normM === 'wallet') walletAmount = nextPaid;
          else if (normM === 'bank_transfer') bankTransferAmount = nextPaid;
          else if (normM === 'customer_credit') customerCreditAmount = nextPaid;
          else cashAmount = nextPaid;
          nextPaymentMethod = normM;
          nextSplitsJson = null;
        }
      }
    }

    const nextRemaining = body.remaining !== undefined
      ? Math.max(0, roundCurrency(Number(body.remaining || 0)))
      : Math.max(0, roundCurrency(nextTotal - nextPaid));
    const nextDailyFine = body.daily_fine !== undefined ? Math.max(0, Number(body.daily_fine || 0)) : Number(primary.daily_fine || 0);
    const nextNotes = body.notes !== undefined ? body.notes : primary.notes;
    const nextNationalId = body.national_id !== undefined ? body.national_id : primary.national_id;
    const nextIdGuarantee = body.id_card_guarantee !== undefined ? Boolean(body.id_card_guarantee) : Boolean(primary.id_card_guarantee);

    // Update customer name/phone/national_id if explicitly edited
    if (primary.customer_id && (body.customer_name || body.customer_phone || body.national_id !== undefined)) {
      const custUpdates = [];
      const custParams = [];
      if (body.customer_name && String(body.customer_name).trim()) {
        custParams.push(String(body.customer_name).trim());
        custUpdates.push(`name = $${custParams.length}`);
      }
      if (body.customer_phone && String(body.customer_phone).trim()) {
        custParams.push(String(body.customer_phone).trim());
        custUpdates.push(`phone = $${custParams.length}`);
      }
      if (body.national_id !== undefined) {
        custParams.push(body.national_id || null);
        custUpdates.push(`national_id = $${custParams.length}`);
      }
      if (custUpdates.length > 0) {
        custParams.push(primary.customer_id);
        try {
          await tx.query(`UPDATE customers SET ${custUpdates.join(', ')} WHERE id = $${custParams.length}`, custParams);
        } catch {
          // Ignore unique phone conflict if editing to an existing customer's phone
        }
      }
    }

    // Reconcile group rows: always keep primary row (index 0) as the financial holder
    const groupUuid = primary.rental_group_uuid || newUuid();
    const branchInvNo = primary.branch_invoice_number || await allocateNextRentalBranchInvoiceNumber(tx, branchId);
    const desiredSlots = nextItemIds.length > 0 ? nextItemIds : [null];
    const customItemsJson = nextCustomItems.length > 0 ? JSON.stringify(nextCustomItems) : null;

    // Update primary row (index 0)
    const hasRemAmtCol = await hasRentalsRemainingAmountCol(tx);
    await tx.query(
      `UPDATE rentals
       SET rental_inventory_id = $1,
           pickup_date = $2,
           return_date = $3,
           total_price = $4,
           deposit = $5,
           paid_amount = $6,
           remaining = $7,
           ${hasRemAmtCol ? 'remaining_amount = $7,' : ''}
           daily_fine = $8,
           seller_id = $9,
           notes = $10,
           national_id = $11,
           id_card_guarantee = $12,
           payment_method = $13,
           payment_splits = $14,
           cash_amount = $15,
           card_amount = $16,
           wallet_amount = $17,
           bank_transfer_amount = $18,
           customer_credit_amount = $19,
           custom_items = $20,
           rental_group_uuid = $21,
           branch_invoice_number = $22
       WHERE id = $23`,
      [
        desiredSlots[0],
        cleanPickupDate,
        cleanReturnDate,
        nextTotal,
        nextDeposit,
        nextPaid,
        nextRemaining,
        nextDailyFine,
        nextSellerId,
        nextNotes,
        nextNationalId,
        nextIdGuarantee,
        nextPaymentMethod,
        nextSplitsJson,
        cashAmount,
        cardAmount,
        walletAmount,
        bankTransferAmount,
        customerCreditAmount,
        customItemsJson,
        groupUuid,
        branchInvNo,
        primary.id,
      ]
    );

    // Update or delete remaining existing rows (index >= 1)
    const secondaryExisting = existingRows.slice(1);
    const secondaryDesired = desiredSlots.slice(1);
    const updatedSecondaryIds = [];
    for (let i = 0; i < Math.max(secondaryExisting.length, secondaryDesired.length); i += 1) {
      const existRow = secondaryExisting[i];
      const targetItemId = secondaryDesired[i];
      if (existRow && targetItemId !== undefined) {
        await tx.query(
          `UPDATE rentals
           SET rental_inventory_id = $1,
               pickup_date = $2,
               return_date = $3,
               total_price = 0,
               deposit = 0,
               paid_amount = 0,
               remaining = 0,
               ${hasRemAmtCol ? 'remaining_amount = 0,' : ''}
               daily_fine = $4,
               seller_id = $5,
               notes = $6,
               national_id = $7,
               id_card_guarantee = $8,
               payment_method = $9,
               payment_splits = NULL,
               cash_amount = 0,
               card_amount = 0,
               wallet_amount = 0,
               bank_transfer_amount = 0,
               customer_credit_amount = 0,
               custom_items = NULL,
               rental_group_uuid = $10,
               branch_invoice_number = $11
           WHERE id = $12`,
          [
            targetItemId,
            cleanPickupDate,
            cleanReturnDate,
            nextDailyFine,
            nextSellerId,
            nextNotes,
            nextNationalId,
            nextIdGuarantee,
            nextPaymentMethod,
            groupUuid,
            branchInvNo,
            existRow.id,
          ]
        );
        updatedSecondaryIds.push(existRow.id);
      } else if (existRow && targetItemId === undefined) {
        await tx.query('DELETE FROM rentals WHERE id = $1', [existRow.id]);
      } else if (!existRow && targetItemId !== undefined) {
        const newRowOfflineUuid = newUuid();
        const ins = await tx.query(
          `INSERT INTO rentals (
             customer_id, rental_inventory_id, branch_id, branch_invoice_number, pickup_date, return_date,
             total_price, national_id, deposit, remaining, paid_amount,
             id_card_guarantee, notes, status, daily_fine, seller_id,
             payment_method, rental_group_uuid, offline_uuid, booking_date
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             0, $7, 0, 0, 0,
             $8, $9, $10, $11, $12,
             $13, $14, $15, $16
           ) RETURNING id`,
          [
            primary.customer_id,
            targetItemId,
            branchId,
            branchInvNo,
            cleanPickupDate,
            cleanReturnDate,
            nextNationalId,
            nextIdGuarantee,
            nextNotes,
            primary.status,
            nextDailyFine,
            nextSellerId,
            nextPaymentMethod,
            groupUuid,
            newRowOfflineUuid,
            primary.booking_date,
          ]
        );
        updatedSecondaryIds.push(ins.rows[0].id);
      }
    }

    // Update customer total_spent accurately
    await recalculateCustomerTotalSpent(tx, primary.customer_id);
    await markRentalsPendingSyncIfBranch(tx, [primary.id, ...updatedSecondaryIds]);

    // Queue branch-to-central sync operation for full edit
    const syncItemsMeta = desiredSlots.map((itemId) => ({
      rental_inventory_id: itemId,
      rental_inventory_barcode: itemId ? (inventoryMetaById.get(itemId)?.barcode || null) : null,
      rental_inventory_name: itemId ? (inventoryMetaById.get(itemId)?.name || null) : null,
    }));
    await queueSyncOperation(tx, req, 'rental', 'edit_rental', primary.id, branchId, {
      id: primary.id,
      offline_uuid: primary.offline_uuid || null,
      rental_group_uuid: groupUuid,
      branch_id: branchId,
      branch_invoice_number: branchInvNo,
      pickup_date: cleanPickupDate,
      return_date: cleanReturnDate,
      total_price: nextTotal,
      deposit: nextDeposit,
      paid_amount: nextPaid,
      remaining: nextRemaining,
      daily_fine: nextDailyFine,
      seller_id: nextSellerId,
      notes: nextNotes,
      national_id: nextNationalId,
      id_card_guarantee: nextIdGuarantee,
      payment_method: nextPaymentMethod,
      payment_splits: nextSplitsJson,
      cash_amount: cashAmount,
      card_amount: cardAmount,
      wallet_amount: walletAmount,
      bank_transfer_amount: bankTransferAmount,
      customer_credit_amount: customerCreditAmount,
      custom_items: customItemsJson,
      items: syncItemsMeta,
      sync_settlement_payments: syncSettlementPayments,
      settlement_payments: settlementPaymentsForSync,
    });

    if (user) {
      await logActivity(
        user.id,
        user.username,
        'تعديل فاتورة إيجار',
        `تم تعديل فاتورة الإيجار #${branchInvNo} (الإجمالي: ${nextTotal} ج.م، المدفوع: ${nextPaid} ج.م، طريقة الدفع: ${nextPaymentMethod})`,
        'Rental',
        branchId
      );
    }

    const updatedGroup = await getRentalGroupRows(tx, primary.id);
    return {
      success: true,
      rental: updatedGroup[0],
      rentals: updatedGroup,
      message: 'تم تعديل فاتورة الإيجار بنجاح ✨',
    };
  });

  touchSyncActivity();
  return result;
}

async function getNextRentalInvoiceNumber(branchId, user) {
  const bId = resolveEffectiveBranchId(user, branchId);
  const nextNo = await db.transaction(async (tx) => allocateNextRentalBranchInvoiceNumber(tx, bId));
  return { branch_id: bId, next_invoice_number: nextNo };
}

async function resetRentalInvoiceCounter(body = {}, user = null, req = null) {
  if (!user || user.role !== 'admin') {
    const err = new Error('هذه العملية متاحة للمدير (Admin) فقط');
    err.statusCode = 403;
    throw err;
  }

  const allBranches = Boolean(body.all_branches) || body.branch_id === 'all';
  const targetBranchId = allBranches ? null : Number(body.branch_id || user.branch_id || config.BRANCH_ID || 1);
  const nowIso = new Date().toISOString();

  await db.transaction(async (tx) => {
    if (allBranches) {
      const { rows } = await tx.query('SELECT COALESCE(MAX(id), 0) AS max_id FROM rentals');
      const val = JSON.stringify({ reset_at: nowIso, after_id: Number(rows[0]?.max_id || 0) });
      await tx.query(
        `INSERT INTO settings (key, value) VALUES ('rental_invoice_counter_reset_at', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [val]
      );
      await queueSyncOperation(tx, req, 'settings', 'update', 0, 1, {
        key: 'rental_invoice_counter_reset_at',
        value: val,
      });
    } else {
      const { rows } = await tx.query(
        'SELECT COALESCE(MAX(id), 0) AS max_id FROM rentals WHERE COALESCE(branch_id, 1) = $1',
        [targetBranchId]
      );
      const key = `rental_invoice_counter_reset_at_${targetBranchId}`;
      const val = JSON.stringify({ reset_at: nowIso, after_id: Number(rows[0]?.max_id || 0) });
      await tx.query(
        `INSERT INTO settings (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [key, val]
      );
      await queueSyncOperation(tx, req, 'settings', 'update', 0, targetBranchId, {
        key,
        value: val,
      });
    }

    await logActivity(
      user.id,
      user.username,
      'تصفير عداد فواتير الإيجار',
      allBranches
        ? 'تم تصفير عداد فواتير الإيجار لجميع الفروع ليبدأ من 1 (مع الاحتفاظ بالفواتير السابقة)'
        : `تم تصفير عداد فواتير الإيجار للفرع #${targetBranchId} ليبدأ من 1 (مع الاحتفاظ بالفواتير السابقة)`,
      'Rental',
      targetBranchId || 1
    );
  });

  touchSyncActivity();
  return {
    success: true,
    reset_at: nowIso,
    branch_id: targetBranchId,
    all_branches: allBranches,
    message: allBranches
      ? 'تم تصفير عداد فواتير الإيجار لجميع الفروع بنجاح؛ الفاتورة القادمة ستبدأ من رقم 1.'
      : 'تم تصفير عداد فواتير الإيجار للفرع بنجاح؛ الفاتورة القادمة ستبدأ من رقم 1.',
  };
}

async function getRentalBranchAvailability(rentalInventoryId) {
  const numericId = Number(rentalInventoryId);
  if (!Number.isInteger(numericId) || numericId <= 0) {
    const err = new Error('معرّف صنف التأجير غير صالح');
    err.statusCode = 400;
    throw err;
  }

  const prodRes = await db.query(
    'SELECT id, name, category, barcode, price, color, size_cut, image_url FROM rental_inventory WHERE id = $1',
    [numericId]
  );
  if (!prodRes.rows.length) {
    const err = new Error('صنف التأجير غير موجود');
    err.statusCode = 404;
    throw err;
  }
  const product = prodRes.rows[0];

  const [branchesRes, ribRes, activeRentalsRes] = await Promise.all([
    db.query('SELECT id, name, type, is_main_warehouse FROM branches ORDER BY is_main_warehouse DESC, id ASC'),
    db.query(
      'SELECT branch_id, stock_level FROM rental_inventory_branches WHERE rental_inventory_id = $1',
      [numericId]
    ),
    db.query(
      `SELECT branch_id, status, COUNT(*)::int AS cnt
       FROM rentals
       WHERE rental_inventory_id = $1 AND status IN ('active', 'booked')
       GROUP BY branch_id, status`,
      [numericId]
    ),
  ]);

  let pendingTransfers = [];
  try {
    const trRes = await db.query(
      `SELECT st.id, st.rental_inventory_id, st.inventory_type, st.from_branch_id, st.to_branch_id,
              st.quantity, st.status, COALESCE(st.priority, 'normal') AS priority,
              st.notes, st.transfer_date,
              b_from.name AS from_branch_name, b_to.name AS to_branch_name
       FROM stock_transfers st
       LEFT JOIN branches b_from ON st.from_branch_id = b_from.id
       LEFT JOIN branches b_to ON st.to_branch_id = b_to.id
       WHERE st.inventory_type = 'rental'
         AND st.rental_inventory_id = $1
         AND st.status IN ('requested', 'pending', 'shipped', 'in_transit')
       ORDER BY st.transfer_date DESC`,
      [numericId]
    );
    pendingTransfers = trRes.rows || [];
  } catch {
    pendingTransfers = [];
  }

  const stockMap = new Map();
  for (const r of ribRes.rows || []) {
    stockMap.set(Number(r.branch_id), Number(r.stock_level || 0));
  }

  const rentedMap = new Map();
  const reservedMap = new Map();
  for (const r of activeRentalsRes.rows || []) {
    const bId = Number(r.branch_id);
    if (r.status === 'active') rentedMap.set(bId, (rentedMap.get(bId) || 0) + Number(r.cnt || 0));
    else if (r.status === 'booked') reservedMap.set(bId, (reservedMap.get(bId) || 0) + Number(r.cnt || 0));
  }

  const incomingMap = new Map();
  const outgoingMap = new Map();
  for (const t of pendingTransfers) {
    const q = Number(t.quantity || 0);
    if (t.to_branch_id) incomingMap.set(Number(t.to_branch_id), (incomingMap.get(Number(t.to_branch_id)) || 0) + q);
    if (t.from_branch_id) outgoingMap.set(Number(t.from_branch_id), (outgoingMap.get(Number(t.from_branch_id)) || 0) + q);
  }

  const branches = (branchesRes.rows || []).map((b) => {
    const bId = Number(b.id);
    const stockLevel = stockMap.get(bId) || 0;
    const rentedCount = rentedMap.get(bId) || 0;
    const reservedCount = reservedMap.get(bId) || 0;
    const pendingIncoming = incomingMap.get(bId) || 0;
    const pendingOutgoing = outgoingMap.get(bId) || 0;
    const sizeLabel = String(product.size_cut || 'موحد').trim();
    const colorLabel = String(product.color || '').trim();
    return {
      branch_id: bId,
      branch_name: b.name,
      is_main_warehouse: Boolean(b.is_main_warehouse),
      type: b.type || null,
      stock_level: stockLevel,
      rented_count: rentedCount,
      reserved_count: reservedCount,
      pending_incoming: pendingIncoming,
      pending_outgoing: pendingOutgoing,
      sizes: [
        {
          rental_inventory_id: numericId,
          size_name: sizeLabel,
          color_name: colorLabel,
          stock_level: stockLevel,
          barcode: product.barcode || null,
        },
      ],
      available_colors: colorLabel
        ? [{ color_name: colorLabel, stock_level: stockLevel }]
        : (stockLevel > 0 ? [{ color_name: 'بدون لون', stock_level: stockLevel }] : []),
    };
  });

  branches.sort((a, b) => {
    if (b.stock_level !== a.stock_level) return b.stock_level - a.stock_level;
    if (a.is_main_warehouse !== b.is_main_warehouse) return a.is_main_warehouse ? -1 : 1;
    return a.branch_id - b.branch_id;
  });

  return {
    product: { ...product, inventory_type: 'rental', rental_inventory_id: numericId },
    branches,
    pending_requests: pendingTransfers,
    pending_transfers: pendingTransfers,
  };
}

module.exports = {
  addRentalItems,
  updateRental,
  getNextRentalInvoiceNumber,
  resetRentalInvoiceCounter,
  listRentalInventory,
  createRentalInventory,
  checkAvailability,
  getRentalBranchAvailability,
  updateRentalInventory,
  deleteRentalInventory,
  transferFromSales,
  getRentalsSummary,
  listRentals,
  createRental,
  pickupRental,
  cancelRental,
  returnRental,
  settleRentalPayment,
  sellRental,
  updateRentalStatus,
  handleScanAction,
  setRentalPrepared,
  getRentalPreparationList,
  getRentalHistoryLedger,
  getRentalMetadata,
};
