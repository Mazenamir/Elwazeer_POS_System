const db = require('../../database/connection');
const { hasBranchAccess, validateBranchAccess, resolveEffectiveBranchId } = require('../../middleware/branchScope.middleware');
const { isBranchScopedUser } = require('../../../shared/constants/permissions');
const { CAIRO_DATE_SQL, CAIRO_NOW_SQL } = require('../../../shared/constants/system');
const { likePattern, newUuid, getInitialsFromName } = require('../../../shared/utils/string');
const { parsePagination, appendPagination, paginatedPayload } = require('../../../shared/utils/pagination');
const { resolveOrderId, resolveBranchInvoiceOrder } = require('../sales/sales.helpers');
const { roundCurrency } = require('../../../shared/utils/numbers');
const { queueSyncOperation, logActivity } = require('../../database/sync.helpers');
const { normalizePaymentMethod } = require('../reports/reports.helpers');

// ==========================================
// ALTERATIONS
// ==========================================

async function listAlterations(query = {}, user = null, req = null) {
  const pagination = parsePagination(req || { query }, 50, 200, true);

  let selectQuery = `
    SELECT alt.*,
           o.branch_invoice_number,
           COALESCE(c.name, oc.name) as customer_name,
           COALESCE(c.phone, oc.phone) as customer_phone,
           b.name as branch_name,
           COALESCE(ai.id, i_sel.id, first_item.id) as product_id,
           COALESCE(ai.name, i_sel.name, first_item.name) as product_name,
           COALESCE(ai.category, i_sel.category, first_item.category) as product_category,
           COALESCE(ai.barcode, i_sel.barcode, first_item.barcode) as product_barcode,
           COALESCE(ai.image_url, i_sel.image_url, first_item.image_url) as product_image_url,
           COALESCE(ai.color, i_sel.color, first_item.color) as product_color,
           COALESCE(alt.product_size, oi_sel.size, first_item.sold_size, ai.size_cut, i_sel.size_cut, first_item.size_cut) as product_size
    FROM alterations alt
    LEFT JOIN orders o ON alt.order_id = o.id
    LEFT JOIN customers c ON alt.customer_id = c.id
    LEFT JOIN customers oc ON o.customer_id = oc.id
    LEFT JOIN branches b ON alt.branch_id = b.id
    LEFT JOIN inventory ai ON alt.inventory_id = ai.id
    LEFT JOIN order_items oi_sel ON alt.order_item_id = oi_sel.id
    LEFT JOIN inventory i_sel ON oi_sel.inventory_id = i_sel.id
    LEFT JOIN (
      SELECT oi.order_id, oi.size as sold_size, i.id, i.name, i.category, i.barcode, i.image_url, i.color, i.size_cut
      FROM order_items oi
      JOIN inventory i ON oi.inventory_id = i.id
      WHERE oi.id = (
        SELECT MIN(oi2.id) FROM order_items oi2 WHERE oi2.order_id = oi.order_id
      )
    ) first_item ON first_item.order_id = alt.order_id
  `;

  let countQuery = `
    SELECT COUNT(*)::int as total
    FROM alterations alt
    LEFT JOIN orders o ON alt.order_id = o.id
    LEFT JOIN customers c ON alt.customer_id = c.id
    LEFT JOIN customers oc ON o.customer_id = oc.id
    LEFT JOIN inventory ai ON alt.inventory_id = ai.id
    LEFT JOIN order_items oi_sel ON alt.order_item_id = oi_sel.id
    LEFT JOIN inventory i_sel ON oi_sel.inventory_id = i_sel.id
    LEFT JOIN (
      SELECT oi.order_id, i.id, i.name, i.category, i.barcode
      FROM order_items oi
      JOIN inventory i ON oi.inventory_id = i.id
      WHERE oi.id = (
        SELECT MIN(oi2.id) FROM order_items oi2 WHERE oi2.order_id = oi.order_id
      )
    ) first_item ON first_item.order_id = alt.order_id
  `;

  const params = [];
  const where = [];

  if (user && isBranchScopedUser(user)) {
    params.push(user.branch_id);
    where.push(`alt.branch_id = $${params.length}`);
  } else if (query.branch_id && query.branch_id !== 'all') {
    params.push(query.branch_id);
    where.push(`alt.branch_id = $${params.length}`);
  }

  if (query.search) {
    params.push(likePattern(query.search));
    where.push(`(
      COALESCE(c.name, oc.name, '') ILIKE $${params.length}
      OR COALESCE(c.phone, oc.phone, '') ILIKE $${params.length}
      OR COALESCE(ai.name, i_sel.name, first_item.name, '') ILIKE $${params.length}
      OR COALESCE(ai.category, i_sel.category, first_item.category, '') ILIKE $${params.length}
      OR COALESCE(ai.barcode, i_sel.barcode, first_item.barcode, '') ILIKE $${params.length}
      OR CAST(o.branch_invoice_number AS TEXT) ILIKE $${params.length}
      OR CAST(alt.order_id AS TEXT) ILIKE $${params.length}
    )`);
  }

  if (query.status) {
    if (query.status === 'pending') {
      where.push(`alt.status IN ('pending', 'in_progress')`);
    } else {
      params.push(query.status);
      where.push(`alt.status = $${params.length}`);
    }
  }

  if (where.length) {
    const whereClause = ` WHERE ${where.join(' AND ')}`;
    selectQuery += whereClause;
    countQuery += whereClause;
  }

  selectQuery += ' ORDER BY alt.created_at DESC';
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
  return rows;
}

