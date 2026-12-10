const { CAIRO_DATE_SQL } = require('../../../shared/constants/system');
const config = require('../../config/env');

async function getRentalAvailability(queryable, rentalInventoryId, branchId, pickupDate, returnDate, options = {}) {
  if (options.lockStockRow) {
    await queryable.query(
      'SELECT stock_level FROM rental_inventory_branches WHERE rental_inventory_id = $1 AND branch_id = $2 FOR UPDATE',
      [rentalInventoryId, branchId]
    );
  }

  const isBranch = Boolean(config.IS_BRANCH_MODE || queryable?._isBranchMode || queryable?.sqlite);

  const datesCte = isBranch
    ? `dates(day) AS (
         SELECT date($3)
         UNION ALL
         SELECT date(day, '+1 day')
         FROM dates
         WHERE day < date($4)
       )`
    : `dates AS (
         SELECT generate_series($3::date, $4::date, '1 day'::interval)::date AS day
       )`;

  const params = [rentalInventoryId, branchId, pickupDate, returnDate];
  const excludeClauses = [];
  if (options.excludeGroupUuid) {
    params.push(String(options.excludeGroupUuid));
    excludeClauses.push(`AND COALESCE(r.rental_group_uuid::text, '') != $${params.length}`);
  }
  if (Array.isArray(options.excludeRentalIds) && options.excludeRentalIds.length > 0) {
    const cleanIds = options.excludeRentalIds.map((x) => Number(x)).filter((x) => !Number.isNaN(x) && x > 0);
    if (cleanIds.length > 0) {
      const idPlaceholders = cleanIds.map((idVal) => {
        params.push(idVal);
        return `$${params.length}`;
      }).join(', ');
      excludeClauses.push(`AND r.id NOT IN (${idPlaceholders})`);
    }
  }
  const excludeSql = excludeClauses.join('\n       ');

  const { rows } = await queryable.query(`
    WITH ${isBranch ? 'RECURSIVE' : ''} stock AS (
      SELECT COALESCE(
        (SELECT stock_level FROM rental_inventory_branches WHERE rental_inventory_id = $1 AND branch_id = $2),
        0
      )::int as stock_level
    ),
    active_out AS (
      SELECT COUNT(*)::int as qty
      FROM rentals
      WHERE rental_inventory_id = $1
        AND branch_id = $2
        AND status = 'active'
    ),
    ${datesCte},
    daily_reserved AS (
      SELECT d.day, COUNT(r.id)::int as reserved_qty
      FROM dates d
      LEFT JOIN rentals r
        ON r.rental_inventory_id = $1
       AND r.branch_id = $2
       AND r.status IN ('booked', 'active')
       ${excludeSql}
       AND r.pickup_date <= d.day
       AND (
         CASE
           WHEN r.status = 'active' AND r.return_date < ${CAIRO_DATE_SQL}
           THEN ${CAIRO_DATE_SQL}
           ELSE r.return_date
         END
       ) >= d.day
      GROUP BY d.day
    )
    SELECT
      COALESCE((SELECT stock_level FROM stock), 0) + COALESCE((SELECT qty FROM active_out), 0) AS total_qty,
      COALESCE((SELECT MAX(reserved_qty) FROM daily_reserved), 0) AS max_reserved_qty
  `, params);

  const total = Number(rows[0]?.total_qty || 0);
  const reserved = Number(rows[0]?.max_reserved_qty || 0);
  return {
    available: Math.max(0, total - reserved),
    total,
    reserved,
  };
}

async function getRentalGroupRows(tx, id, { forUpdate = false } = {}) {
  const lockClause = forUpdate ? ' FOR UPDATE' : '';
  const { rows: baseRows } = await tx.query(`SELECT rental_group_uuid FROM rentals WHERE id = $1${lockClause}`, [id]);
  if (baseRows.length === 0) {
    const err = new Error('Rental not found');
    err.statusCode = 404;
    throw err;
  }
  const groupUuid = baseRows[0].rental_group_uuid;
  if (!groupUuid) {
    const { rows } = await tx.query(`SELECT * FROM rentals WHERE id = $1${lockClause}`, [id]);
    return rows;
  }
  const { rows } = await tx.query(`SELECT * FROM rentals WHERE rental_group_uuid = $1 ORDER BY id${lockClause}`, [groupUuid]);
  return rows;
}

