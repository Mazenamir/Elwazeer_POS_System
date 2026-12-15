const db = require('../../database/connection');
const config = require('../../config/env');
const { parsePagination, appendPagination, paginatedPayload } = require('../../../shared/utils/pagination');
const { likePattern, newUuid, getInitialsFromName } = require('../../../shared/utils/string');
const { CAIRO_DATE_SQL } = require('../../../shared/constants/system');
const { queueSyncOperation } = require('../../database/sync.helpers');
const { getUserAuthorizedBranchIds, hasBranchAccess, validateBranchAccess, resolveEffectiveBranchId } = require('../../middleware/branchScope.middleware');
const { isBranchScopedUser } = require('../../../shared/constants/permissions');

const roundCurrency = (val) => Math.round((Number(val || 0) + Number.EPSILON) * 100) / 100;


async function listCustomers(req, user) {
  if (!req || !req.query) {
    req = { query: req || {} };
  }
  const pagination = parsePagination(req, 50, 200, true);

  if (config.IS_BRANCH_MODE) {
    const where = [];
    const params = [];
    if (user && isBranchScopedUser(user) && !req.query.search && !req.query.phone && !req.query.name) {
      if (user.branch_scope === 'selected') {
        const authIds = getUserAuthorizedBranchIds(user);
        const placeholders = authIds.map(() => '?').join(',');
        params.push(...authIds);
        where.push(`c.branch_id IN (${placeholders})`);
      } else {
        params.push(user.branch_id);
        where.push('c.branch_id = ?');
      }
    } else if (req.query.branch_id && req.query.branch_id !== 'all') {
      params.push(Number(req.query.branch_id));
      where.push('c.branch_id = ?');
    }
    if (req.query.search) {
      params.push(likePattern(req.query.search));
      params.push(likePattern(req.query.search));
      where.push('(c.name LIKE ? OR c.phone LIKE ?)');
    }
    if (req.query.name) {
      params.push(likePattern(req.query.name));
      where.push('c.name LIKE ?');
    }
    if (req.query.phone) {
      params.push(likePattern(req.query.phone));
      where.push('c.phone LIKE ?');
    }
    if (req.query.include_inactive !== 'true') {
      where.push("COALESCE(c.status, 'نشط') != 'غير نشط'");
    }
    const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = db.sqlite.prepare(`SELECT COUNT(*) as count FROM customers c ${whereClause}`).get(...params).count;

    const dataStmt = db.sqlite.prepare(`
      SELECT c.*, b.name as branch_name,
             COALESCE((
               SELECT COUNT(DISTINCT COALESCE(r.rental_group_uuid, CAST(r.id AS TEXT)))
               FROM rentals r
               WHERE r.customer_id = c.id AND COALESCE(r.status, 'booked') != 'cancelled'
             ), 0) as rentals_count,
             COALESCE((
               SELECT SUM(COALESCE(r.total_price, 0) + COALESCE(r.fine_amount, 0))
               FROM rentals r
               WHERE r.customer_id = c.id AND COALESCE(r.status, 'booked') != 'cancelled' AND r.sale_order_id IS NULL
             ), 0) as rental_total,
             COALESCE((
               SELECT SUM(COALESCE(r.remaining, 0))
               FROM rentals r
               WHERE r.customer_id = c.id AND COALESCE(r.status, 'booked') != 'cancelled'
             ), 0) as rental_remaining
      FROM customers c
      LEFT JOIN branches b ON c.branch_id = b.id
      ${whereClause}
      ORDER BY c.id DESC
      LIMIT ? OFFSET ?
    `);
    const rows = dataStmt.all(...params, pagination.limit, pagination.offset);
    const payload = paginatedPayload(rows, total, pagination);
    payload.customers = rows;
    return payload;
  }

  let query = `
    SELECT c.*, b.name as branch_name,
           COALESCE((
             SELECT COUNT(DISTINCT COALESCE(r.rental_group_uuid::text, r.id::text))::int
             FROM rentals r
             WHERE r.customer_id = c.id AND COALESCE(r.status, 'booked') != 'cancelled'
           ), 0) as rentals_count,
           COALESCE((
             SELECT SUM(COALESCE(r.total_price, 0) + COALESCE(r.fine_amount, 0))
             FROM rentals r
             WHERE r.customer_id = c.id AND COALESCE(r.status, 'booked') != 'cancelled' AND r.sale_order_id IS NULL
           ), 0) as rental_total,
           COALESCE((
             SELECT SUM(COALESCE(r.remaining, 0))
             FROM rentals r
             WHERE r.customer_id = c.id AND COALESCE(r.status, 'booked') != 'cancelled'
           ), 0) as rental_remaining
    FROM customers c
    LEFT JOIN branches b ON c.branch_id = b.id
  `;
  let countQuery = 'SELECT COUNT(*)::int as total FROM customers c';
  const params = [];
  const where = [];

  if (user && isBranchScopedUser(user) && !req.query.search && !req.query.phone && !req.query.name) {
    if (user.branch_scope === 'selected') {
      const authIds = getUserAuthorizedBranchIds(user);
      params.push(authIds);
      where.push(`c.branch_id = ANY($${params.length})`);
    } else {
      params.push(user.branch_id);
      where.push(`c.branch_id = $${params.length}`);
    }
  } else if (req.query.branch_id && req.query.branch_id !== 'all') {
    params.push(Number(req.query.branch_id));
    where.push(`c.branch_id = $${params.length}`);
  }
  if (req.query.search) {
    params.push(likePattern(req.query.search));
    where.push(`(c.name ILIKE $${params.length} OR c.phone ILIKE $${params.length})`);
  }
  if (req.query.name) {
    params.push(likePattern(req.query.name));
    where.push(`c.name ILIKE $${params.length}`);
  }
  if (req.query.phone) {
    params.push(likePattern(req.query.phone));
    where.push(`c.phone ILIKE $${params.length}`);
  }
  if (req.query.email) {
    params.push(likePattern(req.query.email));
    where.push(`c.email ILIKE $${params.length}`);
  }
  if (req.query.national_id) {
    params.push(likePattern(req.query.national_id));
    where.push(`c.national_id ILIKE $${params.length}`);
  }
  if (req.query.branch_id && req.query.branch_id !== 'all' && user && user.role === 'admin') {
    params.push(req.query.branch_id);
    where.push(`c.branch_id = $${params.length}`);
  }
  if (req.query.include_inactive !== 'true') {
    where.push("COALESCE(c.status, 'نشط') != 'غير نشط' AND COALESCE(c.is_active, TRUE) = TRUE");
  }

  if (where.length) {
    const whereClause = ` WHERE ${where.join(' AND ')}`;
    query += whereClause;
    countQuery += whereClause;
  }
  query += ' ORDER BY c.id DESC';

  const queryParams = [...params];
  if (pagination.enabled) {
    query = appendPagination(query, queryParams, pagination);
    const [dataRes, countRes] = await Promise.all([
      db.query(query, queryParams),
      db.query(countQuery, params),
    ]);
    const payload = paginatedPayload(dataRes.rows, countRes.rows[0].total, pagination);
    payload.customers = dataRes.rows;
    return payload;
  }

  const { rows } = await db.query(query, queryParams);
  return rows;
}