async function createAlteration(body, user) {
  let { order_id, invoice_number, order_item_id, product_size, customer_id, branch_id, description, type, due_date, inventory_id } = body || {};
  description = String(description || type || '').trim();
  if (!description) {
    const err = new Error('وصف التعديل مطلوب');
    err.statusCode = 400;
    throw err;
  }

  if (!branch_id) {
    branch_id = user ? user.branch_id : null;
  }
  const b_id = resolveEffectiveBranchId(user, branch_id);

  // Resolve branch invoice number (preferred) or order ID scoped to the target branch
  const rawInvoiceInput = invoice_number !== undefined && invoice_number !== null && String(invoice_number).trim() !== ''
    ? invoice_number
    : order_id;

  let resolvedOrderId = null;
  if (rawInvoiceInput !== undefined && rawInvoiceInput !== null && String(rawInvoiceInput).trim() !== '') {
    const matchedOrder = await resolveBranchInvoiceOrder(db, rawInvoiceInput, b_id);
    if (!matchedOrder) {
      const err = new Error(`لا توجد فاتورة برقم #${String(rawInvoiceInput).trim()} في هذا الفرع`);
      err.statusCode = 404;
      throw err;
    }
    resolvedOrderId = matchedOrder.id;
    const ordDetails = await db.query('SELECT customer_id FROM orders WHERE id = $1', [resolvedOrderId]);
    if (!customer_id && ordDetails.rows[0]?.customer_id) {
      customer_id = ordDetails.rows[0].customer_id;
    }
  }

  let finalOrderItemId = order_item_id ? Number(order_item_id) : null;
  let finalInventoryId = inventory_id ? Number(inventory_id) : null;
  let finalProductSize = product_size ? String(product_size).trim() : null;

  if (resolvedOrderId) {
    if (finalOrderItemId) {
      const selItemRes = await db.query(
        'SELECT id, inventory_id, size FROM order_items WHERE id = $1 AND order_id = $2 LIMIT 1',
        [finalOrderItemId, resolvedOrderId]
      );
      if (selItemRes.rows.length > 0) {
        finalInventoryId = finalInventoryId || selItemRes.rows[0].inventory_id || null;
        finalProductSize = finalProductSize || selItemRes.rows[0].size || null;
      } else {
        finalOrderItemId = null;
      }
    }
    if (!finalOrderItemId && finalInventoryId) {
      const byInvRes = await db.query(
        'SELECT id, inventory_id, size FROM order_items WHERE order_id = $1 AND inventory_id = $2 ORDER BY id LIMIT 1',
        [resolvedOrderId, finalInventoryId]
      );
      if (byInvRes.rows.length > 0) {
        finalOrderItemId = byInvRes.rows[0].id;
        finalProductSize = finalProductSize || byInvRes.rows[0].size || null;
      }
    }
    if (!finalOrderItemId && !finalInventoryId) {
      const itemRes = await db.query(
        'SELECT id, inventory_id, size FROM order_items WHERE order_id = $1 ORDER BY id LIMIT 1',
        [resolvedOrderId]
      );
      if (itemRes.rows.length > 0) {
        finalOrderItemId = itemRes.rows[0].id;
        finalInventoryId = itemRes.rows[0].inventory_id || null;
        finalProductSize = finalProductSize || itemRes.rows[0].size || null;
      }
    }
  }

  const altOfflineUuid = newUuid();
  const { rows } = await db.query(
    `INSERT INTO alterations (order_id, customer_id, branch_id, description, due_date, inventory_id, offline_uuid, order_item_id, product_size)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [resolvedOrderId, customer_id || null, b_id, description, due_date || null, finalInventoryId, altOfflineUuid, finalOrderItemId, finalProductSize]
  );
  const createdAlt = rows[0];
  let orderOfflineUuid = null;
  let customerOfflineUuid = null;
  if (resolvedOrderId) {
    try {
      const ordCheck = await db.query('SELECT offline_uuid FROM orders WHERE id = $1', [resolvedOrderId]);
      orderOfflineUuid = ordCheck.rows[0]?.offline_uuid || null;
    } catch {}
  }
  if (customer_id) {
    try {
      const custCheck = await db.query('SELECT offline_uuid FROM customers WHERE id = $1', [customer_id]);
      customerOfflineUuid = custCheck.rows[0]?.offline_uuid || null;
    } catch {}
  }
  await queueSyncOperation(db, null, 'alteration', 'create', createdAlt.id, b_id, {
    ...createdAlt,
    order_offline_uuid: orderOfflineUuid,
    customer_offline_uuid: customerOfflineUuid,
  });
  return createdAlt;
}

async function updateAlteration(id, body) {
  const { status, description, due_date } = body || {};
  const { rows } = await db.query(
    'UPDATE alterations SET status = COALESCE($1, status), description = COALESCE($2, description), due_date = COALESCE($3, due_date) WHERE id = $4 RETURNING *',
    [status, description, due_date, id]
  );

  if (rows.length === 0) {
    const err = new Error('Alteration not found');
    err.statusCode = 404;
    throw err;
  }
  const updatedAlt = rows[0];
  await queueSyncOperation(db, null, 'alteration', 'update', updatedAlt.id, updatedAlt.branch_id, updatedAlt);
  return updatedAlt;
}

async function deleteAlteration(id, user) {
  const params = [id];
  let query = `
    DELETE FROM alterations
    WHERE id = $1
      AND status IN ('pending', 'in_progress')
  `;

  if (user && isBranchScopedUser(user)) {
    params.push(user.branch_id);
    query += ` AND branch_id = $2`;
  }

  query += ' RETURNING id, order_id, offline_uuid';
  const { rows } = await db.query(query, params);

  if (rows.length === 0) {
    const err = new Error('يمكن حذف طلبات التعديل الموجودة تحت التنفيذ فقط');
    err.statusCode = 409;
    throw err;
  }

  if (user) {
    await logActivity(
      user.id,
      user.username,
      'حذف طلب تعديل',
      `تم حذف طلب التعديل للفاتورة #${rows[0].order_id}`,
      'Alterations'
    );
  }

  await queueSyncOperation(db, null, 'alteration', 'delete', rows[0].id, null, { id: rows[0].id, order_id: rows[0].order_id, offline_uuid: rows[0].offline_uuid || null });
  return { message: 'تم حذف طلب التعديل بنجاح' };
}

