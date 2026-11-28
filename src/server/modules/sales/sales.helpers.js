async function resolveOrderId(db, idParam) {
  const idStr = String(idParam || '').trim();
  if (!idStr) return null;

  // If it starts with OFF- it's an offline reference, search by offline_uuid
  if (idStr.toUpperCase().startsWith('OFF-')) {
    const offlinePart = idStr.slice(4); // remove 'OFF-' prefix
    const { rows } = await db.query(
      'SELECT id FROM orders WHERE offline_uuid::text LIKE $1 OR offline_uuid::text LIKE $2 LIMIT 1',
      [offlinePart + '%', idStr + '%']
    );
    if (rows.length === 0) return null;
    return rows[0].id;
  }

  // Check for UUID or non-numeric offline identifier before calling parseInt (which parses '123e4567...' into 123)
  if (!/^\d+$/.test(idStr)) {
    const { rows } = await db.query(
      'SELECT id FROM orders WHERE offline_uuid::text = $1 LIMIT 1',
      [idStr]
    );
    if (rows.length === 0) return null;
    return rows[0].id;
  }

  // Otherwise treat as numeric ID
  const numId = parseInt(idStr, 10);
  if (Number.isNaN(numId)) return null;
  return numId;
}

async function resolveBranchInvoiceOrder(db, invoiceInput, branchId = null) {
  const idStr = String(invoiceInput || '').trim();
  if (!idStr) return null;

  const numericBranchId = branchId && branchId !== 'all' ? Number(branchId) : null;
  const hasBranch = Number.isInteger(numericBranchId) && numericBranchId > 0;

  if (idStr.toUpperCase().startsWith('OFF-')) {
    const offlinePart = idStr.slice(4);
    const params = [offlinePart + '%', idStr + '%'];
    let sql = 'SELECT id, branch_id, branch_invoice_number FROM orders WHERE (offline_uuid::text LIKE $1 OR offline_uuid::text LIKE $2)';
    if (hasBranch) {
      params.push(numericBranchId);
      sql += ` AND branch_id = $${params.length}`;
    }
    sql += ' LIMIT 1';
    const { rows } = await db.query(sql, params);
    return rows[0] || null;
  }

  if (!/^\d+$/.test(idStr)) {
    const params = [idStr];
    let sql = 'SELECT id, branch_id, branch_invoice_number FROM orders WHERE offline_uuid::text = $1';
    if (hasBranch) {
      params.push(numericBranchId);
      sql += ` AND branch_id = $${params.length}`;
    }
    sql += ' LIMIT 1';
    const { rows } = await db.query(sql, params);
    return rows[0] || null;
  }

  // Strip optional leading '#' if passed
  const cleanNumStr = String(parseInt(idStr, 10));

  let resetAt = null;
  if (hasBranch) {
    try {
      const resetRes = await db.query(
        "SELECT value FROM settings WHERE key = $1 OR key = 'invoice_counter_reset_at' ORDER BY CASE WHEN key = $1 THEN 1 ELSE 2 END LIMIT 1",
        [`invoice_counter_reset_at_${numericBranchId}`]
      );
      if (resetRes.rows[0]?.value) {
        resetAt = String(resetRes.rows[0].value).trim();
      }
    } catch {}
  }

  // 1. Primary lookup: match per-branch sequential invoice number within the branch
  const invParams = [cleanNumStr];
  let invSql = `
    SELECT id, branch_id, branch_invoice_number
    FROM orders
    WHERE TRIM(CAST(branch_invoice_number AS TEXT)) = $1
      AND COALESCE(status, '') <> 'cancelled'
  `;
  if (hasBranch) {
    invParams.push(numericBranchId);
    invSql += ` AND branch_id = $${invParams.length}`;
  }
  if (resetAt) {
    invParams.push(resetAt);
    invSql += ` AND order_date >= $${invParams.length}`;
  }
  invSql += ' ORDER BY order_date DESC, id DESC LIMIT 1';
  const invRes = await db.query(invSql, invParams);
  if (invRes.rows.length > 0) {
    return invRes.rows[0];
  }

  // 2. If reset filter excluded older invoice in same branch, retry branch_invoice_number without reset filter before falling back
  if (resetAt && hasBranch) {
    const olderRes = await db.query(
      `SELECT id, branch_id, branch_invoice_number
       FROM orders
       WHERE TRIM(CAST(branch_invoice_number AS TEXT)) = $1
         AND branch_id = $2
         AND COALESCE(status, '') <> 'cancelled'
       ORDER BY order_date DESC, id DESC LIMIT 1`,
      [cleanNumStr, numericBranchId]
    );
    if (olderRes.rows.length > 0) {
      return olderRes.rows[0];
    }
  }

  // 3. Fallback: match primary key orders.id ONLY scoped to the target branch (e.g. rental_sale orders without branch_invoice_number)
  const pkParams = [parseInt(cleanNumStr, 10)];
  let pkSql = `
    SELECT id, branch_id, branch_invoice_number
    FROM orders
    WHERE id = $1
      AND COALESCE(status, '') <> 'cancelled'
  `;
  if (hasBranch) {
    pkParams.push(numericBranchId);
    pkSql += ` AND branch_id = $${pkParams.length}`;
  }
  pkSql += ' LIMIT 1';
  const pkRes = await db.query(pkSql, pkParams);
  return pkRes.rows[0] || null;
}

module.exports = {
  resolveOrderId,
  resolveBranchInvoiceOrder,
};