async function createCustomer(data, user) {
  const { name, email, phone, national_id, status } = data;
  const offlineUuid = newUuid(data.offline_uuid);
  const normalizedName = typeof name === 'string' ? name.trim() : '';

  if (!normalizedName) {
    const err = new Error('Customer name is required');
    err.statusCode = 400;
    throw err;
  }

  const initials = getInitialsFromName(normalizedName);
  const targetBranch = resolveEffectiveBranchId(user, data.branch_id);
  if (user && user.role !== 'admin') {
    validateBranchAccess(user, targetBranch);
  }
  const branchId = targetBranch;
  const customerStatus = status || 'عادي';

  if (config.IS_BRANCH_MODE) {
    const stmt = db.sqlite.prepare(`
      INSERT INTO customers (name, initials, email, phone, national_id, join_date, total_spent, status, branch_id, offline_uuid, pending_sync)
      VALUES (?, ?, ?, ?, ?, CURRENT_DATE, 0, ?, ?, ?, 1)
      ON CONFLICT(offline_uuid) DO UPDATE SET name = excluded.name, phone = excluded.phone, status = excluded.status
    `);
    const info = stmt.run(normalizedName, initials, email || null, phone || null, national_id || null, customerStatus, branchId, offlineUuid);
    const created = db.sqlite.prepare('SELECT * FROM customers WHERE id = ?').get(info.lastInsertRowid);
    try {
      await queueSyncOperation(db, null, 'customer', 'create', created?.id, branchId, {
        offline_uuid: offlineUuid,
        name: normalizedName,
        initials,
        email: email || null,
        phone: phone || null,
        national_id: national_id || null,
        status: customerStatus,
        branch_id: branchId,
      });
    } catch {}
    return created;
  }

  return db.transaction(async (tx) => {
    const { rows } = await tx.query(
      `INSERT INTO customers (name, initials, email, phone, national_id, join_date, total_spent, status, branch_id, offline_uuid)
       VALUES ($1, $2, $3, $4, $5, ${CAIRO_DATE_SQL}, 0, $6, $7, $8)
       ON CONFLICT (offline_uuid) DO UPDATE SET name = EXCLUDED.name, phone = EXCLUDED.phone, status = EXCLUDED.status
       RETURNING *`,
      [normalizedName, initials, email, phone, national_id, customerStatus, branchId, offlineUuid]
    );
    return rows[0];
  });
}