// ==========================================
// TAILORING ORDERS
// ==========================================

async function listTailoringOrders(query = {}, user = null, req = null) {
  const pagination = parsePagination(req || { query }, 30, 100, true);
  const params = [];
  const where = [];

  if (user && isBranchScopedUser(user)) {
    params.push(user.branch_id);
    where.push(`t.branch_id = $${params.length}`);
  } else if (query.branch_id && query.branch_id !== 'all') {
    params.push(query.branch_id);
    where.push(`t.branch_id = $${params.length}`);
  }

  if (query.search) {
    params.push(likePattern(query.search));
    where.push(`(
      t.invoice_number ILIKE $${params.length}
      OR t.customer_name ILIKE $${params.length}
      OR t.customer_phone ILIKE $${params.length}
      OR t.product_description ILIKE $${params.length}
    )`);
  }

  if (query.invoice_number) {
    params.push(likePattern(query.invoice_number));
    where.push(`t.invoice_number ILIKE $${params.length}`);
  }

  if (query.customer_name) {
    params.push(likePattern(query.customer_name));
    where.push(`t.customer_name ILIKE $${params.length}`);
  }

  if (query.customer_phone) {
    params.push(likePattern(query.customer_phone));
    where.push(`t.customer_phone ILIKE $${params.length}`);
  }

  const whereClause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
  const baseQuery = `
    SELECT t.*, b.name AS branch_name, u.username AS created_by_name, e.name AS seller_name
    FROM tailoring_orders t
    LEFT JOIN branches b ON b.id = t.branch_id
    LEFT JOIN users u ON u.id = t.created_by
    LEFT JOIN employees e ON e.id = t.seller_id
    ${whereClause}
    ORDER BY t.created_at DESC, t.id DESC
  `;

  const queryParams = [...params];
  const selectQuery = appendPagination(baseQuery, queryParams, pagination);
  const [dataRes, countRes] = await Promise.all([
    db.query(selectQuery, queryParams),
    db.query(`SELECT COUNT(*)::int AS total FROM tailoring_orders t${whereClause}`, params),
  ]);

  const orderIds = dataRes.rows.map(r => r.id);
  if (orderIds.length > 0) {
    const pmRes = await db.query(
      `SELECT tailoring_order_id, id, amount, payment_date, is_remainder, payment_method
       FROM tailoring_payments
       WHERE tailoring_order_id = ANY($1::int[])
       ORDER BY payment_date ASC, id ASC`,
      [orderIds]
    );
    const pmByOrder = new Map();
    for (const p of pmRes.rows) {
      if (!pmByOrder.has(p.tailoring_order_id)) pmByOrder.set(p.tailoring_order_id, []);
      pmByOrder.get(p.tailoring_order_id).push({
        ...p,
        amount: Number(p.amount || 0),
        payment_method: normalizePaymentMethod(p.payment_method),
      });
    }
    for (const row of dataRes.rows) {
      row.payments = pmByOrder.get(row.id) || [];
      if (row.payments.length > 1) {
        const distinct = new Set(row.payments.map(p => normalizePaymentMethod(p.payment_method)));
        if (distinct.size > 1) {
          row.payment_method = 'split';
        }
      }
    }
  }

  return paginatedPayload(dataRes.rows, countRes.rows[0]?.total || 0, pagination);
}

