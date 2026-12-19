const db = require('../../database/connection');
const config = require('../../config/env');
const { CAIRO_DATE_SQL, CAIRO_NOW_SQL } = require('../../../shared/constants/system');
const { getCairoDateTimeParts, getDatabaseCairoNow } = require('../../../shared/utils/date');
const { likePattern, newUuid, getInitialsFromName } = require('../../../shared/utils/string');
const { parsePositiveInt, roundCurrency } = require('../../../shared/utils/numbers');
const { parsePagination, appendPagination, paginatedPayload } = require('../../../shared/utils/pagination');
const { queueSyncOperation, logActivity } = require('../../database/sync.helpers');
const { resolveOrderId, resolveBranchInvoiceOrder } = require('./sales.helpers');
const { normalizePaymentMethod } = require('../reports/reports.helpers');
const { applyWalletMutationPg } = require('../customers/customers.service');
const { adjustInventoryStock } = require('../inventory/inventory.helpers');
const { resolveEffectiveBranchId, validateBranchAccess, hasBranchAccess } = require('../../middleware/branchScope.middleware');
const { isBranchScopedUser, hasPermission, getUserPermissions } = require('../../../shared/constants/permissions');

async function enrichOrdersWithVariantDetails(ordersList = []) {
  try {
    const orders = Array.isArray(ordersList) ? ordersList : [ordersList];
    const invIds = new Set();
    for (const o of orders) {
      if (!o || !Array.isArray(o.items)) continue;
      for (const it of o.items) {
        const id = Number(it?.inventory_id || it?.id);
        if (Number.isFinite(id) && id > 0) invIds.add(id);
      }
    }
    if (invIds.size === 0) return ordersList;

    const idList = Array.from(invIds);
    const placeholders = idList.map((_, idx) => `$${idx + 1}`).join(', ');
    const { rows: sizeRows } = await db.query(
      `SELECT inventory_id, branch_id, size_name, color_name, barcode
       FROM inventory_sizes
       WHERE inventory_id IN (${placeholders})`,
      idList
    );
    if (!sizeRows || sizeRows.length === 0) return ordersList;

    const byInv = new Map();
    for (const sz of sizeRows) {
      const k = Number(sz.inventory_id);
      if (!byInv.has(k)) byInv.set(k, []);
      byInv.get(k).push(sz);
    }

    for (const o of orders) {
      if (!o || !Array.isArray(o.items)) continue;
      const oBranch = Number(o.branch_id || 0);
      for (const it of o.items) {
        const id = Number(it?.inventory_id || it?.id);
        const candidates = byInv.get(id);
        if (!candidates || candidates.length === 0) continue;

        const sizeKey = String(it.size || '').trim().toLowerCase();
        const colorKey = String(it.color || '').trim().toLowerCase();

        // Prefer exact size + branch match, then size match, then any variant with barcode/color
        let match = null;
        if (sizeKey) {
          match =
            candidates.find((s) => String(s.size_name || '').trim().toLowerCase() === sizeKey && Number(s.branch_id || 0) === oBranch && (!colorKey || String(s.color_name || '').trim().toLowerCase() === colorKey)) ||
            candidates.find((s) => String(s.size_name || '').trim().toLowerCase() === sizeKey && Number(s.branch_id || 0) === oBranch) ||
            candidates.find((s) => String(s.size_name || '').trim().toLowerCase() === sizeKey);
        } else if (candidates.length === 1) {
          match = candidates[0];
        }

        if (match) {
          if (match.barcode && String(match.barcode).trim()) {
            it.barcode = String(match.barcode).trim();
          }
          if ((!it.color || !String(it.color).trim()) && match.color_name && String(match.color_name).trim()) {
            it.color = String(match.color_name).trim();
          }
        }
      }
    }
  } catch (err) {
    console.warn('enrichOrdersWithVariantDetails warning:', err.message);
  }
  return ordersList;
}

async function getInvoiceCounterResetFilter(dbOrTx, branchId) {
  try {
    const res = await dbOrTx.query(
      "SELECT value FROM settings WHERE key = $1 OR key = 'invoice_counter_reset_at' ORDER BY CASE WHEN key = $1 THEN 1 ELSE 2 END LIMIT 1",
      [`invoice_counter_reset_at_${branchId}`]
    );
    if (res.rows && res.rows.length > 0 && res.rows[0].value) {
      return String(res.rows[0].value).trim();
    }
  } catch {}
  return null;
}

async function getNextOrderId(branchId, user = null) {
  let b_id = branchId;
  if (user && isBranchScopedUser(user)) {
    b_id = user.branch_id;
  }

  let targetBranchId = resolveEffectiveBranchId(user, b_id);

  // If no specific branch was resolved (e.g. admin viewed "all" branches), pick the primary retail branch
  if (!targetBranchId) {
    try {
      const branchRes = await db.query(
        "SELECT id FROM branches ORDER BY CASE WHEN CAST(is_main_warehouse AS TEXT) = 'true' OR CAST(is_main_warehouse AS TEXT) = '1' THEN 1 ELSE 0 END, id ASC LIMIT 1"
      );
      if (branchRes.rows.length > 0) {
        targetBranchId = Number(branchRes.rows[0].id);
      }
    } catch {}
  }
  const finalBranchId = targetBranchId || 1;

  try {
    const resetAt = await getInvoiceCounterResetFilter(db, finalBranchId);
    let queryStr = "SELECT COALESCE(MAX(CAST(branch_invoice_number AS INTEGER)), 0) + 1 AS next_id FROM orders WHERE branch_id = $1 AND COALESCE(order_source, 'pos') IN ('cashier', 'pos')";
    const queryParams = [finalBranchId];
    if (resetAt) {
      queryParams.push(resetAt);
      queryStr += " AND order_date >= $" + queryParams.length;
    }
    const result = await db.query(queryStr, queryParams);
    return {
      next_id: Number(result.rows[0]?.next_id) || 1,
      branch_id: finalBranchId,
    };
  } catch (err) {
    return { next_id: '?', branch_id: finalBranchId };
  }
}