async function updateCustomer(id, data, user) {
  const { name, email, phone, national_id, status } = data;
  const normalizedName = typeof name === 'string' ? name.trim() : '';

  if (!normalizedName) {
    const err = new Error('Customer name is required');
    err.statusCode = 400;
    throw err;
  }

  const initials = getInitialsFromName(normalizedName);
  const customerStatus = status || 'عادي';

  if (config.IS_BRANCH_MODE) {
    const existing = db.sqlite.prepare('SELECT id, branch_id, offline_uuid FROM customers WHERE id = ?').get(id);
    if (!existing) {
      const err = new Error('Unauthorized or not found');
      err.statusCode = 404;
      throw err;
    }
    if (user && user.role !== 'admin' && !hasBranchAccess(user, existing.branch_id)) {
      const err = new Error('Unauthorized');
      err.statusCode = 403;
      throw err;
    }
    const stmt = db.sqlite.prepare(`
      UPDATE customers SET name = ?, initials = ?, email = ?, phone = ?, national_id = ?, status = ?, pending_sync = 1
      WHERE id = ?
    `);
    stmt.run(normalizedName, initials, email || null, phone || null, national_id || null, customerStatus, id);
    const updatedRow = db.sqlite.prepare('SELECT * FROM customers WHERE id = ?').get(id);
    try {
      await queueSyncOperation(db, null, 'customer', 'update', id, existing.branch_id || user?.branch_id || config.BRANCH_ID || 1, {
        ...updatedRow,
        id: Number(id),
        offline_uuid: updatedRow.offline_uuid || existing.offline_uuid || null,
      });
    } catch (e) {
      console.warn('Failed to queue customer update sync:', e.message);
    }
    return updatedRow;
  }

  const existingRes = await db.query('SELECT branch_id FROM customers WHERE id = $1', [id]);
  if (existingRes.rows.length === 0) {
    const err = new Error('Unauthorized or not found');
    err.statusCode = 404;
    throw err;
  }
  if (user && user.role !== 'admin' && !hasBranchAccess(user, existingRes.rows[0].branch_id)) {
    const err = new Error('Unauthorized');
    err.statusCode = 403;
    throw err;
  }

  const { rows } = await db.query(
    `UPDATE customers SET name = $1, initials = $2, email = $3, phone = $4, national_id = $5, status = $6 
     WHERE id = $7 RETURNING *`,
    [normalizedName, initials, email, phone, national_id, customerStatus, id]
  );
  return rows[0];
}