async function createTailoringOrder(body, user, req = null) {
  const customerName = String(body?.customer_name || '').trim();
  const customerPhone = String(body?.customer_phone || '').trim();
  const productDescription = String(body?.product_description || '').trim();
  const measurements = String(body?.measurements || '').trim();
  const paidAmount = roundCurrency(Number(body?.paid_amount));
  const remainingAmount = roundCurrency(Number(body?.remaining_amount || 0));
  const paymentMethod = normalizePaymentMethod(body?.payment_method || 'cash');
  const sellerId = Number.parseInt(body?.seller_id || 0, 10) || null;

  if (!customerName || !customerPhone || !productDescription || !measurements) {
    const err = new Error('اسم العميل ورقم الهاتف ووصف المنتج والمقاسات مطلوبة');
    err.statusCode = 400;
    throw err;
  }

  if (!/^\+?[0-9\s-]{7,20}$/.test(customerPhone)) {
    const err = new Error('رقم الهاتف غير صحيح');
    err.statusCode = 400;
    throw err;
  }

  if (body?.paid_amount === '' || body?.paid_amount === null || body?.paid_amount === undefined || !Number.isFinite(paidAmount) || paidAmount <= 0) {
    const err = new Error('المدفوع يجب أن يكون أكبر من صفر');
    err.statusCode = 400;
    throw err;
  }

  if (!Number.isFinite(remainingAmount) || remainingAmount < 0) {
    const err = new Error('المدفوع والمتبقي يجب أن يكونا أرقاماً موجبة');
    err.statusCode = 400;
    throw err;
  }

  const offlineUuid = newUuid(body?.offline_uuid);
  const rawBranchId = (user && isBranchScopedUser(user)) ? user.branch_id : body?.branch_id;
  const branchId = resolveEffectiveBranchId(user, rawBranchId);

  if (!sellerId) {
    const err = new Error('الرجاء اختيار الموظف البائع');
    err.statusCode = 400;
    throw err;
  }

  const sellerRes = await db.query('SELECT id, name, phone, offline_uuid, branch_id, branch_scope, branch_ids FROM employees WHERE id = $1', [sellerId]);
  if (sellerRes.rows.length === 0) {
    const err = new Error('الموظف غير موجود');
    err.statusCode = 400;
    throw err;
  }

  const sellerRow = sellerRes.rows[0];
  let sellerAllowed = Number(sellerRow.branch_id) === Number(branchId) || sellerRow.branch_scope === 'all';
  if (!sellerAllowed && sellerRow.branch_scope === 'selected') {
    try {
      const parsedIds = typeof sellerRow.branch_ids === 'string' ? JSON.parse(sellerRow.branch_ids) : sellerRow.branch_ids;
      if (Array.isArray(parsedIds) && parsedIds.map(Number).includes(Number(branchId))) sellerAllowed = true;
    } catch {}
  }
  if (!sellerAllowed) {
    const err = new Error('الموظف لا يتبع الفرع المختار');
    err.statusCode = 400;
    throw err;
  }

  const created = await db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`tailoring-invoice:${branchId}`]);
    const nextRes = await tx.query(
      `SELECT COALESCE(
         MAX(CAST(invoice_number AS INTEGER)),
         0
       ) + 1 AS next_number
       FROM tailoring_orders
       WHERE branch_id = $1`,
      [branchId]
    );
    const invoiceNumber = String(nextRes.rows[0].next_number);

    const totalAmount = roundCurrency(paidAmount + remainingAmount);

    const incomingSplits = Array.isArray(body?.payment_splits)
      ? body.payment_splits
      : (typeof body?.payment_splits === 'string' ? (() => { try { return JSON.parse(body.payment_splits); } catch { return null; } })() : null);
    const hasSplits = incomingSplits && incomingSplits.length > 0;
    const finalOrderMethod = hasSplits
      ? (new Set(incomingSplits.map(s => normalizePaymentMethod(s.method || s.payment_method || 'cash'))).size > 1 ? 'split' : normalizePaymentMethod(incomingSplits[0].method || incomingSplits[0].payment_method || 'cash'))
      : paymentMethod;

    const { rows } = await tx.query(
      `INSERT INTO tailoring_orders
        (invoice_number, customer_name, customer_phone, product_description, measurements, total_amount,
         paid_amount, remaining_amount, payment_method, seller_id, branch_id, created_by, offline_uuid, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, COALESCE($14::timestamp, ${CAIRO_NOW_SQL}))
       ON CONFLICT (offline_uuid) DO UPDATE SET offline_uuid = EXCLUDED.offline_uuid
       RETURNING *`,
      [
        invoiceNumber,
        customerName,
        customerPhone,
        productDescription,
        measurements,
        totalAmount,
        paidAmount,
        remainingAmount,
        finalOrderMethod,
        sellerId,
        branchId,
        user.id,
        offlineUuid,
        body?.created_at || null,
      ]
    );

    const order = rows[0];

    // Concurrency lock on customer phone
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`customer-phone:${customerPhone}`]);
    const custRes = await tx.query('SELECT id FROM customers WHERE phone = $1 FOR UPDATE', [customerPhone]);
    if (custRes.rows.length === 0) {
      const initials = getInitialsFromName(customerName);
      const customerOfflineUuid = newUuid();
      try {
        await tx.query(
          `INSERT INTO customers (name, initials, phone, join_date, total_spent, status, branch_id, offline_uuid) 
           VALUES ($1, $2, $3, ${CAIRO_DATE_SQL}, $4, $5, $6, $7)`,
          [customerName, initials, customerPhone, 0, 'عادي', branchId, customerOfflineUuid]
        );
      } catch (insertErr) {
        const retryCust = await tx.query('SELECT id FROM customers WHERE phone = $1', [customerPhone]);
        if (!retryCust.rows.length) throw insertErr;
      }
    }

    if (hasSplits) {
      const inserted = [];
      for (const s of incomingSplits) {
        const sAmt = roundCurrency(Number(s.amount || 0));
        const sMethod = normalizePaymentMethod(s.method || s.payment_method || 'cash');
        if (sAmt > 0) {
          const pmRes = await tx.query(
            `INSERT INTO tailoring_payments (tailoring_order_id, amount, branch_id, payment_date, is_remainder, payment_method)
             VALUES ($1, $2, $3, $4, FALSE, $5)
             RETURNING id, tailoring_order_id, amount, branch_id, payment_date, is_remainder, payment_method`,
            [order.id, sAmt, branchId, order.created_at, sMethod]
          );
          inserted.push(...pmRes.rows);
        }
      }
      order.payments = inserted.map(p => ({
        ...p,
        amount: Number(p.amount || 0),
        payment_method: normalizePaymentMethod(p.payment_method),
      }));
    } else if (paidAmount > 0) {
      const pmRes = await tx.query(
        `INSERT INTO tailoring_payments (tailoring_order_id, amount, branch_id, payment_date, is_remainder, payment_method)
         VALUES ($1, $2, $3, $4, FALSE, $5)
         RETURNING id, tailoring_order_id, amount, branch_id, payment_date, is_remainder, payment_method`,
        [order.id, paidAmount, branchId, order.created_at, paymentMethod]
      );
      order.payments = pmRes.rows.map(p => ({
        ...p,
        amount: Number(p.amount || 0),
        payment_method: normalizePaymentMethod(p.payment_method),
      }));
    } else {
      order.payments = [];
    }

    const sellerRef = {
      name: sellerRow.name || null,
      phone: sellerRow.phone || null,
      offline_uuid: sellerRow.offline_uuid || null,
    };

    await queueSyncOperation(tx, req, 'tailoring_order', 'create', order.id, branchId, {
      id: order.id,
      offline_uuid: order.offline_uuid,
      invoice_number: order.invoice_number,
      customer_name: order.customer_name,
      customer_phone: order.customer_phone,
      product_description: order.product_description,
      measurements: order.measurements,
      total_amount: order.total_amount,
      paid_amount: order.paid_amount,
      remaining_amount: order.remaining_amount,
      payment_method: order.payment_method,
      payments: order.payments,
      seller_id: order.seller_id,
      seller_ref: sellerRef,
      branch_id: branchId,
      created_by: order.created_by,
      created_at: order.created_at,
      due_date: order.due_date || body?.due_date || body?.delivery_date || null,
      notes: order.notes || body?.notes || null,
    });

    if (order.seller_id) {
      const empRes = await tx.query('SELECT name FROM employees WHERE id = $1', [order.seller_id]);
      if (empRes.rows.length > 0) {
        order.seller_name = empRes.rows[0].name;
      }
    }

    return order;
  });

  return { ...created, offline: false, pending_sync: false };
}