async function listOrders(query = {}, user = null, req = null) {
  const pagination = parsePagination(req || { query }, 50, 200, true);

  let selectQuery = `
    SELECT o.*, c.name as customer_name, c.phone as customer_phone, e.name as seller_name, b.name as branch_name,
           b.logo_url as branch_logo_url, b.phone as branch_phone, b.location as branch_location,
           json_agg(json_build_object(
             'id', i.id,
             'order_item_id', oi.id,
             'inventory_id', oi.inventory_id,
             'name', i.name,
              'category', i.category,
              'barcode', i.barcode,
              'color', COALESCE(NULLIF(TRIM(oi.color), ''), i.color),
              'size', COALESCE(oi.size, i.size_cut),
              'image_url', i.image_url,
              'quantity', oi.quantity, 
              'price_at_time', oi.price_at_time,
              'discount', oi.discount,
              'discount_type', oi.discount_type
           )) FILTER (WHERE oi.id IS NOT NULL) as items
    FROM orders o
    LEFT JOIN customers c ON o.customer_id = c.id
    LEFT JOIN branches b ON o.branch_id = b.id
    LEFT JOIN employees e ON o.seller_id = e.id
    LEFT JOIN order_items oi ON o.id = oi.order_id
    LEFT JOIN inventory i ON oi.inventory_id = i.id
  `;

  let countQuery = `
    SELECT COUNT(DISTINCT o.id)::int as total
    FROM orders o
    LEFT JOIN customers c ON o.customer_id = c.id
    LEFT JOIN employees e ON o.seller_id = e.id
  `;

  const params = [];
  const where = [`COALESCE(o.order_source, 'cashier') IN ('cashier', 'pos', 'rental_sale')`];

  if (user && user.role !== 'admin') {
    if (!isBranchScopedUser(user) || user.branch_scope === 'all' || user.role === 'accountant' || hasPermission(user, 'pos.invoices.view_all_branches')) {
      if (query.branch_id && query.branch_id !== 'all') {
        params.push(query.branch_id);
        where.push(`o.branch_id = $${params.length}`);
      }
    } else if (user.branch_scope === 'selected') {
      const { getUserAuthorizedBranchIds } = require('../../middleware/branchScope.middleware');
      const authIds = getUserAuthorizedBranchIds(user);
      if (query.branch_id && query.branch_id !== 'all') {
        if (!authIds.includes(Number(query.branch_id))) {
          const err = new Error('غير مصرح لك بالوصول إلى هذا الفرع');
          err.statusCode = 403;
          throw err;
        }
        params.push(query.branch_id);
        where.push(`o.branch_id = $${params.length}`);
      } else {
        params.push(authIds);
        where.push(`o.branch_id = ANY($${params.length})`);
      }
    } else {
      if (query.branch_id && query.branch_id !== 'all' && Number(query.branch_id) !== Number(user.branch_id)) {
        const err = new Error('غير مصرح لك بالوصول إلى هذا الفرع');
        err.statusCode = 403;
        throw err;
      }
      params.push(user.branch_id);
      where.push(`o.branch_id = $${params.length}`);
    }
  } else if (query.branch_id && query.branch_id !== 'all') {
    params.push(query.branch_id);
    where.push(`o.branch_id = $${params.length}`);
  }

  if (query.id) {
    params.push(likePattern(String(query.id).replace(/^cashier-/i, '').replace(/^#/i, '').trim()));
    where.push(`(o.id::text ILIKE $${params.length} OR o.branch_invoice_number::text ILIKE $${params.length})`);
  }

  if (query.customer) {
    params.push(likePattern(query.customer));
    where.push(`c.name ILIKE $${params.length}`);
  }

  if (query.phone) {
    params.push(likePattern(query.phone));
    where.push(`c.phone ILIKE $${params.length}`);
  }

  if (query.date) {
    params.push(query.date);
    where.push(`o.order_date >= $${params.length}::date AND o.order_date < ($${params.length}::date + INTERVAL '1 day')`);
  }

  if (query.status === 'completed') {
    where.push(`o.status = 'completed'`);
  } else if (query.status === 'deferred') {
    where.push(`(o.paid_amount < o.total_amount AND o.status <> 'returned')`);
  } else if (query.status === 'returned') {
    where.push(`o.status IN ('returned', 'partially_returned')`);
  } else if (query.status && query.status !== 'all') {
    params.push(query.status);
    where.push(`o.status = $${params.length}`);
  }

  const whereClause = ` WHERE ${where.join(' AND ')}`;
  selectQuery += whereClause;
  countQuery += whereClause;

  selectQuery += ' GROUP BY o.id, c.name, c.phone, e.name, b.name, b.logo_url, b.phone, b.location ORDER BY o.order_date DESC, o.id DESC';

  const queryParams = [...params];

  if (pagination.enabled) {
    selectQuery = appendPagination(selectQuery, queryParams, pagination);
    const [dataRes, countRes] = await Promise.all([
      db.query(selectQuery, queryParams),
      db.query(countQuery, params),
    ]);
    const parsedRows = (dataRes.rows || []).map((r) => ({
      ...r,
      items: typeof r.items === 'string' ? (() => { try { return JSON.parse(r.items); } catch { return []; } })() : (Array.isArray(r.items) ? r.items : []),
      payment_splits: typeof r.payment_splits === 'string' ? (() => { try { return JSON.parse(r.payment_splits); } catch { return null; } })() : r.payment_splits,
    }));
    await enrichOrdersWithVariantDetails(parsedRows);
    return paginatedPayload(parsedRows, countRes.rows[0]?.total || 0, pagination, 'orders');
  }

  selectQuery += ' LIMIT 100';
  const { rows } = await db.query(selectQuery, queryParams);
  const parsedRows = (rows || []).map((r) => ({
    ...r,
    items: typeof r.items === 'string' ? (() => { try { return JSON.parse(r.items); } catch { return []; } })() : (Array.isArray(r.items) ? r.items : []),
    payment_splits: typeof r.payment_splits === 'string' ? (() => { try { return JSON.parse(r.payment_splits); } catch { return null; } })() : r.payment_splits,
  }));
  return enrichOrdersWithVariantDetails(parsedRows);
}

async function createOrder(body, user, req) {
  let {
    customer_name,
    customer_phone,
    items,
    total_amount,
    branch_id,
    payment_method,
    seller_id,
    paid_amount,
    change_amount,
    invoice_discount,
    invoice_discount_type,
    offline_uuid,
    needs_alteration,
    alteration_due_date,
    alteration_notes,
  } = body || {};

  const orderOfflineUuid = newUuid(offline_uuid);

  let targetBranch = resolveEffectiveBranchId(user, branch_id);
  if (user) {
    validateBranchAccess(user, targetBranch);
  }
  const b_id = targetBranch;
  const p_method = payment_method || 'cash';

  // Server mode: reject if database is unavailable
  if (!config.IS_BRANCH_MODE && !(await db.isPrimaryDbAvailable())) {
    const err = new Error('قاعدة البيانات غير متاحة حالياً. يرجى المحاولة بعد قليل.');
    err.statusCode = 503;
    err.retry_after = 30;
    err.code = 'DB_UNAVAILABLE';
    throw err;
  }

  const sellerId = Number(seller_id);
  if (!Number.isInteger(sellerId) || sellerId <= 0) {
    const err = new Error('الرجاء اختيار الموظف البائع');
    err.statusCode = 400;
    throw err;
  }

  if (!Array.isArray(items) || items.length === 0) {
    const err = new Error('Order must include at least one item');
    err.statusCode = 400;
    throw err;
  }

  const hasItemDiscount = items.some((item) => Math.max(0, Number(item?.discount || 0)) > 0);
  const hasInvoiceDiscount = Math.max(0, Number(invoice_discount || 0)) > 0;
  if ((hasItemDiscount || hasInvoiceDiscount) && user && user.role !== 'admin') {
    const userPerms = getUserPermissions(user);
    const hasGranularPos = userPerms.some((p) => typeof p === 'string' && p.startsWith('pos.'));
    if (hasGranularPos && !hasPermission(user, 'pos.sales.discount')) {
      const err = new Error('لا تملك صلاحية تطبيق خصم على الفاتورة');
      err.statusCode = 403;
      throw err;
    }
  }

  const normalizedCustomerName = typeof customer_name === 'string' ? customer_name.trim() : '';
  const normalizedCustomerPhone = typeof customer_phone === 'string' ? customer_phone.trim() : '';

  if (!normalizedCustomerName) {
    const err = new Error('الرجاء إدخال اسم العميل');
    err.statusCode = 400;
    throw err;
  }
  if (!normalizedCustomerPhone) {
    const err = new Error('الرجاء إدخال رقم هاتف العميل');
    err.statusCode = 400;
    throw err;
  }

  const { date: todayDate } = getCairoDateTimeParts();
  const sellerRes = await db.query(
    `SELECT e.id, e.branch_id, e.name, a.check_in, a.check_out
     FROM employees e
     LEFT JOIN attendance a ON a.employee_id = e.id AND a.date = $2
     WHERE e.id = $1`,
    [sellerId, todayDate]
  );

  if (sellerRes.rows.length === 0) {
    const err = new Error('الموظف البائع غير موجود');
    err.statusCode = 400;
    throw err;
  }

  if (Number(sellerRes.rows[0].branch_id) !== Number(b_id)) {
    const err = new Error('الموظف البائع غير تابع لهذا الفرع');
    err.statusCode = 400;
    throw err;
  }

  if (!sellerRes.rows[0].check_in) {
    const err = new Error('لا يمكن إتمام البيع لأن الموظف البائع ليس داخل الدوام');
    err.statusCode = 400;
    throw err;
  }

  if (sellerRes.rows[0].check_out) {
    const err = new Error('لا يمكن إتمام البيع لأن الموظف البائع سجل الانصراف بالفعل');
    err.statusCode = 400;
    throw err;
  }

  // Aggregate quantities by inventory item ID
  const itemQtyMap = new Map();
  for (const item of items) {
    const itemId = Number(item.id ?? item.inventory_id);
    if (!Number.isInteger(itemId) || itemId <= 0) {
      const err = new Error('معرف الصنف غير صالح');
      err.statusCode = 400;
      throw err;
    }
    const qty = parsePositiveInt(item.quantity, 'quantity');
    itemQtyMap.set(itemId, (itemQtyMap.get(itemId) || 0) + qty);
  }

  // Pre-sort unique item IDs ascending to strictly prevent deadlocks
  const sortedItemIds = Array.from(itemQtyMap.keys()).sort((a, b) => a - b);

  const orderData = await db.transaction(async (tx) => {
    // Concurrency protection on customer
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`customer-phone:${normalizedCustomerPhone}`]);

    // 1. Lock global inventory and branch stock in ascending item ID order
    const canonicalProducts = new Map();
    for (const itemId of sortedItemIds) {
      const requiredQty = itemQtyMap.get(itemId);

      // Lock and validate global inventory row
      const globalStockCheck = await tx.query(
        'SELECT id, name, barcode, price, COALESCE(cost_price, 0) as cost_price, stock_level FROM inventory WHERE id = $1 FOR UPDATE',
        [itemId]
      );
      if (globalStockCheck.rows.length === 0) {
        const err = new Error(`المنتج #${itemId} غير موجود`);
        err.statusCode = 404;
        throw err;
      }
      const globalRow = globalStockCheck.rows[0];
      canonicalProducts.set(itemId, globalRow);

      // Lock and validate branch inventory row (reconcile with inventory_sizes sum if sizes hold stock)
      const branchStockCheck = await tx.query(
        'SELECT stock_level FROM inventory_branches WHERE inventory_id = $1 AND branch_id = $2 FOR UPDATE',
        [itemId, b_id]
      );
      let branchStock = branchStockCheck.rows.length > 0 ? Number(branchStockCheck.rows[0].stock_level || 0) : 0;
      if (branchStock < requiredQty) {
        const branchSizeSumRes = await tx.query(
          'SELECT COALESCE(SUM(GREATEST(stock_level, 0)), 0) AS sz_total FROM inventory_sizes WHERE inventory_id = $1 AND branch_id = $2',
          [itemId, b_id]
        );
        const branchSizeTotal = Number(branchSizeSumRes.rows[0]?.sz_total || 0);
        if (branchSizeTotal > branchStock) {
          await tx.query(
            `INSERT INTO inventory_branches (inventory_id, branch_id, stock_level)
             VALUES ($1, $2, $3)
             ON CONFLICT (inventory_id, branch_id) DO UPDATE SET stock_level = GREATEST(COALESCE(inventory_branches.stock_level, 0), EXCLUDED.stock_level)`,
            [itemId, b_id, branchSizeTotal]
          );
          branchStock = branchSizeTotal;
        }
      }
      if (branchStock < requiredQty) {
        const err = new Error(`المخزون غير كافٍ للمنتج "${globalRow.name}" في هذا الفرع (المتاح: ${branchStock})`);
        err.statusCode = 400;
        throw err;
      }

      // Reconcile stale global inventory.stock_level if sum across branches has sufficient stock
      if (Number(globalRow.stock_level) < requiredQty) {
        const sumBranchesRes = await tx.query(
          'SELECT COALESCE(SUM(stock_level), 0) AS total_branches FROM inventory_branches WHERE inventory_id = $1',
          [itemId]
        );
        const totalBranches = Number(sumBranchesRes.rows[0]?.total_branches || 0);
        if (totalBranches >= requiredQty) {
          await tx.query('UPDATE inventory SET stock_level = $1 WHERE id = $2', [totalBranches, itemId]);
          globalRow.stock_level = totalBranches;
        } else {
          const err = new Error(`المخزون العام غير كافٍ للمنتج "${globalRow.name}"`);
          err.statusCode = 400;
          throw err;
        }
      }
    }

    // 2. Recalculate line prices and total using canonical database prices (anti-tampering)
    let calculatedSubtotal = 0;
    let calculatedTotalCost = 0;
    const processedOrderItems = [];

    for (const item of items) {
      const itemId = Number(item.id ?? item.inventory_id);
      const itemQty = parsePositiveInt(item.quantity, 'quantity');
      const productObj = canonicalProducts.get(itemId);
      const canonicalPrice = roundCurrency(Number(productObj.price || 0));
      const canonicalCost = roundCurrency(Number(productObj.cost_price || 0));
      calculatedTotalCost = roundCurrency(calculatedTotalCost + canonicalCost * itemQty);

      const discountVal = Math.max(0, Number(item.discount || 0));
      const discountType = item.discount_type || 'amount';
      const isPercent = discountType === 'percent' || discountType === 'percentage';
      let itemDiscountAmount = 0;
      if (discountVal > 0) {
        if (isPercent) {
          itemDiscountAmount = roundCurrency((canonicalPrice * itemQty) * (discountVal / 100));
        } else {
          itemDiscountAmount = Math.min(roundCurrency(canonicalPrice * itemQty), roundCurrency(discountVal));
        }
      }
      const lineNet = Math.max(0, roundCurrency((canonicalPrice * itemQty) - itemDiscountAmount));
      calculatedSubtotal = roundCurrency(calculatedSubtotal + lineNet);

      const itemSize = String(item.size || item.size_cut || '').trim() || null;
      const itemColor = String(item.color || item.color_name || '').trim() || null;

      processedOrderItems.push({
        inventory_id: itemId,
        barcode: item.barcode || productObj.barcode || null,
        name: productObj.name || item.name || null,
        quantity: itemQty,
        price_at_time: canonicalPrice,
        discount: discountVal,
        discount_type: discountType,
        line_net: lineNet,
        size: itemSize,
        color: itemColor,
      });
    }

    // Invoice discount calculation
    const invDiscountVal = Math.max(0, Number(invoice_discount || 0));
    const invDiscountType = invoice_discount_type || 'amount';
    const isInvPercent = invDiscountType === 'percent' || invDiscountType === 'percentage';
    let invoiceDiscountAmount = 0;
    if (invDiscountVal > 0) {
      if (isInvPercent) {
        invoiceDiscountAmount = roundCurrency(calculatedSubtotal * (invDiscountVal / 100));
      } else {
        invoiceDiscountAmount = Math.min(calculatedSubtotal, roundCurrency(invDiscountVal));
      }
    }

    const finalTotalAmount = Math.max(0, roundCurrency(calculatedSubtotal - invoiceDiscountAmount));

    // 3. Handle Customer (Create or Update)
    let customerId;
    const existingCustomer = await tx.query(
      'SELECT id FROM customers WHERE phone = $1 AND branch_id = $2 FOR UPDATE',
      [normalizedCustomerPhone, b_id]
    );

    if (existingCustomer.rows.length > 0) {
      customerId = existingCustomer.rows[0].id;
      await tx.query(
        'UPDATE customers SET total_spent = total_spent + $1 WHERE id = $2',
        [finalTotalAmount, customerId]
      );
    } else {
      const initials = getInitialsFromName(normalizedCustomerName);
      const customerOfflineUuid = newUuid();
      try {
        const newCust = await tx.query(
          `INSERT INTO customers (name, initials, phone, join_date, total_spent, status, branch_id, offline_uuid) 
           VALUES ($1, $2, $3, ${CAIRO_DATE_SQL}, $4, $5, $6, $7) RETURNING id`,
          [normalizedCustomerName, initials, normalizedCustomerPhone, finalTotalAmount, 'نشط', b_id, customerOfflineUuid]
        );
        customerId = newCust.rows[0].id;
      } catch (insertErr) {
        const retryCust = await tx.query('SELECT id FROM customers WHERE phone = $1 AND branch_id = $2 FOR UPDATE', [normalizedCustomerPhone, b_id]);
        if (retryCust.rows.length) {
          customerId = retryCust.rows[0].id;
          await tx.query('UPDATE customers SET total_spent = total_spent + $1 WHERE id = $2', [finalTotalAmount, customerId]);
        } else {
          throw insertErr;
        }
      }
    }

    // 4. Calculate next branch_invoice_number safely with advisory lock
    await tx.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [4001, b_id]);
    const resetAt = await getInvoiceCounterResetFilter(tx, b_id);
    let counterQuery = "SELECT COALESCE(MAX(CAST(branch_invoice_number AS INTEGER)), 0) + 1 AS next_no FROM orders WHERE branch_id = $1 AND COALESCE(order_source, 'pos') IN ('cashier', 'pos')";
    const counterParams = [b_id];
    if (resetAt) {
      counterParams.push(resetAt);
      counterQuery += " AND order_date >= $" + counterParams.length;
    }
    const branchOrderRes = await tx.query(counterQuery, counterParams);
    const nextBranchInvoiceNumber = Number(branchOrderRes.rows[0].next_no) || 1;

    // Process payment methods, splits, and exact cash/non-cash breakdown
    let parsedSplits = null;
    if (Array.isArray(body?.payment_splits)) {
      parsedSplits = body.payment_splits;
    } else if (typeof body?.payment_splits === 'string' && body.payment_splits.trim()) {
      try {
        parsedSplits = JSON.parse(body.payment_splits);
      } catch {}
    }

    let finalPaymentMethod = payment_method || 'cash';
    let p_cash = 0;
    let p_card = 0;
    let p_wallet = 0;
    let p_bank = 0;
    let p_customer_credit = 0;
    let cleanSplits = null;
    const saveChangeToWallet = Boolean(body?.save_change_to_wallet);

    if (Array.isArray(parsedSplits) && parsedSplits.length > 0) {
      cleanSplits = [];
      for (const s of parsedSplits) {
        const rawMethod = String(s.method || '').toLowerCase().trim();
        const amt = roundCurrency(Math.max(0, Number(s.amount || 0)));
        if (amt <= 0 && rawMethod !== 'debt') continue;

        const normM = normalizePaymentMethod(rawMethod);
        cleanSplits.push({ method: normM, amount: amt });

        if (normM === 'cash') p_cash = roundCurrency(p_cash + amt);
        else if (normM === 'card') p_card = roundCurrency(p_card + amt);
        else if (normM === 'bank_transfer') p_bank = roundCurrency(p_bank + amt);
        else if (normM === 'wallet') p_wallet = roundCurrency(p_wallet + amt);
        else if (normM === 'customer_credit') p_customer_credit = roundCurrency(p_customer_credit + amt);
      }

      if (cleanSplits.length > 1) {
        finalPaymentMethod = 'split';
      } else if (cleanSplits.length === 1) {
        finalPaymentMethod = cleanSplits[0].method;
      }
    }

    const roundedPaid = Math.max(0, roundCurrency(Number(paid_amount || 0)));

    if (!cleanSplits || cleanSplits.length === 0) {
      const normM = normalizePaymentMethod(payment_method);
      finalPaymentMethod = normM;
      if (normM === 'cash') {
        p_cash = roundedPaid;
      } else if (normM === 'card') {
        p_card = roundedPaid;
      } else if (normM === 'bank_transfer') {
        p_bank = roundedPaid;
      } else if (normM === 'wallet') {
        p_wallet = roundedPaid;
      } else if (normM === 'customer_credit') {
        p_customer_credit = roundedPaid;
      } else if (normM === 'debt') {
        finalPaymentMethod = 'debt';
        if (roundedPaid > 0) {
          p_cash = Math.min(roundedPaid, finalTotalAmount);
        }
      }
    }

    if (p_customer_credit > 0 && !customerId) {
      const err = new Error('يجب اختيار عميل مسجل للدفع من رصيد محفظة العميل');
      err.statusCode = 400;
      throw err;
    }

    const effectivePaid = cleanSplits && cleanSplits.length > 0 ? roundCurrency(p_cash + p_card + p_wallet + p_bank + p_customer_credit) : roundedPaid;
    const effectiveChange = roundCurrency(Math.max(0, effectivePaid - finalTotalAmount));
    if (effectiveChange > 0 && saveChangeToWallet) {
      if (!customerId) {
        const err = new Error('يجب اختيار عميل مسجل لترحيل الباقي إلى محفظته');
        err.statusCode = 400;
        throw err;
      }
      if (p_customer_credit > 0 && effectiveChange > (effectivePaid - p_customer_credit)) {
        const err = new Error('لا يمكن ترحيل باقي يتجاوز المبلغ المدفوع فعلياً');
        err.statusCode = 400;
        throw err;
      }
    } else if (cleanSplits && cleanSplits.length > 0) {
      if (effectiveChange > 0 && effectiveChange > p_cash) {
        const err = new Error('لا يمكن صرف باقي نقدي يتجاوز المبلغ النقدي المستلم');
        err.statusCode = 400;
        throw err;
      }
    } else if (finalPaymentMethod !== 'cash' && effectiveChange > 0) {
      const err = new Error('لا يمكن صرف باقي نقدي لعمليات الدفع غير النقدية');
      err.statusCode = 400;
      throw err;
    }
    const walletOverpayment = (effectiveChange > 0 && saveChangeToWallet) ? effectiveChange : 0;
    const reportedChange = (effectiveChange > 0 && saveChangeToWallet) ? 0 : effectiveChange;
    const netCash = (effectiveChange > 0 && saveChangeToWallet) ? p_cash : roundCurrency(Math.max(0, p_cash - effectiveChange));
    const netPaid = roundCurrency(Math.min(effectivePaid, finalTotalAmount));
    const paymentSplitsJson = cleanSplits && cleanSplits.length > 1 ? JSON.stringify(cleanSplits) : null;

    const orderProfit = roundCurrency(finalTotalAmount - calculatedTotalCost);

    // 5. Create the Order
    const orderResult = await tx.query(
      `INSERT INTO orders (
        customer_id, total_amount, order_date, branch_id, payment_method,
        seller_id, paid_amount, change_amount, invoice_discount, invoice_discount_type,
        branch_invoice_number, offline_uuid,
        cash_amount, card_amount, wallet_amount, bank_transfer_amount, customer_credit_amount, wallet_overpayment_amount, payment_splits,
        total_cost_price, profit, order_source
      ) 
       VALUES ($1, $2, ${CAIRO_NOW_SQL}, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, 'cashier')
       RETURNING id, branch_invoice_number, order_date`,
      [
        customerId, finalTotalAmount, b_id, finalPaymentMethod,
        sellerId, netPaid, reportedChange, invDiscountVal, invDiscountType,
        nextBranchInvoiceNumber, orderOfflineUuid,
        netCash, p_card, p_wallet, p_bank, p_customer_credit, walletOverpayment, paymentSplitsJson,
        calculatedTotalCost, orderProfit
      ]
    );
    const newOrderId = orderResult.rows[0].id;
    const newOrderDate = orderResult.rows[0].order_date || null;

    let customerWalletAfter = null;
    if (p_customer_credit > 0 && customerId) {
      const debitTx = await applyWalletMutationPg(tx, {
        customerId,
        type: 'payment',
        direction: 'debit',
        amount: p_customer_credit,
        paymentMethod: 'customer_credit',
        referenceType: 'order',
        referenceId: newOrderId,
        referenceUuid: orderOfflineUuid,
        branchId: b_id,
        createdBy: user?.id || null,
        notes: `دفع من رصيد المحفظة - فاتورة #${nextBranchInvoiceNumber}`,
      });
      customerWalletAfter = debitTx?.balance_after ?? customerWalletAfter;
      if (debitTx) {
        await queueSyncOperation(tx, req, 'customer_wallet_transaction', 'create', debitTx.id, b_id, {
          ...debitTx,
          customer_phone: normalizedCustomerPhone,
          customer_name: normalizedCustomerName,
        });
      }
    }

    if (walletOverpayment > 0 && customerId) {
      const creditTx = await applyWalletMutationPg(tx, {
        customerId,
        type: 'overpayment',
        direction: 'credit',
        amount: walletOverpayment,
        paymentMethod: finalPaymentMethod === 'split' ? 'cash' : finalPaymentMethod,
        referenceType: 'order',
        referenceId: newOrderId,
        referenceUuid: orderOfflineUuid,
        branchId: b_id,
        createdBy: user?.id || null,
        notes: `ترحيل باقي فاتورة #${nextBranchInvoiceNumber} إلى المحفظة`,
      });
      customerWalletAfter = creditTx?.balance_after ?? customerWalletAfter;
      if (creditTx) {
        await queueSyncOperation(tx, req, 'customer_wallet_transaction', 'create', creditTx.id, b_id, {
          ...creditTx,
          customer_phone: normalizedCustomerPhone,
          customer_name: normalizedCustomerName,
        });
      }
    }

    // 6. Add Items & Update Inventory atomically
    let firstOrderItem = null;
    for (const item of processedOrderItems) {
      const oiRes = await tx.query(
        'INSERT INTO order_items (order_id, inventory_id, quantity, price_at_time, discount, discount_type, size, color) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id',
        [newOrderId, item.inventory_id, item.quantity, item.price_at_time, item.discount, item.discount_type, item.size, item.color]
      );
      if (!firstOrderItem) {
        firstOrderItem = {
          id: oiRes.rows?.[0]?.id || oiRes.lastInsertRowid || null,
          inventory_id: item.inventory_id,
          size: item.size || null,
        };
      }

      // Decrement inventory stock across sizes, branch, and global canonical level
      await adjustInventoryStock(tx, {
        inventoryId: item.inventory_id,
        branchId: b_id,
        quantityDelta: -item.quantity,
        size: item.size,
        color: item.color,
      });
    }

    if (user) {
      await logActivity(user.id, user.username, 'عملية بيع جديدة', `بيع بقيمة ${finalTotalAmount} ج.م (طلب #${newOrderId})`, 'POS', b_id);
    }

    await queueSyncOperation(tx, req, 'order', 'create', newOrderId, b_id, {
      offline_uuid: orderOfflineUuid,
      customer: { name: normalizedCustomerName, phone: normalizedCustomerPhone, branch_id: b_id },
      seller_ref: {
        id: sellerId,
        name: sellerRes.rows[0]?.name || null,
        branch_id: sellerRes.rows[0]?.branch_id || b_id,
      },
      order: {
        total_amount: finalTotalAmount,
        order_date: newOrderDate,
        branch_id: b_id,
        payment_method: finalPaymentMethod,
        seller_id: sellerId,
        seller_ref: {
          id: sellerId,
          name: sellerRes.rows[0]?.name || null,
          branch_id: sellerRes.rows[0]?.branch_id || b_id,
        },
        paid_amount: netPaid,
        change_amount: reportedChange,
        invoice_discount: invDiscountVal,
        invoice_discount_type: invDiscountType,
        branch_invoice_number: nextBranchInvoiceNumber,
        cash_amount: netCash,
        card_amount: p_card,
        wallet_amount: p_wallet,
        bank_transfer_amount: p_bank,
        customer_credit_amount: p_customer_credit,
        wallet_overpayment_amount: walletOverpayment,
        payment_splits: cleanSplits,
        total_cost_price: calculatedTotalCost,
        profit: orderProfit,
      },
      items: processedOrderItems.map((item) => ({
        inventory_id: item.inventory_id,
        barcode: item.barcode || null,
        name: item.name || null,
        quantity: item.quantity,
        price: item.price_at_time,
        discount: item.discount,
        discount_type: item.discount_type,
        size: item.size || null,
        color: item.color || null,
      })),
    });

    if (needs_alteration) {
      const altUuid = newUuid();
      const altDesc = String(alteration_notes || '').trim() || `تعديل / بروفة فاتورة #${nextBranchInvoiceNumber}`;
      const altDue = alteration_due_date || null;
      const altRes = await tx.query(
        `INSERT INTO alterations (order_id, customer_id, branch_id, description, status, due_date, inventory_id, offline_uuid, order_item_id, product_size)
         VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7, $8, $9) RETURNING *`,
        [
          newOrderId,
          customerId,
          b_id,
          altDesc,
          altDue,
          firstOrderItem?.inventory_id || null,
          altUuid,
          firstOrderItem?.id || null,
          firstOrderItem?.size || null,
        ]
      );
      const createdAlt = altRes.rows?.[0];
      if (createdAlt) {
        await queueSyncOperation(tx, req, 'alteration', 'create', createdAlt.id, b_id, {
          ...createdAlt,
          order_offline_uuid: orderOfflineUuid,
        });
      }
    }

    return {
      orderId: newOrderId,
      customerId,
      branchId: b_id,
      branchInvoiceNumber: nextBranchInvoiceNumber,
      payment_method: finalPaymentMethod,
      payment_splits: cleanSplits,
      cash_amount: netCash,
      card_amount: p_card,
      wallet_amount: p_wallet,
      bank_transfer_amount: p_bank,
      customer_credit_amount: p_customer_credit,
      wallet_overpayment_amount: walletOverpayment,
      paid_amount: effectivePaid,
      change_amount: reportedChange,
      wallet_credit_added: walletOverpayment,
      customer_credit_used: p_customer_credit,
      customer_wallet_balance: customerWalletAfter,
    };
  });

  return {
    success: true,
    orderId: orderData.orderId,
    id: orderData.orderId,
    branch_id: orderData.branchId,
    branch_invoice_number: orderData.branchInvoiceNumber,
    customer_id: orderData.customerId,
    payment_method: orderData.payment_method,
    payment_splits: orderData.payment_splits,
    cash_amount: orderData.cash_amount,
    card_amount: orderData.card_amount,
    wallet_amount: orderData.wallet_amount,
    bank_transfer_amount: orderData.bank_transfer_amount,
    paid_amount: orderData.paid_amount,
    change_amount: orderData.change_amount,
    wallet_credit_added: orderData.wallet_credit_added,
    customer_credit_used: orderData.customer_credit_used,
    customer_wallet_balance: orderData.customer_wallet_balance,
    customer_credit_amount: orderData.customer_credit_amount,
    wallet_overpayment_amount: orderData.wallet_overpayment_amount,
  };
}