async function deleteCustomer(id, user) {
  if (config.IS_BRANCH_MODE) {
    const check = db.sqlite.prepare('SELECT id, branch_id, offline_uuid, phone FROM customers WHERE id = ?').get(id);
    if (check && user && user.role !== 'admin' && !hasBranchAccess(user, check.branch_id)) {
      const err = new Error('Unauthorized');
      err.statusCode = 403;
      throw err;
    }
    const orderCount = db.sqlite.prepare('SELECT COUNT(*) as count FROM orders WHERE customer_id = ?').get(id)?.count || 0;
    const rentalCount = db.sqlite.prepare('SELECT COUNT(*) as count FROM rentals WHERE customer_id = ?').get(id)?.count || 0;
    const altCount = db.sqlite.prepare('SELECT COUNT(*) as count FROM alterations WHERE customer_id = ?').get(id)?.count || 0;
    if (orderCount > 0 || rentalCount > 0 || altCount > 0) {
      db.sqlite.prepare("UPDATE customers SET status = 'غير نشط' WHERE id = ?").run(id);
    } else {
      db.sqlite.prepare('UPDATE orders SET customer_id = NULL WHERE customer_id = ?').run(id);
      db.sqlite.prepare('UPDATE rentals SET customer_id = NULL WHERE customer_id = ?').run(id);
      db.sqlite.prepare('UPDATE alterations SET customer_id = NULL WHERE customer_id = ?').run(id);
      db.sqlite.prepare('DELETE FROM customers WHERE id = ?').run(id);
    }
    try {
      await queueSyncOperation(db, null, 'customer', 'delete', id, check?.branch_id || user?.branch_id || config.BRANCH_ID || 1, {
        id: Number(id),
        offline_uuid: check?.offline_uuid || null,
        phone: check?.phone || null,
      });
    } catch (e) {
      console.warn('Failed to queue customer delete sync:', e.message);
    }
    return { success: true };
  }

  const check = await db.query('SELECT branch_id FROM customers WHERE id = $1', [id]);
  if (check.rows.length > 0 && user && user.role !== 'admin' && !hasBranchAccess(user, check.rows[0].branch_id)) {
    const err = new Error('Unauthorized');
    err.statusCode = 403;
    throw err;
  }

  await db.transaction(async (tx) => {
    // Check if customer has history in orders, rentals, or alterations
    const historyCheck = await tx.query(`
      SELECT 
        (SELECT COUNT(*)::int FROM orders WHERE customer_id = $1) as orders_count,
        (SELECT COUNT(*)::int FROM rentals WHERE customer_id = $1) as rentals_count,
        (SELECT COUNT(*)::int FROM alterations WHERE customer_id = $1) as alterations_count
    `, [id]);

    const hasHistory = (Number(historyCheck.rows[0]?.orders_count || 0) > 0) ||
                       (Number(historyCheck.rows[0]?.rentals_count || 0) > 0) ||
                       (Number(historyCheck.rows[0]?.alterations_count || 0) > 0);

    if (hasHistory) {
      // Soft-delete to preserve FK integrity & accounting history
      await tx.query("UPDATE customers SET status = 'غير نشط', is_active = FALSE WHERE id = $1", [id]);
    } else {
      // Safely unlink relations if any and delete
      await tx.query('UPDATE orders SET customer_id = NULL WHERE customer_id = $1', [id]);
      await tx.query('UPDATE rentals SET customer_id = NULL WHERE customer_id = $1', [id]);
      await tx.query('UPDATE alterations SET customer_id = NULL WHERE customer_id = $1', [id]);
      await tx.query('DELETE FROM customers WHERE id = $1', [id]);
    }
  });

  return { success: true };
}