async function deleteTailoringOrder(id, user, req = null) {
  let orderId = null;

  if (String(id).match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)) {
    const { rows } = await db.query('SELECT id FROM tailoring_orders WHERE offline_uuid = $1', [id]);
    if (rows.length > 0) orderId = rows[0].id;
  } else if (/^\d+$/.test(String(id))) {
    orderId = parseInt(id, 10);
  }

  if (!orderId) {
    const err = new Error('الفاتورة غير موجودة');
    err.statusCode = 404;
    throw err;
  }

  return await db.transaction(async (tx) => {
    const { rows: orderRows } = await tx.query('SELECT * FROM tailoring_orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (orderRows.length === 0) {
      const err = new Error('الفاتورة غير موجودة');
      err.statusCode = 404;
      throw err;
    }

    const order = orderRows[0];
    if (user && !hasBranchAccess(user, order.branch_id)) {
      const err = new Error('غير مصرح لك بإلغاء أو حذف هذه الفاتورة');
      err.statusCode = 403;
      throw err;
    }

    // Explicitly delete child tailoring payments first (guarantees integrity across PG & SQLite)
    await tx.query('DELETE FROM tailoring_payments WHERE tailoring_order_id = $1', [orderId]);
    await tx.query('DELETE FROM tailoring_orders WHERE id = $1', [orderId]);

    await queueSyncOperation(tx, req, 'tailoring_order', 'delete', orderId, order.branch_id, {
      id: orderId,
      offline_uuid: order.offline_uuid,
      branch_id: order.branch_id,
    });

    if (user) {
      const refundedDeposit = Number(order.paid_amount || 0);
      await logActivity(
        user.id,
        user.username,
        'إلغاء وحذف فاتورة تفصيل',
        `تم إلغاء وحذف فاتورة التفصيل #${order.invoice_number} للعميل ${order.customer_name}${refundedDeposit > 0 ? ` واسترداد العربون (${refundedDeposit.toLocaleString('ar-EG')} ج.م)` : ''}`,
        'Tailoring',
        order.branch_id
      );
    }

    return { message: 'تم إلغاء وحذف فاتورة التفصيل بنجاح' };
  });
}