async function payRemaining(id, amount, paymentMethod, user, req) {
  const safeAmount = roundCurrency(Number(amount));
  if (!safeAmount || safeAmount <= 0) {
    const err = new Error('مبلغ الدفع غير صحيح');
    err.statusCode = 400;
    throw err;
  }

  const resolvedId = await resolveOrderId(db, id);
  if (!resolvedId) {
    const err = new Error('الطلب غير موجود');
    err.statusCode = 404;
    throw err;
  }

  return await db.transaction(async (tx) => {
    const { rows } = await tx.query(
      'SELECT id, customer_id, total_amount, paid_amount, branch_id, status, payment_method, cash_amount, card_amount, wallet_amount, bank_transfer_amount, COALESCE(customer_credit_amount, 0) AS customer_credit_amount, payment_splits, offline_uuid FROM orders WHERE id = $1 FOR UPDATE',
      [resolvedId]
    );
    if (rows.length === 0) {
      const err = new Error('الطلب غير موجود');
      err.statusCode = 404;
      throw err;
    }

    const order = rows[0];
    if (user) {
      const { validateBranchAccess } = require('../../middleware/branchScope.middleware');
      validateBranchAccess(user, order.branch_id);
    }

    if (order.status === 'returned') {
      const err = new Error('لا يمكن السداد لطلب تم إرجاعه');
      err.statusCode = 400;
      throw err;
    }

    const currentPaid = roundCurrency(Number(order.paid_amount || 0));
    const totalAmount = roundCurrency(Number(order.total_amount || 0));
    const remainingDue = roundCurrency(Math.max(0, totalAmount - currentPaid));

    if (remainingDue <= 0) {
      const err = new Error('تم سداد كامل قيمة الطلب بالفعل');
      err.statusCode = 400;
      throw err;
    }

    if (safeAmount > remainingDue) {
      const err = new Error('المبلغ المدفوع يتجاوز الباقي المستحق');
      err.statusCode = 400;
      throw err;
    }

    const newPaidAmount = roundCurrency(currentPaid + safeAmount);

    // Normalize payment method for remaining payment
    const normM = normalizePaymentMethod(paymentMethod || 'cash');

    let newCash = roundCurrency(Number(order.cash_amount || 0));
    let newCard = roundCurrency(Number(order.card_amount || 0));
    let newWallet = roundCurrency(Number(order.wallet_amount || 0));
    let newBank = roundCurrency(Number(order.bank_transfer_amount || 0));
    let newCustomerCredit = roundCurrency(Number(order.customer_credit_amount || 0));

    if (normM === 'cash') newCash = roundCurrency(newCash + safeAmount);
    else if (normM === 'card') newCard = roundCurrency(newCard + safeAmount);
    else if (normM === 'bank_transfer') newBank = roundCurrency(newBank + safeAmount);
    else if (normM === 'wallet') newWallet = roundCurrency(newWallet + safeAmount);
    else if (normM === 'customer_credit') {
      if (!order.customer_id) {
        const err = new Error('لا يمكن السداد من محفظة العميل لفاتورة بدون عميل مسجل');
        err.statusCode = 400;
        throw err;
      }
      newCustomerCredit = roundCurrency(newCustomerCredit + safeAmount);
    }

    let splits = [];
    if (Array.isArray(order.payment_splits)) {
      splits = [...order.payment_splits];
    } else if (typeof order.payment_splits === 'string' && order.payment_splits.trim()) {
      try { splits = JSON.parse(order.payment_splits); } catch {}
    }
    if (!Array.isArray(splits) || splits.length === 0) {
      const origMethod = order.payment_method || 'cash';
      if (currentPaid > 0 && origMethod !== 'debt') {
        splits.push({ method: origMethod, amount: currentPaid });
      }
    }
    splits.push({ method: normM, amount: safeAmount, date: new Date().toISOString(), type: 'remaining_payment' });

    // Determine final payment method name
    const distinctMethods = new Set();
    if (newCash > 0) distinctMethods.add('cash');
    if (newCard > 0) distinctMethods.add('card');
    if (newBank > 0) distinctMethods.add('bank_transfer');
    if (newWallet > 0) distinctMethods.add('wallet');
    if (newCustomerCredit > 0) distinctMethods.add('customer_credit');

    let newPaymentMethod = order.payment_method;
    if (distinctMethods.size > 1) {
      newPaymentMethod = 'split';
    } else if (distinctMethods.size === 1) {
      newPaymentMethod = Array.from(distinctMethods)[0];
    } else {
      newPaymentMethod = normM;
    }

    const splitsJson = splits.length > 0 ? JSON.stringify(splits) : null;

    await tx.query(
      `UPDATE orders 
       SET paid_amount = $1, 
           cash_amount = $2, 
           card_amount = $3, 
           wallet_amount = $4, 
           bank_transfer_amount = $5, 
           customer_credit_amount = $6,
           payment_splits = $7, 
           payment_method = $8 
       WHERE id = $9`,
      [newPaidAmount, newCash, newCard, newWallet, newBank, newCustomerCredit, splitsJson, newPaymentMethod, resolvedId]
    );

    const paymentOfflineUuid = newUuid();
    await tx.query(
      `INSERT INTO order_payments (order_id, amount, payment_method, payment_date, branch_id, seller_id, notes, offline_uuid)
       VALUES ($1, $2, $3, CURRENT_TIMESTAMP, $4, $5, $6, $7)`,
      [resolvedId, safeAmount, normM, order.branch_id, user?.employee_id || null, `سداد دفعة متبقية للطلب #${resolvedId}`, paymentOfflineUuid]
    );

    if (normM === 'customer_credit' && order.customer_id) {
      const debitTx = await applyWalletMutationPg(tx, {
        customerId: order.customer_id,
        type: 'payment',
        direction: 'debit',
        amount: safeAmount,
        paymentMethod: 'customer_credit',
        referenceType: 'order_payment',
        referenceId: resolvedId,
        referenceUuid: order.offline_uuid || null,
        branchId: order.branch_id,
        createdBy: user?.id || null,
        notes: `سداد متبقي فاتورة #${resolvedId} من رصيد المحفظة`,
      });
      if (debitTx) {
        await queueSyncOperation(tx, req, 'customer_wallet_transaction', 'create', debitTx.id, order.branch_id, debitTx);
      }
    }

    if (user) {
      await logActivity(
        user.id,
        user.username,
        'تسجيل دفعة متبقية',
        `تم دفع ${safeAmount} ج.م للطلب #${resolvedId} بـ (${normM}) (الإجمالي المدفوع: ${newPaidAmount} ج.م)`,
        'POS',
        order.branch_id
      );
    }

    await queueSyncOperation(tx, req, 'order', 'update', resolvedId, order.branch_id, {
      offline_uuid: order.offline_uuid,
      paid_amount: newPaidAmount,
      cash_amount: newCash,
      card_amount: newCard,
      wallet_amount: newWallet,
      bank_transfer_amount: newBank,
      customer_credit_amount: newCustomerCredit,
      payment_splits: splits,
      payment_method: newPaymentMethod,
      settled_payment_amount: safeAmount,
      settled_payment_method: normM,
      payment_offline_uuid: paymentOfflineUuid,
      seller_id: user?.employee_id || null,
    });

    return {
      message: 'تم تسجيل الدفعة بنجاح',
      newPaidAmount,
      remainingAmount: roundCurrency(totalAmount - newPaidAmount),
      payment_method: newPaymentMethod,
      cash_amount: newCash,
      bank_transfer_amount: newBank,
      card_amount: newCard,
      wallet_amount: newWallet,
      payment_splits: splits
    };
  });
}

