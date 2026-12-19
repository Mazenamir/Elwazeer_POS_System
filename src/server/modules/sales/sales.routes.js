const express = require('express');
const router = express.Router();
const controller = require('./sales.controller');
const { requirePermission } = require('../../middleware/auth.middleware');
const authService = require('../auth/auth.service');

const { requireSensitiveOperation } = require('../../middleware/sensitiveOperation.middleware');

const invoiceEditMw = requireSensitiveOperation('invoice_edit', 'invoice_edit');
async function requireInvoiceEditPassword(req, res, next) {
  return invoiceEditMw(req, res, next);
}

const returnMw = requireSensitiveOperation('return', 'order_return');
async function requireReturnPassword(req, res, next) {
  return returnMw(req, res, next);
}

// POS Sequence & Invoice Counter Reset (Admin Only)
router.get('/next-order-id', requirePermission('pos.sales.view', 'pos.sales.create'), controller.getNextOrderId);
router.post('/orders/reset-counter', (req, res, next) => {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'عفواً، تصفير عداد الفواتير متاح للمدير (Admin) فقط.' });
  }
  next();
}, controller.resetInvoiceCounter);

// Order Search & Branch Invoice Lookup (must be declared before /orders/:id)
router.get('/orders/search', requirePermission('pos.invoices.search', 'pos.invoices.view', 'pos.returns.view', 'pos.invoices.refund'), controller.searchOrders);
router.get('/orders/by-invoice/:invoiceNumber', requirePermission('pos.invoices.view', 'pos.sales.view', 'alterations.view', 'alterations.create', 'alterations.edit'), controller.getOrderByBranchInvoice);

// Orders CRUD & Cashier
router.get('/orders', requirePermission('pos.invoices.view'), controller.listOrders);
router.post('/orders', requirePermission('pos.sales.create'), controller.createOrder);
router.get('/orders/:id/details', requirePermission('pos.invoices.view', 'pos.returns.view', 'pos.invoices.refund'), controller.getOrderDetails);
router.post('/orders/:id/pay-remaining', requirePermission('pos.invoices.pay_remaining', 'pos.invoices.edit'), controller.payRemaining);
router.put('/orders/:id', requirePermission('pos.invoices.edit'), requireInvoiceEditPassword, controller.updateOrder);

// Returns
router.get('/returns', requirePermission('pos.returns.view'), controller.listReturns);
router.post('/returns', requirePermission('pos.invoices.refund'), requireReturnPassword, controller.createReturn);

module.exports = router;
