const db = require('../../../database/connection');
const { sanitizeSyncPayload } = require('../../../../shared/utils/sanitize');
const { touchServerMutation } = require('../sync.state');

const applyInventoryOperation = require('./inventory.apply');
const applyCustomerOperation = require('./customers.apply');
const applyHrOperation = require('./hr.apply');
const applyOrderOperation = require('./orders.apply');
const applyRentalOperation = require('./rentals.apply');
const applyAdminOperation = require('./admin.apply');
const applySupplierOperation = require('./suppliers.apply');
const applyTransferOperation = require('./transfers.apply');

const ENTITY_DISPATCHERS = {
  color: applyInventoryOperation,
  size: applyInventoryOperation,
  worn_product: applyInventoryOperation,
  product: applyInventoryOperation,
  inventory: applyInventoryOperation,

  customer: applyCustomerOperation,
  customer_wallet_transaction: applyCustomerOperation,
  expense: applyCustomerOperation,
  tailoring_order: applyCustomerOperation,

  attendance: applyHrOperation,
  employee_transaction: applyHrOperation,
  employee_payroll_adjustment: applyHrOperation,
  employee: applyHrOperation,
  employee_branch_transfer: applyHrOperation,

  order: applyOrderOperation,
  sale: applyOrderOperation,
  return: applyOrderOperation,
  alteration: applyOrderOperation,

  rental: applyRentalOperation,
  rental_status: applyRentalOperation,
  rental_inventory: applyRentalOperation,

  user: applyAdminOperation,
  branch: applyAdminOperation,
  settings: applyAdminOperation,

  supplier_transaction: applySupplierOperation,
  supplier: applySupplierOperation,

  stock_transfer: applyTransferOperation,
};

async function applyOperation(operation) {
  const rawPayload = operation.payload;
  let payload = {};
  if (typeof rawPayload === 'string') {
    try { payload = JSON.parse(rawPayload); } catch { payload = {}; }
  } else if (rawPayload && typeof rawPayload === 'object') {
    payload = rawPayload;
  }
  payload = sanitizeSyncPayload(operation.entity_type, payload);

  const handler = ENTITY_DISPATCHERS[operation.entity_type];
  const txResult = await db.transaction(async (tx) => {
    if (handler) {
      const handled = await handler(tx, operation, payload);
      if (handled !== null && handled !== undefined) {
        return handled;
      }
    }
    return { success: true };
  });

  touchServerMutation();
  return txResult;
}

module.exports = {
  applyOperation,
  ENTITY_DISPATCHERS,
};