async function getOrderDetails(id, user) {
  const resolvedId = await resolveOrderId(db, id);
  if (!resolvedId) {
    const err = new Error('الطلب غير موجود');
    err.statusCode = 404;
    throw err;
  }

  const { rows: orderRows } = await db.query(
    `SELECT o.*, c.name as customer_name, c.phone as customer_phone,
            b.name as branch_name, b.logo_url as branch_logo_url, b.phone as branch_phone, b.location as branch_location
     FROM orders o
     LEFT JOIN customers c ON o.customer_id = c.id
     LEFT JOIN branches b ON o.branch_id = b.id
     WHERE o.id = $1`,
    [resolvedId]
  );

  if (orderRows.length === 0) {
    const err = new Error('الطلب غير موجود');
    err.statusCode = 404;
    throw err;
  }

  const order = orderRows[0];
  if (user && !hasBranchAccess(user, order.branch_id)) {
    const err = new Error('Unauthorized');
    err.statusCode = 403;
    throw err;
  }

  const { rows: itemRows } = await db.query(
    `SELECT oi.*, i.name, i.barcode, i.category, i.size_cut, COALESCE(NULLIF(TRIM(oi.color), ''), i.color) as color,
            COALESCE(SUM(ret.returned_qty), 0)::int as returned_quantity
     FROM order_items oi
     LEFT JOIN inventory i ON oi.inventory_id = i.id
     LEFT JOIN (
       SELECT ri.inventory_id,
              LOWER(TRIM(COALESCE(ri.size, ''))) as size_key,
              LOWER(TRIM(COALESCE(ri.color, ''))) as color_key,
              COALESCE(SUM(ri.quantity), 0) as returned_qty
       FROM returns r
       JOIN return_items ri ON r.id = ri.return_id
       WHERE r.order_id = $1
       GROUP BY ri.inventory_id, LOWER(TRIM(COALESCE(ri.size, ''))), LOWER(TRIM(COALESCE(ri.color, '')))
     ) ret ON ret.inventory_id = oi.inventory_id
          AND (ret.size_key = '' OR ret.size_key = LOWER(TRIM(COALESCE(oi.size, ''))))
          AND (ret.color_key = '' OR COALESCE(NULLIF(TRIM(oi.color), ''), '') = '' OR ret.color_key = LOWER(TRIM(COALESCE(oi.color, ''))))
     WHERE oi.order_id = $1
     GROUP BY oi.id, i.name, i.barcode, i.category, i.size_cut, i.color`,
    [resolvedId]
  );

  const resultOrder = {
    ...order,
    payment_splits: typeof order.payment_splits === 'string' ? (() => { try { return JSON.parse(order.payment_splits); } catch { return null; } })() : order.payment_splits,
    items: itemRows,
  };
  await enrichOrdersWithVariantDetails(resultOrder);
  return resultOrder;
}