async function getCustomerHistory(id, user, requestedLimit = 200) {
  const historyLimit = Math.min(Math.max(Number.parseInt(requestedLimit, 10) || 200, 10), 200);

  if (config.IS_BRANCH_MODE) {
    const cust = db.sqlite.prepare('SELECT phone, branch_id FROM customers WHERE id = ?').get(id);
    if (!cust) {
      const err = new Error('Customer not found');
      err.statusCode = 404;
      throw err;
    }
    if (user && !hasBranchAccess(user, cust.branch_id)) {
      const err = new Error('Unauthorized');
      err.statusCode = 403;
      throw err;
    }
    const orders = db.sqlite.prepare('SELECT * FROM orders WHERE customer_id = ? ORDER BY order_date DESC LIMIT ?').all(id, historyLimit);
    for (const ord of orders) {
      ord.items = db.sqlite.prepare(`
        SELECT oi.*, i.name, i.category, i.size_cut, i.color
        FROM order_items oi
        LEFT JOIN inventory i ON oi.inventory_id = i.id
        WHERE oi.order_id = ?
      `).all(ord.id);
    }
    const rawRentals = db.sqlite.prepare(`
      SELECT r.*,
             COALESCE(ri.name, 'قطعة تأجير') as inventory_name,
             COALESCE(ri.name, 'قطعة تأجير') as product_name,
             COALESCE(ri.category, 'تأجير') as category,
             ri.size_cut as size,
             ri.color
      FROM rentals r
      LEFT JOIN rental_inventory ri ON r.rental_inventory_id = ri.id
      WHERE r.customer_id = ?
      ORDER BY r.booking_date DESC, r.id ASC
    `).all(id);
    const rentalGroupMap = new Map();
    for (const row of rawRentals) {
      const gKey = row.rental_group_uuid || `single_${row.id}`;
      if (!rentalGroupMap.has(gKey)) {
        rentalGroupMap.set(gKey, {
          ...row,
          branch_invoice_number: row.branch_invoice_number || row.id,
          item_names: row.inventory_name ? [row.inventory_name] : [],
        });
      } else {
        const grp = rentalGroupMap.get(gKey);
        grp.total_price = Number(grp.total_price || 0) + Number(row.total_price || 0);
        grp.deposit = Number(grp.deposit || 0) + Number(row.deposit || 0);
        grp.paid_amount = Number(grp.paid_amount || 0) + Number(row.paid_amount || 0);
        grp.remaining = Number(grp.remaining || 0) + Number(row.remaining || 0);
        grp.fine_amount = Number(grp.fine_amount || 0) + Number(row.fine_amount || 0);
        if (row.inventory_name) grp.item_names.push(row.inventory_name);
      }
    }
    const rentals = Array.from(rentalGroupMap.values()).slice(0, historyLimit).map((grp) => {
      const joined = grp.item_names.filter(Boolean).join(' + ') || 'قطعة تأجير';
      return { ...grp, inventory_name: joined, product_name: joined };
    });
    const alterations = db.sqlite.prepare('SELECT * FROM alterations WHERE customer_id = ? ORDER BY id DESC LIMIT ?').all(id, historyLimit);
    const returns = db.sqlite.prepare(`
      SELECT ret.* FROM returns ret
      JOIN orders o ON ret.order_id = o.id
      WHERE o.customer_id = ?
      ORDER BY ret.return_date DESC LIMIT ?
    `).all(id, historyLimit);
    const tailoring = cust.phone ? db.sqlite.prepare('SELECT * FROM tailoring_orders WHERE customer_phone = ? ORDER BY id DESC LIMIT ?').all(cust.phone, historyLimit) : [];

    return { orders, rentals, alterations, returns, tailoring };
  }

  if (user && user.role !== 'admin') {
    const customerCheck = await db.query('SELECT phone, branch_id FROM customers WHERE id = $1', [id]);
    if (customerCheck.rows.length === 0) {
      const err = new Error('Customer not found');
      err.statusCode = 404;
      throw err;
    }
    if (!hasBranchAccess(user, customerCheck.rows[0].branch_id)) {
      const err = new Error('Unauthorized');
      err.statusCode = 403;
      throw err;
    }
  }

  let customerPhone = null;
  const custRes = await db.query('SELECT phone FROM customers WHERE id = $1', [id]);
  if (custRes.rows.length > 0) customerPhone = custRes.rows[0].phone;

  const ordersRes = await db.query(`
    WITH recent_orders AS (
      SELECT id FROM orders WHERE customer_id = $1 ORDER BY order_date DESC, id DESC LIMIT $2
    )
    SELECT o.*, e.name as seller_name, b.name as branch_name,
           json_agg(json_build_object(
             'name', i.name, 'category', i.category, 'barcode', i.barcode, 'color', i.color, 'size', i.size_cut,
             'quantity', oi.quantity, 'price', oi.price_at_time, 'discount', oi.discount, 'discount_type', oi.discount_type
           )) FILTER (WHERE oi.id IS NOT NULL) as items
    FROM recent_orders ro
    JOIN orders o ON o.id = ro.id
    LEFT JOIN order_items oi ON o.id = oi.order_id
    LEFT JOIN inventory i ON oi.inventory_id = i.id
    LEFT JOIN employees e ON o.seller_id = e.id
    LEFT JOIN branches b ON o.branch_id = b.id
    GROUP BY o.id, e.name, b.name
    ORDER BY o.order_date DESC, o.id DESC
  `, [id, historyLimit]);

  const rentalsRes = await db.query(`
    SELECT
      MIN(r.id) as id,
      COALESCE(MIN(r.branch_invoice_number), MIN(r.id)) as branch_invoice_number,
      MIN(r.rental_group_uuid::text) as rental_group_uuid,
      MIN(r.booking_date::text) as booking_date,
      MIN(r.pickup_date::text) as pickup_date,
      MIN(r.return_date::text) as return_date,
      MAX(r.actual_return_date::text) as actual_return_date,
      MIN(r.status) as status,
      SUM(COALESCE(r.total_price, 0)) as total_price,
      SUM(COALESCE(r.deposit, 0)) as deposit,
      SUM(COALESCE(r.paid_amount, 0)) as paid_amount,
      SUM(COALESCE(r.remaining, 0)) as remaining,
      SUM(COALESCE(r.fine_amount, 0)) as fine_amount,
      MIN(r.payment_method) as payment_method,
      COALESCE(STRING_AGG(COALESCE(ri.name, i.name), ' + ' ORDER BY r.id), 'قطعة تأجير') as inventory_name,
      COALESCE(STRING_AGG(COALESCE(ri.name, i.name), ' + ' ORDER BY r.id), 'قطعة تأجير') as product_name,
      MIN(COALESCE(ri.category, i.category)) as product_category,
      MIN(e.name) as seller_name,
      MIN(b.name) as branch_name
    FROM rentals r
    LEFT JOIN inventory i ON r.inventory_id = i.id
    LEFT JOIN rental_inventory ri ON r.rental_inventory_id = ri.id
    LEFT JOIN employees e ON r.seller_id = e.id
    LEFT JOIN branches b ON r.branch_id = b.id
    WHERE r.customer_id = $1
    GROUP BY COALESCE(r.rental_group_uuid::text, r.id::text)
    ORDER BY MIN(r.booking_date) DESC, MIN(r.id) DESC
    LIMIT $2
  `, [id, historyLimit]);

  const alterationsRes = await db.query(`
    SELECT a.*, i.name as product_name, i.category as product_category, i.barcode as product_barcode, b.name as branch_name
    FROM alterations a
    LEFT JOIN inventory i ON a.inventory_id = i.id
    LEFT JOIN branches b ON a.branch_id = b.id
    WHERE a.customer_id = $1
    ORDER BY a.created_at DESC, a.id DESC
    LIMIT $2
  `, [id, historyLimit]);

  const returnsRes = await db.query(`
    WITH recent_returns AS (
      SELECT ret.id FROM returns ret JOIN orders o ON ret.order_id = o.id WHERE o.customer_id = $1 ORDER BY ret.return_date DESC, ret.id DESC LIMIT $2
    )
    SELECT ret.*, o.id as original_order_id, e.name as seller_name, b.name as branch_name,
           json_agg(json_build_object(
             'name', i.name, 'category', i.category, 'barcode', i.barcode, 'color', i.color, 'size', i.size_cut,
             'quantity', ri2.quantity, 'price_at_time', ri2.price_at_time
           )) FILTER (WHERE ri2.id IS NOT NULL) as items
    FROM recent_returns rr
    JOIN returns ret ON ret.id = rr.id
    LEFT JOIN orders o ON ret.order_id = o.id
    LEFT JOIN employees e ON ret.seller_id = e.id
    LEFT JOIN branches b ON o.branch_id = b.id
    LEFT JOIN return_items ri2 ON ret.id = ri2.return_id
    LEFT JOIN inventory i ON ri2.inventory_id = i.id
    GROUP BY ret.id, o.id, e.name, b.name
    ORDER BY ret.return_date DESC, ret.id DESC
  `, [id, historyLimit]);

  const tailoringRes = await db.query(`
    SELECT t.*, COALESCE(e.name, u.username) as seller_name, b.name as branch_name
    FROM tailoring_orders t
    LEFT JOIN users u ON t.created_by = u.id
    LEFT JOIN employees e ON t.seller_id = e.id
    LEFT JOIN branches b ON t.branch_id = b.id
    WHERE t.customer_phone = $1
    ORDER BY t.created_at DESC, t.id DESC
    LIMIT $2
  `, [customerPhone, historyLimit]);

  return {
    orders: ordersRes.rows,
    rentals: rentalsRes.rows,
    alterations: alterationsRes.rows,
    returns: returnsRes.rows,
    tailoring: tailoringRes.rows,
  };
}