async function payRemainingTailoringOrder(id, user, body = {}, req = null) {
  let orderId = null;

  if (String(id).match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)) {
    const { rows } = await db.query('SELECT id FROM tailoring_orders WHERE offline_uuid = $1', [id]);
    if (rows.length > 0) orderId = rows[0].id;
  } else if (/^\d+$/.test(String(id))) {
    orderId = parseInt(id, 10);
  }

  if (!orderId) {
    const err = new Error('الفاتورة غير موجودة');
    err.statusCode = 404;
    throw err;
  }

  return await db.transaction(async (tx) => {
    const { rows: orderRows } = await tx.query('SELECT * FROM tailoring_orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (orderRows.length === 0) {
      const err = new Error('الفاتورة غير موجودة');
      err.statusCode = 404;
      throw err;
    }

    const order = orderRows[0];
    if (user && !hasBranchAccess(user, order.branch_id)) {
      const err = new Error('غير مصرح لك بتعديل هذه الفاتورة');
      err.statusCode = 403;
      throw err;
    }

    const remaining = roundCurrency(Number(order.remaining_amount || 0));
    if (remaining <= 0) {
      const err = new Error('لا يوجد مبلغ متبقي لدفعه');
      err.statusCode = 400;
      throw err;
    }

    const incomingSplits = Array.isArray(body?.payment_splits)
      ? body.payment_splits
      : (typeof body?.payment_splits === 'string' ? (() => { try { return JSON.parse(body.payment_splits); } catch { return null; } })() : null);
    const hasSplits = incomingSplits && incomingSplits.length > 0;

    let paymentToApply = remaining;
    if (hasSplits) {
      const sumSplits = incomingSplits.reduce((acc, s) => acc + roundCurrency(Number(s.amount || 0)), 0);
      if (sumSplits <= 0) {
        const err = new Error('إجمالي مبالغ الدفع يجب أن يكون أكبر من صفر');
        err.statusCode = 400;
        throw err;
      }
      if (sumSplits > remaining) {
        const err = new Error(`المبلغ المدفوع (${sumSplits}) يتجاوز الباقي المستحق (${remaining})`);
        err.statusCode = 400;
        throw err;
      }
      paymentToApply = sumSplits;
    } else if (body?.amount !== undefined && body?.amount !== null && body?.amount !== '') {
      const requestedAmount = roundCurrency(Number(body.amount));
      if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
        const err = new Error('مبلغ السداد غير صالح');
        err.statusCode = 400;
        throw err;
      }
      if (requestedAmount > remaining) {
        const err = new Error(`المبلغ المدفوع (${requestedAmount}) يتجاوز الباقي المستحق (${remaining})`);
        err.statusCode = 400;
        throw err;
      }
      paymentToApply = requestedAmount;
    }

    const currentPaid = roundCurrency(Number(order.paid_amount || 0));
    const newPaidAmount = roundCurrency(currentPaid + paymentToApply);
    const newRemainingAmount = roundCurrency(Math.max(0, remaining - paymentToApply));
    const isRemainder = newRemainingAmount === 0;

    const rawMethod = body?.payment_method || order.payment_method || 'cash';
    const paymentMethod = normalizePaymentMethod(rawMethod);

    if (hasSplits) {
      for (const s of incomingSplits) {
        const sAmt = roundCurrency(Number(s.amount || 0));
        const sMethod = normalizePaymentMethod(s.method || s.payment_method || 'cash');
        if (sAmt > 0) {
          await tx.query(
            `INSERT INTO tailoring_payments (tailoring_order_id, amount, branch_id, payment_date, is_remainder, payment_method)
             VALUES ($1, $2, $3, ${CAIRO_NOW_SQL}, $4, $5)`,
            [orderId, sAmt, order.branch_id, isRemainder, sMethod]
          );
        }
      }
    } else {
      await tx.query(
        `INSERT INTO tailoring_payments (tailoring_order_id, amount, branch_id, payment_date, is_remainder, payment_method)
         VALUES ($1, $2, $3, ${CAIRO_NOW_SQL}, $4, $5)`,
        [orderId, paymentToApply, order.branch_id, isRemainder, paymentMethod]
      );
    }

    // Check all payments to see if multiple payment methods were used
    const prevPaymentsRes = await tx.query(
      'SELECT payment_method FROM tailoring_payments WHERE tailoring_order_id = $1',
      [orderId]
    );
    const allMethods = new Set(prevPaymentsRes.rows.map(r => normalizePaymentMethod(r.payment_method)));
    const finalOrderPaymentMethod = allMethods.size > 1 ? 'split' : (hasSplits ? normalizePaymentMethod(incomingSplits[0].method || incomingSplits[0].payment_method) : paymentMethod);

    await tx.query(
      'UPDATE tailoring_orders SET paid_amount = $1, remaining_amount = $2, payment_method = $3 WHERE id = $4',
      [newPaidAmount, newRemainingAmount, finalOrderPaymentMethod, orderId]
    );

    await queueSyncOperation(tx, req, 'tailoring_order', 'update', orderId, order.branch_id, {
      id: orderId,
      offline_uuid: order.offline_uuid,
      invoice_number: order.invoice_number,
      customer_name: order.customer_name,
      customer_phone: order.customer_phone,
      product_description: order.product_description || '',
      measurements: order.measurements || '',
      paid_amount: newPaidAmount,
      remaining_amount: newRemainingAmount,
      payment_method: finalOrderPaymentMethod,
      payment_to_apply: paymentToApply,
      payment_splits: hasSplits ? incomingSplits : null,
      branch_id: order.branch_id,
    });

    if (user) {
      await logActivity(
        user.id,
        user.username,
        'دفع مبلغ تفصيل',
        `تم دفع ${paymentToApply} ج.م لفاتورة التفصيل #${order.invoice_number} (المتبقي: ${newRemainingAmount} ج.م)`,
        'Tailoring',
        order.branch_id
      );
    }

    return { success: true, message: 'تم الدفع بنجاح', newPaidAmount, new_paid_amount: newPaidAmount, remainingAmount: newRemainingAmount, new_remaining_amount: newRemainingAmount, paymentMethod: finalOrderPaymentMethod };
  });
}

module.exports = {
  listAlterations,
  createAlteration,
  updateAlteration,
  deleteAlteration,
  listTailoringOrders,
  createTailoringOrder,
  deleteTailoringOrder,
  payRemainingTailoringOrder,
};