async function updateOrder(id, body, user, req = null) {
  const {
    items,
    invoice_discount,
    invoice_discount_type,
    total_amount,
    customer_id,
    customer_name,
    customer_phone,
    payment_method,
    seller_id,
    paid_amount,
    change_amount,
    invoice_edit_password,
  } = body || {};

  // SEC-02: Enforce invoice edit password verification or single-use approval token on backend (unless disabled)
  const authService = require('../auth/auth.service');
  const sensitiveService = require('../auth/sensitivePassword.service');
  const invoiceEditDisabled = await sensitiveService.isPasswordDisabled('invoice_edit');
  if (!invoiceEditDisabled) {
    if (!user || user.role !== 'admin') {
      const approvalToken = body?.approval_token;
      if (approvalToken) {
        sensitiveService.consumeApprovalToken(approvalToken, {
          op: 'invoice_edit',
          user,
          resourceId: id,
          branchId: user?.branch_id,
        });
      } else if (invoice_edit_password) {
        const isValidPassword = await authService.verifyInvoiceEditPassword(invoice_edit_password);
        if (!isValidPassword) {
          const err = new Error('كلمة مرور تعديل الفاتورة غير صحيحة');
          err.statusCode = 403;
          throw err;
        }
      } else {
        const err = new Error('كلمة مرور تعديل الفاتورة مطلوبة أو رمز الموافقة مطلوب');
        err.statusCode = 403;
        throw err;
      }
    } else if (invoice_edit_password) {
      const isValidPassword = await authService.verifyInvoiceEditPassword(invoice_edit_password);
      if (!isValidPassword) {
        const err = new Error('كلمة مرور تعديل الفاتورة غير صحيحة');
        err.statusCode = 403;
        throw err;
      }
    }
  }

  if (!items || !Array.isArray(items) || items.length === 0) {
    const err = new Error('يجب إضافة منتج واحد على الأقل');
    err.statusCode = 400;
    throw err;
  }

  const resolvedId = await resolveOrderId(db, id);
  if (!resolvedId) {
    const err = new Error('الطلب غير موجود');
    err.statusCode = 404;
    throw err;
  }

  let currentOrder = null;
  let editAuditDetails = null;
  await db.transaction(async (tx) => {
    // 1. Read & lock order inside transaction
    const { rows: orderRows } = await tx.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [resolvedId]);
    if (orderRows.length === 0) {
      const err = new Error('الطلب غير موجود');
      err.statusCode = 404;
      throw err;
    }

    currentOrder = orderRows[0];
    const { validateBranchAccess } = require('../../middleware/branchScope.middleware');
    if (user) {
      validateBranchAccess(user, currentOrder.branch_id);
    }

    if (currentOrder.status === 'returned') {
      const err = new Error('لا يمكن تعديل فاتورة تم إرجاعها');
      err.statusCode = 400;
      throw err;
    }

    const branchId = currentOrder.branch_id;

    // 2. Fetch current items to determine delta
    const { rows: currentItems } = await tx.query('SELECT * FROM order_items WHERE order_id = $1', [resolvedId]);

    const oldQtyMap = new Map();
    const makeVariantKey = (id, size, color) => `${id}::${(size || '').trim().toLowerCase()}::${(color || '').trim().toLowerCase()}`;
    const variantMap = new Map();

    for (const oldItem of currentItems) {
      const iId = Number(oldItem.inventory_id);
      oldQtyMap.set(iId, (oldQtyMap.get(iId) || 0) + Number(oldItem.quantity));

      const vKey = makeVariantKey(iId, oldItem.size, oldItem.color);
      const existing = variantMap.get(vKey) || { itemId: iId, size: oldItem.size || null, color: oldItem.color || null, oldQ: 0, newQ: 0 };
      existing.oldQ += Number(oldItem.quantity || 0);
      variantMap.set(vKey, existing);
    }

    const newQtyMap = new Map();
    for (const newItem of items) {
      const iId = Number(newItem.id ?? newItem.inventory_id);
      const qty = parsePositiveInt(newItem.quantity, 'quantity');
      newQtyMap.set(iId, (newQtyMap.get(iId) || 0) + qty);

      const vKey = makeVariantKey(iId, newItem.size, newItem.color);
      const existing = variantMap.get(vKey) || { itemId: iId, size: newItem.size || null, color: newItem.color || null, oldQ: 0, newQ: 0 };
      existing.newQ += qty;
      variantMap.set(vKey, existing);
    }

    // Combine all unique item IDs and pre-sort ascending to prevent deadlocks
    const allItemIds = Array.from(new Set([...oldQtyMap.keys(), ...newQtyMap.keys()])).sort((a, b) => a - b);

    // Lock global inventory and branch inventory in ascending order
    const canonicalProducts = new Map();
    for (const itemId of allItemIds) {
      const globalRes = await tx.query(
        'SELECT id, name, barcode, price, stock_level FROM inventory WHERE id = $1 FOR UPDATE',
        [itemId]
      );
      if (globalRes.rows.length === 0) {
        const err = new Error(`المنتج #${itemId} غير موجود`);
        err.statusCode = 404;
        throw err;
      }
      canonicalProducts.set(itemId, globalRes.rows[0]);

      const branchRes = await tx.query(
        'SELECT stock_level FROM inventory_branches WHERE inventory_id = $1 AND branch_id = $2 FOR UPDATE',
        [itemId, branchId]
      );
      if (branchRes.rows.length === 0) {
        const err = new Error(`سجل مخزون الفرع غير موجود للمنتج #${itemId}`);
        err.statusCode = 400;
        throw err;
      }

      const oldQ = oldQtyMap.get(itemId) || 0;
      const newQ = newQtyMap.get(itemId) || 0;
      const diff = newQ - oldQ; // diff > 0 requires additional stock

      if (diff > 0) {
        if (Number(branchRes.rows[0].stock_level) < diff) {
          const err = new Error(`المخزون غير كافي للمنتج "${globalRes.rows[0].name}" بالفرع`);
          err.statusCode = 400;
          throw err;
        }
        if (Number(globalRes.rows[0].stock_level) < diff) {
          const err = new Error(`المخزون العام غير كافي للمنتج "${globalRes.rows[0].name}"`);
          err.statusCode = 400;
          throw err;
        }
      }
    }

    // Apply stock delta adjustments atomically per variant
    const variantEntries = Array.from(variantMap.values()).sort((a, b) => a.itemId - b.itemId);
    for (const v of variantEntries) {
      const diff = v.newQ - v.oldQ;
      if (diff !== 0) {
        await adjustInventoryStock(tx, {
          inventoryId: v.itemId,
          branchId,
          quantityDelta: -diff,
          size: v.size,
          color: v.color,
        });
      }
    }

    // Recalculate line prices and total amount using canonical database prices (anti-tampering)
    let calculatedSubtotal = 0;
    const processedNewItems = [];

    for (const item of items) {
      const itemId = Number(item.id ?? item.inventory_id);
      const qty = parsePositiveInt(item.quantity, 'quantity');
      const canonicalPrice = roundCurrency(Number(canonicalProducts.get(itemId).price || 0));

      const discountVal = Math.max(0, Number(item.discount || 0));
      const discountType = item.discount_type || 'amount';
      const isPercent = discountType === 'percent' || discountType === 'percentage';
      let lineDiscount = 0;
      if (discountVal > 0) {
        if (isPercent) {
          lineDiscount = roundCurrency((canonicalPrice * qty) * (discountVal / 100));
        } else {
          lineDiscount = Math.min(roundCurrency(canonicalPrice * qty), roundCurrency(discountVal));
        }
      }
      const lineNet = Math.max(0, roundCurrency((canonicalPrice * qty) - lineDiscount));
      calculatedSubtotal = roundCurrency(calculatedSubtotal + lineNet);

      const canonicalProd = canonicalProducts.get(itemId);
      processedNewItems.push({
        inventory_id: itemId,
        barcode: item.barcode || canonicalProd?.barcode || null,
        name: canonicalProd?.name || item.name || null,
        quantity: qty,
        price_at_time: canonicalPrice,
        discount: discountVal,
        discount_type: discountType,
        size: String(item.size || item.size_cut || '').trim() || null,
        color: String(item.color || item.color_name || '').trim() || null,
      });
    }

    const invDiscountVal = Math.max(0, Number(invoice_discount || 0));
    const invDiscountType = invoice_discount_type || 'amount';
    const isInvPercent = invDiscountType === 'percent' || invDiscountType === 'percentage';
    let invoiceDiscountAmount = 0;
    if (invDiscountVal > 0) {
      if (isInvPercent) {
        invoiceDiscountAmount = roundCurrency(calculatedSubtotal * (invDiscountVal / 100));
      } else {
        invoiceDiscountAmount = Math.min(calculatedSubtotal, roundCurrency(invDiscountVal));
      }
    }

    const recalculatedTotal = Math.max(0, roundCurrency(calculatedSubtotal - invoiceDiscountAmount));

    // Handle customer update / creation
    let finalCustomerId = customer_id || currentOrder.customer_id;
    if (customer_name && customer_phone) {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`customer-phone:${customer_phone}`]);
      const { rows: existingCustomer } = await tx.query(
        'SELECT id FROM customers WHERE phone = $1 AND branch_id = $2 FOR UPDATE',
        [customer_phone, branchId]
      );

      if (existingCustomer.length > 0) {
        finalCustomerId = existingCustomer[0].id;
        await tx.query(
          'UPDATE customers SET name = $1 WHERE id = $2',
          [customer_name, finalCustomerId]
        );
      } else if (finalCustomerId) {
        await tx.query(
          'UPDATE customers SET name = $1, phone = $2 WHERE id = $3',
          [customer_name, customer_phone, finalCustomerId]
        );
      } else {
        const initials = getInitialsFromName(customer_name);
        const customerOfflineUuid = newUuid();
        try {
          const { rows: newCustomer } = await tx.query(
            `INSERT INTO customers (name, initials, phone, join_date, total_spent, status, branch_id, offline_uuid) 
             VALUES ($1, $2, $3, ${CAIRO_DATE_SQL}, 0, 'نشط', $4, $5) RETURNING id`,
            [customer_name, initials, customer_phone, branchId, customerOfflineUuid]
          );
          finalCustomerId = newCustomer[0].id;
        } catch (insertErr) {
          const retryCust = await tx.query('SELECT id FROM customers WHERE phone = $1 AND branch_id = $2 FOR UPDATE', [customer_phone, branchId]);
          if (retryCust.rows.length) {
            finalCustomerId = retryCust.rows[0].id;
          } else {
            throw insertErr;
          }
        }
      }
    }

    // Adjust customer total_spent properly (handling customer reassignment or total change)
    const oldCustomerId = currentOrder.customer_id;
    if (finalCustomerId && oldCustomerId && Number(finalCustomerId) !== Number(oldCustomerId)) {
      await tx.query('UPDATE customers SET total_spent = GREATEST(0, total_spent - $1) WHERE id = $2', [currentOrder.total_amount || 0, oldCustomerId]);
      await tx.query('UPDATE customers SET total_spent = total_spent + $1 WHERE id = $2', [recalculatedTotal, finalCustomerId]);
    } else if (finalCustomerId) {
      const orderTotalDiff = roundCurrency(recalculatedTotal - Number(currentOrder.total_amount || 0));
      if (orderTotalDiff !== 0) {
        await tx.query(
          'UPDATE customers SET total_spent = GREATEST(0, total_spent + $1) WHERE id = $2',
          [orderTotalDiff, finalCustomerId]
        );
      }
    }

    // Calculate method breakdowns & splits if provided, otherwise preserve or update from payment_method
    let cleanSplits = null;
    let p_cash = 0;
    let p_card = 0;
    let p_wallet = 0;
    let p_bank = 0;
    let finalPaymentMethod = payment_method || currentOrder.payment_method || 'cash';

    if (Array.isArray(body?.payment_splits)) {
      cleanSplits = body.payment_splits;
    } else if (typeof body?.payment_splits === 'string' && body.payment_splits.trim()) {
      try { cleanSplits = JSON.parse(body.payment_splits); } catch {}
    }

    const rawPaid = Math.max(0, roundCurrency(Number(paid_amount !== undefined ? paid_amount : (currentOrder.paid_amount || 0))));

    if (Array.isArray(cleanSplits) && cleanSplits.length > 0) {
      cleanSplits = cleanSplits
        .map((s) => ({ method: normalizePaymentMethod(s.method), amount: roundCurrency(Math.max(0, Number(s.amount || 0))) }))
        .filter((s) => s.amount > 0);
      for (const s of cleanSplits) {
        if (s.method === 'cash') p_cash = roundCurrency(p_cash + s.amount);
        else if (s.method === 'card') p_card = roundCurrency(p_card + s.amount);
        else if (s.method === 'bank_transfer') p_bank = roundCurrency(p_bank + s.amount);
        else if (s.method === 'wallet') p_wallet = roundCurrency(p_wallet + s.amount);
      }
      if (cleanSplits.length > 1) finalPaymentMethod = 'split';
      else if (cleanSplits.length === 1) finalPaymentMethod = cleanSplits[0].method;
    } else {
      const normM = normalizePaymentMethod(finalPaymentMethod);
      finalPaymentMethod = normM;
      if (normM === 'cash') { p_cash = rawPaid; }
      else if (normM === 'card') { p_card = rawPaid; }
      else if (normM === 'bank_transfer') { p_bank = rawPaid; }
      else if (normM === 'wallet') { p_wallet = rawPaid; }
      else if (normM === 'debt') {
        finalPaymentMethod = 'debt';
        p_cash = roundCurrency(Math.min(rawPaid, recalculatedTotal));
      }
    }

    const effectivePaid = cleanSplits && cleanSplits.length > 0
      ? roundCurrency(p_cash + p_card + p_wallet + p_bank)
      : rawPaid;
    const safeChange = roundCurrency(Math.max(0, effectivePaid - recalculatedTotal));
    if (cleanSplits && cleanSplits.length > 0) {
      if (safeChange > 0 && safeChange > p_cash) {
        const err = new Error('لا يمكن صرف باقي نقدي يتجاوز المبلغ النقدي المستلم');
        err.statusCode = 400;
        throw err;
      }
    } else if (finalPaymentMethod !== 'cash' && safeChange > 0) {
      const err = new Error('لا يمكن صرف باقي نقدي لعمليات الدفع غير النقدية');
      err.statusCode = 400;
      throw err;
    }
    const netCash = roundCurrency(Math.max(0, p_cash - safeChange));
    const netPaid = roundCurrency(Math.min(effectivePaid, recalculatedTotal));
    const splitsJson = cleanSplits && cleanSplits.length > 1 ? JSON.stringify(cleanSplits) : null;

    // Update order record
    await tx.query(
      `UPDATE orders 
       SET total_amount = $1, 
           invoice_discount = $2, 
           invoice_discount_type = $3,
           customer_id = $4,
           payment_method = $5,
           seller_id = COALESCE($6, seller_id),
           paid_amount = $7,
           change_amount = $8,
           cash_amount = $9,
           card_amount = $10,
           wallet_amount = $11,
           bank_transfer_amount = $12,
           payment_splits = $13
       WHERE id = $14`,
      [
        recalculatedTotal,
        invDiscountVal,
        invDiscountType,
        finalCustomerId,
        finalPaymentMethod,
        seller_id || null,
        netPaid,
        safeChange,
        netCash,
        p_card,
        p_wallet,
        p_bank,
        splitsJson,
        resolvedId,
      ]
    );

    // Delete old items and insert updated items
    await tx.query('DELETE FROM order_items WHERE order_id = $1', [resolvedId]);

    for (const item of processedNewItems) {
      await tx.query(
        `INSERT INTO order_items (order_id, inventory_id, quantity, price_at_time, discount, discount_type, size, color) 
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [resolvedId, item.inventory_id, item.quantity, item.price_at_time, item.discount, item.discount_type, item.size || null, item.color || null]
      );
    }

    await queueSyncOperation(tx, req, 'order', 'edit_order', resolvedId, branchId, {
      id: resolvedId,
      offline_uuid: currentOrder.offline_uuid,
      branch_id: branchId,
      total_amount: recalculatedTotal,
      invoice_discount: invDiscountVal,
      invoice_discount_type: invDiscountType,
      customer_id: finalCustomerId,
      customer_name: customer_name || null,
      customer_phone: customer_phone || null,
      payment_method: finalPaymentMethod,
      seller_id: seller_id || currentOrder.seller_id || null,
      paid_amount: netPaid,
      change_amount: safeChange,
      cash_amount: netCash,
      card_amount: p_card,
      wallet_amount: p_wallet,
      bank_transfer_amount: p_bank,
      payment_splits: cleanSplits && cleanSplits.length > 1 ? cleanSplits : null,
      items: processedNewItems,
    });

    editAuditDetails = {
      old_total: Number(currentOrder.total_amount || 0),
      new_total: recalculatedTotal,
      old_paid: Number(currentOrder.paid_amount || 0),
      new_paid: netPaid,
      old_payment_method: currentOrder.payment_method || null,
      new_payment_method: finalPaymentMethod,
      old_seller_id: currentOrder.seller_id || null,
      new_seller_id: seller_id || currentOrder.seller_id || null,
      items_count: processedNewItems.length,
    };
  });

  const auditService = require('../audit/audit.service');
  await auditService.log({
    userId: user?.id,
    username: user?.username,
    action: 'order_update',
    resourceType: 'order',
    resourceId: resolvedId,
    branchId: currentOrder.branch_id,
    outcome: 'success',
    details: editAuditDetails,
  });

  return { message: 'تم تحديث الفاتورة بنجاح' };
}

async function searchOrders(queryStr, branchId, user) {
  // If query looks like an offline invoice (OFF-xxxx) or direct UUID, search by offline_uuid
  const trimmed = typeof queryStr === 'string' ? queryStr.trim() : '';
  const isOff = trimmed.toUpperCase().startsWith('OFF-');
  const isDirectUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed);
  if (isOff || isDirectUuid) {
    const offlinePart = isOff ? trimmed.slice(4) : trimmed;
    const offParams = isDirectUuid ? [offlinePart] : [offlinePart + '%', trimmed + '%'];
    const offWhere = [
      isDirectUuid ? `o.offline_uuid::text = $1` : `(o.offline_uuid::text LIKE $1 OR o.offline_uuid::text LIKE $2)`,
      `COALESCE(o.order_source, 'cashier') IN ('cashier', 'pos', 'rental_sale')`,
    ];

    if (user && user.role !== 'admin') {
      const { getUserAuthorizedBranchIds } = require('../../middleware/branchScope.middleware');
      const authIds = getUserAuthorizedBranchIds(user);
      if (authIds !== null) {
        if (branchId && branchId !== 'all') {
          if (!authIds.includes(Number(branchId))) {
            const err = new Error('غير مصرح لك بالوصول إلى هذا الفرع');
            err.statusCode = 403;
            throw err;
          }
          offParams.push(branchId);
          offWhere.push(`o.branch_id = $${offParams.length}`);
        } else {
          offParams.push(authIds);
          offWhere.push(`o.branch_id = ANY($${offParams.length})`);
        }
      }
    } else if (branchId && branchId !== 'all') {
      offParams.push(branchId);
      offWhere.push(`o.branch_id = $${offParams.length}`);
    }

    const { rows } = await db.query(
      `SELECT o.*, c.name as customer_name, c.phone as customer_phone, b.name as branch_name,
              b.logo_url as branch_logo_url, b.phone as branch_phone, b.location as branch_location,
              json_agg(json_build_object(
                'id', i.id,
                'order_item_id', oi.id,
                'inventory_id', oi.inventory_id,
                'name', i.name,
                'category', i.category,
                'barcode', i.barcode,
                'color', COALESCE(NULLIF(TRIM(oi.color), ''), i.color),
                'size', COALESCE(oi.size, i.size_cut),
                'image_url', i.image_url,
                'quantity', oi.quantity, 
                'price_at_time', oi.price_at_time,
                'discount', oi.discount,
                'discount_type', oi.discount_type
              )) as items
       FROM orders o
       LEFT JOIN customers c ON o.customer_id = c.id
       LEFT JOIN branches b ON o.branch_id = b.id
       LEFT JOIN order_items oi ON o.id = oi.order_id
       LEFT JOIN inventory i ON oi.inventory_id = i.id
       WHERE ${offWhere.join(' AND ')}
       GROUP BY o.id, c.name, c.phone, b.name, b.logo_url, b.phone, b.location
       ORDER BY o.order_date DESC
       LIMIT 50`,
      offParams
    );
    const parsedRows = (rows || []).map((r) => ({
      ...r,
      items: typeof r.items === 'string' ? (() => { try { return JSON.parse(r.items); } catch { return []; } })() : (Array.isArray(r.items) ? r.items : []),
      payment_splits: typeof r.payment_splits === 'string' ? (() => { try { return JSON.parse(r.payment_splits); } catch { return null; } })() : r.payment_splits,
    }));
    return enrichOrdersWithVariantDetails(parsedRows);
  }

  const cleanQuery = typeof queryStr === 'string' ? queryStr.replace(/^cashier-/i, '').replace(/^rent#/i, '').replace(/^#/i, '').trim() : String(queryStr || '');
  const params = [cleanQuery, likePattern(cleanQuery), likePattern(cleanQuery)];
  const where = [
    `(o.id::text = $1 OR o.branch_invoice_number::text = $1 OR o.offline_uuid::text = $1 OR c.name ILIKE $2 OR c.phone LIKE $3)`,
    `COALESCE(o.order_source, 'cashier') IN ('cashier', 'pos', 'rental_sale')`,
  ];

  if (user && user.role !== 'admin') {
    const { getUserAuthorizedBranchIds } = require('../../middleware/branchScope.middleware');
    const authIds = getUserAuthorizedBranchIds(user);
    if (authIds !== null) {
      if (branchId && branchId !== 'all') {
        if (!authIds.includes(Number(branchId))) {
          const err = new Error('غير مصرح لك بالوصول إلى هذا الفرع');
          err.statusCode = 403;
          throw err;
        }
        params.push(branchId);
        where.push(`o.branch_id = $${params.length}`);
      } else {
        params.push(authIds);
        where.push(`o.branch_id = ANY($${params.length})`);
      }
    }
  } else if (branchId && branchId !== 'all') {
    params.push(branchId);
    where.push(`o.branch_id = $${params.length}`);
  }

  const { rows } = await db.query(
    `SELECT o.*, c.name as customer_name, c.phone as customer_phone, b.name as branch_name,
            b.logo_url as branch_logo_url, b.phone as branch_phone, b.location as branch_location,
            json_agg(json_build_object(
              'id', i.id,
              'order_item_id', oi.id,
              'inventory_id', oi.inventory_id,
              'name', i.name,
              'category', i.category,
               'barcode', i.barcode,
               'color', COALESCE(NULLIF(TRIM(oi.color), ''), i.color),
               'size', COALESCE(oi.size, i.size_cut),
               'image_url', i.image_url,
               'quantity', oi.quantity, 
               'price_at_time', oi.price_at_time,
               'discount', oi.discount,
               'discount_type', oi.discount_type
            )) as items
     FROM orders o
     LEFT JOIN customers c ON o.customer_id = c.id
     LEFT JOIN branches b ON o.branch_id = b.id
     LEFT JOIN order_items oi ON o.id = oi.order_id
     LEFT JOIN inventory i ON oi.inventory_id = i.id
     WHERE ${where.join(' AND ')}
     GROUP BY o.id, c.name, c.phone, b.name, b.logo_url, b.phone, b.location
     ORDER BY o.order_date DESC
     LIMIT 10`,
    params
  );
  const parsedRows = (rows || []).map((r) => ({
    ...r,
    items: typeof r.items === 'string' ? (() => { try { return JSON.parse(r.items); } catch { return []; } })() : (Array.isArray(r.items) ? r.items : []),
    payment_splits: typeof r.payment_splits === 'string' ? (() => { try { return JSON.parse(r.payment_splits); } catch { return null; } })() : r.payment_splits,
  }));
  return enrichOrdersWithVariantDetails(parsedRows);
}

async function createReturn(body, user, req) {
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (_) { body = {}; }
  }
  let { order_id, items, total_return_amount, branch_id, seller_id, offline_uuid, refund_method } = body || {};
  if (typeof items === 'string') {
    try { items = JSON.parse(items); } catch (_) { items = []; }
  }
  const normRefundMethod = refund_method ? normalizePaymentMethod(refund_method) : 'cash';
  const returnOfflineUuid = newUuid(offline_uuid);

  if (!Array.isArray(items) || items.length === 0) {
    const err = new Error('يجب اختيار صنف واحد على الأقل لإتمام المرتجع');
    err.statusCode = 400;
    throw err;
  }

  // Server mode: reject if database is unavailable
  if (!config.IS_BRANCH_MODE && !(await db.isPrimaryDbAvailable())) {
    const err = new Error('قاعدة البيانات غير متاحة حالياً. يرجى المحاولة بعد قليل.');
    err.statusCode = 503;
    err.retry_after = 30;
    err.code = 'DB_UNAVAILABLE';
    throw err;
  }

  // Resolve offline order IDs (OFF-xxxx) to real database IDs
  const resolvedOrderId = await resolveOrderId(db, order_id);
  if (!resolvedOrderId) {
    const err = new Error('Order not found');
    err.statusCode = 404;
    throw err;
  }
  order_id = resolvedOrderId;

  const returnData = await db.transaction(async (tx) => {
    // 1. Read & lock order inside transaction
    const orderRes = await tx.query(
      'SELECT id, branch_id, seller_id, customer_id, total_amount, status, invoice_discount, invoice_discount_type, offline_uuid FROM orders WHERE id = $1 FOR UPDATE',
      [order_id]
    );
    if (orderRes.rows.length === 0) {
      const err = new Error('Order not found');
      err.statusCode = 404;
      throw err;
    }

    const orderRow = orderRes.rows[0];
    if (orderRow.status === 'returned') {
      const err = new Error('هذا الطلب تم إرجاعه بالكامل بالفعل');
      err.statusCode = 400;
      throw err;
    }

    const orderBranchId = orderRow.branch_id;
    const { validateBranchAccess } = require('../../middleware/branchScope.middleware');
    if (user) {
      validateBranchAccess(user, orderBranchId);
    }

    branch_id = orderBranchId;
    let s_id = seller_id === '' || seller_id === undefined ? null : seller_id;
    if (!s_id) {
      s_id = orderRow.seller_id || null;
    }

    // 2. Fetch original order items to validate return quantities and prices
    const { rows: originalOrderItems } = await tx.query(
      `SELECT oi.id AS order_item_id, oi.inventory_id, oi.quantity, oi.price_at_time, oi.discount, oi.discount_type, oi.size, oi.color,
              i.barcode, i.name
       FROM order_items oi
       LEFT JOIN inventory i ON i.id = oi.inventory_id
       WHERE oi.order_id = $1`,
      [order_id]
    );
    const makeReturnVariantKey = (invId, size, color) =>
      `${Number(invId)}::${String(size || '').trim().toLowerCase()}::${String(color || '').trim().toLowerCase()}`;

    const origVariantMap = new Map();
    const origByItemIdMap = new Map();
    const origByOrderItemIdMap = new Map();
    let totalOriginalQty = 0;
    for (const oi of originalOrderItems) {
      const orderItemId = oi.order_item_id != null ? Number(oi.order_item_id) : null;
      const invId = Number(oi.inventory_id);
      const q = Number(oi.quantity || 0);
      totalOriginalQty += q;

      if (orderItemId !== null && Number.isFinite(orderItemId)) {
        origByOrderItemIdMap.set(orderItemId, { ...oi, quantity: q });
      }

      const vKey = makeReturnVariantKey(invId, oi.size, oi.color);
      if (origVariantMap.has(vKey)) {
        const ex = origVariantMap.get(vKey);
        ex.quantity += q;
      } else {
        origVariantMap.set(vKey, { ...oi, quantity: q });
      }

      if (origByItemIdMap.has(invId)) {
        const exById = origByItemIdMap.get(invId);
        exById.quantity += q;
      } else {
        origByItemIdMap.set(invId, { ...oi, quantity: q });
      }
    }

    // Fetch prior returns on this order to prevent double/over returns
    const { rows: priorReturnRows } = await tx.query(
      `SELECT ri.inventory_id, COALESCE(ri.size, '') AS size, COALESCE(ri.color, '') AS color,
              COALESCE(SUM(ri.quantity), 0)::int as returned_qty
       FROM returns r
       JOIN return_items ri ON r.id = ri.return_id
       WHERE r.order_id = $1
       GROUP BY ri.inventory_id, COALESCE(ri.size, ''), COALESCE(ri.color, '')`,
      [order_id]
    );
    const priorReturnVariantMap = new Map();
    const priorReturnByItemMap = new Map();
    let totalPriorReturnedQty = 0;
    for (const pr of priorReturnRows) {
      const q = Number(pr.returned_qty || 0);
      const invId = Number(pr.inventory_id);
      const vk = makeReturnVariantKey(invId, pr.size, pr.color);
      priorReturnVariantMap.set(vk, (priorReturnVariantMap.get(vk) || 0) + q);
      priorReturnByItemMap.set(invId, (priorReturnByItemMap.get(invId) || 0) + q);
      totalPriorReturnedQty += q;
    }

    if (totalPriorReturnedQty >= totalOriginalQty) {
      const err = new Error('هذا الطلب تم إرجاعه بالكامل بالفعل');
      err.statusCode = 400;
      throw err;
    }

    // Check prior refunded amounts
    const { rows: priorReturnAmountRows } = await tx.query(
      'SELECT COALESCE(SUM(total_return_amount), 0)::numeric as total_refunded FROM returns WHERE order_id = $1',
      [order_id]
    );
    const alreadyRefunded = roundCurrency(Number(priorReturnAmountRows[0]?.total_refunded || 0));
    const remainingOrderTotal = Math.max(0, roundCurrency(Number(orderRow.total_amount || 0) - alreadyRefunded));

    if (remainingOrderTotal <= 0) {
      const err = new Error('هذا الطلب تم استرداد مبلغه بالكامل بالفعل');
      err.statusCode = 400;
      throw err;
    }

    // Calculate total net before invoice discount across original order items
    let orderOriginalNetSubtotal = 0;
    const itemLineNets = new Map();
    const variantLineNets = new Map();
    const orderItemLineNets = new Map();
    for (const oi of originalOrderItems) {
      const oPrice = roundCurrency(Number(oi.price_at_time || 0));
      const oQty = Math.max(1, Number(oi.quantity || 1));
      const dVal = Math.max(0, Number(oi.discount || 0));
      const dType = oi.discount_type || 'amount';
      const isP = dType === 'percent' || dType === 'percentage';
      let lDisc = 0;
      if (dVal > 0) {
        lDisc = isP ? roundCurrency((oPrice * oQty) * (dVal / 100)) : Math.min(roundCurrency(oPrice * oQty), roundCurrency(dVal));
      }
      const lNet = Math.max(0, roundCurrency((oPrice * oQty) - lDisc));
      const orderItemId = oi.order_item_id != null ? Number(oi.order_item_id) : null;
      const invId = Number(oi.inventory_id);
      const vk = makeReturnVariantKey(invId, oi.size, oi.color);
      if (orderItemId !== null && Number.isFinite(orderItemId)) {
        orderItemLineNets.set(orderItemId, lNet);
      }
      itemLineNets.set(invId, roundCurrency((itemLineNets.get(invId) || 0) + lNet));
      variantLineNets.set(vk, roundCurrency((variantLineNets.get(vk) || 0) + lNet));
      orderOriginalNetSubtotal = roundCurrency(orderOriginalNetSubtotal + lNet);
    }

    const invDiscVal = Math.max(0, Number(orderRow.invoice_discount || 0));
    const invDiscType = orderRow.invoice_discount_type || 'amount';
    const isInvP = invDiscType === 'percent' || invDiscType === 'percentage';
    let invDiscAmount = 0;
    if (invDiscVal > 0) {
      invDiscAmount = isInvP ? roundCurrency(orderOriginalNetSubtotal * (invDiscVal / 100)) : Math.min(orderOriginalNetSubtotal, roundCurrency(invDiscVal));
    }
    const invDiscRatio = orderOriginalNetSubtotal > 0 ? (invDiscAmount / orderOriginalNetSubtotal) : 0;

    // Pre-sort items by resolved inventory_id ascending to prevent deadlocks
    const sortedReturnItems = [...items].sort((a, b) => {
      const aOi = a.order_item_id != null ? origByOrderItemIdMap.get(Number(a.order_item_id)) : null;
      const bOi = b.order_item_id != null ? origByOrderItemIdMap.get(Number(b.order_item_id)) : null;
      const aInv = Number(aOi?.inventory_id ?? a.inventory_id ?? a.id);
      const bInv = Number(bOi?.inventory_id ?? b.inventory_id ?? b.id);
      return aInv - bInv;
    });

    let calculatedReturnTotal = 0;
    let currentReturnQty = 0;
    const validatedReturnItems = [];
    const batchReturnedByItem = new Map();
    const batchReturnedByVariant = new Map();
    const batchReturnedByOrderItem = new Map();

    for (const item of sortedReturnItems) {
      const reqOrderItemId = item.order_item_id != null && item.order_item_id !== '' ? Number(item.order_item_id) : null;
      const matchedByOrderItem = reqOrderItemId !== null && Number.isFinite(reqOrderItemId)
        ? origByOrderItemIdMap.get(reqOrderItemId)
        : null;
      const fallbackItemId = Number(item.inventory_id ?? item.id);
      const itemId = matchedByOrderItem ? Number(matchedByOrderItem.inventory_id) : fallbackItemId;
      const qty = parsePositiveInt(item.quantity, 'quantity');
      const reqSize = String(item.size || '').trim();
      const reqColor = String(item.color || item.color_name || '').trim();
      const exactKey = makeReturnVariantKey(itemId, reqSize, reqColor);
      const exactOrig = origVariantMap.get(exactKey);
      const sizeOnlyOrig = !exactOrig
        ? Array.from(origVariantMap.values()).find((o) => Number(o.inventory_id) === itemId && String(o.size || '').trim().toLowerCase() === reqSize.toLowerCase())
        : null;
      const fallbackOrig = origByItemIdMap.get(itemId);
      const origItem = matchedByOrderItem || exactOrig || sizeOnlyOrig || fallbackOrig;
      if (!origItem) {
        const err = new Error(`الصنف #${itemId} غير موجود في الفاتورة الأصلية`);
        err.statusCode = 400;
        throw err;
      }

      const useVariantKey = matchedByOrderItem
        ? makeReturnVariantKey(itemId, matchedByOrderItem.size, matchedByOrderItem.color)
        : (exactOrig ? exactKey : (sizeOnlyOrig ? makeReturnVariantKey(itemId, sizeOnlyOrig.size, sizeOnlyOrig.color) : null));
      const origQty = Number(origItem.quantity || 0);

      let remainingReturnable;
      if (matchedByOrderItem) {
        const lineRemaining = origQty - (batchReturnedByOrderItem.get(reqOrderItemId) || 0);
        const variantOrigQty = Number(origVariantMap.get(useVariantKey)?.quantity || origQty);
        const variantAlreadyReturned = (priorReturnVariantMap.get(useVariantKey) || 0) + (batchReturnedByVariant.get(useVariantKey) || 0);
        const variantRemaining = variantOrigQty - variantAlreadyReturned;
        remainingReturnable = Math.min(lineRemaining, variantRemaining);
      } else {
        const alreadyReturned = useVariantKey
          ? ((priorReturnVariantMap.get(useVariantKey) || 0) + (batchReturnedByVariant.get(useVariantKey) || 0))
          : ((priorReturnByItemMap.get(itemId) || 0) + (batchReturnedByItem.get(itemId) || 0));
        remainingReturnable = origQty - alreadyReturned;
      }

      if (remainingReturnable <= 0) {
        const err = new Error(`الصنف #${itemId} تم إرجاعه بالكامل بالفعل`);
        err.statusCode = 400;
        throw err;
      }
      if (qty > remainingReturnable) {
        const err = new Error(`الكمية المرتجعة للصنف #${itemId} (${qty}) أكبر من الكمية المتبقية (${remainingReturnable})`);
        err.statusCode = 400;
        throw err;
      }
      if (matchedByOrderItem) {
        batchReturnedByOrderItem.set(reqOrderItemId, (batchReturnedByOrderItem.get(reqOrderItemId) || 0) + qty);
      }
      batchReturnedByItem.set(itemId, (batchReturnedByItem.get(itemId) || 0) + qty);
      if (useVariantKey) {
        batchReturnedByVariant.set(useVariantKey, (batchReturnedByVariant.get(useVariantKey) || 0) + qty);
      }

      const origPrice = roundCurrency(Number(origItem.price_at_time || 0));
      const itemLineNet = matchedByOrderItem
        ? (orderItemLineNets.get(reqOrderItemId) ?? itemLineNets.get(itemId) ?? 0)
        : (useVariantKey ? (variantLineNets.get(useVariantKey) || itemLineNets.get(itemId) || 0) : (itemLineNets.get(itemId) || 0));
      const itemInvDiscShare = roundCurrency(itemLineNet * invDiscRatio);
      const itemEffectiveNet = Math.max(0, roundCurrency(itemLineNet - itemInvDiscShare));
      const effectiveUnitPrice = origQty > 0 ? roundCurrency(itemEffectiveNet / origQty) : origPrice;
      const lineAmount = roundCurrency(effectiveUnitPrice * qty);
      calculatedReturnTotal = roundCurrency(calculatedReturnTotal + lineAmount);
      currentReturnQty += qty;

      validatedReturnItems.push({
        id: itemId,
        barcode: origItem.barcode || item.barcode || null,
        name: origItem.name || item.name || null,
        quantity: qty,
        price: effectiveUnitPrice,
        size: matchedByOrderItem ? (origItem.size || item.size || null) : (item.size || origItem.size || null),
        color: matchedByOrderItem ? (origItem.color || reqColor || null) : (reqColor || origItem.color || null),
      });

      // Lock global inventory and branch stock rows in ascending order
      await tx.query('SELECT stock_level FROM inventory WHERE id = $1 FOR UPDATE', [itemId]);
      await tx.query('SELECT stock_level FROM inventory_branches WHERE inventory_id = $1 AND branch_id = $2 FOR UPDATE', [itemId, branch_id]);
    }

    // Defend against client price tampering on return total
    const maxAllowedReturn = Math.min(calculatedReturnTotal, remainingOrderTotal);
    const clientReturnVal = Number(total_return_amount);
    let finalReturnAmount = calculatedReturnTotal;
    if (Number.isFinite(clientReturnVal) && clientReturnVal > 0) {
      if (clientReturnVal > maxAllowedReturn) {
        const err = new Error(`مبلغ المرتجع المطلوب (${clientReturnVal}) يتجاوز القيمة المستحقة (${maxAllowedReturn})`);
        err.statusCode = 400;
        throw err;
      }
      finalReturnAmount = roundCurrency(clientReturnVal);
    }

    // 3. Create Return record
    const cairoNow = await getDatabaseCairoNow(tx);
    const returnDate = body?.return_date || cairoNow.iso_local || new Date().toISOString();

    const returnResult = await tx.query(
      'INSERT INTO returns (order_id, total_return_amount, branch_id, seller_id, offline_uuid, refund_method, return_date) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
      [order_id, finalReturnAmount, branch_id, s_id, returnOfflineUuid, normRefundMethod, returnDate]
    );
    const returnId = returnResult.rows[0].id;

    // 4. Add return items and update inventory
    for (const item of validatedReturnItems) {
      await tx.query(
        'INSERT INTO return_items (return_id, inventory_id, quantity, price_at_time, size, color) VALUES ($1, $2, $3, $4, $5, $6)',
        [returnId, item.id, item.quantity, item.price, item.size || null, item.color || null]
      );

      // Return stock across sizes, branch, and global canonical level
      await adjustInventoryStock(tx, {
        inventoryId: item.id,
        branchId: branch_id,
        quantityDelta: item.quantity,
        size: item.size,
        color: item.color,
      });
    }

    // 5. Update Order Status (full vs partial return)
    const isFullyReturned = (totalPriorReturnedQty + currentReturnQty) >= totalOriginalQty;
    const nextOrderStatus = isFullyReturned ? 'returned' : 'partially_returned';
    await tx.query(
      'UPDATE orders SET status = $1 WHERE id = $2',
      [nextOrderStatus, order_id]
    );

    // 6. Adjust customer total_spent & wallet_balance
    if (orderRow.customer_id) {
      await tx.query(
        'UPDATE customers SET total_spent = GREATEST(0, total_spent - $1) WHERE id = $2',
        [finalReturnAmount, orderRow.customer_id]
      );
      if (normRefundMethod === 'customer_credit' || normRefundMethod === 'wallet_credit') {
        await applyWalletMutationPg(tx, {
          customerId: orderRow.customer_id,
          type: 'return_credit',
          direction: 'credit',
          amount: finalReturnAmount,
          paymentMethod: 'return_credit',
          referenceType: 'return',
          referenceId: returnId,
          referenceUuid: returnOfflineUuid,
          branchId: branch_id,
          createdBy: user?.id || null,
          notes: `مرتجع مبيعات (فاتورة #${order_id}) إلى رصيد المحفظة`,
        });
      }
    }

    if (user) {
      await logActivity(user.id, user.username, 'مرتجع مبيعات', `مرتجع بقيمة ${finalReturnAmount} ج.م (طلب #${order_id})`, 'POS', branch_id);
    }

    await queueSyncOperation(tx, req, 'return', 'create', returnId, branch_id, {
      offline_uuid: returnOfflineUuid,
      order_id,
      order_offline_uuid: orderRow.offline_uuid || null,
      order_status: nextOrderStatus,
      return_date: returnDate,
      total_return_amount: finalReturnAmount,
      refund_method: normRefundMethod,
      branch_id,
      seller_id: s_id,
      items: validatedReturnItems.map((item) => ({
        inventory_id: item.id,
        barcode: item.barcode || null,
        name: item.name || null,
        quantity: item.quantity,
        price: item.price,
        size: item.size || null,
        color: item.color || null,
      })),
    });

    return { returnId };
  });

  const auditService = require('../audit/audit.service');
  await auditService.log({
    userId: user?.id,
    username: user?.username,
    action: 'order_return',
    resourceType: 'order',
    resourceId: order_id,
    branchId: branch_id,
    outcome: 'success',
    details: { total_return_amount, refund_method },
  });

  return { success: true, returnId: returnData.returnId };
}

