const crypto = require('crypto');
const db = require('../../../database/connection');
const uploadSyncHelpers = require('../upload-sync.helpers');
const { state, CATALOG_SNAPSHOT_CACHE_TTL_MS } = require('../sync.state');

async function exportCatalogForBranch(branchId = null) {
  if (!state.hasRepairedLegacyImages) {
    try {
      await uploadSyncHelpers.repairLegacyImagePaths(db);
    } catch {}
    state.hasRepairedLegacyImages = true;
  }

  const usersPromise = db.query(
    'SELECT id, username, password_hash, role, branch_id, permissions, employee_id, full_name, branch_scope, branch_ids, token_version FROM users'
  );

  const employeesPromise = db.query(
    `SELECT id, name, position, branch_id, branch_scope, branch_ids, basic_salary, COALESCE(commission_rate, 0) AS commission_rate, monthly_target, phone,
            TO_CHAR(join_date, 'YYYY-MM-DD') AS join_date,
            TO_CHAR(end_date, 'YYYY-MM-DD') AS end_date,
            status, shift_start, shift_end, offline_uuid
     FROM employees`
  );

  const customersPromise = db.query(
    `SELECT id, name, initials, email, phone, national_id, join_date, total_spent, COALESCE(wallet_balance, 0) AS wallet_balance, status, branch_id, offline_uuid
     FROM customers
     WHERE COALESCE(status, 'نشط') != 'غير نشط' AND COALESCE(is_active, TRUE) = TRUE`
  );
  const deletedCustomersPromise = db.query(
    `SELECT id FROM customers WHERE COALESCE(status, 'نشط') = 'غير نشط' OR COALESCE(is_active, TRUE) = FALSE`
  );

  const suppliersPromise = db.query(`
    SELECT id, name, initials, category, contact_person, phone, supply_type, balance, status, created_at, code,
           COALESCE(total_purchases, 0) as total_purchases,
           COALESCE(total_paid, 0) as total_paid,
           COALESCE(gender_category, 'كلاهما') as gender_category,
           company_name, address
    FROM suppliers
    WHERE COALESCE(is_active, TRUE) = TRUE
  `);
  const deletedSuppliersPromise = db.query('SELECT id FROM suppliers WHERE is_active = FALSE');

  const [
    usersRes,
    branchesRes,
    inventoryRes,
    invBranchesRes,
    rentalInvRes,
    rentalBranchesRes,
    colorsRes,
    sizesRes,
    invSizesRes,
    settingsRes,
    customersRes,
    employeesRes,
    suppliersRes,
    deletedInvRes,
    deletedRentalRes,
    deletedSuppliersRes,
    deletedCustomersRes,
    expensesRes,
    attendanceRes,
    empTransRes,
    empPayrollAdjRes,
    tailoringOrdersRes,
    tailoringPaymentsRes,
    alterationsRes,
    ordersRes,
    orderItemsRes,
    orderPaymentsRes,
    returnsRes,
    returnItemsRes,
    rentalsRes,
    rentalPaymentsRes,
    supplierTxRes,
    supplyRecordsRes,
    wornProductsRes,
    stockTransfersRes,
    customerWalletTxRes,
  ] = await Promise.all([
    usersPromise,
    db.query('SELECT id, name, location, type, is_main_warehouse, phone, logo_url, invoice_logo_height, invoice_logo_spacing, invoice_logo_filter, invoice_logo_bg_enabled, invoice_logo_bg_start, invoice_logo_bg_end, allowed_gender, rentals_enabled, cashier_footer, rental_footer FROM branches'),
    db.query('SELECT id, name, category, size_cut, color, barcode, stock_level, min_stock_level, preferred_supplier_id, price, cost_price, image_url, is_deleted, color_id, size_id, wholesale_price, semi_wholesale_price, gender FROM inventory WHERE is_deleted = FALSE'),
    db.query('SELECT inventory_id, branch_id, stock_level FROM inventory_branches'),
    db.query('SELECT id, name, category, size_cut, color, barcode, price, image_url, is_deleted, color_id, size_id, gender FROM rental_inventory WHERE is_deleted = FALSE'),
    db.query('SELECT rental_inventory_id, branch_id, stock_level FROM rental_inventory_branches'),
    db.query('SELECT id, name FROM colors'),
    db.query('SELECT id, name FROM sizes'),
    db.query('SELECT inventory_id, size_id, size_name, color_name, barcode, stock_level, branch_id FROM inventory_sizes'),
    db.query('SELECT key, value FROM settings'),
    customersPromise,
    employeesPromise,
    suppliersPromise,
    db.query('SELECT id FROM inventory WHERE is_deleted = TRUE'),
    db.query('SELECT id FROM rental_inventory WHERE is_deleted = TRUE'),
    deletedSuppliersPromise,
    deletedCustomersPromise,
    db.query(`
      SELECT id, branch_id, category, amount, TO_CHAR(expense_date, 'YYYY-MM-DD') AS expense_date, notes, offline_uuid,
             COALESCE(payment_method, 'cash') AS payment_method, created_by, updated_by, created_at, updated_at,
             COALESCE(is_deleted, FALSE) AS is_deleted, deleted_by, deleted_at
      FROM expenses
    `),
    db.query(`
      SELECT id, employee_id, TO_CHAR(date, 'YYYY-MM-DD') AS date, check_in::text AS check_in, check_out::text AS check_out,
             status, notes, COALESCE(total_hours, 0) AS total_hours, COALESCE(late_minutes, 0) AS late_minutes,
             COALESCE(early_departure_minutes, 0) AS early_departure_minutes, COALESCE(overtime_minutes, 0) AS overtime_minutes,
             branch_id
      FROM attendance
    `),
    db.query(`
      SELECT id, employee_id, type, amount, TO_CHAR(transaction_date, 'YYYY-MM-DD') AS transaction_date, notes,
             COALESCE(payment_method, 'cash') AS payment_method,
             COALESCE(paid_from_drawer, FALSE) AS paid_from_drawer,
             branch_id,
             offline_uuid
      FROM employee_transactions
    `),
    db.query(`
      SELECT id, employee_id, month, basic_salary_override, work_days, allowed_leave_days, include_unused_leave_payout,
             unused_leave_amount_override, required_hours, overtime_amount_override, delay_deduction_override,
             absent_days_override, leave_days_override, half_days_override, COALESCE(penalty_days, 0) AS penalty_days,
             manual_deductions_override, manual_bonuses_override, COALESCE(commissions, 0) AS commissions,
             COALESCE(transportation_allowance, 0) AS transportation_allowance,
             COALESCE(old_advances, 0) AS old_advances, COALESCE(previous_dues, 0) AS previous_dues,
             COALESCE(external_debts, 0) AS external_debts, notes, updated_by, updated_at, offline_uuid
      FROM employee_payroll_adjustments
    `),
    db.query(`
      SELECT id, invoice_number, customer_name, customer_phone, product_description, measurements,
             total_amount, paid_amount, remaining_amount, COALESCE(payment_method, 'cash') AS payment_method,
             COALESCE(status, 'pending') AS status, TO_CHAR(created_at, 'YYYY-MM-DD') AS order_date,
             TO_CHAR(due_date, 'YYYY-MM-DD') AS due_date, seller_id, branch_id, created_by, offline_uuid, created_at
      FROM tailoring_orders
    `),
    db.query(`
      SELECT id, tailoring_order_id, amount, branch_id,
             TO_CHAR(payment_date, 'YYYY-MM-DD"T"HH24:MI:SS') AS payment_date,
             COALESCE(is_remainder, FALSE) AS is_remainder, COALESCE(payment_method, 'cash') AS payment_method, offline_uuid
      FROM tailoring_payments
    `),
    db.query(`
      SELECT id, order_id, customer_id, branch_id, description, COALESCE(status, 'pending') AS status,
             TO_CHAR(due_date, 'YYYY-MM-DD') AS due_date,
             TO_CHAR(created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at,
             inventory_id,
             offline_uuid, order_item_id, product_size
      FROM alterations
    `),
    db.query(`
      SELECT id, customer_id, seller_id,
             TO_CHAR(order_date, 'YYYY-MM-DD"T"HH24:MI:SS') AS order_date,
             total_amount, COALESCE(paid_amount, 0) AS paid_amount,
             COALESCE(change_amount, 0) AS change_amount, COALESCE(status, 'completed') AS status, branch_id,
             COALESCE(payment_method, 'cash') AS payment_method, COALESCE(total_cost_price, 0) AS total_cost_price,
             COALESCE(profit, 0) AS profit, COALESCE(invoice_discount, 0) AS invoice_discount,
             COALESCE(invoice_discount_type, 'amount') AS invoice_discount_type, branch_invoice_number,
             COALESCE(cash_amount, 0) AS cash_amount, COALESCE(card_amount, 0) AS card_amount,
             COALESCE(wallet_amount, 0) AS wallet_amount, COALESCE(bank_transfer_amount, 0) AS bank_transfer_amount,
             COALESCE(customer_credit_amount, 0) AS customer_credit_amount,
             COALESCE(wallet_overpayment_amount, 0) AS wallet_overpayment_amount,
             payment_splits, offline_uuid, COALESCE(order_source, 'pos') AS order_source
      FROM orders
    `),
    db.query(`
      SELECT id, order_id, inventory_id, quantity, price_at_time,
             COALESCE(discount, 0) AS discount, COALESCE(discount_type, 'amount') AS discount_type, size, color
      FROM order_items
    `),
    db.query(`
      SELECT id, order_id, amount, COALESCE(payment_method, 'cash') AS payment_method,
             TO_CHAR(payment_date, 'YYYY-MM-DD"T"HH24:MI:SS') AS payment_date,
             branch_id, seller_id, notes, offline_uuid
      FROM order_payments
    `),
    db.query(`
      SELECT id, order_id,
             TO_CHAR(return_date, 'YYYY-MM-DD"T"HH24:MI:SS') AS return_date,
             total_return_amount, reason, seller_id, branch_id,
             COALESCE(refund_method, 'cash') AS refund_method, offline_uuid
      FROM returns
    `),
    db.query(`
      SELECT id, return_id, inventory_id, quantity, price_at_time, size, color,
             COALESCE(discount, 0) AS discount, COALESCE(discount_type, 'amount') AS discount_type
      FROM return_items
    `),
    db.query(`
      SELECT id, customer_id, inventory_id, rental_inventory_id, seller_id, branch_id, branch_invoice_number,
             TO_CHAR(booking_date, 'YYYY-MM-DD') AS booking_date,
             TO_CHAR(pickup_date, 'YYYY-MM-DD') AS pickup_date,
             TO_CHAR(return_date, 'YYYY-MM-DD') AS return_date,
             TO_CHAR(actual_return_date, 'YYYY-MM-DD') AS actual_return_date,
             actual_pickup_date,
             total_price,
             COALESCE(deposit, 0) AS deposit,
             COALESCE(paid_amount, 0) AS paid_amount,
             COALESCE(remaining, 0) AS remaining,
             COALESCE(status, 'booked') AS status, notes,
             COALESCE(daily_fine, 50) AS daily_fine, COALESCE(fine_amount, 0) AS fine_amount,
             COALESCE(payment_method, 'cash') AS payment_method, national_id,
             COALESCE(id_card_guarantee, FALSE) AS id_card_guarantee, sale_order_id, offline_uuid, rental_group_uuid,
             COALESCE(is_prepared, FALSE) AS is_prepared, prepared_at, prepared_by, prep_notes,
             COALESCE(cash_amount, 0) AS cash_amount, COALESCE(card_amount, 0) AS card_amount,
             COALESCE(wallet_amount, 0) AS wallet_amount, COALESCE(bank_transfer_amount, 0) AS bank_transfer_amount,
             COALESCE(customer_credit_amount, 0) AS customer_credit_amount,
             COALESCE(wallet_overpayment_amount, 0) AS wallet_overpayment_amount,
             payment_splits, custom_items
      FROM rentals
    `),
    db.query(`
      SELECT id, rental_id, amount, COALESCE(payment_method, 'cash') AS payment_method,
             COALESCE(payment_type, 'settlement') AS payment_type,
             TO_CHAR(payment_date, 'YYYY-MM-DD"T"HH24:MI:SS') AS payment_date,
             branch_id, seller_id, notes, offline_uuid
      FROM rental_payments
    `),
    db.query(`
      SELECT id, supplier_id, branch_id, transaction_type, amount, COALESCE(payment_method, 'cash') AS payment_method,
             COALESCE(paid_from_drawer, TRUE) AS paid_from_drawer, transaction_date, notes, purchase_batch_id
      FROM supplier_transactions
    `),
    db.query(`
      SELECT id, supplier_id, inventory_id, branch_id, quantity, TO_CHAR(supply_date, 'YYYY-MM-DD') AS supply_date,
             cost_price, notes, purchase_batch_id, supplier_transaction_id
      FROM supply_records
    `),
    db.query(`
      SELECT id, product_type, inventory_id, rental_inventory_id, branch_id, quantity, condition, reason,
             COALESCE(estimated_loss, 0) AS estimated_loss, notes, reported_by,
             TO_CHAR(occurred_at, 'YYYY-MM-DD') AS occurred_at, COALESCE(status, 'recorded') AS status,
             created_at, offline_uuid, color_name, size_name, sizes_data,
             COALESCE(deduct_stock, TRUE) AS deduct_stock
      FROM worn_products
    `),
    db.query(`
      SELECT id, inventory_id, from_branch_id, to_branch_id, quantity, transfer_date, status, updated_at,
             sizes_data, created_by, sender_id, received_by, sender_name, received_by_name, created_by_name,
             notes, COALESCE(priority, 'normal') AS priority, offline_uuid
      FROM stock_transfers
    `),
    db.query(`
      SELECT id, customer_id, type, direction, amount, COALESCE(balance_before, 0) AS balance_before,
             COALESCE(balance_after, 0) AS balance_after, COALESCE(payment_method, 'cash') AS payment_method,
             reference_type, reference_id, reference_uuid, branch_id, created_by, notes, offline_uuid, created_at
      FROM customer_wallet_transactions
    `),
  ]);

  let empBranchTransfersRows = [];
  try {
    const ebtRes = await db.query(`
      SELECT id, employee_id, from_branch_id, to_branch_id,
             TO_CHAR(effective_date, 'YYYY-MM-DD') AS effective_date,
             notes, transferred_by, created_at
      FROM employee_branch_transfers
      ORDER BY id ASC
    `);
    empBranchTransfersRows = ebtRes.rows || [];
  } catch {}

  const resetTokenRow = (settingsRes?.rows || []).find((s) => s.key === 'system_reset_token');
  const systemResetToken = resetTokenRow?.value || null;

  return {
    timestamp: new Date().toISOString(),
    system_reset_token: systemResetToken,
    users: usersRes.rows,
    branches: branchesRes.rows,
    inventory: inventoryRes.rows,
    deleted_inventory_ids: (deletedInvRes?.rows || []).map((r) => r.id),
    inventory_branches: invBranchesRes.rows,
    rental_inventory: rentalInvRes.rows,
    deleted_rental_ids: (deletedRentalRes?.rows || []).map((r) => r.id),
    rental_inventory_branches: rentalBranchesRes.rows,
    deleted_supplier_ids: (deletedSuppliersRes?.rows || []).map((r) => r.id),
    deleted_customer_ids: (deletedCustomersRes?.rows || []).map((r) => r.id),
    colors: colorsRes.rows,
    sizes: sizesRes.rows,
    inventory_sizes: invSizesRes.rows,
    settings: settingsRes.rows,
    customers: customersRes.rows,
    employees: employeesRes.rows,
    suppliers: suppliersRes.rows,
    expenses: expensesRes.rows,
    attendance: attendanceRes.rows,
    employee_transactions: empTransRes.rows,
    employee_payroll_adjustments: empPayrollAdjRes.rows,
    tailoring_orders: tailoringOrdersRes.rows,
    tailoring_payments: tailoringPaymentsRes.rows,
    alterations: alterationsRes.rows,
    orders: ordersRes.rows,
    order_items: orderItemsRes.rows,
    order_payments: orderPaymentsRes.rows,
    returns: returnsRes.rows,
    return_items: returnItemsRes.rows,
    rentals: rentalsRes.rows,
    rental_payments: rentalPaymentsRes.rows,
    supplier_transactions: supplierTxRes.rows,
    supply_records: supplyRecordsRes.rows,
    worn_products: wornProductsRes.rows,
    stock_transfers: stockTransfersRes.rows,
    customer_wallet_transactions: customerWalletTxRes.rows,
    employee_branch_transfers: empBranchTransfersRows,
  };
}

function computeCatalogEtag(catalog) {
  // Exclude volatile timestamp so unchanged DB state produces an identical ETag even after TTL expires
  const { timestamp, ...stablePayload } = catalog;
  const hash = crypto.createHash('sha1').update(JSON.stringify(stablePayload)).digest('hex');
  return `"${hash}"`;
}

async function exportCatalogWithMeta(branchId = null) {
  const now = Date.now();
  const cached = state.catalogSnapshotCache;
  if (
    cached &&
    cached.mutationAt === state.lastServerMutationAt &&
    (now - cached.generatedAt) < CATALOG_SNAPSHOT_CACHE_TTL_MS
  ) {
    return cached;
  }

  const catalog = await exportCatalogForBranch(branchId);
  const etag = computeCatalogEtag(catalog);
  const json = JSON.stringify(catalog);
  const snapshot = {
    catalog,
    etag,
    json,
    generatedAt: Date.now(),
    mutationAt: state.lastServerMutationAt,
  };
  state.catalogSnapshotCache = snapshot;
  return snapshot;
}

module.exports = {
  exportCatalogForBranch,
  exportCatalogWithMeta,
  computeCatalogEtag,
};