/**
 * Mutate a customer's wallet_balance in SQLite and insert a ledger row.
 */
function applyWalletMutationSqlite(sqlite, {
  customerId,
  type,
  direction,
  amount,
  paymentMethod = 'cash',
  referenceType = null,
  referenceId = null,
  referenceUuid = null,
  branchId = null,
  createdBy = null,
  notes = null,
  offlineUuid = null,
  pendingSync = 1,
}) {
  const safeAmt = roundCurrency(Math.abs(Number(amount || 0)));
  if (!customerId || safeAmt <= 0) return null;
  const cust = sqlite.prepare('SELECT id, COALESCE(wallet_balance, 0) AS wallet_balance, offline_uuid, phone, name FROM customers WHERE id = ?').get(Number(customerId));
  if (!cust) {
    const err = new Error('العميل غير موجود');
    err.statusCode = 404;
    throw err;
  }
  const balanceBefore = roundCurrency(cust.wallet_balance || 0);
  if (direction === 'debit' && balanceBefore + 0.001 < safeAmt) {
    const err = new Error(`رصيد محفظة العميل غير كافٍ (المتاح: ${balanceBefore.toFixed(2)} ج.م)`);
    err.statusCode = 400;
    throw err;
  }
  const balanceAfter = direction === 'debit'
    ? roundCurrency(Math.max(0, balanceBefore - safeAmt))
    : roundCurrency(balanceBefore + safeAmt);

  sqlite.prepare('UPDATE customers SET wallet_balance = ? WHERE id = ?').run(balanceAfter, Number(customerId));
  const txUuid = offlineUuid || newUuid();
  const info = sqlite.prepare(`
    INSERT INTO customer_wallet_transactions (
      customer_id, type, direction, amount, balance_before, balance_after,
      payment_method, reference_type, reference_id, reference_uuid,
      branch_id, created_by, notes, offline_uuid, pending_sync
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    Number(customerId),
    type,
    direction,
    safeAmt,
    balanceBefore,
    balanceAfter,
    paymentMethod,
    referenceType,
    referenceId,
    referenceUuid,
    branchId,
    createdBy,
    notes,
    txUuid,
    pendingSync
  );

  return {
    id: info.lastInsertRowid,
    offline_uuid: txUuid,
    customer_id: Number(customerId),
    customer_uuid: cust.offline_uuid || null,
    customer_phone: cust.phone || null,
    customer_name: cust.name || null,
    type,
    direction,
    amount: safeAmt,
    balance_before: balanceBefore,
    balance_after: balanceAfter,
    payment_method: paymentMethod,
    reference_type: referenceType,
    reference_id: referenceId,
    reference_uuid: referenceUuid,
    branch_id: branchId,
    created_by: createdBy,
    notes,
  };
}

/**
 * Mutate a customer's wallet_balance in PostgreSQL (inside an active tx) and insert a ledger row.
 */
async function applyWalletMutationPg(tx, {
  customerId,
  type,
  direction,
  amount,
  paymentMethod = 'cash',
  referenceType = null,
  referenceId = null,
  referenceUuid = null,
  branchId = null,
  createdBy = null,
  notes = null,
  offlineUuid = null,
}) {
  const safeAmt = roundCurrency(Math.abs(Number(amount || 0)));
  if (!customerId || safeAmt <= 0) return null;
  const custRes = await tx.query('SELECT id, COALESCE(wallet_balance, 0) AS wallet_balance FROM customers WHERE id = $1 FOR UPDATE', [Number(customerId)]);
  if (custRes.rows.length === 0) {
    const err = new Error('العميل غير موجود');
    err.statusCode = 404;
    throw err;
  }
  const balanceBefore = roundCurrency(custRes.rows[0].wallet_balance || 0);
  if (direction === 'debit' && balanceBefore + 0.001 < safeAmt) {
    const err = new Error(`رصيد محفظة العميل غير كافٍ (المتاح: ${balanceBefore.toFixed(2)} ج.م)`);
    err.statusCode = 400;
    throw err;
  }
  const balanceAfter = direction === 'debit'
    ? roundCurrency(Math.max(0, balanceBefore - safeAmt))
    : roundCurrency(balanceBefore + safeAmt);

  await tx.query('UPDATE customers SET wallet_balance = $1 WHERE id = $2', [balanceAfter, Number(customerId)]);
  const txUuid = offlineUuid || newUuid();
  const insRes = await tx.query(`
    INSERT INTO customer_wallet_transactions (
      customer_id, type, direction, amount, balance_before, balance_after,
      payment_method, reference_type, reference_id, reference_uuid,
      branch_id, created_by, notes, offline_uuid
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
    RETURNING *
  `, [
    Number(customerId),
    type,
    direction,
    safeAmt,
    balanceBefore,
    balanceAfter,
    paymentMethod,
    referenceType,
    referenceId,
    referenceUuid,
    branchId,
    createdBy,
    notes,
    txUuid,
  ]);
  return insRes.rows[0];
}

async function getCustomerWallet(id, user, limit = 100) {
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  if (config.IS_BRANCH_MODE) {
    const cust = db.sqlite.prepare('SELECT id, name, phone, COALESCE(wallet_balance, 0) AS wallet_balance, branch_id FROM customers WHERE id = ?').get(Number(id));
    if (!cust) {
      const err = new Error('العميل غير موجود');
      err.statusCode = 404;
      throw err;
    }
    const transactions = db.sqlite.prepare(`
      SELECT cwt.*, b.name AS branch_name, u.username AS created_by_name
      FROM customer_wallet_transactions cwt
      LEFT JOIN branches b ON cwt.branch_id = b.id
      LEFT JOIN users u ON cwt.created_by = u.id
      WHERE cwt.customer_id = ?
      ORDER BY cwt.created_at DESC, cwt.id DESC
      LIMIT ?
    `).all(Number(id), safeLimit);
    return {
      customer: cust,
      wallet_balance: roundCurrency(cust.wallet_balance || 0),
      transactions,
    };
  }

  const custRes = await db.query('SELECT id, name, phone, COALESCE(wallet_balance, 0) AS wallet_balance, branch_id FROM customers WHERE id = $1', [Number(id)]);
  if (custRes.rows.length === 0) {
    const err = new Error('العميل غير موجود');
    err.statusCode = 404;
    throw err;
  }
  const txRes = await db.query(`
    SELECT cwt.*, b.name AS branch_name, u.username AS created_by_name
    FROM customer_wallet_transactions cwt
    LEFT JOIN branches b ON cwt.branch_id = b.id
    LEFT JOIN users u ON cwt.created_by = u.id
    WHERE cwt.customer_id = $1
    ORDER BY cwt.created_at DESC, cwt.id DESC
    LIMIT $2
  `, [Number(id), safeLimit]);

  return {
    customer: custRes.rows[0],
    wallet_balance: roundCurrency(custRes.rows[0].wallet_balance || 0),
    transactions: txRes.rows,
  };
}

async function topUpCustomerWallet(id, payload, user) {
  const amount = roundCurrency(Number(payload.amount || 0));
  if (amount <= 0) {
    const err = new Error('مبلغ الشحن يجب أن يكون أكبر من صفر');
    err.statusCode = 400;
    throw err;
  }
  const allowedMethods = new Set(['cash', 'card', 'bank_transfer', 'wallet']);
  const paymentMethod = allowedMethods.has(payload.payment_method) ? payload.payment_method : 'cash';
  const branchId = resolveEffectiveBranchId(user, payload.branch_id) || user?.branch_id || 1;
  const notes = payload.notes ? String(payload.notes).trim() : 'شحن رصيد محفظة العميل';

  if (config.IS_BRANCH_MODE) {
    let createdTx = null;
    db.sqlite.transaction(() => {
      createdTx = applyWalletMutationSqlite(db.sqlite, {
        customerId: Number(id),
        type: 'deposit',
        direction: 'credit',
        amount,
        paymentMethod,
        referenceType: 'manual',
        branchId,
        createdBy: user?.id || null,
        notes,
      });
    })();
    await queueSyncOperation(null, null, 'customer_wallet_transaction', 'create', createdTx.id, branchId, createdTx);
    return { success: true, wallet_balance: createdTx.balance_after, transaction: createdTx };
  }

  return db.transaction(async (tx) => {
    const createdTx = await applyWalletMutationPg(tx, {
      customerId: Number(id),
      type: 'deposit',
      direction: 'credit',
      amount,
      paymentMethod,
      referenceType: 'manual',
      branchId,
      createdBy: user?.id || null,
      notes,
    });
    return { success: true, wallet_balance: roundCurrency(createdTx.balance_after), transaction: createdTx };
  });
}

async function adjustCustomerWallet(id, payload, user) {
  const amount = roundCurrency(Number(payload.amount || 0));
  if (amount <= 0) {
    const err = new Error('المبلغ يجب أن يكون أكبر من صفر');
    err.statusCode = 400;
    throw err;
  }
  const direction = payload.direction === 'debit' ? 'debit' : 'credit';
  const branchId = resolveEffectiveBranchId(user, payload.branch_id) || user?.branch_id || 1;
  const notes = payload.notes ? String(payload.notes).trim() : (direction === 'debit' ? 'تسوية / خصم إداري من المحفظة' : 'تسوية / إضافة إدارية للمحفظة');

  if (config.IS_BRANCH_MODE) {
    let createdTx = null;
    db.sqlite.transaction(() => {
      createdTx = applyWalletMutationSqlite(db.sqlite, {
        customerId: Number(id),
        type: 'admin_adjustment',
        direction,
        amount,
        paymentMethod: 'admin_adjustment',
        referenceType: 'manual',
        branchId,
        createdBy: user?.id || null,
        notes,
      });
    })();
    await queueSyncOperation(null, null, 'customer_wallet_transaction', 'create', createdTx.id, branchId, createdTx);
    return { success: true, wallet_balance: createdTx.balance_after, transaction: createdTx };
  }

  return db.transaction(async (tx) => {
    const createdTx = await applyWalletMutationPg(tx, {
      customerId: Number(id),
      type: 'admin_adjustment',
      direction,
      amount,
      paymentMethod: 'admin_adjustment',
      referenceType: 'manual',
      branchId,
      createdBy: user?.id || null,
      notes,
    });
    return { success: true, wallet_balance: roundCurrency(createdTx.balance_after), transaction: createdTx };
  });
}

module.exports = {
  listCustomers,
  createCustomer,
  updateCustomer,
  deleteCustomer,
  getCustomerHistory,
  getCustomerWallet,
  topUpCustomerWallet,
  adjustCustomerWallet,
  applyWalletMutationSqlite,
  applyWalletMutationPg,
};