async function listReturns(query = {}, user = null, req = null) {
  const pagination = parsePagination(req || { query }, 50, 200, true);

  let selectQuery = `
    SELECT r.*, o.id as original_order_id, o.branch_invoice_number as original_branch_invoice_number, o.order_source as original_order_source,
           c.name as customer_name, c.phone as customer_phone, e.name as seller_name, b.name as branch_name,
           b.logo_url as branch_logo_url, b.phone as branch_phone, b.location as branch_location,
           json_agg(json_build_object(
             'id', i.id,
             'inventory_id', ri.inventory_id,
             'name', i.name,
             'category', i.category,
             'barcode', i.barcode,
             'color', COALESCE(NULLIF(TRIM(ri.color), ''), i.color),
             'size', COALESCE(ri.size, i.size_cut),
             'image_url', i.image_url,
             'quantity', ri.quantity,
             'price_at_time', ri.price_at_time
           )) FILTER (WHERE ri.id IS NOT NULL) as items
    FROM returns r
    LEFT JOIN orders o ON r.order_id = o.id
    LEFT JOIN branches b ON r.branch_id = b.id
    LEFT JOIN customers c ON o.customer_id = c.id
    LEFT JOIN employees e ON r.seller_id = e.id
    LEFT JOIN return_items ri ON r.id = ri.return_id
    LEFT JOIN inventory i ON ri.inventory_id = i.id
  `;

  let countQuery = `
    SELECT COUNT(DISTINCT r.id)::int as total
    FROM returns r
    LEFT JOIN orders o ON r.order_id = o.id
    LEFT JOIN customers c ON o.customer_id = c.id
    LEFT JOIN employees e ON r.seller_id = e.id
  `;

  const params = [];
  const where = [];

  if (user && isBranchScopedUser(user)) {
    const userBranchId = Number(user.branch_id);
    if (Number.isFinite(userBranchId)) {
      params.push(userBranchId);
      where.push(`COALESCE(r.branch_id, o.branch_id) = $${params.length}`);
    }
  } else if (query.branch_id && query.branch_id !== 'all') {
    const requestedBranchId = Number(query.branch_id);
    if (Number.isFinite(requestedBranchId)) {
      params.push(requestedBranchId);
      where.push(`COALESCE(r.branch_id, o.branch_id) = $${params.length}`);
    }
  }

  if (query.search) {
    params.push(likePattern(query.search));
    where.push(`(o.id::text ILIKE $${params.length} OR o.branch_invoice_number::text ILIKE $${params.length} OR c.name ILIKE $${params.length} OR c.phone ILIKE $${params.length})`);
  }

  const returnIdFilter = query.return_id || query.returnId;
  if (returnIdFilter) {
    params.push(likePattern(String(returnIdFilter).replace(/^ret-/i, '').replace(/^#/i, '').trim()));
    where.push(`r.id::text ILIKE $${params.length}`);
  }

  const orderIdFilter = query.order_id || query.orderId;
  if (orderIdFilter) {
    params.push(likePattern(String(orderIdFilter).replace(/^cashier-/i, '').replace(/^#/i, '').trim()));
    where.push(`(o.id::text ILIKE $${params.length} OR o.branch_invoice_number::text ILIKE $${params.length})`);
  }

  if (query.customer) {
    params.push(likePattern(query.customer));
    where.push(`c.name ILIKE $${params.length}`);
  }

  if (query.phone) {
    params.push(likePattern(query.phone));
    where.push(`c.phone ILIKE $${params.length}`);
  }

  if (query.date) {
    params.push(query.date);
    where.push(`r.return_date >= $${params.length}::date AND r.return_date < ($${params.length}::date + INTERVAL '1 day')`);
  }

  if (where.length) {
    const whereClause = ` WHERE ${where.join(' AND ')}`;
    selectQuery += whereClause;
    countQuery += whereClause;
  }

  selectQuery += ' GROUP BY r.id, o.id, o.branch_invoice_number, c.name, c.phone, e.name, b.name, b.logo_url, b.phone, b.location ORDER BY r.return_date DESC';

  const queryParams = [...params];

  if (pagination.enabled) {
    selectQuery = appendPagination(selectQuery, queryParams, pagination);
    const [dataRes, countRes] = await Promise.all([
      db.query(selectQuery, queryParams),
      db.query(countQuery, params),
    ]);
    const parsedRows = (dataRes.rows || []).map((r) => ({
      ...r,
      items: typeof r.items === 'string' ? (() => { try { return JSON.parse(r.items); } catch { return []; } })() : (Array.isArray(r.items) ? r.items : []),
    }));
    await enrichOrdersWithVariantDetails(parsedRows);
    return paginatedPayload(parsedRows, countRes.rows[0]?.total || 0, pagination, 'returns');
  }

  const { rows } = await db.query(selectQuery, queryParams);
  const parsedRows = (rows || []).map((r) => ({
    ...r,
    items: typeof r.items === 'string' ? (() => { try { return JSON.parse(r.items); } catch { return []; } })() : (Array.isArray(r.items) ? r.items : []),
  }));
  return enrichOrdersWithVariantDetails(parsedRows);
}

async function getOrderByBranchInvoice(invoiceNumber, branchId = null, user = null) {
  const effectiveBranchId = resolveEffectiveBranchId(user, branchId);
  if (user && effectiveBranchId) {
    validateBranchAccess(user, effectiveBranchId);
  }
  const matched = await resolveBranchInvoiceOrder(db, invoiceNumber, effectiveBranchId);
  if (!matched) {
    const err = new Error(`لا توجد فاتورة برقم #${invoiceNumber} في هذا الفرع`);
    err.statusCode = 404;
    throw err;
  }
  return getOrderDetails(matched.id, user);
}

module.exports = {
  getNextOrderId,
  listOrders,
  createOrder,
  payRemaining,
  getOrderDetails,
  getOrderByBranchInvoice,
  updateOrder,
  searchOrders,
  createReturn,
  listReturns,
  resetInvoiceCounter,
};

async function resetInvoiceCounter(body, user, req) {
  if (!user || user.role !== 'admin') {
    const err = new Error('عفواً، تصفير عداد الفواتير متاح للمدير (Admin) فقط.');
    err.statusCode = 403;
    throw err;
  }
  const branchId = body?.branch_id && body.branch_id !== 'all' ? Number(body.branch_id) : (user.branch_id && user.branch_id !== 'all' ? Number(user.branch_id) : 1);
  let nowIso;
  try {
    const cairoNow = await getDatabaseCairoNow(db);
    nowIso = cairoNow.iso_local || new Date().toISOString();
  } catch {
    nowIso = new Date().toISOString();
  }

  const resetKey = `invoice_counter_reset_at_${branchId}`;
  await db.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [resetKey, nowIso]
  );
  await queueSyncOperation(db, req, 'settings', 'update', null, branchId, { key: resetKey, value: nowIso });

  if (body?.all_branches || body?.branch_id === 'all') {
    await db.query(
      `INSERT INTO settings (key, value) VALUES ('invoice_counter_reset_at', $1)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [nowIso]
    );
    await queueSyncOperation(db, req, 'settings', 'update', null, branchId, { key: 'invoice_counter_reset_at', value: nowIso });
  }

  const { logActivity } = require('../audit/audit.service');
  if (logActivity) {
    try {
      await logActivity(user.id, user.username, 'تصفير عداد الفواتير', `تم تصفير عداد الفواتير للفرع #${branchId} لتبدأ من #1`, 'POS', branchId);
    } catch {}
  }

  return {
    success: true,
    message: 'تم تصفير عداد الفواتير بنجاح، وستبدأ الفاتورة القادمة من رقم #1',
    branch_id: branchId,
    next_id: 1,
    reset_at: nowIso,
  };
}