async function getOrCreateSalesInventoryForRental(tx, rentalInventoryId, sellPrice) {
  const rentalItemRes = await tx.query(
    'SELECT name, category, size_cut, color, image_url FROM rental_inventory WHERE id = $1 AND is_deleted = FALSE',
    [rentalInventoryId]
  );
  if (rentalItemRes.rows.length === 0) {
    const err = new Error('Rental inventory item not found');
    err.statusCode = 404;
    throw err;
  }
  const rentalItem = rentalItemRes.rows[0];

  const existingRes = await tx.query(
    `SELECT id
     FROM inventory
     WHERE name = $1
       AND category IS NOT DISTINCT FROM $2
       AND size_cut IS NOT DISTINCT FROM $3
       AND color IS NOT DISTINCT FROM $4
       AND is_deleted = FALSE
     LIMIT 1`,
    [rentalItem.name, rentalItem.category, rentalItem.size_cut, rentalItem.color]
  );
  if (existingRes.rows.length) return existingRes.rows[0].id;

  const createdRes = await tx.query(
    `INSERT INTO inventory (name, category, size_cut, color, price, cost_price, image_url, stock_level, is_deleted)
     VALUES ($1, $2, $3, $4, $5, 0, $6, 0, FALSE)
     RETURNING id`,
    [rentalItem.name, rentalItem.category, rentalItem.size_cut, rentalItem.color, sellPrice, rentalItem.image_url]
  );
  return createdRes.rows[0].id;
}

async function recalculateCustomerTotalSpent(tx, customerId) {
  if (!customerId) return;
  const parsedId = Number(customerId);
  if (!parsedId || Number.isNaN(parsedId)) return;

  const { rows } = await tx.query(
    `SELECT
       COALESCE((
         SELECT SUM(COALESCE(o.total_amount, 0))
         FROM orders o
         WHERE o.customer_id = $1
           AND COALESCE(o.status, 'completed') NOT IN ('cancelled', 'canceled', 'returned')
       ), 0) AS orders_total,
       COALESCE((
         SELECT SUM(COALESCE(r.total_price, 0) + COALESCE(r.fine_amount, 0))
         FROM rentals r
         WHERE r.customer_id = $1
           AND COALESCE(r.status, 'booked') != 'cancelled'
           AND r.sale_order_id IS NULL
       ), 0) AS rentals_total`,
    [parsedId]
  );

  const ordersTotal = Number(rows[0]?.orders_total || 0);
  const rentalsTotal = Number(rows[0]?.rentals_total || 0);
  const combinedTotal = Math.max(0, Number((ordersTotal + rentalsTotal).toFixed(2)));

  await tx.query(
    'UPDATE customers SET total_spent = $1 WHERE id = $2',
    [combinedTotal, parsedId]
  );
}

async function getRentalInvoiceCounterResetFilter(tx, branchId) {
  const keys = ['rental_invoice_counter_reset_at'];
  if (branchId !== null && branchId !== undefined && branchId !== '' && branchId !== 'all') {
    keys.unshift(`rental_invoice_counter_reset_at_${Number(branchId)}`);
  }
  try {
    const placeholders = keys.map((_, idx) => `$${idx + 1}`).join(', ');
    const { rows } = await tx.query(
      `SELECT key, value FROM settings WHERE key IN (${placeholders})`,
      keys
    );
    let latest = null;
    for (const row of rows) {
      if (!row?.value) continue;
      let parsed = null;
      try {
        const obj = JSON.parse(row.value);
        if (obj && obj.reset_at) {
          parsed = { reset_at: String(obj.reset_at), after_id: Number(obj.after_id || 0) };
        }
      } catch {
        parsed = { reset_at: String(row.value), after_id: 0 };
      }
      if (parsed && (!latest || parsed.reset_at > latest.reset_at)) {
        latest = parsed;
      }
    }
    return latest;
  } catch {
    return null;
  }
}

async function allocateNextRentalBranchInvoiceNumber(tx, branchId) {
  const bId = Number(branchId || 1);
  const isBranch = Boolean(config.IS_BRANCH_MODE || tx?._isBranchMode || tx?.sqlite);
  if (!isBranch) {
    try {
      await tx.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [4002, bId]);
    } catch {
      // Safe fallback if advisory lock is unavailable
    }
  }

  const resetInfo = await getRentalInvoiceCounterResetFilter(tx, bId);
  const params = [bId];
  let query = `
    SELECT COALESCE(MAX(CAST(branch_invoice_number AS INTEGER)), 0) + 1 AS next_no
    FROM rentals
    WHERE COALESCE(branch_id, 1) = $1
  `;

  if (resetInfo) {
    const resetDate = String(resetInfo.reset_at).slice(0, 10);
    if (resetInfo.after_id > 0) {
      params.push(resetInfo.after_id);
      query += ` AND id > $${params.length}`;
    } else if (resetDate) {
      params.push(resetDate);
      query += ` AND booking_date >= $${params.length}`;
    }
  }

  const { rows } = await tx.query(query, params);
  return Number(rows[0]?.next_no || 1);
}

module.exports = {
  getRentalAvailability,
  getRentalGroupRows,
  getOrCreateSalesInventoryForRental,
  recalculateCustomerTotalSpent,
  getRentalInvoiceCounterResetFilter,
  allocateNextRentalBranchInvoiceNumber,
};
