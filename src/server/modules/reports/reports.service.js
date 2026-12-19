const db = require('../../database/connection');
const config = require('../../config/env');
const { CAIRO_DATE_SQL } = require('../../../shared/constants/system');
const { getDatabaseCairoNow, getMonthRange, addDays } = require('../../../shared/utils/date');
const { likePattern } = require('../../../shared/utils/string');
const {
  getReportBranchId,
  canViewReportProfit,
  stripReportProfit,
  employeeTransactionReportAmountSql,
  employeeTransactionRemainingDeltaSql,
  normalizePaymentMethod,
  normalizedPaymentMethodSql,
  rowsByBranch,
  getDayRange,
  parseReportDateRange,
  sanitizeFormulaValue,
  formatCairoDateTime,
  getBranchCleanName,
  getReportBranchTitle,
  getBranchBranding,
  buildDaily20ColumnRows,
} = require('./reports.helpers');
const { hasPermission, isBranchScopedUser } = require('../../../shared/constants/permissions');
const { hasBranchAccess } = require('../../middleware/branchScope.middleware');
const { resolveCategoryQuery } = require('../inventory/inventory.helpers');
const {
  calculateEmployeeMonthlyPayroll,
  shouldIncludeEmployeeInMonth,
  computeAttendanceMetrics,
  computeWorkedMinutes,
  computeWorkedHours,
  formatHoursAsHHMM,
  formatTime12HourAmPm,
} = require('../hr/payroll.calculator');

async function getDashboard(query = {}, user = null) {
  if (!user) {
    const err = new Error('Unauthorized');
    err.statusCode = 401;
    throw err;
  }
  if (user.role !== 'admin' && !hasPermission(user, 'Dashboard.html')) {
    const err = new Error('Forbidden');
    err.statusCode = 403;
    throw err;
  }

  const branchId = getReportBranchId(user, query);
  const params = [];

  let branchFilter = '';
  if (branchId) {
    params.push(branchId);
    branchFilter = 'WHERE branch_id = $1';
  }
  const whereAnd = branchFilter ? branchFilter + ' AND' : 'WHERE';

  const range = query.range || '7days';
  let startSql = `(${CAIRO_DATE_SQL} - INTERVAL '6 days')`;
  let endSql = `(${CAIRO_DATE_SQL} + INTERVAL '1 day')`;
  let dateOnlyStartSql = `(${CAIRO_DATE_SQL} - INTERVAL '6 days')::date`;
  let dateOnlyEndSql = `${CAIRO_DATE_SQL}::date`;
  let rangeLabel = 'آخر 7 أيام';

  if (range === 'today') {
    startSql = `${CAIRO_DATE_SQL}`;
    endSql = `(${CAIRO_DATE_SQL} + INTERVAL '1 day')`;
    dateOnlyStartSql = `${CAIRO_DATE_SQL}::date`;
    dateOnlyEndSql = `${CAIRO_DATE_SQL}::date`;
    rangeLabel = 'اليوم';
  } else if (range === 'yesterday') {
    startSql = `(${CAIRO_DATE_SQL} - INTERVAL '1 day')`;
    endSql = `${CAIRO_DATE_SQL}`;
    dateOnlyStartSql = `(${CAIRO_DATE_SQL} - INTERVAL '1 day')::date`;
    dateOnlyEndSql = `(${CAIRO_DATE_SQL} - INTERVAL '1 day')::date`;
    rangeLabel = 'أمس';
  } else if (range === 'this_month') {
    startSql = `DATE_TRUNC('month', ${CAIRO_DATE_SQL})`;
    endSql = `(${CAIRO_DATE_SQL} + INTERVAL '1 day')`;
    dateOnlyStartSql = `DATE_TRUNC('month', ${CAIRO_DATE_SQL})::date`;
    dateOnlyEndSql = `${CAIRO_DATE_SQL}::date`;
    rangeLabel = 'هذا الشهر';
  } else if (range === '30days') {
    startSql = `(${CAIRO_DATE_SQL} - INTERVAL '29 days')`;
    endSql = `(${CAIRO_DATE_SQL} + INTERVAL '1 day')`;
    dateOnlyStartSql = `(${CAIRO_DATE_SQL} - INTERVAL '29 days')::date`;
    dateOnlyEndSql = `${CAIRO_DATE_SQL}::date`;
    rangeLabel = 'آخر 30 يوماً';
  }

  const [
    totalSalesRes,
    dailyReturnsRes,
    totalRentalsRes,
    totalFinesRes,
    totalTailoringRes,
    cogsRes,
    returnCogsRes,
    totalExpensesRes,
    salariesRes,
    ordersCountRes,
    newCustomersRes,
  ] = await Promise.all([
    db.query(`SELECT COALESCE(SUM(total_amount), 0) as total FROM orders ${whereAnd} status <> 'cancelled' AND order_date >= ${startSql} AND order_date < ${endSql}`, params),
    db.query(`SELECT COALESCE(SUM(total_return_amount), 0) as total FROM returns ${whereAnd} return_date >= ${startSql} AND return_date < ${endSql}`, params),
    db.query(`SELECT COALESCE(SUM(total_price), 0) as total FROM rentals ${whereAnd} status NOT IN ('cancelled', 'sold') AND booking_date >= ${startSql} AND booking_date < ${endSql}`, params),
    db.query(`SELECT COALESCE(SUM(fine_amount), 0) as total FROM rentals ${whereAnd} actual_return_date >= ${startSql} AND actual_return_date < ${endSql} AND status = 'returned'`, params),
    db.query(`SELECT COALESCE(SUM(amount), 0) as total FROM tailoring_payments ${whereAnd} payment_date >= ${startSql} AND payment_date < ${endSql}`, params),
    db.query(`SELECT COALESCE(SUM(oi.quantity * COALESCE(i.cost_price, 0)), 0) as total FROM order_items oi JOIN orders o ON oi.order_id = o.id LEFT JOIN inventory i ON oi.inventory_id = i.id WHERE o.status <> 'cancelled' ${branchId ? 'AND o.branch_id = $1' : ''} AND o.order_date >= ${startSql} AND o.order_date < ${endSql}`, params),
    db.query(`SELECT COALESCE(SUM(ri.quantity * COALESCE(i.cost_price, 0)), 0) as total FROM return_items ri JOIN returns r ON ri.return_id = r.id LEFT JOIN inventory i ON ri.inventory_id = i.id ${branchId ? 'WHERE r.branch_id = $1 AND' : 'WHERE'} r.return_date >= ${startSql} AND r.return_date < ${endSql}`, params),
    db.query(`SELECT COALESCE(SUM(amount), 0) as total FROM expenses ${whereAnd} COALESCE(category, '') <> 'bonus' AND expense_date >= ${dateOnlyStartSql} AND expense_date <= ${dateOnlyEndSql} AND is_deleted IS NOT TRUE`, params),
    db.query(`SELECT COALESCE(SUM(${employeeTransactionReportAmountSql('et')}), 0) as total FROM employee_transactions et JOIN employees e ON e.id = et.employee_id WHERE et.type IN ('salary_payment', 'advance', 'deduction', 'bonus') AND et.transaction_date >= ${dateOnlyStartSql} AND et.transaction_date <= ${dateOnlyEndSql} ${branchId ? 'AND COALESCE(et.branch_id, e.branch_id) = $1' : ''}`, params),
    db.query(`SELECT COUNT(*) as count FROM orders ${whereAnd} status <> 'cancelled' AND order_date >= ${startSql} AND order_date < ${endSql}`, params),
    db.query(`SELECT COUNT(*) as count FROM customers ${whereAnd} join_date >= ${dateOnlyStartSql} AND join_date <= ${dateOnlyEndSql}`, params),
  ]);

  const totalReturns = Number(dailyReturnsRes.rows[0]?.total) || 0;
  const netSales = (Number(totalSalesRes.rows[0]?.total) || 0) - totalReturns;
  const rentals = (Number(totalRentalsRes.rows[0]?.total) || 0) + (Number(totalFinesRes.rows[0]?.total) || 0);
  const tailoring = Number(totalTailoringRes.rows[0]?.total) || 0;
  const totalRevenuePeriod = netSales + rentals + tailoring;

  const cogsPeriod = Number(cogsRes.rows[0]?.total || 0) - Number(returnCogsRes.rows[0]?.total || 0);
  const totalExpenses = Number(totalExpensesRes.rows[0]?.total) || 0;
  const totalSalaries = Number(salariesRes.rows[0]?.total) || 0;
  const netProfitPeriod = totalRevenuePeriod - totalExpenses - totalSalaries - cogsPeriod;


  let lowStockQuery = `
    SELECT COUNT(*) as count 
    FROM inventory_branches ib
    JOIN inventory i ON ib.inventory_id = i.id
    WHERE ib.stock_level <= COALESCE(i.min_stock_level, 5)
  `;
  if (branchFilter) lowStockQuery += ' AND ib.branch_id = $1';
  const lowStockRes = await db.query(lowStockQuery, params);

  // Recent orders query - prefer orders within range, fallback to latest overall
  const recentOrdersInPeriodRes = await db.query(`
    SELECT o.id, o.id as invoice_number, c.name as customer_name, b.name as branch_name,
           o.order_date, o.order_date as created_at, o.status, o.total_amount
    FROM orders o
    LEFT JOIN customers c ON o.customer_id = c.id
    LEFT JOIN branches b ON o.branch_id = b.id
    WHERE o.status <> 'cancelled'
    ${branchId ? 'AND o.branch_id = $1' : ''}
    AND o.order_date >= ${startSql} AND o.order_date < ${endSql}
    ORDER BY o.order_date DESC
    LIMIT 8
  `, params);

  let recentOrders = recentOrdersInPeriodRes.rows;
  if (recentOrders.length === 0) {
    const recentOrdersFallbackRes = await db.query(`
      SELECT o.id, o.id as invoice_number, c.name as customer_name, b.name as branch_name,
             o.order_date, o.order_date as created_at, o.status, o.total_amount
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      LEFT JOIN branches b ON o.branch_id = b.id
      WHERE o.status <> 'cancelled'
      ${branchId ? 'AND o.branch_id = $1' : ''}
      ORDER BY o.order_date DESC
      LIMIT 8
    `, params);
    recentOrders = recentOrdersFallbackRes.rows;
  }

  // Top products within range, fallback to overall top products if none in range
  const topProductsPeriodRes = await db.query(`
    SELECT i.id, i.name, i.category, i.image_url as image, i.price,
           SUM(oi.quantity) as sales,
           SUM(oi.quantity) as total_sold,
           SUM(oi.quantity) as quantity,
           COALESCE(SUM(oi.quantity * COALESCE(oi.price_at_time, i.price, 0)), 0) as total_revenue
    FROM order_items oi
    JOIN orders o ON oi.order_id = o.id
    JOIN inventory i ON oi.inventory_id = i.id
    WHERE o.status <> 'cancelled'
    ${branchId ? 'AND o.branch_id = $1' : ''}
    AND o.order_date >= ${startSql} AND o.order_date < ${endSql}
    GROUP BY i.id, i.name, i.category, i.image_url, i.price
    ORDER BY sales DESC
    LIMIT 10
  `, params);

  let topProducts = topProductsPeriodRes.rows;
  if (topProducts.length === 0) {
    const topProductsFallbackRes = await db.query(`
      SELECT i.id, i.name, i.category, i.image_url as image, i.price,
             SUM(oi.quantity) as sales,
             SUM(oi.quantity) as total_sold,
             SUM(oi.quantity) as quantity,
             COALESCE(SUM(oi.quantity * COALESCE(oi.price_at_time, i.price, 0)), 0) as total_revenue
      FROM order_items oi
      JOIN orders o ON oi.order_id = o.id
      JOIN inventory i ON oi.inventory_id = i.id
      WHERE o.status <> 'cancelled'
      ${branchId ? 'AND o.branch_id = $1' : ''}
      GROUP BY i.id, i.name, i.category, i.image_url, i.price
      ORDER BY sales DESC
      LIMIT 10
    `, params);
    topProducts = topProductsFallbackRes.rows;
  }

  const isBranchMode = Boolean(config.IS_BRANCH_MODE || db._isBranchMode || db.sqlite);
  let revenueTrendQuery = '';
  if (range === 'today') {
    revenueTrendQuery = isBranchMode ? `
      WITH RECURSIVE hours(h) AS (
        SELECT (${CAIRO_DATE_SQL})
        UNION ALL
        SELECT datetime(h, '+1 hour') FROM hours WHERE h < datetime((${CAIRO_DATE_SQL}), '+23 hours')
      )
      SELECT 
        TO_CHAR(h, 'HH24:00') as day, 
        COALESCE(SUM(o.total_amount), 0) - COALESCE((
          SELECT SUM(total_return_amount) 
          FROM returns r 
          WHERE r.return_date >= h AND r.return_date < datetime(h, '+1 hour') ${branchFilter ? 'AND r.branch_id = $1' : ''}
        ), 0) as total, 
        h as date_val
      FROM hours
      LEFT JOIN orders o ON o.status <> 'cancelled' AND o.order_date >= h AND o.order_date < datetime(h, '+1 hour') ${branchFilter ? 'AND o.branch_id = $1' : ''}
      GROUP BY h
      ORDER BY h ASC
    ` : `
      SELECT 
        TO_CHAR(h, 'HH24:00') as day, 
        COALESCE(SUM(o.total_amount), 0) - COALESCE((
          SELECT SUM(total_return_amount) 
          FROM returns r 
          WHERE r.return_date >= h AND r.return_date < h + INTERVAL '1 hour' ${branchFilter ? 'AND r.branch_id = $1' : ''}
        ), 0) as total, 
        h as date_val
      FROM generate_series((${CAIRO_DATE_SQL})::timestamp, (${CAIRO_DATE_SQL})::timestamp + INTERVAL '23 hours', '1 hour') h
      LEFT JOIN orders o ON o.status <> 'cancelled' AND o.order_date >= h AND o.order_date < h + INTERVAL '1 hour' ${branchFilter ? 'AND o.branch_id = $1' : ''}
      GROUP BY h
      ORDER BY h ASC
    `;
  } else if (range === 'yesterday') {
    revenueTrendQuery = isBranchMode ? `
      WITH RECURSIVE hours(h) AS (
        SELECT date((${CAIRO_DATE_SQL}), '-1 day')
        UNION ALL
        SELECT datetime(h, '+1 hour') FROM hours WHERE h < datetime(date((${CAIRO_DATE_SQL}), '-1 day'), '+23 hours')
      )
      SELECT 
        TO_CHAR(h, 'HH24:00') as day, 
        COALESCE(SUM(o.total_amount), 0) - COALESCE((
          SELECT SUM(total_return_amount) 
          FROM returns r 
          WHERE r.return_date >= h AND r.return_date < datetime(h, '+1 hour') ${branchFilter ? 'AND r.branch_id = $1' : ''}
        ), 0) as total, 
        h as date_val
      FROM hours
      LEFT JOIN orders o ON o.status <> 'cancelled' AND o.order_date >= h AND o.order_date < datetime(h, '+1 hour') ${branchFilter ? 'AND o.branch_id = $1' : ''}
      GROUP BY h
      ORDER BY h ASC
    ` : `
      SELECT 
        TO_CHAR(h, 'HH24:00') as day, 
        COALESCE(SUM(o.total_amount), 0) - COALESCE((
          SELECT SUM(total_return_amount) 
          FROM returns r 
          WHERE r.return_date >= h AND r.return_date < h + INTERVAL '1 hour' ${branchFilter ? 'AND r.branch_id = $1' : ''}
        ), 0) as total, 
        h as date_val
      FROM generate_series((${CAIRO_DATE_SQL} - INTERVAL '1 day')::timestamp, (${CAIRO_DATE_SQL} - INTERVAL '1 day')::timestamp + INTERVAL '23 hours', '1 hour') h
      LEFT JOIN orders o ON o.status <> 'cancelled' AND o.order_date >= h AND o.order_date < h + INTERVAL '1 hour' ${branchFilter ? 'AND o.branch_id = $1' : ''}
      GROUP BY h
      ORDER BY h ASC
    `;
  } else if (range === 'this_month') {
    revenueTrendQuery = isBranchMode ? `
      WITH RECURSIVE days(d) AS (
        SELECT date(DATE_TRUNC('month', ${CAIRO_DATE_SQL}))
        UNION ALL
        SELECT date(d, '+1 day') FROM days WHERE d < date(${CAIRO_DATE_SQL})
      )
      SELECT 
        TO_CHAR(d, 'DD/MM') as day, 
        COALESCE(SUM(o.total_amount), 0) - COALESCE((
          SELECT SUM(total_return_amount) 
          FROM returns r 
          WHERE r.return_date >= d AND r.return_date < datetime(d, '+1 day') ${branchFilter ? 'AND r.branch_id = $1' : ''}
        ), 0) as total, 
        d as date_val
      FROM days
      LEFT JOIN orders o ON o.status <> 'cancelled' AND o.order_date >= d AND o.order_date < datetime(d, '+1 day') ${branchFilter ? 'AND o.branch_id = $1' : ''}
      GROUP BY d
      ORDER BY d ASC
    ` : `
      SELECT 
        TO_CHAR(d, 'DD/MM') as day, 
        COALESCE(SUM(o.total_amount), 0) - COALESCE((
          SELECT SUM(total_return_amount) 
          FROM returns r 
          WHERE r.return_date >= d AND r.return_date < d + INTERVAL '1 day' ${branchFilter ? 'AND r.branch_id = $1' : ''}
        ), 0) as total, 
        d as date_val
      FROM generate_series(DATE_TRUNC('month', ${CAIRO_DATE_SQL}), ${CAIRO_DATE_SQL}, '1 day') d
      LEFT JOIN orders o ON o.status <> 'cancelled' AND o.order_date >= d AND o.order_date < d + INTERVAL '1 day' ${branchFilter ? 'AND o.branch_id = $1' : ''}
      GROUP BY d
      ORDER BY d ASC
    `;
  } else if (range === '30days') {
    revenueTrendQuery = isBranchMode ? `
      WITH RECURSIVE days(d) AS (
        SELECT date(${CAIRO_DATE_SQL}, '-29 days')
        UNION ALL
        SELECT date(d, '+1 day') FROM days WHERE d < date(${CAIRO_DATE_SQL})
      )
      SELECT 
        TO_CHAR(d, 'DD/MM') as day, 
        COALESCE(SUM(o.total_amount), 0) - COALESCE((
          SELECT SUM(total_return_amount) 
          FROM returns r 
          WHERE r.return_date >= d AND r.return_date < datetime(d, '+1 day') ${branchFilter ? 'AND r.branch_id = $1' : ''}
        ), 0) as total, 
        d as date_val
      FROM days
      LEFT JOIN orders o ON o.status <> 'cancelled' AND o.order_date >= d AND o.order_date < datetime(d, '+1 day') ${branchFilter ? 'AND o.branch_id = $1' : ''}
      GROUP BY d
      ORDER BY d ASC
    ` : `
      SELECT 
        TO_CHAR(d, 'DD/MM') as day, 
        COALESCE(SUM(o.total_amount), 0) - COALESCE((
          SELECT SUM(total_return_amount) 
          FROM returns r 
          WHERE r.return_date >= d AND r.return_date < d + INTERVAL '1 day' ${branchFilter ? 'AND r.branch_id = $1' : ''}
        ), 0) as total, 
        d as date_val
      FROM generate_series(${CAIRO_DATE_SQL} - INTERVAL '29 days', ${CAIRO_DATE_SQL}, '1 day') d
      LEFT JOIN orders o ON o.status <> 'cancelled' AND o.order_date >= d AND o.order_date < d + INTERVAL '1 day' ${branchFilter ? 'AND o.branch_id = $1' : ''}
      GROUP BY d
      ORDER BY d ASC
    `;
  } else {
    // 7days
    revenueTrendQuery = isBranchMode ? `
      WITH RECURSIVE days(d) AS (
        SELECT date(${CAIRO_DATE_SQL}, '-6 days')
        UNION ALL
        SELECT date(d, '+1 day') FROM days WHERE d < date(${CAIRO_DATE_SQL})
      )
      SELECT 
        TO_CHAR(d, 'Day') as day, 
        COALESCE(SUM(o.total_amount), 0) - COALESCE((
          SELECT SUM(total_return_amount) 
          FROM returns r 
          WHERE r.return_date >= d AND r.return_date < datetime(d, '+1 day') ${branchFilter ? 'AND r.branch_id = $1' : ''}
        ), 0) as total, 
        d as date_val
      FROM days
      LEFT JOIN orders o ON o.status <> 'cancelled' AND o.order_date >= d AND o.order_date < datetime(d, '+1 day') ${branchFilter ? 'AND o.branch_id = $1' : ''}
      GROUP BY d
      ORDER BY d ASC
    ` : `
      SELECT 
        TO_CHAR(d, 'Day') as day, 
        COALESCE(SUM(o.total_amount), 0) - COALESCE((
          SELECT SUM(total_return_amount) 
          FROM returns r 
          WHERE r.return_date >= d AND r.return_date < d + INTERVAL '1 day' ${branchFilter ? 'AND r.branch_id = $1' : ''}
        ), 0) as total, 
        d as date_val
      FROM generate_series(${CAIRO_DATE_SQL} - INTERVAL '6 days', ${CAIRO_DATE_SQL}, '1 day') d
      LEFT JOIN orders o ON o.status <> 'cancelled' AND o.order_date >= d AND o.order_date < d + INTERVAL '1 day' ${branchFilter ? 'AND o.branch_id = $1' : ''}
      GROUP BY d
      ORDER BY d ASC
    `;
  }

  const revenueTrendRes = await db.query(revenueTrendQuery, params);

  return {
    range,
    rangeLabel,
    totalSales: totalRevenuePeriod,
    totalExpenses: totalExpenses,
    ordersToday: ordersCountRes.rows[0]?.count || 0,
    ordersCount: ordersCountRes.rows[0]?.count || 0,
    newCustomers: newCustomersRes.rows[0]?.count || 0,
    lowStock: lowStockRes.rows[0]?.count || 0,
    dailyReturns: totalReturns,
    totalReturns: totalReturns,
    netProfit: netProfitPeriod,
    recentOrders,
    topProducts,
    revenueTrend: revenueTrendRes.rows,
  };
}

async function getTopProductsByBranch(query = {}, user = null) {
  if (!user || (user.role !== 'admin' && user.role !== 'accountant' && user.branch_scope !== 'all' && !hasPermission(user, 'dashboard.stats.view') && !hasPermission(user, 'reports.sales.view'))) {
    const err = new Error('Forbidden');
    err.statusCode = 403;
    throw err;
  }

  const reportBranchId = getReportBranchId(user, query);
  const params = [config.TOP_PRODUCTS_LOOKBACK_DAYS];
  const where = [
    `o.status <> 'cancelled'`,
    `o.order_date >= ${CAIRO_DATE_SQL} - ($1::int * INTERVAL '1 day')`,
  ];
  const retWhere = [
    `r.return_date >= ${CAIRO_DATE_SQL} - ($1::int * INTERVAL '1 day')`,
  ];

  if (reportBranchId) {
    params.push(reportBranchId);
    where.push(`o.branch_id = $${params.length}`);
    retWhere.push(`r.branch_id = $${params.length}`);
  }

  const topProductsRes = await db.query(`
    WITH sold AS (
      SELECT oi.inventory_id, SUM(oi.quantity) as sold_qty
      FROM order_items oi
      JOIN orders o ON oi.order_id = o.id
      WHERE ${where.join(' AND ')}
      GROUP BY oi.inventory_id
    ),
    ret AS (
      SELECT ri.inventory_id, SUM(ri.quantity) as ret_qty
      FROM return_items ri
      JOIN returns r ON ri.return_id = r.id
      WHERE ${retWhere.join(' AND ')}
      GROUP BY ri.inventory_id
    )
    SELECT i.name, i.category, i.image_url as image, i.price,
           GREATEST(0, s.sold_qty - COALESCE(rt.ret_qty, 0)) as sales
    FROM sold s
    JOIN inventory i ON s.inventory_id = i.id
    LEFT JOIN ret rt ON rt.inventory_id = s.inventory_id
    WHERE GREATEST(0, s.sold_qty - COALESCE(rt.ret_qty, 0)) > 0
    ORDER BY sales DESC
    LIMIT 20
  `, params);

  return topProductsRes.rows;
}

async function getProfitReport(query = {}, user = null) {
  const range = parseReportDateRange(query);
  const month = range.month || query.month || (await getDatabaseCairoNow(db)).month;

  const reportBranchId = getReportBranchId(user, query);

  let branchQuery = 'SELECT id, name FROM branches';
  const params = [];
  if (reportBranchId) {
    branchQuery += ' WHERE id = $1';
    params.push(reportBranchId);
  }

  const branchesRes = await db.query(branchQuery, params);
  const branches = branchesRes.rows;
  const branchIds = branches.map(branch => Number(branch.id)).filter(Number.isFinite);

  if (branchIds.length === 0) {
    const emptySummary = {
      total_sales: 0,
      total_rentals: 0,
      total_tailoring: 0,
      total_revenue: 0,
      revenue: 0,
      cash_drawer: 0,
      cogs: 0,
      gross_profit: 0,
      expenses: 0,
      total_salaries_paid: 0,
      salaries: 0,
      net_profit: 0,
      profit_margin: 0,
      total_inventory_value: 0,
    };
    return {
      month,
      date_from: range.dateFrom,
      date_to: range.dateTo,
      revenue: 0,
      cogs: 0,
      gross_profit: 0,
      expenses: 0,
      net_profit: 0,
      profit_margin: 0,
      branch_reports: [],
      summary: canViewReportProfit(user) ? emptySummary : stripReportProfit(emptySummary),
      payments: [],
      expenses_details: { total: 0, items: [] },
      salaries_details: { total: 0, items: [] },
      tailoring_details: { total: 0, items: [] },
      attendance: [],
      sales_invoices: [],
      rental_invoices: [],
    };
  }

  const reportParams = [branchIds, range.start, range.end];

  const [
    salesRes,
    finesRes,
    returnsRes,
    cogsRes,
    returnCogsRes,
    expensesRes,
    salariesRes,
    rentalsRes,
    tailoringRes,
    cashRes,
    inventoryValueRes,
    advancesRes,
    supplierPaymentsRes,
    salaryDrawerPaymentsRes,
  ] = await Promise.all([
    db.query(
      `SELECT branch_id, COALESCE(SUM(total_amount), 0) as total
       FROM orders
       WHERE branch_id = ANY($1::int[]) AND status <> 'cancelled' AND order_date >= $2::date AND order_date < $3::date
       GROUP BY branch_id`,
      reportParams
    ),
    db.query(
      `SELECT branch_id, COALESCE(SUM(fine_amount), 0) as total
       FROM rentals
       WHERE branch_id = ANY($1::int[]) AND actual_return_date >= $2::date AND actual_return_date < $3::date AND status = 'returned'
       GROUP BY branch_id`,
      reportParams
    ),
    db.query(
      `SELECT branch_id,
              COALESCE(SUM(total_return_amount), 0) as total,
              COALESCE(SUM(CASE WHEN ${normalizedPaymentMethodSql("COALESCE(refund_method, 'cash')")} = 'cash' THEN total_return_amount ELSE 0 END), 0) as cash_total
       FROM returns
       WHERE branch_id = ANY($1::int[]) AND return_date >= $2::date AND return_date < $3::date
       GROUP BY branch_id`,
      reportParams
    ),
    db.query(
      `SELECT o.branch_id, COALESCE(SUM(oi.quantity * COALESCE(i.cost_price, 0)), 0) as total
       FROM order_items oi
       JOIN orders o ON oi.order_id = o.id
       LEFT JOIN inventory i ON i.id = oi.inventory_id
       WHERE o.branch_id = ANY($1::int[]) AND o.status <> 'cancelled' AND o.order_date >= $2::date AND o.order_date < $3::date
       GROUP BY o.branch_id`,
      reportParams
    ),
    db.query(
      `SELECT r.branch_id, COALESCE(SUM(ri.quantity * COALESCE(i.cost_price, 0)), 0) as total
       FROM return_items ri
       JOIN returns r ON ri.return_id = r.id
       LEFT JOIN inventory i ON i.id = ri.inventory_id
       WHERE r.branch_id = ANY($1::int[]) AND r.return_date >= $2::date AND r.return_date < $3::date
       GROUP BY r.branch_id`,
      reportParams
    ),
    db.query(
      `SELECT branch_id,
              COALESCE(SUM(amount), 0) as total,
              COALESCE(SUM(CASE WHEN ${normalizedPaymentMethodSql('payment_method')} = 'cash' THEN amount ELSE 0 END), 0) as cash_total
       FROM expenses
       WHERE branch_id = ANY($1::int[]) AND COALESCE(category, '') <> 'bonus' AND expense_date >= $2::date AND expense_date < $3::date AND is_deleted IS NOT TRUE
       GROUP BY branch_id`,
      reportParams
    ),
    db.query(
      `SELECT COALESCE(et.branch_id, e.branch_id) as branch_id, COALESCE(SUM(${employeeTransactionReportAmountSql('et')}), 0) as total
       FROM employee_transactions et
       JOIN employees e ON e.id = et.employee_id
       WHERE COALESCE(et.branch_id, e.branch_id) = ANY($1::int[])
         AND et.type IN ('salary_payment', 'advance', 'deduction', 'bonus')
         AND et.transaction_date >= $2::date
         AND et.transaction_date < $3::date
       GROUP BY COALESCE(et.branch_id, e.branch_id)`,
      reportParams
    ),
    db.query(
      `SELECT branch_id, COALESCE(SUM(total_price), 0) as total
       FROM rentals
       WHERE branch_id = ANY($1::int[]) AND status NOT IN ('cancelled', 'sold') AND booking_date >= $2::date AND booking_date < $3::date
       GROUP BY branch_id`,
      reportParams
    ),
    db.query(
      `SELECT branch_id, COALESCE(SUM(amount), 0) as total
       FROM tailoring_payments
       WHERE branch_id = ANY($1::int[]) AND payment_date >= $2::date AND payment_date < $3::date
       GROUP BY branch_id`,
      reportParams
    ),
    db.query(
      `SELECT branch_id, COALESCE(SUM(total), 0) as total
       FROM (
         SELECT branch_id,
                GREATEST(0, (
                  CASE
                    WHEN COALESCE(cash_amount, 0) > 0 THEN cash_amount
                    WHEN ${normalizedPaymentMethodSql('payment_method')} = 'cash' THEN GREATEST(0, paid_amount - COALESCE(change_amount, 0))
                    ELSE 0
                  END
                ) - COALESCE((
                  SELECT SUM(op_sub.amount)
                  FROM order_payments op_sub
                  WHERE op_sub.order_id = orders.id
                    AND ${normalizedPaymentMethodSql('op_sub.payment_method')} = 'cash'
                ), 0)) as total
         FROM orders
         WHERE branch_id = ANY($1::int[])
           AND status <> 'cancelled'
           AND order_date >= $2::date
           AND order_date < $3::date
           AND (
             COALESCE(cash_amount, 0) > 0
             OR ${normalizedPaymentMethodSql('payment_method')} = 'cash'
           )
         UNION ALL
         SELECT branch_id,
                GREATEST(0, (
                  CASE
                    WHEN ${normalizedPaymentMethodSql('payment_method')} = 'split' THEN COALESCE(cash_amount, 0)
                    WHEN ${normalizedPaymentMethodSql('payment_method')} = 'cash' THEN COALESCE(NULLIF(paid_amount, 0), deposit, 0)
                    ELSE 0
                  END
                ) - COALESCE((
                  SELECT SUM(rp_sub.amount)
                  FROM rental_payments rp_sub
                  WHERE rp_sub.rental_id = rentals.id
                    AND ${normalizedPaymentMethodSql('rp_sub.payment_method')} = 'cash'
                ), 0)) as total
         FROM rentals
         WHERE branch_id = ANY($1::int[])
           AND status <> 'cancelled'
           AND booking_date >= $2::date
           AND booking_date < $3::date
           AND (
             COALESCE(cash_amount, 0) > 0
             OR ${normalizedPaymentMethodSql('payment_method')} = 'cash'
           )
         UNION ALL
         SELECT branch_id,
                CASE
                  WHEN notes LIKE '%خصم%من التأمين%' THEN 0
                  WHEN notes LIKE '%(فيزا)%' OR notes LIKE '%(card)%' OR notes LIKE '%(visa)%' THEN 0
                  WHEN notes LIKE '%(انستاباي)%' OR notes LIKE '%(instapay)%' OR notes LIKE '%(bank)%' THEN 0
                  WHEN notes LIKE '%(محفظة)%' OR notes LIKE '%(wallet)%' THEN 0
                  ELSE fine_amount
                END as total
         FROM rentals
         WHERE branch_id = ANY($1::int[])
           AND actual_return_date >= $2::date
           AND actual_return_date < $3::date
           AND status = 'returned'
           AND COALESCE(fine_amount, 0) > 0
         UNION ALL
         SELECT p.branch_id, p.amount as total
         FROM tailoring_payments p
         JOIN tailoring_orders t ON p.tailoring_order_id = t.id
         WHERE p.branch_id = ANY($1::int[])
           AND p.payment_date >= $2::date
           AND p.payment_date < $3::date
           AND ${normalizedPaymentMethodSql('COALESCE(p.payment_method, t.payment_method)')} = 'cash'

           UNION ALL

           SELECT op.branch_id, op.amount as total

           FROM order_payments op

           WHERE op.branch_id = ANY($1::int[])

             AND op.payment_date >= $2::date

             AND op.payment_date < $3::date

             AND ${normalizedPaymentMethodSql('op.payment_method')} = 'cash'

           UNION ALL

           SELECT rp.branch_id, rp.amount as total

           FROM rental_payments rp

           WHERE rp.branch_id = ANY($1::int[])

             AND rp.payment_date >= $2::date

             AND rp.payment_date < $3::date

             AND ${normalizedPaymentMethodSql('rp.payment_method')} = 'cash'
       ) cash_payments
       GROUP BY branch_id`,
      reportParams
    ),
    db.query(
      `SELECT ib.branch_id, COALESCE(SUM(i.cost_price * ib.stock_level), 0) as total
       FROM inventory_branches ib
       JOIN inventory i ON i.id = ib.inventory_id
       WHERE ib.branch_id = ANY($1::int[])
       GROUP BY ib.branch_id`,
      [branchIds]
    ),
    db.query(
      `SELECT COALESCE(et.branch_id, e.branch_id) as branch_id, COALESCE(SUM(et.amount), 0) as total
       FROM employee_transactions et
       JOIN employees e ON e.id = et.employee_id
       WHERE COALESCE(et.branch_id, e.branch_id) = ANY($1::int[])
         AND et.type = 'advance'
         AND et.transaction_date >= $2::date
         AND et.transaction_date < $3::date
       GROUP BY COALESCE(et.branch_id, e.branch_id)`,
      reportParams
    ),
    db.query(
      `SELECT branch_id, COALESCE(SUM(amount), 0) as total
       FROM supplier_transactions
       WHERE branch_id = ANY($1::int[])
         AND transaction_type = 'payment'
         AND COALESCE(paid_from_drawer, TRUE) IS TRUE
         AND COALESCE(payment_method, 'cash') IN ('cash', 'نقدي', 'كاش')
         AND transaction_date >= $2::date
         AND transaction_date < $3::date
       GROUP BY branch_id`,
      reportParams
    ),
    db.query(
      `SELECT COALESCE(et.branch_id, e.branch_id) as branch_id, COALESCE(SUM(et.amount), 0) as total
       FROM employee_transactions et
       JOIN employees e ON e.id = et.employee_id
       WHERE COALESCE(et.branch_id, e.branch_id) = ANY($1::int[])
         AND et.type = 'salary_payment'
         AND COALESCE(et.paid_from_drawer, FALSE) IS TRUE
         AND COALESCE(et.payment_method, 'cash') IN ('cash', 'نقدي', 'كاش')
         AND et.transaction_date >= $2::date
         AND et.transaction_date < $3::date
       GROUP BY COALESCE(et.branch_id, e.branch_id)`,
      reportParams
    ),
  ]);

  const salesByBranch = rowsByBranch(salesRes.rows, row => Number(row.total));
  const finesByBranch = rowsByBranch(finesRes.rows, row => Number(row.total));
  const returnsByBranch = rowsByBranch(returnsRes.rows, row => Number(row.total));
  const cashReturnsByBranch = rowsByBranch(returnsRes.rows, row => Number(row.cash_total || 0));
  const cogsByBranch = rowsByBranch(cogsRes.rows, row => Number(row.total));
  const returnCogsByBranch = rowsByBranch(returnCogsRes.rows, row => Number(row.total));
  const expensesByBranch = rowsByBranch(expensesRes.rows, row => Number(row.total));
  const cashExpensesByBranch = rowsByBranch(expensesRes.rows, row => Number(row.cash_total));
  const salariesByBranch = rowsByBranch(salariesRes.rows, row => Number(row.total));
  const rentalsByBranch = rowsByBranch(rentalsRes.rows, row => Number(row.total));
  const tailoringByBranch = rowsByBranch(tailoringRes.rows, row => Number(row.total));
  const cashByBranch = rowsByBranch(cashRes.rows, row => Number(row.total));
  const inventoryValueByBranch = rowsByBranch(inventoryValueRes.rows, row => Number(row.total));
  const advancesByBranch = rowsByBranch(advancesRes.rows, row => Number(row.total));
  const supplierPaymentsByBranch = rowsByBranch(supplierPaymentsRes.rows, row => Number(row.total));
  const salaryDrawerPaymentsByBranch = rowsByBranch(salaryDrawerPaymentsRes.rows, row => Number(row.total));

  const report = branches.map(branch => {
    const branchId = Number(branch.id);
    const total_returns = returnsByBranch.get(branchId) || 0;
    const total_sales = (salesByBranch.get(branchId) || 0) - total_returns;
    const cogs = (cogsByBranch.get(branchId) || 0) - (returnCogsByBranch.get(branchId) || 0);
    const expenses = expensesByBranch.get(branchId) || 0;
    const cash_expenses = cashExpensesByBranch.get(branchId) || 0;
    const total_salaries_paid = salariesByBranch.get(branchId) || 0;
    const total_rentals = (rentalsByBranch.get(branchId) || 0) + (finesByBranch.get(branchId) || 0);
    const total_tailoring = tailoringByBranch.get(branchId) || 0;
    const total_revenue = total_sales + total_rentals + total_tailoring;
    const cash_returns = cashReturnsByBranch.get(branchId) || 0;
    const supplier_payments = supplierPaymentsByBranch.get(branchId) || 0;
    const salary_drawer_payments = salaryDrawerPaymentsByBranch.get(branchId) || 0;
    const cash_drawer = (cashByBranch.get(branchId) || 0) - cash_returns - cash_expenses - supplier_payments;
    const advances = advancesByBranch.get(branchId) || 0;
    const physical_cash_in_drawer = cash_drawer - advances - salary_drawer_payments;
    const gross_profit = total_revenue - cogs;
    const net_profit = total_revenue - (cogs + expenses + total_salaries_paid);
    const profit_margin = total_revenue > 0 ? (net_profit / total_revenue) * 100 : 0;

    return {
      branch_id: branch.id,
      branch_name: branch.name,
      total_sales,
      sales: total_sales,
      total_rentals,
      rentals: total_rentals,
      total_tailoring,
      tailoring: total_tailoring,
      total_revenue,
      revenue: total_revenue,
      cash_drawer: physical_cash_in_drawer,
      cash_in_drawer: physical_cash_in_drawer,
      physical_cash_in_drawer,
      gross_cash_drawer: cash_drawer,
      net_cash: physical_cash_in_drawer,
      cogs,
      gross_profit,
      expenses,
      total_expenses: expenses,
      cash_expenses,
      total_salaries_paid,
      salaries: total_salaries_paid,
      advances,
      total_advances: advances,
      supplier_payments,
      total_supplier_payments: supplier_payments,
      salary_drawer_payments,
      total_salary_cash_payments: salary_drawer_payments,
      total_expenses_and_advances: expenses + advances,
      net_profit,
      profit: net_profit,
      profit_margin,
      total_inventory_value: inventoryValueByBranch.get(branchId) || 0,
    };
  });

  const summary = report.reduce((acc, curr) => {
    acc.total_sales += curr.total_sales;
    acc.total_rentals += curr.total_rentals;
    acc.total_tailoring += curr.total_tailoring;
    acc.cogs += curr.cogs;
    acc.expenses += curr.expenses;
    acc.total_salaries_paid += curr.total_salaries_paid;
    acc.net_profit += curr.net_profit;
    acc.total_revenue += curr.total_revenue;
    acc.cash_drawer += (curr.gross_cash_drawer !== undefined ? curr.gross_cash_drawer : curr.cash_drawer);
    acc.physical_cash_in_drawer += (curr.physical_cash_in_drawer !== undefined ? curr.physical_cash_in_drawer : curr.cash_drawer);
    acc.total_advances += (curr.advances || 0);
    acc.supplier_payments += (curr.supplier_payments || 0);
    acc.total_supplier_payments += (curr.total_supplier_payments || curr.supplier_payments || 0);
    acc.salary_drawer_payments += (curr.salary_drawer_payments || 0);
    acc.total_inventory_value += curr.total_inventory_value;
    return acc;
  }, { total_sales: 0, total_rentals: 0, total_tailoring: 0, total_revenue: 0, cash_drawer: 0, physical_cash_in_drawer: 0, total_advances: 0, supplier_payments: 0, total_supplier_payments: 0, salary_drawer_payments: 0, cogs: 0, expenses: 0, total_salaries_paid: 0, net_profit: 0, total_inventory_value: 0 });

  const gross_profit = summary.total_revenue - summary.cogs;
  const net_profit = summary.net_profit;
  const profit_margin = summary.total_revenue > 0 ? (net_profit / summary.total_revenue) * 100 : 0;

  summary.revenue = summary.total_revenue;
  summary.sales = summary.total_sales;
  summary.rentals = summary.total_rentals;
  summary.tailoring = summary.total_tailoring;
  summary.salaries = summary.total_salaries_paid;
  summary.gross_profit = gross_profit;
  summary.profit = net_profit;
  summary.profit_margin = profit_margin;
  summary.gross_cash_drawer = summary.cash_drawer;
  summary.physical_cash_in_drawer = summary.gross_cash_drawer - summary.total_advances - summary.salary_drawer_payments;
  summary.cash_in_drawer = summary.physical_cash_in_drawer;
  summary.cash_drawer = summary.physical_cash_in_drawer;
  summary.supplier_payments = summary.total_supplier_payments;
  summary.total_salary_cash_payments = summary.salary_drawer_payments;
  summary.total_expenses_and_advances = summary.expenses + summary.total_advances;
  summary.total_sales_and_revenue = summary.total_revenue;
  summary.net_cash = summary.physical_cash_in_drawer;

  const paymentParams = reportBranchId ? [range.start, range.end, reportBranchId] : [range.start, range.end];
  const paymentBranchFilter = reportBranchId ? ' AND branch_id = $3' : '';

  const [paymentRes, expenseItemsRes, salaryItemsRes, tailoringItemsRes] = await Promise.all([
    db.query(
      `SELECT payment_method, SUM(total) as total
       FROM (
         SELECT ${normalizedPaymentMethodSql('payment_method')} as payment_method,
                GREATEST(0, (
                  CASE
                    WHEN ${normalizedPaymentMethodSql('payment_method')} = 'cash' THEN
                      COALESCE(NULLIF(cash_amount, 0), GREATEST(0, paid_amount - COALESCE(change_amount, 0)))
                    ELSE paid_amount
                  END
                ) - COALESCE((
                  SELECT SUM(op_sub.amount)
                  FROM order_payments op_sub
                  WHERE op_sub.order_id = orders.id
                ), 0)) as total
         FROM orders
         WHERE status <> 'cancelled' AND order_date >= $1::date AND order_date < $2::date${paymentBranchFilter}
           AND ${normalizedPaymentMethodSql('payment_method')} <> 'split'
           AND paid_amount > 0
         UNION ALL
         SELECT 'cash' as payment_method,
                GREATEST(0, COALESCE(cash_amount, 0) - COALESCE((
                  SELECT SUM(op_sub.amount) FROM order_payments op_sub
                  WHERE op_sub.order_id = orders.id AND ${normalizedPaymentMethodSql('op_sub.payment_method')} = 'cash'
                ), 0)) as total
         FROM orders
         WHERE status <> 'cancelled' AND order_date >= $1::date AND order_date < $2::date${paymentBranchFilter}
           AND ${normalizedPaymentMethodSql('payment_method')} = 'split' AND COALESCE(cash_amount, 0) > 0
         UNION ALL
         SELECT 'visa' as payment_method,
                GREATEST(0, COALESCE(card_amount, 0) - COALESCE((
                  SELECT SUM(op_sub.amount) FROM order_payments op_sub
                  WHERE op_sub.order_id = orders.id AND ${normalizedPaymentMethodSql('op_sub.payment_method')} IN ('card', 'visa')
                ), 0)) as total
         FROM orders
         WHERE status <> 'cancelled' AND order_date >= $1::date AND order_date < $2::date${paymentBranchFilter}
           AND ${normalizedPaymentMethodSql('payment_method')} = 'split' AND COALESCE(card_amount, 0) > 0
         UNION ALL
         SELECT 'bank_transfer' as payment_method,
                GREATEST(0, COALESCE(bank_transfer_amount, 0) - COALESCE((
                  SELECT SUM(op_sub.amount) FROM order_payments op_sub
                  WHERE op_sub.order_id = orders.id AND ${normalizedPaymentMethodSql('op_sub.payment_method')} IN ('bank_transfer', 'instapay')
                ), 0)) as total
         FROM orders
         WHERE status <> 'cancelled' AND order_date >= $1::date AND order_date < $2::date${paymentBranchFilter}
           AND ${normalizedPaymentMethodSql('payment_method')} = 'split' AND COALESCE(bank_transfer_amount, 0) > 0
         UNION ALL
         SELECT 'wallet' as payment_method,
                GREATEST(0, COALESCE(wallet_amount, 0) - COALESCE((
                  SELECT SUM(op_sub.amount) FROM order_payments op_sub
                  WHERE op_sub.order_id = orders.id AND ${normalizedPaymentMethodSql('op_sub.payment_method')} = 'wallet'
                ), 0)) as total
         FROM orders
         WHERE status <> 'cancelled' AND order_date >= $1::date AND order_date < $2::date${paymentBranchFilter}
           AND ${normalizedPaymentMethodSql('payment_method')} = 'split' AND COALESCE(wallet_amount, 0) > 0
         UNION ALL
         SELECT ${normalizedPaymentMethodSql('payment_method')} as payment_method,
                GREATEST(0, COALESCE(NULLIF(paid_amount, 0), deposit, 0) - COALESCE((
                  SELECT SUM(rp_sub.amount)
                  FROM rental_payments rp_sub
                  WHERE rp_sub.rental_id = rentals.id
                ), 0)) as total
         FROM rentals
         WHERE status <> 'cancelled' AND booking_date >= $1::date AND booking_date < $2::date${paymentBranchFilter}
           AND ${normalizedPaymentMethodSql('payment_method')} <> 'split'
           AND COALESCE(NULLIF(paid_amount, 0), deposit, 0) > 0
         UNION ALL
         SELECT 'cash' as payment_method,
                GREATEST(0, COALESCE(cash_amount, 0) - COALESCE((
                  SELECT SUM(rp_sub.amount) FROM rental_payments rp_sub
                  WHERE rp_sub.rental_id = rentals.id AND ${normalizedPaymentMethodSql('rp_sub.payment_method')} = 'cash'
                ), 0)) as total
         FROM rentals
         WHERE status <> 'cancelled' AND booking_date >= $1::date AND booking_date < $2::date${paymentBranchFilter}
           AND ${normalizedPaymentMethodSql('payment_method')} = 'split' AND COALESCE(cash_amount, 0) > 0
         UNION ALL
         SELECT 'visa' as payment_method,
                GREATEST(0, COALESCE(card_amount, 0) - COALESCE((
                  SELECT SUM(rp_sub.amount) FROM rental_payments rp_sub
                  WHERE rp_sub.rental_id = rentals.id AND ${normalizedPaymentMethodSql('rp_sub.payment_method')} IN ('card', 'visa')
                ), 0)) as total
         FROM rentals
         WHERE status <> 'cancelled' AND booking_date >= $1::date AND booking_date < $2::date${paymentBranchFilter}
           AND ${normalizedPaymentMethodSql('payment_method')} = 'split' AND COALESCE(card_amount, 0) > 0
         UNION ALL
         SELECT 'bank_transfer' as payment_method,
                GREATEST(0, COALESCE(bank_transfer_amount, 0) - COALESCE((
                  SELECT SUM(rp_sub.amount) FROM rental_payments rp_sub
                  WHERE rp_sub.rental_id = rentals.id AND ${normalizedPaymentMethodSql('rp_sub.payment_method')} IN ('bank_transfer', 'instapay')
                ), 0)) as total
         FROM rentals
         WHERE status <> 'cancelled' AND booking_date >= $1::date AND booking_date < $2::date${paymentBranchFilter}
           AND ${normalizedPaymentMethodSql('payment_method')} = 'split' AND COALESCE(bank_transfer_amount, 0) > 0
         UNION ALL
         SELECT 'wallet' as payment_method,
                GREATEST(0, COALESCE(wallet_amount, 0) - COALESCE((
                  SELECT SUM(rp_sub.amount) FROM rental_payments rp_sub
                  WHERE rp_sub.rental_id = rentals.id AND ${normalizedPaymentMethodSql('rp_sub.payment_method')} = 'wallet'
                ), 0)) as total
         FROM rentals
         WHERE status <> 'cancelled' AND booking_date >= $1::date AND booking_date < $2::date${paymentBranchFilter}
           AND ${normalizedPaymentMethodSql('payment_method')} = 'split' AND COALESCE(wallet_amount, 0) > 0
         UNION ALL
         SELECT CASE
                  WHEN COALESCE(notes, '') LIKE '%(فيزا)%' OR COALESCE(notes, '') LIKE '%(card)%' OR COALESCE(notes, '') LIKE '%(visa)%' THEN 'visa'
                  WHEN COALESCE(notes, '') LIKE '%(انستاباي)%' OR COALESCE(notes, '') LIKE '%(instapay)%' OR COALESCE(notes, '') LIKE '%(bank)%' THEN 'bank_transfer'
                  WHEN COALESCE(notes, '') LIKE '%(محفظة)%' OR COALESCE(notes, '') LIKE '%(wallet)%' THEN 'wallet'
                  ELSE 'cash'
                END as payment_method,
                fine_amount as total
         FROM rentals
         WHERE status = 'returned' AND actual_return_date >= $1::date AND actual_return_date < $2::date${paymentBranchFilter}
           AND COALESCE(fine_amount, 0) > 0
           AND NOT (COALESCE(notes, '') LIKE '%خصم%من التأمين%')
         UNION ALL
         SELECT ${normalizedPaymentMethodSql('op.payment_method')} as payment_method, op.amount as total
         FROM order_payments op
         WHERE op.payment_date >= $1::date AND op.payment_date < $2::date${paymentBranchFilter.replace('branch_id', 'op.branch_id')}
           AND COALESCE(op.amount, 0) > 0
         UNION ALL
         SELECT ${normalizedPaymentMethodSql('rp.payment_method')} as payment_method, rp.amount as total
         FROM rental_payments rp
         WHERE rp.payment_date >= $1::date AND rp.payment_date < $2::date${paymentBranchFilter.replace('branch_id', 'rp.branch_id')}
           AND COALESCE(rp.amount, 0) > 0
         UNION ALL
         SELECT ${normalizedPaymentMethodSql('COALESCE(p.payment_method, t.payment_method)')} as payment_method, p.amount as total
         FROM tailoring_payments p
         JOIN tailoring_orders t ON p.tailoring_order_id = t.id
         WHERE p.payment_date >= $1::date AND p.payment_date < $2::date${paymentBranchFilter.replace('branch_id', 'p.branch_id')}
           AND COALESCE(p.amount, 0) > 0
         UNION ALL
         SELECT CASE 
                  WHEN COALESCE(refund_method, 'cash') IN ('card', 'visa') THEN 'visa'
                  WHEN COALESCE(refund_method, 'cash') IN ('bank_transfer', 'instapay') THEN 'bank_transfer'
                  WHEN COALESCE(refund_method, 'cash') IN ('wallet', 'vodafone') THEN 'wallet'
                  ELSE 'cash'
                END as payment_method,
                -total_return_amount as total
         FROM returns
         WHERE return_date >= $1::date AND return_date < $2::date${paymentBranchFilter}
           AND COALESCE(refund_method, 'cash') <> 'customer_credit'
       ) payments
       GROUP BY payment_method`,
      paymentParams
    ),
    db.query(
      `SELECT e.id,
              TO_CHAR(e.expense_date, 'YYYY-MM-DD') as expense_date,
              COALESCE(NULLIF(e.category, ''), 'غير محدد') as category,
              COALESCE(e.amount, 0) as amount,
              COALESCE(e.notes, '') as notes,
              e.branch_id,
              COALESCE(b.name, '-') as branch_name,
              COALESCE(e.payment_method, 'cash') as payment_method
       FROM expenses e
       LEFT JOIN branches b ON e.branch_id = b.id
       WHERE e.branch_id = ANY($1::int[]) AND COALESCE(e.category, '') <> 'bonus' AND e.expense_date >= $2::date AND e.expense_date < $3::date AND e.is_deleted IS NOT TRUE
       ORDER BY e.expense_date DESC, e.id DESC
       LIMIT 200`,
      reportParams
    ),
    db.query(
      `WITH scoped_transactions AS (
         SELECT et.id,
                et.employee_id,
                et.type,
                et.amount,
                et.transaction_date,
                COALESCE(et.notes, '') as notes,
                e.basic_salary,
                e.name as employee_name,
                COALESCE(et.branch_id, e.branch_id) as branch_id,
                COALESCE(b.name, '-') as branch_name,
                ${employeeTransactionReportAmountSql('et')} as report_amount,
                ${employeeTransactionRemainingDeltaSql('et')} as remaining_delta
         FROM employee_transactions et
         JOIN employees e ON e.id = et.employee_id
         LEFT JOIN branches b ON b.id = COALESCE(et.branch_id, e.branch_id)
         WHERE COALESCE(et.branch_id, e.branch_id) = ANY($1::int[])
           AND et.type IN ('salary_payment', 'advance', 'deduction', 'bonus')
           AND et.transaction_date >= DATE_TRUNC('month', $2::date)::date
           AND et.transaction_date < $3::date
       ),
       with_remaining AS (
         SELECT *,
                basic_salary - SUM(remaining_delta) OVER (
                  PARTITION BY employee_id, DATE_TRUNC('month', transaction_date)
                  ORDER BY transaction_date, id
                ) as remaining_salary
         FROM scoped_transactions
       )
       SELECT id,
              TO_CHAR(transaction_date, 'YYYY-MM-DD') as payment_date,
              type as transaction_type,
              amount,
              report_amount,
              remaining_salary,
              notes,
              employee_id,
              employee_name,
              branch_id,
              branch_name
       FROM with_remaining
       WHERE transaction_date >= $2::date AND transaction_date < $3::date
       ORDER BY transaction_date DESC, id DESC
       LIMIT 300`,
      reportParams
    ),
    db.query(
      `SELECT p.id,
              t.invoice_number,
              t.customer_name,
              t.product_description,
              p.amount,
              t.total_amount,
              t.remaining_amount,
              p.branch_id,
              COALESCE(b.name, '-') as branch_name,
              TO_CHAR(p.payment_date, 'YYYY-MM-DD HH12:MI AM') as created_date,
              p.is_remainder,
              COALESCE(p.payment_method, t.payment_method, 'cash') as payment_method
       FROM tailoring_payments p
       JOIN tailoring_orders t ON p.tailoring_order_id = t.id
       LEFT JOIN branches b ON p.branch_id = b.id
       WHERE p.branch_id = ANY($1::int[]) AND p.payment_date >= $2::date AND p.payment_date < $3::date
       ORDER BY p.payment_date DESC
       LIMIT 300`,
      reportParams
    ),
  ]);

  const expenseDetails = {
    total: Number(summary.expenses || 0),
    items: expenseItemsRes.rows.map(row => ({
      ...row,
      amount: Number(row.amount || 0),
    })),
  };

  const salaryDetails = {
    total: Number(summary.total_salaries_paid || 0),
    items: salaryItemsRes.rows.map(row => ({
      ...row,
      amount: Number(row.amount || 0),
      report_amount: Number(row.report_amount || 0),
      remaining_salary: Number(row.remaining_salary || 0),
    })),
  };

  const tailoringDetails = {
    total: Number(summary.total_tailoring || 0),
    items: tailoringItemsRes.rows.map(row => ({
      ...row,
      amount: Number(row.amount || 0),
    })),
  };

  const [attendanceRes, salesInvoicesRes, rentalInvoicesRes] = await Promise.all([
    db.query(
      `SELECT a.employee_id, e.name as employee_name, b.name as branch_name, TO_CHAR(a.date, 'YYYY-MM-DD') as date, TO_CHAR(a.check_in, 'HH12:MI AM') as check_in, TO_CHAR(a.check_out, 'HH12:MI AM') as check_out, a.total_hours, a.notes
       FROM attendance a
       JOIN employees e ON a.employee_id = e.id
       LEFT JOIN branches b ON COALESCE(a.branch_id, e.branch_id) = b.id
       WHERE COALESCE(a.branch_id, e.branch_id) = ANY($1::int[]) AND a.date >= $2::date AND a.date < $3::date
       ORDER BY a.date DESC`,
      reportParams
    ),
    db.query(
      `SELECT COALESCE(o.branch_invoice_number, o.id) as invoice_number, o.total_amount as amount, o.paid_amount, GREATEST(o.total_amount - o.paid_amount, 0) as remainder, e.name as cashier_name, o.payment_method,
              o.cash_amount, o.card_amount, o.wallet_amount, o.bank_transfer_amount, o.payment_splits,
              TO_CHAR(o.order_date, 'YYYY-MM-DD HH12:MI AM') as created_date, 'sales' as invoice_type
       FROM orders o
       LEFT JOIN employees e ON o.seller_id = e.id
       WHERE o.branch_id = ANY($1::int[]) AND o.status <> 'cancelled' AND o.order_date >= $2::date AND o.order_date < $3::date
       ORDER BY o.order_date DESC LIMIT 1500`,
      reportParams
    ),
    db.query(
      `SELECT COALESCE(r.branch_invoice_number, r.id) as invoice_number, r.total_price as amount, r.deposit as paid_amount, r.remaining as remainder, r.status, e.name as cashier_name, r.payment_method,
              r.cash_amount, r.card_amount, r.wallet_amount, r.bank_transfer_amount, r.payment_splits,
              TO_CHAR(r.booking_date, 'YYYY-MM-DD HH12:MI AM') as created_date, 'rental' as invoice_type
       FROM rentals r
       LEFT JOIN employees e ON r.seller_id = e.id
       WHERE r.branch_id = ANY($1::int[]) AND r.status <> 'cancelled' AND r.booking_date >= $2::date AND r.booking_date < $3::date
       ORDER BY r.booking_date DESC LIMIT 1500`,
      reportParams
    ),
  ]);

  const electronicCollections = (paymentRes.rows || [])
    .filter(r => ['visa', 'bank_transfer', 'wallet'].includes(r.payment_method))
    .reduce((sum, r) => sum + Number(r.total || 0), 0);
  summary.electronic_collections = electronicCollections;

  const cairoNow = await getDatabaseCairoNow(db);
  const todayStart = cairoNow.date;
  const todayEnd = addDays(todayStart, 1);
  const mStart = `${cairoNow.month}-01`;
  const mEnd = addDays(`${cairoNow.month}-${new Date(parseInt(cairoNow.month.slice(0, 4), 10), parseInt(cairoNow.month.slice(5, 7), 10), 0).getDate()}`, 1);

  const [
    tOrders, tReturns, tRentals, tFines, tTailoring, tCogs, tRetCogs, tExpenses, tSalaries,
    mOrders, mReturns, mRentals, mFines, mTailoring, mCogs, mRetCogs, mExpenses, mSalaries
  ] = await Promise.all([
    db.query(`SELECT COALESCE(SUM(total_amount), 0) as rev FROM orders WHERE status <> 'cancelled' AND order_date >= $1::date AND order_date < $2::date ${reportBranchId ? 'AND branch_id = $3' : ''}`, [todayStart, todayEnd, ...(reportBranchId ? [reportBranchId] : [])]).catch(() => ({ rows: [{ rev: 0 }] })),
    db.query(`SELECT COALESCE(SUM(total_return_amount), 0) as ret FROM returns WHERE return_date >= $1::date AND return_date < $2::date ${reportBranchId ? 'AND branch_id = $3' : ''}`, [todayStart, todayEnd, ...(reportBranchId ? [reportBranchId] : [])]).catch(() => ({ rows: [{ ret: 0 }] })),
    db.query(`SELECT COALESCE(SUM(total_price), 0) as rev FROM rentals WHERE status NOT IN ('cancelled', 'sold') AND booking_date >= $1::date AND booking_date < $2::date ${reportBranchId ? 'AND branch_id = $3' : ''}`, [todayStart, todayEnd, ...(reportBranchId ? [reportBranchId] : [])]).catch(() => ({ rows: [{ rev: 0 }] })),
    db.query(`SELECT COALESCE(SUM(fine_amount), 0) as rev FROM rentals WHERE status = 'returned' AND actual_return_date >= $1::date AND actual_return_date < $2::date ${reportBranchId ? 'AND branch_id = $3' : ''}`, [todayStart, todayEnd, ...(reportBranchId ? [reportBranchId] : [])]).catch(() => ({ rows: [{ rev: 0 }] })),
    db.query(`SELECT COALESCE(SUM(amount), 0) as rev FROM tailoring_payments WHERE payment_date >= $1::date AND payment_date < $2::date ${reportBranchId ? 'AND branch_id = $3' : ''}`, [todayStart, todayEnd, ...(reportBranchId ? [reportBranchId] : [])]).catch(() => ({ rows: [{ rev: 0 }] })),
    db.query(`SELECT COALESCE(SUM(oi.quantity * COALESCE(i.cost_price, 0)), 0) as cogs FROM order_items oi JOIN orders o ON oi.order_id = o.id LEFT JOIN inventory i ON i.id = oi.inventory_id WHERE o.status <> 'cancelled' AND o.order_date >= $1::date AND o.order_date < $2::date ${reportBranchId ? 'AND o.branch_id = $3' : ''}`, [todayStart, todayEnd, ...(reportBranchId ? [reportBranchId] : [])]).catch(() => ({ rows: [{ cogs: 0 }] })),
    db.query(`SELECT COALESCE(SUM(ri.quantity * COALESCE(i.cost_price, 0)), 0) as cogs FROM return_items ri JOIN returns r ON ri.return_id = r.id LEFT JOIN inventory i ON i.id = ri.inventory_id WHERE r.return_date >= $1::date AND r.return_date < $2::date ${reportBranchId ? 'AND r.branch_id = $3' : ''}`, [todayStart, todayEnd, ...(reportBranchId ? [reportBranchId] : [])]).catch(() => ({ rows: [{ cogs: 0 }] })),
    db.query(`SELECT COALESCE(SUM(amount), 0) as t FROM expenses WHERE is_deleted IS NOT TRUE AND COALESCE(category, '') <> 'bonus' AND expense_date >= $1::date AND expense_date < $2::date ${reportBranchId ? 'AND branch_id = $3' : ''}`, [todayStart, todayEnd, ...(reportBranchId ? [reportBranchId] : [])]).catch(() => ({ rows: [{ t: 0 }] })),
    db.query(`SELECT COALESCE(SUM(${employeeTransactionReportAmountSql('et')}), 0) as t FROM employee_transactions et JOIN employees e ON e.id = et.employee_id WHERE et.type IN ('salary_payment', 'advance', 'deduction', 'bonus') AND et.transaction_date >= $1::date AND et.transaction_date < $2::date ${reportBranchId ? 'AND COALESCE(et.branch_id, e.branch_id) = $3' : ''}`, [todayStart, todayEnd, ...(reportBranchId ? [reportBranchId] : [])]).catch(() => ({ rows: [{ t: 0 }] })),
    db.query(`SELECT COALESCE(SUM(total_amount), 0) as rev FROM orders WHERE status <> 'cancelled' AND order_date >= $1::date AND order_date < $2::date ${reportBranchId ? 'AND branch_id = $3' : ''}`, [mStart, mEnd, ...(reportBranchId ? [reportBranchId] : [])]).catch(() => ({ rows: [{ rev: 0 }] })),
    db.query(`SELECT COALESCE(SUM(total_return_amount), 0) as ret FROM returns WHERE return_date >= $1::date AND return_date < $2::date ${reportBranchId ? 'AND branch_id = $3' : ''}`, [mStart, mEnd, ...(reportBranchId ? [reportBranchId] : [])]).catch(() => ({ rows: [{ ret: 0 }] })),
    db.query(`SELECT COALESCE(SUM(total_price), 0) as rev FROM rentals WHERE status NOT IN ('cancelled', 'sold') AND booking_date >= $1::date AND booking_date < $2::date ${reportBranchId ? 'AND branch_id = $3' : ''}`, [mStart, mEnd, ...(reportBranchId ? [reportBranchId] : [])]).catch(() => ({ rows: [{ rev: 0 }] })),
    db.query(`SELECT COALESCE(SUM(fine_amount), 0) as rev FROM rentals WHERE status = 'returned' AND actual_return_date >= $1::date AND actual_return_date < $2::date ${reportBranchId ? 'AND branch_id = $3' : ''}`, [mStart, mEnd, ...(reportBranchId ? [reportBranchId] : [])]).catch(() => ({ rows: [{ rev: 0 }] })),
    db.query(`SELECT COALESCE(SUM(amount), 0) as rev FROM tailoring_payments WHERE payment_date >= $1::date AND payment_date < $2::date ${reportBranchId ? 'AND branch_id = $3' : ''}`, [mStart, mEnd, ...(reportBranchId ? [reportBranchId] : [])]).catch(() => ({ rows: [{ rev: 0 }] })),
    db.query(`SELECT COALESCE(SUM(oi.quantity * COALESCE(i.cost_price, 0)), 0) as cogs FROM order_items oi JOIN orders o ON oi.order_id = o.id LEFT JOIN inventory i ON i.id = oi.inventory_id WHERE o.status <> 'cancelled' AND o.order_date >= $1::date AND o.order_date < $2::date ${reportBranchId ? 'AND o.branch_id = $3' : ''}`, [mStart, mEnd, ...(reportBranchId ? [reportBranchId] : [])]).catch(() => ({ rows: [{ cogs: 0 }] })),
    db.query(`SELECT COALESCE(SUM(ri.quantity * COALESCE(i.cost_price, 0)), 0) as cogs FROM return_items ri JOIN returns r ON ri.return_id = r.id LEFT JOIN inventory i ON i.id = ri.inventory_id WHERE r.return_date >= $1::date AND r.return_date < $2::date ${reportBranchId ? 'AND r.branch_id = $3' : ''}`, [mStart, mEnd, ...(reportBranchId ? [reportBranchId] : [])]).catch(() => ({ rows: [{ cogs: 0 }] })),
    db.query(`SELECT COALESCE(SUM(amount), 0) as t FROM expenses WHERE is_deleted IS NOT TRUE AND COALESCE(category, '') <> 'bonus' AND expense_date >= $1::date AND expense_date < $2::date ${reportBranchId ? 'AND branch_id = $3' : ''}`, [mStart, mEnd, ...(reportBranchId ? [reportBranchId] : [])]).catch(() => ({ rows: [{ t: 0 }] })),
    db.query(`SELECT COALESCE(SUM(${employeeTransactionReportAmountSql('et')}), 0) as t FROM employee_transactions et JOIN employees e ON e.id = et.employee_id WHERE et.type IN ('salary_payment', 'advance', 'deduction', 'bonus') AND et.transaction_date >= $1::date AND et.transaction_date < $2::date ${reportBranchId ? 'AND COALESCE(et.branch_id, e.branch_id) = $3' : ''}`, [mStart, mEnd, ...(reportBranchId ? [reportBranchId] : [])]).catch(() => ({ rows: [{ t: 0 }] })),
  ]);

  const todayRev = (Number(tOrders.rows[0]?.rev || 0) - Number(tReturns.rows[0]?.ret || 0))
    + Number(tRentals.rows[0]?.rev || 0) + Number(tFines.rows[0]?.rev || 0) + Number(tTailoring.rows[0]?.rev || 0);
  const todayCogs = Math.max(0, Number(tCogs.rows[0]?.cogs || 0) - Number(tRetCogs.rows[0]?.cogs || 0));
  const todayExp = Number(tExpenses.rows[0]?.t || 0);
  const todaySal = Number(tSalaries.rows[0]?.t || 0);

  const monthRev = (Number(mOrders.rows[0]?.rev || 0) - Number(mReturns.rows[0]?.ret || 0))
    + Number(mRentals.rows[0]?.rev || 0) + Number(mFines.rows[0]?.rev || 0) + Number(mTailoring.rows[0]?.rev || 0);
  const monthCogs = Math.max(0, Number(mCogs.rows[0]?.cogs || 0) - Number(mRetCogs.rows[0]?.cogs || 0));
  const monthExp = Number(mExpenses.rows[0]?.t || 0);
  const monthSal = Number(mSalaries.rows[0]?.t || 0);

  summary.today_revenue = todayRev;
  summary.today_cogs = todayCogs;
  summary.today_expenses = todayExp;
  summary.today_profit = todayRev - todayCogs - todayExp - todaySal;
  summary.month_revenue = monthRev;
  summary.month_cogs = monthCogs;
  summary.month_expenses = monthExp;
  summary.month_profit = monthRev - monthCogs - monthExp - monthSal;

  const canViewProfit = canViewReportProfit(user);

  return {
    month: range.month || month,
    date_from: range.dateFrom,
    date_to: range.dateTo,
    revenue: summary.total_revenue,
    total_revenue: summary.total_revenue,
    total_sales: summary.total_sales,
    sales: summary.total_sales,
    total_rentals: summary.total_rentals,
    rentals: summary.total_rentals,
    total_tailoring: summary.total_tailoring,
    cogs: canViewProfit ? summary.cogs : undefined,
    gross_profit: canViewProfit ? gross_profit : undefined,
    expenses: summary.expenses,
    salaries: summary.total_salaries_paid,
    total_salaries_paid: summary.total_salaries_paid,
    cash_drawer: summary.cash_drawer,
    cash_in_drawer: summary.cash_drawer,
    physical_cash_in_drawer: summary.physical_cash_in_drawer,
    electronic_collections: summary.electronic_collections,
    total_advances: summary.total_advances,
    total_expenses_and_advances: summary.total_expenses_and_advances,
    today_profit: canViewProfit ? summary.today_profit : undefined,
    month_profit: canViewProfit ? summary.month_profit : undefined,
    today_revenue: summary.today_revenue,
    month_revenue: summary.month_revenue,
    net_cash: summary.cash_drawer,
    net_profit: canViewProfit ? net_profit : undefined,
    profit: canViewProfit ? net_profit : undefined,
    profit_margin: canViewProfit ? profit_margin : undefined,
    branch_reports: canViewProfit ? report : report.map(stripReportProfit),
    branch_sales: canViewProfit ? report : report.map(stripReportProfit),
    summary: canViewProfit ? summary : stripReportProfit(summary),
    payments: paymentRes.rows,
    payment_methods: paymentRes.rows.map(r => ({
      method: r.payment_method,
      total_amount: Number(r.total || 0),
      total: Number(r.total || 0),
    })),
    expenses_details: expenseDetails,
    salaries_details: salaryDetails,
    tailoring_details: tailoringDetails,
    tailoring: tailoringDetails,
    attendance: (attendanceRes.rows || []).map((row) => {
      const notesStr = String(row.notes || '');
      const statusStr = String(row.status || '');
      const isAbsentOrLeave = statusStr === 'absent' || statusStr === 'leave' || notesStr.includes('غياب') || notesStr.includes('إجازة') || notesStr.includes('جاز');
      let workedMinutes = 0;
      if (isAbsentOrLeave) {
        workedMinutes = 0;
      } else if (row.check_in && row.check_out) {
        workedMinutes = computeWorkedMinutes(row.check_in, row.check_out);
      } else {
        workedMinutes = Math.round(Math.max(0, Number(row.total_hours || 0)) * 60);
      }
      const hours = Math.round((workedMinutes / 60) * 100) / 100;
      return {
        ...row,
        check_in: formatTime12HourAmPm(row.check_in) || row.check_in,
        check_out: formatTime12HourAmPm(row.check_out) || row.check_out,
        total_hours: hours,
        worked_minutes: Math.round(workedMinutes),
        hours_formatted: workedMinutes > 0 ? formatHoursAsHHMM(workedMinutes, { isMinutes: true }) : '',
      };
    }),
    sales_invoices: (salesInvoicesRes.rows || []).map((inv) => {
      let splits = typeof inv.payment_splits === 'string' ? (() => { try { return JSON.parse(inv.payment_splits); } catch { return null; } })() : inv.payment_splits;
      if ((!splits || splits.length === 0) && inv.payment_method === 'split') {
        splits = [];
        if (Number(inv.cash_amount) > 0) splits.push({ method: 'cash', amount: Number(inv.cash_amount) });
        if (Number(inv.card_amount) > 0) splits.push({ method: 'card', amount: Number(inv.card_amount) });
        if (Number(inv.bank_transfer_amount) > 0) splits.push({ method: 'bank_transfer', amount: Number(inv.bank_transfer_amount) });
        if (Number(inv.wallet_amount) > 0) splits.push({ method: 'wallet', amount: Number(inv.wallet_amount) });
      }
      return {
        ...inv,
        payment_splits: splits,
      };
    }),
    rental_invoices: (rentalInvoicesRes.rows || []).map((inv) => {
      let splits = typeof inv.payment_splits === 'string' ? (() => { try { return JSON.parse(inv.payment_splits); } catch { return null; } })() : inv.payment_splits;
      if ((!splits || splits.length === 0) && inv.payment_method === 'split') {
        splits = [];
        if (Number(inv.cash_amount) > 0) splits.push({ method: 'cash', amount: Number(inv.cash_amount) });
        if (Number(inv.card_amount) > 0) splits.push({ method: 'card', amount: Number(inv.card_amount) });
        if (Number(inv.bank_transfer_amount) > 0) splits.push({ method: 'bank_transfer', amount: Number(inv.bank_transfer_amount) });
        if (Number(inv.wallet_amount) > 0) splits.push({ method: 'wallet', amount: Number(inv.wallet_amount) });
      }
      return {
        ...inv,
        payment_splits: splits,
      };
    }),
  };
}

async function getMonthlyHistory(query = {}, user = null) {
  const reportBranchId = getReportBranchId(user, query);

  let fMonth = query.from_month && /^\d{4}-\d{2}$/.test(query.from_month) ? query.from_month : null;
  let tMonth = query.to_month && /^\d{4}-\d{2}$/.test(query.to_month) ? query.to_month : null;
  if (fMonth && tMonth && fMonth > tMonth) {
    const tmp = fMonth;
    fMonth = tMonth;
    tMonth = tmp;
  }
  const fromMonth = fMonth ? fMonth + '-01' : null;
  const toMonth = tMonth ? tMonth + '-01' : null;

  const startMonthExpr = fromMonth
    ? `'${fromMonth}'::date`
    : `DATE_TRUNC('month', ${CAIRO_DATE_SQL}) - INTERVAL '11 months'`;
  const endMonthExpr = toMonth
    ? `DATE_TRUNC('month', '${toMonth}'::date) + INTERVAL '1 month'`
    : `DATE_TRUNC('month', ${CAIRO_DATE_SQL}) + INTERVAL '1 month'`;
  const currentMonthExpr = toMonth
    ? `DATE_TRUNC('month', '${toMonth}'::date)`
    : `DATE_TRUNC('month', ${CAIRO_DATE_SQL})`;

  let branchFilter = '';
  let orderBranchFilter = '';
  let rentalBranchFilter = '';
  let returnBranchFilter = '';
  let employeeBranchFilter = '';
  const params = [];

  if (reportBranchId) {
    branchFilter = 'AND branch_id = $1';
    orderBranchFilter = 'AND o.branch_id = $1';
    rentalBranchFilter = 'AND r.branch_id = $1';
    returnBranchFilter = 'AND r.branch_id = $1';
    employeeBranchFilter = 'AND COALESCE(et.branch_id, e.branch_id) = $1';
    params.push(reportBranchId);
  }

  const isBranch = Boolean(config.IS_BRANCH_MODE || db._isBranchMode || db.sqlite);
  const monthsCte = isBranch
    ? `months(month_start) AS (
         SELECT date((SELECT start_month FROM bounds))
         UNION ALL
         SELECT date(month_start, '+1 month')
         FROM months
         WHERE month_start < date(${currentMonthExpr})
       )`
    : `months AS (
         SELECT generate_series(
           (SELECT start_month FROM bounds),
           ${currentMonthExpr},
           '1 month'
         )::date as month_start
       )`;

  const sqlQuery = `
    WITH ${isBranch ? 'RECURSIVE' : ''} bounds AS (
      SELECT ${startMonthExpr} as start_month,
             ${endMonthExpr} as end_month
    ),
    ${monthsCte},
    orders_m AS (
      SELECT DATE_TRUNC('month', order_date)::date as month_start, SUM(total_amount) as total
      FROM orders, bounds
      WHERE status <> 'cancelled' AND order_date >= bounds.start_month AND order_date < bounds.end_month ${branchFilter}
      GROUP BY 1
    ),
    returns_m AS (
      SELECT DATE_TRUNC('month', return_date)::date as month_start, SUM(total_return_amount) as total
      FROM returns, bounds
      WHERE return_date >= bounds.start_month AND return_date < bounds.end_month ${branchFilter}
      GROUP BY 1
    ),
    fines_m AS (
      SELECT DATE_TRUNC('month', actual_return_date)::date as month_start, SUM(fine_amount) as total
      FROM rentals, bounds
      WHERE actual_return_date >= bounds.start_month AND actual_return_date < bounds.end_month AND status = 'returned' ${branchFilter}
      GROUP BY 1
    ),
    rentals_m AS (
      SELECT DATE_TRUNC('month', booking_date)::date as month_start, SUM(total_price) as total
      FROM rentals, bounds
      WHERE status NOT IN ('cancelled', 'sold') AND booking_date >= bounds.start_month AND booking_date < bounds.end_month ${branchFilter}
      GROUP BY 1
    ),
    tailoring_m AS (
      SELECT DATE_TRUNC('month', payment_date)::date as month_start, SUM(amount) as total
      FROM tailoring_payments, bounds
      WHERE payment_date >= bounds.start_month AND payment_date < bounds.end_month ${branchFilter}
      GROUP BY 1
    ),
    expenses_m AS (
      SELECT DATE_TRUNC('month', expense_date)::date as month_start, SUM(amount) as total
      FROM expenses, bounds
      WHERE COALESCE(category, '') <> 'bonus' AND expense_date >= bounds.start_month AND expense_date < bounds.end_month AND is_deleted IS NOT TRUE ${branchFilter}
      GROUP BY 1
    ),
    salaries_m AS (
      SELECT DATE_TRUNC('month', et.transaction_date)::date as month_start,
             COALESCE(SUM(${employeeTransactionReportAmountSql('et')}), 0) as total
      FROM employee_transactions et
      JOIN employees e ON e.id = et.employee_id
      LEFT JOIN branches eb ON eb.id = COALESCE(et.branch_id, e.branch_id)
      CROSS JOIN bounds
      WHERE et.type IN ('salary_payment', 'advance', 'deduction', 'bonus')
        AND et.transaction_date >= bounds.start_month
        AND et.transaction_date < bounds.end_month
        ${employeeBranchFilter}
      GROUP BY 1
    ),
    cogs_m AS (
      SELECT DATE_TRUNC('month', o.order_date)::date as month_start,
             SUM(oi.quantity * COALESCE(i.cost_price, 0)) as total
      FROM order_items oi
      JOIN orders o ON oi.order_id = o.id
      LEFT JOIN inventory i ON i.id = oi.inventory_id
      CROSS JOIN bounds
      WHERE o.status <> 'cancelled' AND o.order_date >= bounds.start_month AND o.order_date < bounds.end_month ${orderBranchFilter}
      GROUP BY 1
    ),
    return_cogs_m AS (
      SELECT DATE_TRUNC('month', r.return_date)::date as month_start,
             SUM(ri.quantity * COALESCE(i.cost_price, 0)) as total
      FROM return_items ri
      JOIN returns r ON ri.return_id = r.id
      LEFT JOIN inventory i ON i.id = ri.inventory_id
      CROSS JOIN bounds
      WHERE r.return_date >= bounds.start_month AND r.return_date < bounds.end_month ${returnBranchFilter}
      GROUP BY 1
    )
    SELECT TO_CHAR(m.month_start, 'YYYY-MM') as month_str,
           COALESCE(orders_m.total, 0) - COALESCE(returns_m.total, 0) as revenue,
           COALESCE(fines_m.total, 0) as fines,
           COALESCE(rentals_m.total, 0) as rentals,
           COALESCE(tailoring_m.total, 0) as tailoring,
           COALESCE(expenses_m.total, 0) as expenses,
           COALESCE(salaries_m.total, 0) as salaries,
           COALESCE(cogs_m.total, 0) - COALESCE(return_cogs_m.total, 0) as cogs
    FROM months m
    LEFT JOIN orders_m ON orders_m.month_start = m.month_start
    LEFT JOIN returns_m ON returns_m.month_start = m.month_start
    LEFT JOIN fines_m ON fines_m.month_start = m.month_start
    LEFT JOIN rentals_m ON rentals_m.month_start = m.month_start
    LEFT JOIN tailoring_m ON tailoring_m.month_start = m.month_start
    LEFT JOIN expenses_m ON expenses_m.month_start = m.month_start
    LEFT JOIN salaries_m ON salaries_m.month_start = m.month_start
    LEFT JOIN cogs_m ON cogs_m.month_start = m.month_start
    LEFT JOIN return_cogs_m ON return_cogs_m.month_start = m.month_start
    ORDER BY m.month_start DESC
  `;

  const [{ rows }, cairoNow] = await Promise.all([
    db.query(sqlQuery, params),
    getDatabaseCairoNow(db),
  ]);

  let history = rows.map(r => {
    const totalRev = Number(r.revenue) + Number(r.rentals) + Number(r.fines) + Number(r.tailoring);
    const sales = Number(r.revenue);
    const rentals = Number(r.rentals) + Number(r.fines);
    const tailoring = Number(r.tailoring);
    const expenses = Number(r.expenses);
    const salaries = Number(r.salaries);
    const cogs = Number(r.cogs);
    const profit = totalRev - (expenses + salaries + cogs);
    const grossProfit = totalRev - cogs;
    return {
      month: r.month_str,
      revenue: totalRev,
      total_revenue: totalRev,
      sales,
      sales_revenue: sales,
      rentals,
      rental_revenue: rentals,
      tailoring,
      tailoring_revenue: tailoring,
      expenses,
      salaries,
      cogs,
      gross_profit: grossProfit,
      net_profit: profit,
      profit,
    };
  }).filter(m => m.revenue !== 0 || m.expenses !== 0 || m.salaries !== 0 || m.cogs !== 0 || m.month === cairoNow.month);

  if (!canViewReportProfit(user)) {
    history = history.map(stripReportProfit);
  }

  return history;
}

async function getDailyHistory(query = {}, user = null) {
  const range = parseReportDateRange(query);
  const requestedDays = Number.parseInt(query.days, 10);
  const days = Number.isInteger(requestedDays) ? Math.max(1, Math.min(requestedDays, 365)) : 30;

  const cairoNow = await getDatabaseCairoNow(db);
  const cairoToday = cairoNow?.date || new Date().toISOString().slice(0, 10);

  let startDay = range.dateFrom;
  let currentDay = range.dateTo;
  let endDay = range.end;

  if (!range.isCustomRange && !query.month && !query.date && requestedDays > 0) {
    startDay = addDays(currentDay, -(days - 1));
  }

  // Cap upper bound to today (Cairo) so current-month views don't list future dates while always including today
  if (!query.include_future && currentDay > cairoToday && startDay <= cairoToday) {
    currentDay = cairoToday;
    endDay = addDays(cairoToday, 1);
  }

  const startDayExpr = `'${startDay}'::date`;
  const endDayExpr = `'${endDay}'::date`;
  const currentDayExpr = `'${currentDay}'::date`;

  const reportBranchId = getReportBranchId(user, query);

  let branchFilter = '';
  let orderBranchFilter = '';
  let rentalBranchFilter = '';
  let returnBranchFilter = '';
  let employeeBranchFilter = '';
  const params = [];

  if (reportBranchId) {
    branchFilter = 'AND branch_id = $1';
    orderBranchFilter = 'AND o.branch_id = $1';
    rentalBranchFilter = 'AND r.branch_id = $1';
    returnBranchFilter = 'AND r.branch_id = $1';
    employeeBranchFilter = 'AND COALESCE(et.branch_id, e.branch_id) = $1';
    params.push(reportBranchId);
  }

  const isBranch = Boolean(config.IS_BRANCH_MODE || db._isBranchMode || db.sqlite);
  const daysCte = isBranch
    ? `days(report_date) AS (
         SELECT date((SELECT start_day FROM bounds))
         UNION ALL
         SELECT date(report_date, '+1 day')
         FROM days
         WHERE report_date < date(${currentDayExpr})
       )`
    : `days AS (
         SELECT generate_series(
           (SELECT start_day FROM bounds),
           ${currentDayExpr},
           '1 day'
         )::date as report_date
       )`;

  const sqlQuery = `
    WITH ${isBranch ? 'RECURSIVE' : ''} bounds AS (
      SELECT ${startDayExpr} as start_day,
             ${endDayExpr} as end_day
    ),
    ${daysCte},
    orders_d AS (
      SELECT order_date::date as report_date, SUM(total_amount) as total, COUNT(*)::int as cnt
      FROM orders, bounds
      WHERE status <> 'cancelled' AND order_date >= bounds.start_day AND order_date < bounds.end_day ${branchFilter}
      GROUP BY 1
    ),
    returns_d AS (
      SELECT return_date::date as report_date, SUM(total_return_amount) as total, COUNT(*)::int as cnt
      FROM returns, bounds
      WHERE return_date >= bounds.start_day AND return_date < bounds.end_day ${branchFilter}
      GROUP BY 1
    ),
    fines_d AS (
      SELECT actual_return_date::date as report_date, SUM(fine_amount) as total
      FROM rentals, bounds
      WHERE actual_return_date >= bounds.start_day AND actual_return_date < bounds.end_day AND status = 'returned' ${branchFilter}
      GROUP BY 1
    ),
    rentals_d AS (
      SELECT booking_date::date as report_date, SUM(total_price) as total, COUNT(*)::int as cnt
      FROM rentals, bounds
      WHERE status NOT IN ('cancelled', 'sold') AND booking_date >= bounds.start_day AND booking_date < bounds.end_day ${branchFilter}
      GROUP BY 1
    ),
    order_pmts_d AS (
      SELECT payment_date::date as report_date, COUNT(*)::int as cnt
      FROM order_payments, bounds
      WHERE payment_date >= bounds.start_day AND payment_date < bounds.end_day ${branchFilter}
      GROUP BY 1
    ),
    rental_pmts_d AS (
      SELECT payment_date::date as report_date, COUNT(*)::int as cnt
      FROM rental_payments, bounds
      WHERE payment_date >= bounds.start_day AND payment_date < bounds.end_day ${branchFilter}
      GROUP BY 1
    ),
    tailoring_d AS (
      SELECT payment_date::date as report_date, SUM(amount) as total, COUNT(*)::int as cnt
      FROM tailoring_payments, bounds
      WHERE payment_date >= bounds.start_day AND payment_date < bounds.end_day ${branchFilter}
      GROUP BY 1
    ),
    expenses_d AS (
      SELECT expense_date::date as report_date, SUM(amount) as total
      FROM expenses, bounds
      WHERE COALESCE(category, '') <> 'bonus' AND expense_date >= bounds.start_day AND expense_date < bounds.end_day AND is_deleted IS NOT TRUE ${branchFilter}
      GROUP BY 1
    ),
    salaries_d AS (
      SELECT et.transaction_date::date as report_date,
             COALESCE(SUM(${employeeTransactionReportAmountSql('et')}), 0) as total
      FROM employee_transactions et
      JOIN employees e ON e.id = et.employee_id
      LEFT JOIN branches eb ON eb.id = COALESCE(et.branch_id, e.branch_id)
      CROSS JOIN bounds
      WHERE et.type IN ('salary_payment', 'advance', 'deduction', 'bonus')
        AND et.transaction_date >= bounds.start_day
        AND et.transaction_date < bounds.end_day
        ${employeeBranchFilter}
      GROUP BY 1
    ),
    cogs_d AS (
      SELECT o.order_date::date as report_date,
             SUM(oi.quantity * COALESCE(i.cost_price, 0)) as total
      FROM order_items oi
      JOIN orders o ON oi.order_id = o.id
      LEFT JOIN inventory i ON i.id = oi.inventory_id
      CROSS JOIN bounds
      WHERE o.status <> 'cancelled' AND o.order_date >= bounds.start_day AND o.order_date < bounds.end_day ${orderBranchFilter}
      GROUP BY 1
    ),
    return_cogs_d AS (
      SELECT r.return_date::date as report_date,
             SUM(ri.quantity * COALESCE(i.cost_price, 0)) as total
      FROM return_items ri
      JOIN returns r ON ri.return_id = r.id
      LEFT JOIN inventory i ON i.id = ri.inventory_id
      CROSS JOIN bounds
      WHERE r.return_date >= bounds.start_day AND r.return_date < bounds.end_day ${returnBranchFilter}
      GROUP BY 1
    ),
    attendance_d AS (
      SELECT a.date::date as report_date,
             COUNT(*)::int as attendance_count
      FROM attendance a
      JOIN employees e ON e.id = a.employee_id
      CROSS JOIN bounds
      WHERE a.date >= bounds.start_day AND a.date < bounds.end_day
        ${reportBranchId ? 'AND COALESCE(a.branch_id, e.branch_id) = $1' : ''}
      GROUP BY 1
    )
    SELECT TO_CHAR(d.report_date, 'YYYY-MM-DD') as report_date,
           COALESCE(orders_d.total, 0) - COALESCE(returns_d.total, 0) as revenue,
           COALESCE(fines_d.total, 0) as fines,
           COALESCE(rentals_d.total, 0) as rentals,
           COALESCE(tailoring_d.total, 0) as tailoring,
           COALESCE(expenses_d.total, 0) as expenses,
           COALESCE(salaries_d.total, 0) as salaries,
           COALESCE(cogs_d.total, 0) - COALESCE(return_cogs_d.total, 0) as cogs,
           COALESCE(attendance_d.attendance_count, 0) as attendance_count,
           (COALESCE(orders_d.cnt, 0) + COALESCE(returns_d.cnt, 0) + COALESCE(rentals_d.cnt, 0) + COALESCE(order_pmts_d.cnt, 0) + COALESCE(rental_pmts_d.cnt, 0) + COALESCE(tailoring_d.cnt, 0)) as transactions_count
    FROM days d
    LEFT JOIN orders_d ON orders_d.report_date = d.report_date
    LEFT JOIN returns_d ON returns_d.report_date = d.report_date
    LEFT JOIN fines_d ON fines_d.report_date = d.report_date
    LEFT JOIN rentals_d ON rentals_d.report_date = d.report_date
    LEFT JOIN order_pmts_d ON order_pmts_d.report_date = d.report_date
    LEFT JOIN rental_pmts_d ON rental_pmts_d.report_date = d.report_date
    LEFT JOIN tailoring_d ON tailoring_d.report_date = d.report_date
    LEFT JOIN expenses_d ON expenses_d.report_date = d.report_date
    LEFT JOIN salaries_d ON salaries_d.report_date = d.report_date
    LEFT JOIN cogs_d ON cogs_d.report_date = d.report_date
    LEFT JOIN return_cogs_d ON return_cogs_d.report_date = d.report_date
    LEFT JOIN attendance_d ON attendance_d.report_date = d.report_date
    ORDER BY d.report_date DESC
  `;

  const { rows } = await db.query(sqlQuery, params);

  let history = rows.map(r => {
    const totalRev = Number(r.revenue) + Number(r.rentals) + Number(r.fines) + Number(r.tailoring);
    const sales = Number(r.revenue);
    const rentals = Number(r.rentals) + Number(r.fines);
    const tailoring = Number(r.tailoring);
    const expenses = Number(r.expenses);
    const salaries = Number(r.salaries);
    const cogs = Number(r.cogs);
    const net_profit = totalRev - (expenses + salaries + cogs);
    const gross_profit = totalRev - cogs;
    const attendance_count = Number(r.attendance_count || 0);
    const transactions_count = Number(r.transactions_count || 0);
    const has_sales = totalRev !== 0 || transactions_count > 0;
    const has_activity = totalRev !== 0 || transactions_count > 0 || expenses !== 0 || salaries !== 0 || cogs !== 0 || attendance_count > 0;
    return {
      date: r.report_date,
      revenue: totalRev,
      total_revenue: totalRev,
      sales,
      sales_revenue: sales,
      rentals,
      rental_revenue: rentals,
      tailoring,
      tailoring_revenue: tailoring,
      expenses,
      salaries,
      cogs,
      attendance_count,
      transactions_count,
      has_sales,
      has_activity,
      gross_profit,
      net_profit,
      profit: net_profit,
    };
  });

  if (query.hide_empty === 'true') {
    history = history.filter(day => day.has_activity);
  }

  if (!canViewReportProfit(user)) {
    history = history.map(stripReportProfit);
  }

  return history;
}

async function getTopProductsReport(query = {}, user = null) {
  const range = parseReportDateRange(query);
  const limit = Math.max(1, Math.min(Number.parseInt(query.limit, 10) || 20, 100));

  const reportBranchId = getReportBranchId(user, query);

  let branchFilterSales = '';
  let branchFilterRentals = '';

  if (reportBranchId) {
    branchFilterSales = 'AND o.branch_id = $3';
    branchFilterRentals = 'AND r.branch_id = $3';
  }

  const dateConditionSales = 'o.status <> \'cancelled\' AND o.order_date >= $1::date AND o.order_date < $2::date';
  const dateConditionReturns = 'ret.return_date >= $1::date AND ret.return_date < $2::date';
  const dateConditionRentals = 'r.status <> \'cancelled\' AND r.booking_date >= $1::date AND r.booking_date < $2::date';

  const topParams = reportBranchId ? [range.start, range.end, reportBranchId] : [range.start, range.end];
  const branchSelectSalesSql = reportBranchId ? 'MAX(branch_name) as branch_name' : "'كل الفروع' as branch_name";
  const branchSelectRentalsSql = reportBranchId ? 'MAX(b.name) as branch_name' : "'كل الفروع' as branch_name";

  const [topSalesRes, topRentalsRes] = await Promise.all([
    db.query(
      `WITH lines AS (
         SELECT o.id as order_id,
                o.invoice_discount,
                o.invoice_discount_type,
                i.id as inventory_id,
                i.name,
                i.barcode,
                i.category,
                i.color,
                i.size_cut as size,
                b.name as branch_name,
                oi.quantity,
                GREATEST(
                  (oi.quantity * oi.price_at_time) -
                  CASE
                    WHEN oi.discount_type = 'percent' THEN (oi.quantity * oi.price_at_time) * (COALESCE(oi.discount, 0) / 100)
                    ELSE COALESCE(oi.discount, 0)
                  END,
                  0
                ) as line_net
         FROM order_items oi
         JOIN orders o ON oi.order_id = o.id
         JOIN inventory i ON oi.inventory_id = i.id
         LEFT JOIN branches b ON o.branch_id = b.id
         WHERE ${dateConditionSales} ${branchFilterSales}
       ),
       allocated AS (
         SELECT lines.*, SUM(line_net) OVER (PARTITION BY order_id) as order_net
         FROM lines
       ),
       sold_agg AS (
         SELECT inventory_id, name, barcode, category, color, size, ${branchSelectSalesSql},
                SUM(quantity)::int as gross_sold,
                SUM(GREATEST(
                  line_net -
                  CASE
                    WHEN order_net > 0 THEN
                      (
                        CASE
                          WHEN invoice_discount_type = 'percent' THEN order_net * (COALESCE(invoice_discount, 0) / 100)
                          ELSE LEAST(COALESCE(invoice_discount, 0), order_net)
                        END
                      ) * (line_net / order_net)
                    ELSE 0
                  END,
                  0
                )) as gross_revenue
         FROM allocated
         GROUP BY inventory_id, name, barcode, category, color, size${reportBranchId ? ', branch_name' : ''}
       ),
       ret_agg AS (
         SELECT ri.inventory_id,
                SUM(ri.quantity)::int as ret_qty,
                SUM(GREATEST(
                  (ri.quantity * ri.price_at_time) -
                  CASE
                    WHEN ri.discount_type = 'percent' THEN (ri.quantity * ri.price_at_time) * (COALESCE(ri.discount, 0) / 100)
                    ELSE COALESCE(ri.discount, 0)
                  END,
                  0
                )) as ret_revenue
         FROM return_items ri
         JOIN returns ret ON ri.return_id = ret.id
         WHERE ${dateConditionReturns} ${reportBranchId ? 'AND ret.branch_id = $3' : ''}
         GROUP BY ri.inventory_id
       )
       SELECT s.inventory_id as id, s.inventory_id, s.name, s.barcode, s.category, s.color, s.size, s.branch_name,
              GREATEST(0, s.gross_sold - COALESCE(rt.ret_qty, 0))::int as total_sold,
              GREATEST(0, s.gross_sold - COALESCE(rt.ret_qty, 0))::int as quantity_sold,
              GREATEST(0, s.gross_sold - COALESCE(rt.ret_qty, 0))::int as total_quantity,
              ROUND(GREATEST(0, s.gross_revenue - COALESCE(rt.ret_revenue, 0)), 2) as revenue,
              ROUND(GREATEST(0, s.gross_revenue - COALESCE(rt.ret_revenue, 0)), 2) as total_revenue
       FROM sold_agg s
       LEFT JOIN ret_agg rt ON rt.inventory_id = s.inventory_id
       WHERE GREATEST(0, s.gross_sold - COALESCE(rt.ret_qty, 0)) > 0
       ORDER BY total_sold DESC
       LIMIT ${limit}`,
      topParams
    ),
    db.query(
      `SELECT i.id, i.name, i.barcode, i.category, i.color, i.size_cut as size, ${branchSelectRentalsSql},
              COUNT(r.id)::int as times_rented,
              ROUND(COALESCE(SUM(r.total_price), 0), 2) as rental_revenue,
              ROUND(COALESCE(SUM(r.total_price), 0), 2) as total_revenue
       FROM rentals r
       JOIN rental_inventory i ON r.rental_inventory_id = i.id
       LEFT JOIN branches b ON r.branch_id = b.id
       WHERE ${dateConditionRentals} ${branchFilterRentals}
       GROUP BY i.id, i.name, i.barcode, i.category, i.color, i.size_cut${reportBranchId ? ', b.name' : ''}
       ORDER BY times_rented DESC
       LIMIT ${limit}`,
      topParams
    ),
  ]);

  const topSales = topSalesRes.rows.map(r => ({
    ...r,
    id: r.id || r.inventory_id,
    total_sold: Number(r.total_sold || 0),
    quantity_sold: Number(r.quantity_sold || r.total_sold || 0),
    total_quantity: Number(r.total_quantity || r.total_sold || 0),
    revenue: Number(r.revenue || 0),
    total_revenue: Number(r.total_revenue || r.revenue || 0),
  }));

  const topRentals = topRentalsRes.rows.map(r => ({
    ...r,
    times_rented: Number(r.times_rented || 0),
    rental_revenue: Number(r.rental_revenue || 0),
    total_revenue: Number(r.total_revenue || r.rental_revenue || 0),
  }));

  return {
    top_sales: topSales,
    top_rentals: topRentals,
    products: topSales,
  };
}

async function getDailyReport(query = {}, user = null) {
  let date = query.date;
  if (!date) date = (await getDatabaseCairoNow(db)).date;

  const reportBranchId = getReportBranchId(user, query);

  const range = getDayRange(date);
  const params = [range.start, range.end];
  if (reportBranchId) {
    params.push(reportBranchId);
  }

  let branchQuery = 'SELECT id, name FROM branches';
  const bParams = [];
  if (reportBranchId) {
    branchQuery += ' WHERE id = $1';
    bParams.push(reportBranchId);
  }

  const branchesRes = await db.query(branchQuery, bParams);
  const branches = branchesRes.rows;
  const branchIds = branches.map(branch => Number(branch.id)).filter(Number.isFinite);
  let report = [];

  if (branchIds.length) {
    const reportParams = [branchIds, range.start, range.end];
    const [
      salesRes,
      finesRes,
      returnsRes,
      cogsRes,
      returnCogsRes,
      expensesRes,
      salariesRes,
      rentalsRes,
      tailoringRes,
      cashRes,
      inventoryValueRes,
      advancesRes,
      supplierPaymentsRes,
      salaryDrawerPaymentsRes,
    ] = await Promise.all([
      db.query(
        `SELECT branch_id, COALESCE(SUM(total_amount), 0) as total, COUNT(id)::int as count
         FROM orders
         WHERE branch_id = ANY($1::int[]) AND status <> 'cancelled' AND order_date >= $2::date AND order_date < $3::date
         GROUP BY branch_id`,
        reportParams
      ),
      db.query(
        `SELECT branch_id, COALESCE(SUM(fine_amount), 0) as total
         FROM rentals
         WHERE branch_id = ANY($1::int[]) AND actual_return_date >= $2::date AND actual_return_date < $3::date AND status = 'returned'
         GROUP BY branch_id`,
        reportParams
      ),
      db.query(
        `SELECT branch_id,
                COALESCE(SUM(total_return_amount), 0) as total,
                COUNT(id)::int as count,
                COALESCE(SUM(CASE WHEN ${normalizedPaymentMethodSql("COALESCE(refund_method, 'cash')")} = 'cash' THEN total_return_amount ELSE 0 END), 0) as cash_total
         FROM returns
         WHERE branch_id = ANY($1::int[]) AND return_date >= $2::date AND return_date < $3::date
         GROUP BY branch_id`,
        reportParams
      ),
      db.query(
        `SELECT o.branch_id, COALESCE(SUM(oi.quantity * COALESCE(i.cost_price, 0)), 0) as total
         FROM order_items oi
         JOIN orders o ON oi.order_id = o.id
         LEFT JOIN inventory i ON i.id = oi.inventory_id
         WHERE o.branch_id = ANY($1::int[]) AND o.status <> 'cancelled' AND o.order_date >= $2::date AND o.order_date < $3::date
         GROUP BY o.branch_id`,
        reportParams
      ),
      db.query(
        `SELECT r.branch_id, COALESCE(SUM(ri.quantity * COALESCE(i.cost_price, 0)), 0) as total
         FROM return_items ri
         JOIN returns r ON ri.return_id = r.id
         LEFT JOIN inventory i ON i.id = ri.inventory_id
         WHERE r.branch_id = ANY($1::int[]) AND r.return_date >= $2::date AND r.return_date < $3::date
         GROUP BY r.branch_id`,
        reportParams
      ),
      db.query(
        `SELECT branch_id,
                COALESCE(SUM(amount), 0) as total,
                COALESCE(SUM(CASE WHEN ${normalizedPaymentMethodSql('payment_method')} = 'cash' THEN amount ELSE 0 END), 0) as cash_total
         FROM expenses
         WHERE branch_id = ANY($1::int[]) AND COALESCE(category, '') <> 'bonus' AND expense_date >= $2::date AND expense_date < $3::date AND is_deleted IS NOT TRUE
         GROUP BY branch_id`,
        reportParams
      ),
      db.query(
        `SELECT COALESCE(et.branch_id, e.branch_id) as branch_id, COALESCE(SUM(${employeeTransactionReportAmountSql('et')}), 0) as total
         FROM employee_transactions et
         JOIN employees e ON e.id = et.employee_id
         WHERE COALESCE(et.branch_id, e.branch_id) = ANY($1::int[])
           AND et.type IN ('salary_payment', 'advance', 'deduction', 'bonus')
           AND et.transaction_date >= $2::date
           AND et.transaction_date < $3::date
         GROUP BY COALESCE(et.branch_id, e.branch_id)`,
        reportParams
      ),
      db.query(
        `SELECT branch_id, COALESCE(SUM(total_price), 0) as total, COUNT(id)::int as count
         FROM rentals
         WHERE branch_id = ANY($1::int[]) AND status NOT IN ('cancelled', 'sold') AND booking_date >= $2::date AND booking_date < $3::date
         GROUP BY branch_id`,
        reportParams
      ),
      db.query(
        `SELECT branch_id, COALESCE(SUM(amount), 0) as total, COUNT(id)::int as count
         FROM tailoring_payments
         WHERE branch_id = ANY($1::int[]) AND payment_date >= $2::date AND payment_date < $3::date
         GROUP BY branch_id`,
        reportParams
      ),
      db.query(
        `SELECT branch_id, COALESCE(SUM(total), 0) as total
         FROM (
           SELECT branch_id,
                  GREATEST(0, (
                    CASE
                      WHEN COALESCE(cash_amount, 0) > 0 THEN cash_amount
                      WHEN ${normalizedPaymentMethodSql('payment_method')} = 'cash' THEN GREATEST(0, paid_amount - COALESCE(change_amount, 0))
                      ELSE 0
                    END
                  ) - COALESCE((
                    SELECT SUM(op_sub.amount)
                    FROM order_payments op_sub
                    WHERE op_sub.order_id = orders.id
                      AND ${normalizedPaymentMethodSql('op_sub.payment_method')} = 'cash'
                  ), 0)) as total
           FROM orders
           WHERE branch_id = ANY($1::int[])
             AND status <> 'cancelled'
             AND order_date >= $2::date
             AND order_date < $3::date
             AND (
               COALESCE(cash_amount, 0) > 0
               OR ${normalizedPaymentMethodSql('payment_method')} = 'cash'
             )
           UNION ALL
           SELECT branch_id,
                  GREATEST(0, (
                    CASE
                      WHEN ${normalizedPaymentMethodSql('payment_method')} = 'split' THEN COALESCE(cash_amount, 0)
                      WHEN ${normalizedPaymentMethodSql('payment_method')} = 'cash' THEN COALESCE(NULLIF(paid_amount, 0), deposit, 0)
                      ELSE 0
                    END
                  ) - COALESCE((
                    SELECT SUM(rp_sub.amount)
                    FROM rental_payments rp_sub
                    WHERE rp_sub.rental_id = rentals.id
                      AND ${normalizedPaymentMethodSql('rp_sub.payment_method')} = 'cash'
                  ), 0)) as total
           FROM rentals
           WHERE branch_id = ANY($1::int[])
             AND status <> 'cancelled'
             AND booking_date >= $2::date
             AND booking_date < $3::date
             AND (
               COALESCE(cash_amount, 0) > 0
               OR ${normalizedPaymentMethodSql('payment_method')} = 'cash'
             )
           UNION ALL
           SELECT branch_id,
                  CASE
                    WHEN notes LIKE '%خصم%من التأمين%' THEN 0
                    WHEN notes LIKE '%(فيزا)%' OR notes LIKE '%(card)%' OR notes LIKE '%(visa)%' THEN 0
                    WHEN notes LIKE '%(انستاباي)%' OR notes LIKE '%(instapay)%' OR notes LIKE '%(bank)%' THEN 0
                    WHEN notes LIKE '%(محفظة)%' OR notes LIKE '%(wallet)%' THEN 0
                    ELSE fine_amount
                  END as total
           FROM rentals
           WHERE branch_id = ANY($1::int[])
             AND actual_return_date >= $2::date
             AND actual_return_date < $3::date
             AND status = 'returned'
             AND COALESCE(fine_amount, 0) > 0
           UNION ALL
           SELECT p.branch_id, p.amount as total
           FROM tailoring_payments p
           JOIN tailoring_orders t ON p.tailoring_order_id = t.id
           WHERE p.branch_id = ANY($1::int[])
             AND p.payment_date >= $2::date
             AND p.payment_date < $3::date
             AND ${normalizedPaymentMethodSql('COALESCE(p.payment_method, t.payment_method)')} = 'cash'

             UNION ALL

             SELECT op.branch_id, op.amount as total

             FROM order_payments op

             WHERE op.branch_id = ANY($1::int[])

               AND op.payment_date >= $2::date

               AND op.payment_date < $3::date

               AND ${normalizedPaymentMethodSql('op.payment_method')} = 'cash'

             UNION ALL

             SELECT rp.branch_id, rp.amount as total

             FROM rental_payments rp

             WHERE rp.branch_id = ANY($1::int[])

               AND rp.payment_date >= $2::date

               AND rp.payment_date < $3::date

               AND ${normalizedPaymentMethodSql('rp.payment_method')} = 'cash'
         ) cash_payments
         GROUP BY branch_id`,
        reportParams
      ),
      db.query(
        `SELECT ib.branch_id, COALESCE(SUM(i.cost_price * ib.stock_level), 0) as total
         FROM inventory_branches ib
         JOIN inventory i ON i.id = ib.inventory_id
         WHERE ib.branch_id = ANY($1::int[])
         GROUP BY ib.branch_id`,
        [branchIds]
      ),
      db.query(
        `SELECT COALESCE(et.branch_id, e.branch_id) as branch_id, COALESCE(SUM(et.amount), 0) as total
         FROM employee_transactions et
         JOIN employees e ON e.id = et.employee_id
         WHERE COALESCE(et.branch_id, e.branch_id) = ANY($1::int[])
           AND et.type = 'advance'
           AND et.transaction_date >= $2::date
           AND et.transaction_date < $3::date
         GROUP BY COALESCE(et.branch_id, e.branch_id)`,
        reportParams
      ),
      db.query(
        `SELECT branch_id, COALESCE(SUM(amount), 0) as total
         FROM supplier_transactions
         WHERE branch_id = ANY($1::int[])
           AND transaction_type = 'payment'
           AND COALESCE(paid_from_drawer, TRUE) IS TRUE
           AND COALESCE(payment_method, 'cash') IN ('cash', 'نقدي', 'كاش')
           AND transaction_date >= $2::date
           AND transaction_date < $3::date
         GROUP BY branch_id`,
        reportParams
      ),
      db.query(
        `SELECT COALESCE(et.branch_id, e.branch_id) as branch_id, COALESCE(SUM(et.amount), 0) as total
         FROM employee_transactions et
         JOIN employees e ON e.id = et.employee_id
         WHERE COALESCE(et.branch_id, e.branch_id) = ANY($1::int[])
           AND et.type = 'salary_payment'
           AND COALESCE(et.paid_from_drawer, FALSE) IS TRUE
           AND COALESCE(et.payment_method, 'cash') IN ('cash', 'نقدي', 'كاش')
           AND et.transaction_date >= $2::date
           AND et.transaction_date < $3::date
         GROUP BY COALESCE(et.branch_id, e.branch_id)`,
        reportParams
      ),
    ]);

    const salesByBranch = rowsByBranch(salesRes.rows, row => ({ total: Number(row.total), count: Number(row.count) }));
    const finesByBranch = rowsByBranch(finesRes.rows, row => Number(row.total));
    const returnsByBranch = rowsByBranch(returnsRes.rows, row => ({ total: Number(row.total), count: Number(row.count), cash_total: Number(row.cash_total || 0) }));
    const cogsByBranch = rowsByBranch(cogsRes.rows, row => Number(row.total));
    const returnCogsByBranch = rowsByBranch(returnCogsRes.rows, row => Number(row.total));
    const expensesByBranch = rowsByBranch(expensesRes.rows, row => Number(row.total));
    const cashExpensesByBranch = rowsByBranch(expensesRes.rows, row => Number(row.cash_total));
    const salariesByBranch = rowsByBranch(salariesRes.rows, row => Number(row.total));
    const rentalsByBranch = rowsByBranch(rentalsRes.rows, row => ({ total: Number(row.total), count: Number(row.count) }));
    const tailoringByBranch = rowsByBranch(tailoringRes.rows, row => ({ total: Number(row.total), count: Number(row.count) }));
    const cashByBranch = rowsByBranch(cashRes.rows, row => Number(row.total));
    const inventoryValueByBranch = rowsByBranch(inventoryValueRes.rows, row => Number(row.total));
    const advancesByBranch = rowsByBranch(advancesRes.rows, row => Number(row.total));
    const supplierPaymentsByBranch = rowsByBranch(supplierPaymentsRes.rows, row => Number(row.total));
    const salaryDrawerPaymentsByBranch = rowsByBranch(salaryDrawerPaymentsRes.rows, row => Number(row.total));

    report = branches.map(branch => {
      const branchId = Number(branch.id);
      const sales = salesByBranch.get(branchId) || { total: 0, count: 0 };
      const returns = returnsByBranch.get(branchId) || { total: 0, count: 0 };
      const rentals = rentalsByBranch.get(branchId) || { total: 0, count: 0 };
      const tailoring = tailoringByBranch.get(branchId) || { total: 0, count: 0 };
      const total_sales = sales.total - returns.total;
      const cogs = (cogsByBranch.get(branchId) || 0) - (returnCogsByBranch.get(branchId) || 0);
      const expenses = expensesByBranch.get(branchId) || 0;
      const cash_expenses = cashExpensesByBranch.get(branchId) || 0;
      const advances = advancesByBranch.get(branchId) || 0;
      const supplier_payments = supplierPaymentsByBranch.get(branchId) || 0;
      const salary_drawer_payments = salaryDrawerPaymentsByBranch.get(branchId) || 0;
      const total_salaries_paid = salariesByBranch.get(branchId) || 0;
      const total_rentals = rentals.total + (finesByBranch.get(branchId) || 0);
      const total_tailoring = tailoring.total;
      const total_revenue = total_sales + total_rentals + total_tailoring;
      const cash_returns = returns.cash_total || 0;
      const cash_drawer = (cashByBranch.get(branchId) || 0) - cash_returns - cash_expenses - supplier_payments;
      const physical_cash_in_drawer = (cashByBranch.get(branchId) || 0) - cash_returns - cash_expenses - advances - supplier_payments - salary_drawer_payments;
      const gross_profit = total_revenue - cogs;
      const net_profit = total_revenue - (cogs + expenses + total_salaries_paid);

      return {
        branch_id: branch.id,
        branch_name: branch.name,
        total_sales,
        sales: total_sales,
        order_count: sales.count,
        return_count: returns.count,
        cogs,
        gross_profit,
        expenses,
        total_expenses: expenses,
        cash_expenses,
        total_salaries_paid,
        salaries: total_salaries_paid,
        advances,
        total_advances: advances,
        supplier_payments,
        total_supplier_payments: supplier_payments,
        salary_drawer_payments,
        total_salary_cash_payments: salary_drawer_payments,
        total_rentals,
        rentals: total_rentals,
        total_tailoring,
        tailoring: total_tailoring,
        tailoring_count: tailoring.count,
        total_revenue,
        revenue: total_revenue,
        cash_drawer: physical_cash_in_drawer,
        cash_in_drawer: physical_cash_in_drawer,
        physical_cash_in_drawer,
        gross_cash_drawer: cash_drawer,
        net_cash: physical_cash_in_drawer,
        rental_count: rentals.count,
        net_profit,
        profit: net_profit,
        total_inventory_value: inventoryValueByBranch.get(branchId) || 0,
      };
    });
  }

  const pFilter = reportBranchId ? 'AND branch_id = $3' : '';
  const paymentRes = await db.query(
    `SELECT payment_method, SUM(total) as total
     FROM (
       SELECT ${normalizedPaymentMethodSql('payment_method')} as payment_method,
              GREATEST(0, (
                CASE
                  WHEN ${normalizedPaymentMethodSql('payment_method')} = 'cash' THEN
                    COALESCE(NULLIF(cash_amount, 0), GREATEST(0, paid_amount - COALESCE(change_amount, 0)))
                  ELSE paid_amount
                END
              ) - COALESCE((
                SELECT SUM(op_sub.amount)
                FROM order_payments op_sub
                WHERE op_sub.order_id = orders.id
              ), 0)) as total
       FROM orders
       WHERE status <> 'cancelled' AND order_date >= $1::date AND order_date < $2::date ${pFilter}
         AND ${normalizedPaymentMethodSql('payment_method')} <> 'split'
         AND paid_amount > 0
       UNION ALL
       SELECT 'cash' as payment_method,
              GREATEST(0, COALESCE(cash_amount, 0) - COALESCE((
                SELECT SUM(op_sub.amount) FROM order_payments op_sub
                WHERE op_sub.order_id = orders.id AND ${normalizedPaymentMethodSql('op_sub.payment_method')} = 'cash'
              ), 0)) as total
       FROM orders
       WHERE status <> 'cancelled' AND order_date >= $1::date AND order_date < $2::date ${pFilter}
         AND ${normalizedPaymentMethodSql('payment_method')} = 'split' AND COALESCE(cash_amount, 0) > 0
       UNION ALL
       SELECT 'visa' as payment_method,
              GREATEST(0, COALESCE(card_amount, 0) - COALESCE((
                SELECT SUM(op_sub.amount) FROM order_payments op_sub
                WHERE op_sub.order_id = orders.id AND ${normalizedPaymentMethodSql('op_sub.payment_method')} IN ('card', 'visa')
              ), 0)) as total
       FROM orders
       WHERE status <> 'cancelled' AND order_date >= $1::date AND order_date < $2::date ${pFilter}
         AND ${normalizedPaymentMethodSql('payment_method')} = 'split' AND COALESCE(card_amount, 0) > 0
       UNION ALL
       SELECT 'bank_transfer' as payment_method,
              GREATEST(0, COALESCE(bank_transfer_amount, 0) - COALESCE((
                SELECT SUM(op_sub.amount) FROM order_payments op_sub
                WHERE op_sub.order_id = orders.id AND ${normalizedPaymentMethodSql('op_sub.payment_method')} IN ('bank_transfer', 'instapay')
              ), 0)) as total
       FROM orders
       WHERE status <> 'cancelled' AND order_date >= $1::date AND order_date < $2::date ${pFilter}
         AND ${normalizedPaymentMethodSql('payment_method')} = 'split' AND COALESCE(bank_transfer_amount, 0) > 0
       UNION ALL
       SELECT 'wallet' as payment_method,
              GREATEST(0, COALESCE(wallet_amount, 0) - COALESCE((
                SELECT SUM(op_sub.amount) FROM order_payments op_sub
                WHERE op_sub.order_id = orders.id AND ${normalizedPaymentMethodSql('op_sub.payment_method')} = 'wallet'
              ), 0)) as total
       FROM orders
       WHERE status <> 'cancelled' AND order_date >= $1::date AND order_date < $2::date ${pFilter}
         AND ${normalizedPaymentMethodSql('payment_method')} = 'split' AND COALESCE(wallet_amount, 0) > 0
       UNION ALL
       SELECT ${normalizedPaymentMethodSql('payment_method')} as payment_method,
              GREATEST(0, COALESCE(NULLIF(paid_amount, 0), deposit, 0) - COALESCE((
                SELECT SUM(rp_sub.amount)
                FROM rental_payments rp_sub
                WHERE rp_sub.rental_id = rentals.id
              ), 0)) as total
       FROM rentals
       WHERE status <> 'cancelled' AND booking_date >= $1::date AND booking_date < $2::date ${pFilter}
         AND ${normalizedPaymentMethodSql('payment_method')} <> 'split'
         AND COALESCE(NULLIF(paid_amount, 0), deposit, 0) > 0
       UNION ALL
       SELECT 'cash' as payment_method,
              GREATEST(0, COALESCE(cash_amount, 0) - COALESCE((
                SELECT SUM(rp_sub.amount) FROM rental_payments rp_sub
                WHERE rp_sub.rental_id = rentals.id AND ${normalizedPaymentMethodSql('rp_sub.payment_method')} = 'cash'
              ), 0)) as total
       FROM rentals
       WHERE status <> 'cancelled' AND booking_date >= $1::date AND booking_date < $2::date ${pFilter}
         AND ${normalizedPaymentMethodSql('payment_method')} = 'split' AND COALESCE(cash_amount, 0) > 0
       UNION ALL
       SELECT 'visa' as payment_method,
              GREATEST(0, COALESCE(card_amount, 0) - COALESCE((
                SELECT SUM(rp_sub.amount) FROM rental_payments rp_sub
                WHERE rp_sub.rental_id = rentals.id AND ${normalizedPaymentMethodSql('rp_sub.payment_method')} IN ('card', 'visa')
              ), 0)) as total
       FROM rentals
       WHERE status <> 'cancelled' AND booking_date >= $1::date AND booking_date < $2::date ${pFilter}
         AND ${normalizedPaymentMethodSql('payment_method')} = 'split' AND COALESCE(card_amount, 0) > 0
       UNION ALL
       SELECT 'bank_transfer' as payment_method,
              GREATEST(0, COALESCE(bank_transfer_amount, 0) - COALESCE((
                SELECT SUM(rp_sub.amount) FROM rental_payments rp_sub
                WHERE rp_sub.rental_id = rentals.id AND ${normalizedPaymentMethodSql('rp_sub.payment_method')} IN ('bank_transfer', 'instapay')
              ), 0)) as total
       FROM rentals
       WHERE status <> 'cancelled' AND booking_date >= $1::date AND booking_date < $2::date ${pFilter}
         AND ${normalizedPaymentMethodSql('payment_method')} = 'split' AND COALESCE(bank_transfer_amount, 0) > 0
       UNION ALL
       SELECT 'wallet' as payment_method,
              GREATEST(0, COALESCE(wallet_amount, 0) - COALESCE((
                SELECT SUM(rp_sub.amount) FROM rental_payments rp_sub
                WHERE rp_sub.rental_id = rentals.id AND ${normalizedPaymentMethodSql('rp_sub.payment_method')} = 'wallet'
              ), 0)) as total
       FROM rentals
       WHERE status <> 'cancelled' AND booking_date >= $1::date AND booking_date < $2::date ${pFilter}
         AND ${normalizedPaymentMethodSql('payment_method')} = 'split' AND COALESCE(wallet_amount, 0) > 0
       UNION ALL
       SELECT CASE
                WHEN COALESCE(notes, '') LIKE '%(فيزا)%' OR COALESCE(notes, '') LIKE '%(card)%' OR COALESCE(notes, '') LIKE '%(visa)%' THEN 'visa'
                WHEN COALESCE(notes, '') LIKE '%(انستاباي)%' OR COALESCE(notes, '') LIKE '%(instapay)%' OR COALESCE(notes, '') LIKE '%(bank)%' THEN 'bank_transfer'
                WHEN COALESCE(notes, '') LIKE '%(محفظة)%' OR COALESCE(notes, '') LIKE '%(wallet)%' THEN 'wallet'
                ELSE 'cash'
              END as payment_method,
              fine_amount as total
       FROM rentals
       WHERE status = 'returned' AND actual_return_date >= $1::date AND actual_return_date < $2::date ${pFilter}
         AND COALESCE(fine_amount, 0) > 0
         AND NOT (COALESCE(notes, '') LIKE '%خصم%من التأمين%')
       UNION ALL
       SELECT ${normalizedPaymentMethodSql('op.payment_method')} as payment_method, op.amount as total
       FROM order_payments op
       WHERE op.payment_date >= $1::date AND op.payment_date < $2::date ${pFilter.replace('branch_id', 'op.branch_id')}
         AND COALESCE(op.amount, 0) > 0
       UNION ALL
       SELECT ${normalizedPaymentMethodSql('rp.payment_method')} as payment_method, rp.amount as total
       FROM rental_payments rp
       WHERE rp.payment_date >= $1::date AND rp.payment_date < $2::date ${pFilter.replace('branch_id', 'rp.branch_id')}
         AND COALESCE(rp.amount, 0) > 0
       UNION ALL
       SELECT ${normalizedPaymentMethodSql('COALESCE(p.payment_method, t.payment_method)')} as payment_method, p.amount as total
       FROM tailoring_payments p
       JOIN tailoring_orders t ON p.tailoring_order_id = t.id
       WHERE p.payment_date >= $1::date AND p.payment_date < $2::date ${pFilter.replace('branch_id', 'p.branch_id')}
         AND COALESCE(p.amount, 0) > 0
       UNION ALL
       SELECT CASE 
                WHEN COALESCE(refund_method, 'cash') IN ('card', 'visa') THEN 'visa'
                WHEN COALESCE(refund_method, 'cash') IN ('bank_transfer', 'instapay') THEN 'bank_transfer'
                WHEN COALESCE(refund_method, 'cash') IN ('wallet', 'vodafone') THEN 'wallet'
                ELSE 'cash'
              END as payment_method,
              -total_return_amount as total
       FROM returns
       WHERE return_date >= $1::date AND return_date < $2::date ${pFilter}
         AND COALESCE(refund_method, 'cash') <> 'customer_credit'
     ) payments
     GROUP BY payment_method`,
    params
  );

  const expenseReportParams = [branchIds, range.start, range.end];
  const [expenseItemsRes, salaryItemsRes, tailoringItemsRes] = branchIds.length ? await Promise.all([
    db.query(
      `SELECT e.id,
              TO_CHAR(e.expense_date, 'YYYY-MM-DD') as expense_date,
              COALESCE(NULLIF(e.category, ''), 'غير محدد') as category,
              COALESCE(e.amount, 0) as amount,
              COALESCE(e.notes, '') as notes,
              e.branch_id,
              COALESCE(b.name, '-') as branch_name,
              COALESCE(e.payment_method, 'cash') as payment_method
       FROM expenses e
       LEFT JOIN branches b ON e.branch_id = b.id
       WHERE e.branch_id = ANY($1::int[]) AND COALESCE(e.category, '') <> 'bonus' AND e.expense_date >= $2::date AND e.expense_date < $3::date AND e.is_deleted IS NOT TRUE
       ORDER BY e.expense_date DESC, e.id DESC
       LIMIT 200`,
      expenseReportParams
    ),
    db.query(
      `WITH scoped_transactions AS (
         SELECT et.id,
                et.employee_id,
                et.type,
                et.amount,
                et.transaction_date,
                COALESCE(et.notes, '') as notes,
                e.basic_salary,
                e.name as employee_name,
                COALESCE(et.branch_id, e.branch_id) as branch_id,
                COALESCE(b.name, '-') as branch_name,
                ${employeeTransactionReportAmountSql('et')} as report_amount,
                ${employeeTransactionRemainingDeltaSql('et')} as remaining_delta
         FROM employee_transactions et
         JOIN employees e ON e.id = et.employee_id
         LEFT JOIN branches b ON b.id = COALESCE(et.branch_id, e.branch_id)
         WHERE COALESCE(et.branch_id, e.branch_id) = ANY($1::int[])
           AND et.type IN ('salary_payment', 'advance', 'deduction', 'bonus')
           AND et.transaction_date >= DATE_TRUNC('month', $2::date)::date
           AND et.transaction_date < $3::date
       ),
       with_remaining AS (
         SELECT *,
                basic_salary - SUM(remaining_delta) OVER (
                  PARTITION BY employee_id, DATE_TRUNC('month', transaction_date)
                  ORDER BY transaction_date, id
                ) as remaining_salary
         FROM scoped_transactions
       )
       SELECT id,
              TO_CHAR(transaction_date, 'YYYY-MM-DD') as payment_date,
              type as transaction_type,
              amount,
              report_amount,
              remaining_salary,
              notes,
              employee_id,
              employee_name,
              branch_id,
              branch_name
       FROM with_remaining
       WHERE transaction_date >= $2::date AND transaction_date < $3::date
       ORDER BY transaction_date DESC, id DESC
       LIMIT 300`,
      expenseReportParams
    ),
    db.query(
      `SELECT p.id,
              t.invoice_number,
              t.customer_name,
              t.product_description,
              p.amount,
              t.total_amount,
              t.remaining_amount,
              p.branch_id,
              COALESCE(b.name, '-') as branch_name,
              TO_CHAR(p.payment_date, 'YYYY-MM-DD HH12:MI AM') as created_date,
              p.is_remainder,
              COALESCE(p.payment_method, t.payment_method, 'cash') as payment_method
       FROM tailoring_payments p
       JOIN tailoring_orders t ON p.tailoring_order_id = t.id
       LEFT JOIN branches b ON p.branch_id = b.id
       WHERE p.branch_id = ANY($1::int[]) AND p.payment_date >= $2::date AND p.payment_date < $3::date
       ORDER BY p.payment_date DESC
       LIMIT 200`,
      expenseReportParams
    ),
  ]) : [{ rows: [] }, { rows: [] }, { rows: [] }];

  const expenseDetails = {
    total: report.reduce((sum, branchReport) => sum + Number(branchReport.expenses || 0), 0),
    items: expenseItemsRes.rows.map(row => ({
      ...row,
      amount: Number(row.amount || 0),
    })),
  };

  const salaryDetails = {
    total: report.reduce((sum, branchReport) => sum + Number(branchReport.total_salaries_paid || 0), 0),
    items: salaryItemsRes.rows.map(row => ({
      ...row,
      amount: Number(row.amount || 0),
      report_amount: Number(row.report_amount || 0),
      remaining_salary: Number(row.remaining_salary || 0),
    })),
  };

  const tailoringDetails = {
    total: report.reduce((sum, branchReport) => sum + Number(branchReport.total_tailoring || 0), 0),
    items: tailoringItemsRes.rows.map(row => ({
      ...row,
      amount: Number(row.amount || 0),
    })),
  };

  let branchFilterSales = '';
  let branchFilterRentals = '';
  const topParams = [range.start, range.end];
  if (reportBranchId) {
    branchFilterSales = 'AND o.branch_id = $3';
    branchFilterRentals = 'AND r.branch_id = $3';
    topParams.push(reportBranchId);
  }

  const [topSalesRes, topRentalsRes] = await Promise.all([
    db.query(
      `WITH lines AS (
         SELECT o.id as order_id,
                o.invoice_discount,
                o.invoice_discount_type,
                i.id as inventory_id,
                i.name,
                i.barcode,
                i.category,
                i.color,
                i.size_cut as size,
                b.name as branch_name,
                oi.quantity,
                GREATEST(
                  (oi.quantity * oi.price_at_time) -
                  CASE
                    WHEN oi.discount_type = 'percent' THEN (oi.quantity * oi.price_at_time) * (COALESCE(oi.discount, 0) / 100)
                    ELSE COALESCE(oi.discount, 0)
                  END,
                  0
                ) as line_net
         FROM order_items oi
         JOIN orders o ON oi.order_id = o.id
         JOIN inventory i ON oi.inventory_id = i.id
         LEFT JOIN branches b ON o.branch_id = b.id
         WHERE o.status <> 'cancelled' AND o.order_date >= $1::date AND o.order_date < $2::date ${branchFilterSales}
       ),
       allocated AS (
         SELECT lines.*, SUM(line_net) OVER (PARTITION BY order_id) as order_net
         FROM lines
       )
       SELECT name, barcode, category, color, size, branch_name,
              SUM(quantity)::int as total_sold,
              SUM(quantity)::int as quantity_sold,
              ROUND(SUM(GREATEST(
                line_net -
                CASE
                  WHEN order_net > 0 THEN
                    (
                      CASE
                        WHEN invoice_discount_type = 'percent' THEN order_net * (COALESCE(invoice_discount, 0) / 100)
                        ELSE LEAST(COALESCE(invoice_discount, 0), order_net)
                      END
                    ) * (line_net / order_net)
                  ELSE 0
                END,
                0
              )), 2) as revenue,
              ROUND(SUM(GREATEST(
                line_net -
                CASE
                  WHEN order_net > 0 THEN
                    (
                      CASE
                        WHEN invoice_discount_type = 'percent' THEN order_net * (COALESCE(invoice_discount, 0) / 100)
                        ELSE LEAST(COALESCE(invoice_discount, 0), order_net)
                      END
                    ) * (line_net / order_net)
                  ELSE 0
                END,
                0
              )), 2) as total_revenue
       FROM allocated
       GROUP BY inventory_id, name, barcode, category, color, size, branch_name
       ORDER BY total_sold DESC
       LIMIT 5`,
      topParams
    ),
    db.query(
      `SELECT i.name, i.barcode, i.category, i.color, i.size_cut as size, b.name as branch_name, COUNT(r.id)::int as times_rented, ROUND(SUM(r.total_price), 2) as rental_revenue
       FROM rentals r
       JOIN rental_inventory i ON r.rental_inventory_id = i.id
       LEFT JOIN branches b ON r.branch_id = b.id
       WHERE r.status <> 'cancelled' AND r.booking_date >= $1::date AND r.booking_date < $2::date ${branchFilterRentals}
       GROUP BY i.id, i.name, i.barcode, i.category, i.color, i.size_cut, b.name
       ORDER BY times_rented DESC
       LIMIT 5`,
      topParams
    ),
  ]);

  const canViewProfit = canViewReportProfit(user);
  const branchFilterAttendance = reportBranchId ? 'AND COALESCE(a.branch_id, e.branch_id) = $3' : '';

  const [attendanceRes, salesInvoicesRes, rentalInvoicesRes] = await Promise.all([
    db.query(
      `SELECT a.employee_id, e.name as employee_name, b.name as branch_name, TO_CHAR(a.date, 'YYYY-MM-DD') as date, TO_CHAR(a.check_in, 'HH12:MI AM') as check_in, TO_CHAR(a.check_out, 'HH12:MI AM') as check_out, a.total_hours, a.notes
       FROM attendance a
       JOIN employees e ON a.employee_id = e.id
       LEFT JOIN branches b ON COALESCE(a.branch_id, e.branch_id) = b.id
       WHERE a.date >= $1::date AND a.date < $2::date ${branchFilterAttendance}
       ORDER BY a.date DESC`,
      topParams
    ),
    db.query(
      `SELECT o.id, COALESCE(o.branch_invoice_number, o.id) as invoice_number, o.total_amount as amount, o.paid_amount,
              CASE WHEN o.status = 'returned' THEN 0 ELSE GREATEST(o.total_amount - o.paid_amount, 0) END as remainder,
              o.status, e.name as cashier_name, o.payment_method,
              o.cash_amount, o.card_amount, o.wallet_amount, o.bank_transfer_amount, o.payment_splits,
              TO_CHAR(o.order_date, 'YYYY-MM-DD HH12:MI AM') as created_date, 'sales' as invoice_type
       FROM orders o
       LEFT JOIN employees e ON o.seller_id = e.id
       WHERE o.branch_id = ANY($1::int[]) AND o.status <> 'cancelled' AND o.order_date >= $2::date AND o.order_date < $3::date
       ORDER BY o.order_date DESC LIMIT 500`,
      expenseReportParams
    ),
    db.query(
      `SELECT r.id as invoice_number, r.total_price as amount,
              COALESCE(NULLIF(r.paid_amount, 0), r.deposit, 0) as paid_amount,
              GREATEST(r.total_price - COALESCE(NULLIF(r.paid_amount, 0), r.deposit, 0), 0) as remainder,
              r.status, e.name as cashier_name, r.payment_method,
              r.cash_amount, r.card_amount, r.wallet_amount, r.bank_transfer_amount, r.payment_splits,
              TO_CHAR(r.booking_date, 'YYYY-MM-DD HH12:MI AM') as created_date, 'rental' as invoice_type
       FROM rentals r
       LEFT JOIN employees e ON r.seller_id = e.id
       WHERE r.branch_id = ANY($1::int[]) AND r.status <> 'cancelled' AND r.booking_date >= $2::date AND r.booking_date < $3::date
       ORDER BY r.booking_date DESC LIMIT 500`,
      expenseReportParams
    ),
  ]);

  const overallDailySummary = report.reduce((acc, curr) => {
    acc.total_sales += Number(curr.total_sales || 0);
    acc.total_rentals += Number(curr.total_rentals || 0);
    acc.total_tailoring += Number(curr.total_tailoring || 0);
    acc.total_revenue += Number(curr.total_revenue || 0);
    acc.expenses += Number(curr.expenses || 0);
    acc.total_expenses += Number(curr.total_expenses || curr.expenses || 0);
    acc.salaries += Number(curr.salaries || 0);
    acc.total_salaries_paid += Number(curr.total_salaries_paid || 0);
    acc.advances += Number(curr.advances || 0);
    acc.total_advances += Number(curr.total_advances || 0);
    acc.cash_drawer += Number(curr.cash_drawer || 0);
    acc.cash_in_drawer += Number(curr.cash_in_drawer || 0);
    acc.physical_cash_in_drawer += Number(curr.physical_cash_in_drawer || 0);
    acc.net_profit += Number(curr.net_profit || 0);
    acc.supplier_payments += Number(curr.supplier_payments || 0);
    acc.total_supplier_payments += Number(curr.total_supplier_payments || curr.supplier_payments || 0);
    acc.salary_drawer_payments += Number(curr.salary_drawer_payments || 0);
    acc.total_salary_cash_payments += Number(curr.total_salary_cash_payments || curr.salary_drawer_payments || 0);
    return acc;
  }, {
    total_sales: 0, total_rentals: 0, total_tailoring: 0, total_revenue: 0,
    expenses: 0, total_expenses: 0, salaries: 0, total_salaries_paid: 0,
    advances: 0, total_advances: 0, cash_drawer: 0, cash_in_drawer: 0,
    physical_cash_in_drawer: 0, net_profit: 0, supplier_payments: 0, total_supplier_payments: 0,
    salary_drawer_payments: 0, total_salary_cash_payments: 0
  });

  let cashCollected = 0;
  let cardCollected = 0;
  let bankCollected = 0;
  let walletCollected = 0;
  (paymentRes.rows || []).forEach((r) => {
    const amt = Number(r.total || 0);
    const m = String(r.payment_method || '').toLowerCase();
    if (m === 'cash') cashCollected += amt;
    else if (m === 'visa' || m === 'card') cardCollected += amt;
    else if (m === 'bank_transfer' || m === 'instapay' || m === 'bank') bankCollected += amt;
    else if (m === 'wallet' || m === 'vodafone') walletCollected += amt;
  });
  // Include manual customer wallet top-ups (type = 'deposit') in drawer/bank collections
  try {
    const cwtParams = [range.start, range.end];
    const cwtBranchFilter = reportBranchId ? ' AND branch_id = $3' : '';
    if (reportBranchId) cwtParams.push(reportBranchId);
    const cwtRes = await db.query(`
      SELECT COALESCE(payment_method, 'cash') AS payment_method, COALESCE(SUM(amount), 0) AS total
      FROM customer_wallet_transactions
      WHERE type = 'deposit'
        AND direction = 'credit'
        AND created_at >= $1::date AND created_at < $2::date${cwtBranchFilter}
      GROUP BY COALESCE(payment_method, 'cash')
    `, cwtParams);
    for (const row of (cwtRes.rows || [])) {
      const m = normalizePaymentMethod(row.payment_method || 'cash');
      const amt = Number(row.total || 0);
      if (m === 'cash') cashCollected += amt;
      else if (m === 'card') cardCollected += amt;
      else if (m === 'bank_transfer') bankCollected += amt;
      else if (m === 'wallet') walletCollected += amt;
    }
  } catch {}

  cashCollected = Math.round(cashCollected * 100) / 100;
  cardCollected = Math.round(cardCollected * 100) / 100;
  bankCollected = Math.round(bankCollected * 100) / 100;
  walletCollected = Math.round(walletCollected * 100) / 100;

  const totalCashExpenses = report.reduce((sum, b) => sum + Number(b.cash_expenses || 0), 0);

  overallDailySummary.cash_collected = cashCollected;
  overallDailySummary.cash_expenses = totalCashExpenses;
  overallDailySummary.card_collected = cardCollected;
  overallDailySummary.visa_collected = cardCollected;
  overallDailySummary.bank_collected = bankCollected;
  overallDailySummary.instapay_collected = bankCollected;
  overallDailySummary.wallet_collected = walletCollected;
  overallDailySummary.electronic_collections = cardCollected + bankCollected + walletCollected;
  overallDailySummary.supplier_payments = overallDailySummary.total_supplier_payments;
  overallDailySummary.sales = overallDailySummary.total_sales;
  overallDailySummary.rentals = overallDailySummary.total_rentals;
  overallDailySummary.tailoring = overallDailySummary.total_tailoring;
  overallDailySummary.revenue = overallDailySummary.total_revenue;
  overallDailySummary.net_cash = overallDailySummary.physical_cash_in_drawer;

  return {
    date,
    branch_sales: canViewProfit ? report : report.map(stripReportProfit),
    summary: canViewProfit ? overallDailySummary : stripReportProfit(overallDailySummary),
    revenue: overallDailySummary.total_revenue,
    total_revenue: overallDailySummary.total_revenue,
    sales: overallDailySummary.total_sales,
    total_sales: overallDailySummary.total_sales,
    rentals: overallDailySummary.total_rentals,
    total_rentals: overallDailySummary.total_rentals,
    total_tailoring: overallDailySummary.total_tailoring,
    cash_in_drawer: overallDailySummary.physical_cash_in_drawer,
    physical_cash_in_drawer: overallDailySummary.physical_cash_in_drawer,
    net_cash: overallDailySummary.physical_cash_in_drawer,
    payments: paymentRes.rows,
    payment_methods: (paymentRes.rows || []).map(r => ({
      method: r.payment_method,
      total_amount: Number(r.total || 0),
      total: Number(r.total || 0),
    })),
    expenses: expenseDetails,
    expenses_details: expenseDetails,
    salaries: salaryDetails,
    salaries_details: salaryDetails,
    tailoring: tailoringDetails,
    tailoring_details: tailoringDetails,
    attendance: (attendanceRes.rows || []).map((row) => {
      const notesStr = String(row.notes || '');
      const statusStr = String(row.status || '');
      const isAbsentOrLeave = statusStr === 'absent' || statusStr === 'leave' || notesStr.includes('غياب') || notesStr.includes('إجازة') || notesStr.includes('جاز');
      let workedMinutes = 0;
      if (isAbsentOrLeave) {
        workedMinutes = 0;
      } else if (row.check_in && row.check_out) {
        workedMinutes = computeWorkedMinutes(row.check_in, row.check_out);
      } else {
        workedMinutes = Math.round(Math.max(0, Number(row.total_hours || 0)) * 60);
      }
      const hours = Math.round((workedMinutes / 60) * 100) / 100;
      return {
        ...row,
        check_in: formatTime12HourAmPm(row.check_in) || row.check_in,
        check_out: formatTime12HourAmPm(row.check_out) || row.check_out,
        total_hours: hours,
        worked_minutes: Math.round(workedMinutes),
        hours_formatted: workedMinutes > 0 ? formatHoursAsHHMM(workedMinutes, { isMinutes: true }) : '',
      };
    }),
    sales_invoices: (salesInvoicesRes.rows || []).map((inv) => {
      let splits = typeof inv.payment_splits === 'string' ? (() => { try { return JSON.parse(inv.payment_splits); } catch { return null; } })() : inv.payment_splits;
      if ((!splits || splits.length === 0) && inv.payment_method === 'split') {
        splits = [];
        if (Number(inv.cash_amount) > 0) splits.push({ method: 'cash', amount: Number(inv.cash_amount) });
        if (Number(inv.card_amount) > 0) splits.push({ method: 'card', amount: Number(inv.card_amount) });
        if (Number(inv.bank_transfer_amount) > 0) splits.push({ method: 'bank_transfer', amount: Number(inv.bank_transfer_amount) });
        if (Number(inv.wallet_amount) > 0) splits.push({ method: 'wallet', amount: Number(inv.wallet_amount) });
      }
      return {
        ...inv,
        payment_splits: splits,
      };
    }),
    rental_invoices: (rentalInvoicesRes.rows || []).map((inv) => {
      let splits = typeof inv.payment_splits === 'string' ? (() => { try { return JSON.parse(inv.payment_splits); } catch { return null; } })() : inv.payment_splits;
      if ((!splits || splits.length === 0) && inv.payment_method === 'split') {
        splits = [];
        if (Number(inv.cash_amount) > 0) splits.push({ method: 'cash', amount: Number(inv.cash_amount) });
        if (Number(inv.card_amount) > 0) splits.push({ method: 'card', amount: Number(inv.card_amount) });
        if (Number(inv.bank_transfer_amount) > 0) splits.push({ method: 'bank_transfer', amount: Number(inv.bank_transfer_amount) });
        if (Number(inv.wallet_amount) > 0) splits.push({ method: 'wallet', amount: Number(inv.wallet_amount) });
      }
      return {
        ...inv,
        payment_splits: splits,
      };
    }),
    top_sales: topSalesRes.rows,
    top_rentals: topRentalsRes.rows,
  };
}

async function getSummaryReport(query = {}, user = null) {
  const profitData = await getProfitReport(query, user);
  const summary = profitData.summary || {};
  return {
    month: profitData.month,
    date_from: profitData.date_from,
    date_to: profitData.date_to,
    revenue: summary.revenue || summary.total_revenue || 0,
    total_revenue: summary.total_revenue || 0,
    sales: summary.sales || summary.total_sales || 0,
    rentals: summary.rentals || summary.total_rentals || 0,
    tailoring: summary.tailoring || summary.total_tailoring || 0,
    cogs: summary.cogs || 0,
    gross_profit: summary.gross_profit || 0,
    expenses: summary.expenses || 0,
    salaries: summary.salaries || summary.total_salaries_paid || 0,
    net_profit: summary.net_profit || 0,
    profit_margin: summary.profit_margin || 0,
    cash_drawer: summary.cash_drawer || 0,
    branch_reports: profitData.branch_reports || [],
  };
}

async function getSalesReport(query = {}, user = null) {
  const range = parseReportDateRange(query);
  const reportBranchId = getReportBranchId(user, query);

  const limit = Number(query.limit) > 0 ? Number(query.limit) : 50000;
  const params = [range.start, range.end];
  let branchFilter = '';
  if (reportBranchId) {
    params.push(reportBranchId);
    branchFilter = `AND o.branch_id = $${params.length}`;
  }
  params.push(limit);
  const limitParam = `$${params.length}`;

  const summaryBaseParams = params.slice(0, reportBranchId ? 3 : 2);
  const returnsBranchFilter = reportBranchId ? `AND branch_id = $3` : '';

  const [ordersRes, summaryRes, returnsSummaryRes] = await Promise.all([
    db.query(`
      SELECT o.id, COALESCE(o.branch_invoice_number, o.id) as invoice_number,
             o.order_date, TO_CHAR(o.order_date, 'YYYY-MM-DD HH12:MI AM') as created_at_formatted,
             o.total_amount, o.paid_amount,
             GREATEST(o.total_amount - o.paid_amount, 0) as remainder,
             o.payment_method, o.invoice_discount, o.status,
             o.cash_amount, o.card_amount, o.wallet_amount, o.bank_transfer_amount, o.payment_splits,
             c.name as customer_name, c.phone as customer_phone,
             b.name as branch_name, e.name as cashier_name,
             (SELECT COUNT(*) FROM order_items WHERE order_id = o.id)::int as items_count
      FROM orders o
      LEFT JOIN customers c ON o.customer_id = c.id
      LEFT JOIN branches b ON o.branch_id = b.id
      LEFT JOIN employees e ON o.seller_id = e.id
      WHERE o.status <> 'cancelled' AND o.order_date >= $1::date AND o.order_date < $2::date ${branchFilter}
      ORDER BY o.order_date DESC
      LIMIT ${limitParam}
    `, params),
    db.query(`
      SELECT COUNT(*)::int as count,
             COALESCE(SUM(total_amount), 0) as total_amount,
             COALESCE(SUM(CASE WHEN paid_amount > total_amount THEN total_amount ELSE paid_amount END), 0) as total_paid,
             COALESCE(SUM(CASE
               WHEN ${normalizedPaymentMethodSql('payment_method')} = 'split' THEN COALESCE(cash_amount, 0)
               WHEN COALESCE(cash_amount, 0) > 0 THEN cash_amount
               WHEN ${normalizedPaymentMethodSql('payment_method')} = 'cash' THEN GREATEST(0, paid_amount - COALESCE(change_amount, 0))
               ELSE 0
             END), 0) as cash_paid,
             COALESCE(SUM(CASE
               WHEN ${normalizedPaymentMethodSql('payment_method')} = 'split' THEN COALESCE(card_amount, 0)
               WHEN ${normalizedPaymentMethodSql('payment_method')} = 'visa' OR COALESCE(card_amount, 0) > 0 THEN COALESCE(NULLIF(card_amount, 0), paid_amount)
               ELSE 0
             END), 0) as visa_paid,
             COALESCE(SUM(CASE
               WHEN ${normalizedPaymentMethodSql('payment_method')} = 'split' THEN COALESCE(bank_transfer_amount, 0)
               WHEN ${normalizedPaymentMethodSql('payment_method')} = 'bank_transfer' OR COALESCE(bank_transfer_amount, 0) > 0 THEN COALESCE(NULLIF(bank_transfer_amount, 0), paid_amount)
               ELSE 0
             END), 0) as bank_transfer_paid,
             COALESCE(SUM(CASE
               WHEN ${normalizedPaymentMethodSql('payment_method')} = 'split' THEN COALESCE(wallet_amount, 0)
               WHEN ${normalizedPaymentMethodSql('payment_method')} = 'wallet' OR COALESCE(wallet_amount, 0) > 0 THEN COALESCE(NULLIF(wallet_amount, 0), paid_amount)
               ELSE 0
             END), 0) as wallet_paid
      FROM orders o
      WHERE o.status <> 'cancelled' AND o.order_date >= $1::date AND o.order_date < $2::date ${branchFilter}
    `, summaryBaseParams),
    db.query(`
      SELECT COALESCE(SUM(total_return_amount), 0) as total_returned,
             COALESCE(SUM(CASE WHEN ${normalizedPaymentMethodSql("COALESCE(refund_method, 'cash')")} = 'cash' THEN total_return_amount ELSE 0 END), 0) as cash_refunded,
             COALESCE(SUM(CASE WHEN ${normalizedPaymentMethodSql("COALESCE(refund_method, 'cash')")} IN ('card', 'visa') THEN total_return_amount ELSE 0 END), 0) as visa_refunded,
             COALESCE(SUM(CASE WHEN ${normalizedPaymentMethodSql("COALESCE(refund_method, 'cash')")} IN ('bank_transfer', 'instapay') THEN total_return_amount ELSE 0 END), 0) as bank_refunded,
             COALESCE(SUM(CASE WHEN ${normalizedPaymentMethodSql("COALESCE(refund_method, 'cash')")} = 'wallet' THEN total_return_amount ELSE 0 END), 0) as wallet_refunded
      FROM returns
      WHERE return_date >= $1::date AND return_date < $2::date ${returnsBranchFilter}
    `, summaryBaseParams),
  ]);

  if (ordersRes.rows.length > 0) {
    const orderIds = ordersRes.rows.map((o) => o.id);

    const [itemsRes, returnsRes] = await Promise.all([
      db.query(`
        SELECT oi.order_id, oi.inventory_id, oi.quantity, oi.price_at_time, oi.size,
               COALESCE(i.name, 'صنف غير محدد') as product_name, i.barcode, i.category
        FROM order_items oi
        LEFT JOIN inventory i ON oi.inventory_id = i.id
        WHERE oi.order_id = ANY($1::int[])
        ORDER BY oi.id ASC
      `, [orderIds]),
      db.query(`
        SELECT order_id, COALESCE(SUM(total_return_amount), 0)::numeric as total_returned
        FROM returns
        WHERE order_id = ANY($1::int[])
        GROUP BY order_id
      `, [orderIds])
    ]);

    const itemsByOrderId = new Map();
    for (const it of itemsRes.rows) {
      if (!itemsByOrderId.has(it.order_id)) {
        itemsByOrderId.set(it.order_id, []);
      }
      itemsByOrderId.get(it.order_id).push(it);
    }

    const returnsByOrderId = new Map();
    for (const ret of returnsRes.rows) {
      returnsByOrderId.set(ret.order_id, Number(ret.total_returned || 0));
    }

    for (const o of ordersRes.rows) {
      const items = itemsByOrderId.get(o.id) || [];
      o.items = items;
      o.product_names = items.map((it) => `${it.product_name}${Number(it.quantity) > 1 ? ` (×${it.quantity})` : ''}`).join('، ') || '-';

      const returnedAmount = Number(returnsByOrderId.get(o.id) || 0);
      o.returned_amount = returnedAmount;

      const totalAmt = Number(o.total_amount || 0);
      const paidAmt = Number(o.paid_amount || 0);
      const netTotal = Math.max(0, totalAmt - returnedAmount);
      const netPaid = Math.max(0, paidAmt - returnedAmount);
      o.net_total = netTotal;
      o.net_paid = netPaid;

      // Calculate remainder accurately
      if (o.status === 'returned') {
        o.remainder = 0;
      } else if (o.status === 'partially_returned') {
        o.remainder = Math.max(0, netTotal - netPaid);
      } else {
        o.remainder = Math.max(0, totalAmt - paidAmt);
      }

      let splits = Array.isArray(o.payment_splits)
        ? o.payment_splits
        : (typeof o.payment_splits === 'string'
            ? (() => { try { return JSON.parse(o.payment_splits); } catch { return null; } })()
            : null);

      if ((!splits || splits.length === 0) && (o.payment_method === 'split' || (Number(o.cash_amount || 0) > 0 && (Number(o.card_amount || 0) > 0 || Number(o.bank_transfer_amount || 0) > 0 || Number(o.wallet_amount || 0) > 0)))) {
        splits = [];
        if (Number(o.cash_amount) > 0) splits.push({ method: 'cash', amount: Number(o.cash_amount) });
        if (Number(o.card_amount) > 0) splits.push({ method: 'visa', amount: Number(o.card_amount) });
        if (Number(o.bank_transfer_amount) > 0) splits.push({ method: 'bank_transfer', amount: Number(o.bank_transfer_amount) });
        if (Number(o.wallet_amount) > 0) splits.push({ method: 'wallet', amount: Number(o.wallet_amount) });
      }
      o.payment_splits = splits;
    }
  }

  const grossTotal = Number(summaryRes.rows[0]?.total_amount || 0);
  const grossPaid = Number(summaryRes.rows[0]?.total_paid || 0);
  const totalReturned = Number(returnsSummaryRes.rows[0]?.total_returned || 0);
  const cashRefunded = Number(returnsSummaryRes.rows[0]?.cash_refunded || 0);
  const visaRefunded = Number(returnsSummaryRes.rows[0]?.visa_refunded || 0);
  const bankRefunded = Number(returnsSummaryRes.rows[0]?.bank_refunded || 0);
  const walletRefunded = Number(returnsSummaryRes.rows[0]?.wallet_refunded || 0);

  return {
    date_from: range.dateFrom,
    date_to: range.dateTo,
    summary: {
      total_orders: summaryRes.rows[0]?.count || 0,
      gross_total: grossTotal,
      total_returned: totalReturned,
      total_amount: Math.max(0, Math.round((grossTotal - totalReturned) * 100) / 100),
      total_paid: Math.max(0, Math.round((grossPaid - totalReturned) * 100) / 100),
      cash_paid: Math.round((Number(summaryRes.rows[0]?.cash_paid || 0) - cashRefunded) * 100) / 100,
      visa_paid: Math.round((Number(summaryRes.rows[0]?.visa_paid || 0) - visaRefunded) * 100) / 100,
      bank_transfer_paid: Math.round((Number(summaryRes.rows[0]?.bank_transfer_paid || 0) - bankRefunded) * 100) / 100,
      wallet_paid: Math.round((Number(summaryRes.rows[0]?.wallet_paid || 0) - walletRefunded) * 100) / 100,
    },
    orders: ordersRes.rows,
  };
}

async function getRentalsReport(query = {}, user = null) {
  const range = parseReportDateRange(query);
  const reportBranchId = getReportBranchId(user, query);

  const limit = Number(query.limit) > 0 ? Number(query.limit) : 50000;
  const params = [range.start, range.end];
  let branchFilter = '';
  if (reportBranchId) {
    params.push(reportBranchId);
    branchFilter = `AND r.branch_id = $${params.length}`;
  }
  params.push(limit);
  const limitParam = `$${params.length}`;

  const rentalsRes = await db.query(`
    SELECT r.id, r.rental_group_uuid, r.total_price, r.deposit,
           COALESCE(NULLIF(r.paid_amount, 0), r.deposit, 0) as paid_amount,
           r.remaining, r.fine_amount,
           r.status, r.sale_order_id, r.booking_date, r.pickup_date, r.pickup_date as delivery_date, r.return_date, r.actual_return_date,
           TO_CHAR(r.booking_date, 'YYYY-MM-DD HH12:MI AM') as booking_date_formatted,
           r.payment_method, r.cash_amount, r.card_amount, r.wallet_amount, r.bank_transfer_amount, r.payment_splits,
           c.name as customer_name, c.phone as customer_phone,
           b.name as branch_name, ri.name as item_name
    FROM rentals r
    LEFT JOIN customers c ON r.customer_id = c.id
    LEFT JOIN branches b ON r.branch_id = b.id
    LEFT JOIN rental_inventory ri ON r.rental_inventory_id = ri.id
    WHERE r.status <> 'cancelled' AND r.booking_date >= $1::date AND r.booking_date < $2::date ${branchFilter}
    ORDER BY r.booking_date DESC, r.id ASC
    LIMIT ${limitParam}
  `, params);

  const groupedMap = new Map();
  for (const r of (rentalsRes.rows || [])) {
    const groupKey = r.rental_group_uuid ? String(r.rental_group_uuid) : `single_${r.id}`;
    let splits = Array.isArray(r.payment_splits)
      ? r.payment_splits
      : (typeof r.payment_splits === 'string'
          ? (() => { try { return JSON.parse(r.payment_splits); } catch { return null; } })()
          : null);
    if ((!splits || splits.length === 0) && (r.payment_method === 'split' || (Number(r.cash_amount || 0) > 0 && (Number(r.card_amount || 0) > 0 || Number(r.bank_transfer_amount || 0) > 0 || Number(r.wallet_amount || 0) > 0)))) {
      splits = [];
      if (Number(r.cash_amount) > 0) splits.push({ method: 'cash', amount: Number(r.cash_amount) });
      if (Number(r.card_amount) > 0) splits.push({ method: 'visa', amount: Number(r.card_amount) });
      if (Number(r.bank_transfer_amount) > 0) splits.push({ method: 'bank_transfer', amount: Number(r.bank_transfer_amount) });
      if (Number(r.wallet_amount) > 0) splits.push({ method: 'wallet', amount: Number(r.wallet_amount) });
    }
    const existing = groupedMap.get(groupKey);
    if (!existing) {
      groupedMap.set(groupKey, {
        ...r,
        payment_splits: splits,
        item_names: r.item_name ? [r.item_name] : [],
      });
    } else {
      if (r.item_name) existing.item_names.push(r.item_name);
      existing.total_price = Number(existing.total_price || 0) + Number(r.total_price || 0);
      existing.deposit = Number(existing.deposit || 0) + Number(r.deposit || 0);
      existing.paid_amount = Number(existing.paid_amount || 0) + Number(r.paid_amount || 0);
      existing.remaining = Number(existing.remaining || 0) + Number(r.remaining || 0);
      existing.fine_amount = Number(existing.fine_amount || 0) + Number(r.fine_amount || 0);
      if (Number(r.total_price || 0) > 0 && !existing.payment_splits && splits) {
        existing.payment_splits = splits;
      }
      existing.item_name = existing.item_names.join(' + ') || existing.item_name;
    }
  }

  const groupedRentals = Array.from(groupedMap.values());
  const summary = groupedRentals.reduce(
    (acc, r) => {
      acc.total_rentals += 1;
      if (!(r.status === 'sold' && r.sale_order_id)) {
        acc.total_price += Number(r.total_price || 0);
      }
      acc.total_deposit += Number(r.deposit || 0);
      acc.total_paid += Number(r.paid_amount || 0);
      acc.total_remaining += Number(r.remaining || 0);
      acc.total_fines += Number(r.fine_amount || 0);
      if (r.status === 'rented' || r.status === 'active') acc.active_count += 1;
      else if (r.status === 'returned') acc.returned_count += 1;
      else if (r.status === 'late') acc.late_count += 1;
      return acc;
    },
    { total_rentals: 0, total_price: 0, total_deposit: 0, total_paid: 0, total_remaining: 0, total_fines: 0, active_count: 0, returned_count: 0, late_count: 0 }
  );

  return {
    date_from: range.dateFrom,
    date_to: range.dateTo,
    summary,
    rentals: groupedRentals,
  };
}

async function getExpensesReport(query = {}, user = null) {
  const range = parseReportDateRange(query);
  const reportBranchId = getReportBranchId(user, query);

  const limit = Number(query.limit) > 0 ? Number(query.limit) : 50000;
  const params = [range.start, range.end];
  let branchFilter = '';
  if (reportBranchId) {
    params.push(reportBranchId);
    branchFilter = `AND e.branch_id = $${params.length}`;
  }
  params.push(limit);
  const limitParam = `$${params.length}`;

  const [expensesRes, summaryRes, categoryRes] = await Promise.all([
    db.query(`
      SELECT e.id, TO_CHAR(e.expense_date, 'YYYY-MM-DD') as expense_date,
             COALESCE(NULLIF(e.category, ''), 'غير محدد') as category,
             COALESCE(e.amount, 0) as amount,
             COALESCE(e.notes, '') as notes,
             b.name as branch_name,
             COALESCE(e.payment_method, 'cash') as payment_method
      FROM expenses e
      LEFT JOIN branches b ON e.branch_id = b.id
      WHERE COALESCE(e.category, '') <> 'bonus' AND e.expense_date >= $1::date AND e.expense_date < $2::date AND e.is_deleted IS NOT TRUE ${branchFilter}
      ORDER BY e.expense_date DESC, e.id DESC
      LIMIT ${limitParam}
    `, params),
    db.query(`
      SELECT COUNT(*)::int as count,
             COALESCE(SUM(amount), 0) as total_amount,
             COALESCE(SUM(CASE WHEN ${normalizedPaymentMethodSql('payment_method')} = 'cash' THEN amount ELSE 0 END), 0) as cash_amount,
             COALESCE(SUM(CASE WHEN ${normalizedPaymentMethodSql('payment_method')} <> 'cash' THEN amount ELSE 0 END), 0) as electronic_amount
      FROM expenses e
      WHERE COALESCE(e.category, '') <> 'bonus' AND e.expense_date >= $1::date AND e.expense_date < $2::date AND e.is_deleted IS NOT TRUE ${branchFilter}
    `, params.slice(0, reportBranchId ? 3 : 2)),
    db.query(`
      SELECT COALESCE(NULLIF(e.category, ''), 'غير محدد') as category,
             COUNT(*)::int as count,
             COALESCE(SUM(amount), 0) as total_amount
      FROM expenses e
      WHERE COALESCE(e.category, '') <> 'bonus' AND e.expense_date >= $1::date AND e.expense_date < $2::date AND e.is_deleted IS NOT TRUE ${branchFilter}
      GROUP BY 1
      ORDER BY total_amount DESC
    `, params.slice(0, reportBranchId ? 3 : 2)),
  ]);

  return {
    date_from: range.dateFrom,
    date_to: range.dateTo,
    summary: {
      total_count: summaryRes.rows[0]?.count || 0,
      total_amount: Number(summaryRes.rows[0]?.total_amount || 0),
      cash_amount: Number(summaryRes.rows[0]?.cash_amount || 0),
      electronic_amount: Number(summaryRes.rows[0]?.electronic_amount || 0),
    },
    categories: categoryRes.rows.map(r => ({
      category: r.category,
      count: r.count,
      total_amount: Number(r.total_amount),
    })),
    expenses: expensesRes.rows,
  };
}

async function getInventoryReport(query = {}, user = null) {
  const reportBranchId = getReportBranchId(user, query);
  const stockStatus = String(query.stock_status || 'all').toLowerCase().trim();
  const includeZero = String(query.include_zero || '').toLowerCase() === 'true'
    || ['out_of_stock', 'all_low', 'low_stock_all'].includes(stockStatus);

  const where = ['COALESCE(i.is_deleted, FALSE) = FALSE'];
  const params = [];

  // Respect branch allowed_gender specialization when filtering by a specific branch and gender='all'/omitted
  let effectiveGender = query.gender && query.gender !== 'all' ? String(query.gender).toLowerCase().trim() : null;
  if (reportBranchId && !effectiveGender) {
    try {
      const brRes = await db.query('SELECT allowed_gender FROM branches WHERE id = $1', [reportBranchId]);
      const ag = String(brRes.rows[0]?.allowed_gender || '').toLowerCase().trim();
      if (ag === 'men' || ag === 'women') {
        effectiveGender = `branch_${ag}`;
      }
    } catch {}
  }

  if (effectiveGender === 'men' || effectiveGender === 'رجالي') {
    where.push(`(i.gender = 'men' OR i.gender = 'رجالي')`);
  } else if (effectiveGender === 'women' || effectiveGender === 'حريمي') {
    where.push(`(i.gender = 'women' OR i.gender = 'حريمي')`);
  } else if (effectiveGender === 'both' || effectiveGender === 'مشترك' || effectiveGender === 'كلاهما') {
    where.push(`(i.gender = 'both' OR i.gender = 'مشترك' OR i.gender = 'كلاهما' OR i.gender IS NULL OR TRIM(i.gender) = '')`);
  } else if (effectiveGender === 'branch_men') {
    where.push(`(i.gender IN ('men', 'رجالي', 'both', 'مشترك', 'كلاهما') OR i.gender IS NULL OR TRIM(i.gender) = '')`);
  } else if (effectiveGender === 'branch_women') {
    where.push(`(i.gender IN ('women', 'حريمي', 'both', 'مشترك', 'كلاهما') OR i.gender IS NULL OR TRIM(i.gender) = '')`);
  }

  const catQuery = resolveCategoryQuery(query.category);
  if (catQuery) {
    if (catQuery.type === 'suits') {
      where.push(`(i.category ILIKE '%SUIT%' OR i.category ILIKE '%بدل%')`);
    } else if (catQuery.type === 'other') {
      where.push(`(i.category IS NULL OR TRIM(i.category) = '' OR LOWER(TRIM(i.category)) IN ('أخرى', 'اخري', 'other', 'uncategorized'))`);
    } else if (catQuery.type === 'in') {
      const placeholders = catQuery.values.map((v) => {
        params.push(v);
        return `LOWER($${params.length})`;
      }).join(', ');
      where.push(`LOWER(TRIM(i.category)) IN (${placeholders})`);
    } else {
      params.push(catQuery.value);
      where.push(`LOWER(TRIM(i.category)) = LOWER($${params.length})`);
    }
  }

  if (query.supplier_id && query.supplier_id !== 'all') {
    if (query.supplier_id === 'none' || query.supplier_id === 'null') {
      where.push('i.preferred_supplier_id IS NULL');
    } else {
      const sId = parseInt(query.supplier_id, 10);
      if (!Number.isNaN(sId) && sId > 0) {
        params.push(sId);
        where.push(`i.preferred_supplier_id = $${params.length}`);
      }
    }
  }

  if (query.search && String(query.search).trim()) {
    params.push(likePattern(String(query.search).trim()));
    const pIdx = params.length;
    where.push(`(
      i.name ILIKE $${pIdx}
      OR COALESCE(i.barcode, '') ILIKE $${pIdx}
      OR CAST(i.id AS text) ILIKE $${pIdx}
      OR COALESCE(i.category, '') ILIKE $${pIdx}
      OR COALESCE(i.color, '') ILIKE $${pIdx}
      OR COALESCE(i.size_cut, '') ILIKE $${pIdx}
      OR EXISTS (SELECT 1 FROM inventory_sizes sz WHERE sz.inventory_id = i.id AND (sz.size_name ILIKE $${pIdx} OR COALESCE(sz.barcode, '') ILIKE $${pIdx}))
    )`);
  }

  const whereSql = `WHERE ${where.join(' AND ')}`;
  const canSeeProfit = canViewReportProfit(user);

  let branchParamIndex = null;
  const queryParams = [...params];
  if (reportBranchId) {
    queryParams.push(reportBranchId);
    branchParamIndex = queryParams.length;
  }

  const stockExpr = reportBranchId
    ? `COALESCE((SELECT ib.stock_level FROM inventory_branches ib WHERE ib.inventory_id = i.id AND ib.branch_id = $${branchParamIndex}), 0)`
    : `COALESCE((SELECT SUM(ib.stock_level) FROM inventory_branches ib WHERE ib.inventory_id = i.id), i.stock_level, 0)`;

  const hasBranchRowExpr = reportBranchId
    ? `EXISTS (SELECT 1 FROM inventory_branches ib WHERE ib.inventory_id = i.id AND ib.branch_id = $${branchParamIndex})`
    : `TRUE`;

  const [itemsRes, transitRes, sizesRes] = await Promise.all([
    db.query(`
      SELECT i.id, i.name, i.barcode, i.category, i.color, i.size_cut, i.gender,
             COALESCE(s.name, '') as supplier_name,
             ${stockExpr}::int as stock_level,
             ${hasBranchRowExpr} as has_branch_row,
             COALESCE(i.min_stock_level, 5)::int as min_stock_level,
             COALESCE(i.price, 0) as price,
             ${canSeeProfit ? 'COALESCE(i.cost_price, 0)' : '0'} as cost_price
      FROM inventory i
      LEFT JOIN suppliers s ON i.preferred_supplier_id = s.id
      ${whereSql}
      ORDER BY i.name ASC, i.id ASC
    `, queryParams),
    db.query(
      reportBranchId
        ? `SELECT inventory_id,
                  COALESCE(SUM(CASE WHEN to_branch_id = $1 THEN quantity ELSE 0 END), 0)::int as incoming_qty,
                  COALESCE(SUM(CASE WHEN from_branch_id = $1 THEN quantity ELSE 0 END), 0)::int as outgoing_qty
           FROM stock_transfers
           WHERE status = 'pending' AND (to_branch_id = $1 OR from_branch_id = $1)
           GROUP BY inventory_id`
        : `SELECT inventory_id,
                  COALESCE(SUM(quantity), 0)::int as incoming_qty,
                  0::int as outgoing_qty
           FROM stock_transfers
           WHERE status = 'pending'
           GROUP BY inventory_id`,
      reportBranchId ? [reportBranchId] : []
    ),
    db.query(
      reportBranchId
        ? `SELECT inventory_id, size_name, COALESCE(color_name, '') as color_name, MAX(barcode) as barcode,
                  COALESCE(SUM(stock_level), 0)::int as stock_level
           FROM inventory_sizes
           WHERE COALESCE(branch_id, 1) = $1
           GROUP BY inventory_id, size_name, COALESCE(color_name, '')
           ORDER BY size_name ASC, color_name ASC`
        : `SELECT inventory_id, size_name, COALESCE(color_name, '') as color_name, MAX(barcode) as barcode,
                  COALESCE(SUM(stock_level), 0)::int as stock_level
           FROM inventory_sizes
           GROUP BY inventory_id, size_name, COALESCE(color_name, '')
           ORDER BY size_name ASC, color_name ASC`,
      reportBranchId ? [reportBranchId] : []
    ),
  ]);

  const transitMap = new Map();
  for (const t of (transitRes.rows || [])) {
    transitMap.set(Number(t.inventory_id), {
      incoming: Number(t.incoming_qty || 0),
      outgoing: Number(t.outgoing_qty || 0),
    });
  }

  const allSizesMap = new Map();
  for (const sz of (sizesRes.rows || [])) {
    const invId = Number(sz.inventory_id);
    const qty = Number(sz.stock_level || 0);
    if (!allSizesMap.has(invId)) allSizesMap.set(invId, []);
    allSizesMap.get(invId).push({
      size_name: sz.size_name,
      color_name: sz.color_name || '',
      barcode: sz.barcode || null,
      stock_level: qty,
    });
  }

  const mappedItems = [];
  const categoryMap = new Map();
  let totalQuantity = 0;
  let totalInTransit = 0;
  let totalRetailValue = 0;
  let totalCostValue = 0;
  let lowStockCount = 0;

  const showZeroSizes = includeZero || stockStatus === 'broken_sizes' || stockStatus === 'missing_sizes' || stockStatus === 'out_of_stock';

  for (const row of (itemsRes.rows || [])) {
    const stockLevel = Number(row.stock_level || 0);
    const minStock = Number(row.min_stock_level ?? 5);
    const transit = transitMap.get(Number(row.id)) || { incoming: 0, outgoing: 0 };
    const inTransitQty = transit.incoming;
    const allSizes = allSizesMap.get(Number(row.id)) || [];

    if (stockStatus === 'in_stock' && stockLevel <= 0) continue;
    if (stockStatus === 'in_stock_safe' && stockLevel <= minStock) continue;
    if ((stockStatus === 'all_low' || stockStatus === 'low_stock_all') && stockLevel > minStock) continue;
    if ((stockStatus === 'low_stock' || stockStatus === 'low_stock_near') && (stockLevel <= 0 || stockLevel > minStock)) continue;
    if (stockStatus === 'out_of_stock' && stockLevel > 0) continue;
    if ((stockStatus === 'broken_sizes' || stockStatus === 'missing_sizes') && (stockLevel <= 0 || !allSizes.some((s) => s.stock_level <= 0))) continue;

    if (!includeZero && stockStatus === 'all' && stockLevel <= 0 && inTransitQty <= 0) {
      continue;
    }

    const price = Number(row.price || 0);
    const costPrice = canSeeProfit ? Number(row.cost_price || 0) : null;
    const totalRetail = Math.round(stockLevel * price * 100) / 100;
    const totalCost = canSeeProfit ? Math.round(stockLevel * costPrice * 100) / 100 : null;
    const isLowStock = stockLevel <= minStock;

    const sizesList = showZeroSizes ? allSizes : allSizes.filter((s) => s.stock_level > 0);
    const sizesSummary = sizesList
      .map((s) => `${s.size_name}${s.color_name ? ` (${s.color_name})` : ''}: ${s.stock_level}`)
      .join(' | ');

    totalQuantity += stockLevel;
    totalInTransit += inTransitQty;
    totalRetailValue += totalRetail;
    if (canSeeProfit) totalCostValue += totalCost;
    if (isLowStock) lowStockCount += 1;

    const catKey = String(row.category || '').trim() || 'عام';
    if (!categoryMap.has(catKey)) {
      categoryMap.set(catKey, {
        category: catKey,
        items_count: 0,
        total_quantity: 0,
        total_in_transit: 0,
        total_retail_value: 0,
        total_cost_value: canSeeProfit ? 0 : null,
      });
    }
    const catStats = categoryMap.get(catKey);
    catStats.items_count += 1;
    catStats.total_quantity += stockLevel;
    catStats.total_in_transit += inTransitQty;
    catStats.total_retail_value = Math.round((catStats.total_retail_value + totalRetail) * 100) / 100;
    if (canSeeProfit) {
      catStats.total_cost_value = Math.round((catStats.total_cost_value + totalCost) * 100) / 100;
    }

    mappedItems.push({
      ...row,
      stock_level: stockLevel,
      in_transit_qty: inTransitQty,
      in_transit_out_qty: transit.outgoing,
      sizes_breakdown: sizesList,
      sizes_summary: sizesSummary || null,
      price,
      cost_price: costPrice,
      total_retail_value: totalRetail,
      total_cost_value: totalCost,
      is_low_stock: isLowStock,
    });
  }

  const sortKey = String(query.sort || '').toLowerCase().trim();
  if (sortKey === 'latest') {
    mappedItems.sort((a, b) => Number(b.id) - Number(a.id));
  } else if (sortKey === 'oldest') {
    mappedItems.sort((a, b) => Number(a.id) - Number(b.id));
  } else if (sortKey === 'price_desc') {
    mappedItems.sort((a, b) => Number(b.price) - Number(a.price) || Number(b.id) - Number(a.id));
  } else if (sortKey === 'price_asc') {
    mappedItems.sort((a, b) => Number(a.price) - Number(b.price) || Number(b.id) - Number(a.id));
  } else if (sortKey === 'stock_desc') {
    mappedItems.sort((a, b) => Number(b.stock_level) - Number(a.stock_level) || Number(b.id) - Number(a.id));
  } else if (sortKey === 'stock_asc') {
    mappedItems.sort((a, b) => Number(a.stock_level) - Number(b.stock_level) || Number(b.id) - Number(a.id));
  } else if (sortKey === 'name_desc') {
    mappedItems.sort((a, b) => String(b.name || '').localeCompare(String(a.name || ''), 'ar'));
  } else if (sortKey === 'category') {
    mappedItems.sort((a, b) => {
      const catCmp = String(a.category || 'عام').localeCompare(String(b.category || 'عام'), 'ar');
      if (catCmp !== 0) return catCmp;
      return String(a.name || '').localeCompare(String(b.name || ''), 'ar');
    });
  }

  const categoryBreakdown = Array.from(categoryMap.values()).sort((a, b) =>
    a.category.localeCompare(b.category, 'ar')
  );

  return {
    branch_id: reportBranchId,
    include_zero: includeZero,
    stock_status: stockStatus,
    summary: {
      total_items: mappedItems.length,
      total_quantity: totalQuantity,
      total_in_transit: totalInTransit,
      total_retail_value: Math.round(totalRetailValue * 100) / 100,
      total_cost_value: canSeeProfit ? Math.round(totalCostValue * 100) / 100 : null,
      low_stock_count: lowStockCount,
    },
    category_breakdown: categoryBreakdown,
    items: mappedItems,
  };
}

async function getExtendedDailyReport(query = {}, user = null) {
  let date = query.date;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    date = (await getDatabaseCairoNow(db)).date;
  }
  const reportBranchId = getReportBranchId(user, query);

  const range = getDayRange(date);
  const branchFilterOrders = reportBranchId ? 'AND o.branch_id = $3' : '';
  const branchFilterRentals = reportBranchId ? 'AND r.branch_id = $3' : '';
  const branchFilterTailoring = reportBranchId ? 'AND tp.branch_id = $3' : '';
  const branchFilterReturns = reportBranchId ? 'AND ret.branch_id = $3' : '';
  const branchFilterEmp = reportBranchId ? 'AND COALESCE(et.branch_id, e.branch_id) = $3' : '';
  const branchFilterExp = reportBranchId ? 'AND e.branch_id = $3' : '';
  const branchFilterSupplierPayment = reportBranchId ? (user && isBranchScopedUser(user) ? 'AND st.branch_id = $3' : 'AND (st.branch_id = $3 OR st.branch_id IS NULL)') : '';
  const branchFilterOrderPayments = reportBranchId ? 'AND op.branch_id = $3' : '';
  const branchFilterRentalPayments = reportBranchId ? 'AND rp.branch_id = $3' : '';

  const params = [range.start, range.end];
  if (reportBranchId) params.push(reportBranchId);

  const [ordersRes, rentalsRes, rentalFinesRes, tailoringRes, returnsRes, advancesRes, expensesRes, attendanceRes, supplierPaymentsRes, orderPaymentsRes, rentalPaymentsRes, rentalPickupsRes, salaryDrawerPaymentsRes] = await Promise.all([
    // 1. Sales Invoices
    db.query(`
      SELECT 
        o.id,
        COALESCE(o.branch_invoice_number::text, o.id::text) as invoice_number,
        TO_CHAR(o.order_date, 'YYYY-MM-DD') as invoice_date,
        TO_CHAR(o.order_date, 'HH12:MI AM') as invoice_time,
        COALESCE(
          STRING_AGG(DISTINCT i.name, ' + ') FILTER (WHERE i.name IS NOT NULL),
          'فاتورة بيع'
        ) || COALESCE(' + ' || NULLIF(alt.description, ''), '') as description,
        o.total_amount,
        GREATEST(0, o.paid_amount - COALESCE((
          SELECT SUM(op_sub.amount)
          FROM order_payments op_sub
          WHERE op_sub.order_id = o.id
        ), 0)) as paid_amount,
        GREATEST(o.total_amount - GREATEST(0, o.paid_amount - COALESCE((
          SELECT SUM(op_sub.amount)
          FROM order_payments op_sub
          WHERE op_sub.order_id = o.id
        ), 0)), 0) as remaining_amount,
        COALESCE(e.name, 'غير محدد') as seller_name,
        TO_CHAR(COALESCE(alt.due_date, o.order_date::date), 'YYYY-MM-DD') as delivery_date,
        ${normalizedPaymentMethodSql('o.payment_method')} as payment_method,
        o.payment_method as raw_payment_method,
        GREATEST(0, COALESCE(o.cash_amount, 0) - COALESCE((
          SELECT SUM(op_sub.amount)
          FROM order_payments op_sub
          WHERE op_sub.order_id = o.id
            AND ${normalizedPaymentMethodSql('op_sub.payment_method')} = 'cash'
        ), 0)) as cash_amount,
        GREATEST(0, COALESCE(o.card_amount, 0) - COALESCE((
          SELECT SUM(op_sub.amount)
          FROM order_payments op_sub
          WHERE op_sub.order_id = o.id
            AND ${normalizedPaymentMethodSql('op_sub.payment_method')} IN ('card', 'visa')
        ), 0)) as card_amount,
        GREATEST(0, COALESCE(o.bank_transfer_amount, 0) - COALESCE((
          SELECT SUM(op_sub.amount)
          FROM order_payments op_sub
          WHERE op_sub.order_id = o.id
            AND ${normalizedPaymentMethodSql('op_sub.payment_method')} IN ('bank_transfer', 'instapay')
        ), 0)) as bank_transfer_amount,
        GREATEST(0, COALESCE(o.wallet_amount, 0) - COALESCE((
          SELECT SUM(op_sub.amount)
          FROM order_payments op_sub
          WHERE op_sub.order_id = o.id
            AND ${normalizedPaymentMethodSql('op_sub.payment_method')} = 'wallet'
        ), 0)) as wallet_amount,
        COALESCE((
          SELECT SUM(op_sub.amount)
          FROM order_payments op_sub
          WHERE op_sub.order_id = o.id
        ), 0) as settled_total,
        o.payment_splits,
        'sale' as transaction_type,
        'بيع' as type_label
      FROM orders o
      LEFT JOIN order_items oi ON oi.order_id = o.id
      LEFT JOIN inventory i ON oi.inventory_id = i.id
      LEFT JOIN employees e ON o.seller_id = e.id
      LEFT JOIN (
        SELECT order_id, STRING_AGG(description, ' + ') as description, MAX(due_date) as due_date
        FROM alterations
        GROUP BY order_id
      ) alt ON alt.order_id = o.id
      WHERE o.status <> 'cancelled'
        AND o.order_date >= $1::date AND o.order_date < $2::date
        ${branchFilterOrders}
      GROUP BY o.id, o.branch_invoice_number, o.order_date, o.total_amount, o.paid_amount, e.name, o.payment_method, alt.description, alt.due_date, o.cash_amount, o.card_amount, o.bank_transfer_amount, o.wallet_amount, o.payment_splits
      ORDER BY o.order_date ASC, o.id ASC
    `, params),

    // 2. Rental Contracts Booked
    db.query(`
      SELECT 
        r.id,
        COALESCE(r.branch_invoice_number, r.id) as branch_inv_no,
        COALESCE(r.rental_group_uuid::text, r.id::text) as rental_group_key,
        r.status as rental_status,
        ('عقد-' || COALESCE(r.branch_invoice_number, r.id)::text) as invoice_number,
        TO_CHAR(r.booking_date, 'YYYY-MM-DD') as invoice_date,
        '12:00 PM' as invoice_time,
        COALESCE(i.name, 'صنف مؤجر') as item_name,
        ('إيجار: ' || COALESCE(i.name, 'صنف مؤجر') || COALESCE(' - ' || c.name, '')) as description,
        CASE WHEN r.status = 'sold' AND r.sale_order_id IS NOT NULL THEN 0 ELSE r.total_price END as total_amount,
        GREATEST(0, COALESCE(NULLIF(r.paid_amount, 0), r.deposit, 0) - COALESCE((
          SELECT SUM(rp_sub.amount)
          FROM rental_payments rp_sub
          WHERE rp_sub.rental_id = r.id
            AND COALESCE(rp_sub.payment_type, 'settlement') = 'settlement'
            AND rp_sub.amount > 0
        ), 0)) as paid_amount,
        CASE WHEN r.status = 'sold' AND r.sale_order_id IS NOT NULL THEN 0 ELSE GREATEST(r.total_price - GREATEST(0, COALESCE(NULLIF(r.paid_amount, 0), r.deposit, 0) - COALESCE((
          SELECT SUM(rp_sub.amount)
          FROM rental_payments rp_sub
          WHERE rp_sub.rental_id = r.id
            AND COALESCE(rp_sub.payment_type, 'settlement') = 'settlement'
            AND rp_sub.amount > 0
        ), 0)), 0) END as remaining_amount,
        COALESCE(e.name, 'غير محدد') as seller_name,
        TO_CHAR(COALESCE(r.pickup_date, r.booking_date), 'YYYY-MM-DD') as delivery_date,
        ${normalizedPaymentMethodSql('r.payment_method')} as payment_method,
        r.payment_method as raw_payment_method,
        GREATEST(0, COALESCE(r.cash_amount, 0) - COALESCE((
          SELECT SUM(rp_sub.amount)
          FROM rental_payments rp_sub
          WHERE rp_sub.rental_id = r.id
            AND COALESCE(rp_sub.payment_type, 'settlement') = 'settlement'
            AND rp_sub.amount > 0
            AND ${normalizedPaymentMethodSql('rp_sub.payment_method')} = 'cash'
        ), 0)) as cash_amount,
        GREATEST(0, COALESCE(r.card_amount, 0) - COALESCE((
          SELECT SUM(rp_sub.amount)
          FROM rental_payments rp_sub
          WHERE rp_sub.rental_id = r.id
            AND COALESCE(rp_sub.payment_type, 'settlement') = 'settlement'
            AND rp_sub.amount > 0
            AND ${normalizedPaymentMethodSql('rp_sub.payment_method')} IN ('card', 'visa')
        ), 0)) as card_amount,
        GREATEST(0, COALESCE(r.bank_transfer_amount, 0) - COALESCE((
          SELECT SUM(rp_sub.amount)
          FROM rental_payments rp_sub
          WHERE rp_sub.rental_id = r.id
            AND COALESCE(rp_sub.payment_type, 'settlement') = 'settlement'
            AND rp_sub.amount > 0
            AND ${normalizedPaymentMethodSql('rp_sub.payment_method')} IN ('bank_transfer', 'instapay')
        ), 0)) as bank_transfer_amount,
        GREATEST(0, COALESCE(r.wallet_amount, 0) - COALESCE((
          SELECT SUM(rp_sub.amount)
          FROM rental_payments rp_sub
          WHERE rp_sub.rental_id = r.id
            AND COALESCE(rp_sub.payment_type, 'settlement') = 'settlement'
            AND rp_sub.amount > 0
            AND ${normalizedPaymentMethodSql('rp_sub.payment_method')} = 'wallet'
        ), 0)) as wallet_amount,
        COALESCE((
          SELECT SUM(rp_sub.amount)
          FROM rental_payments rp_sub
          WHERE rp_sub.rental_id = r.id
            AND COALESCE(rp_sub.payment_type, 'settlement') = 'settlement'
            AND rp_sub.amount > 0
        ), 0) as settled_total,
        r.payment_splits,
        'rental' as transaction_type,
        'إيجار' as type_label
      FROM rentals r
      LEFT JOIN rental_inventory i ON r.rental_inventory_id = i.id
      LEFT JOIN customers c ON r.customer_id = c.id
      LEFT JOIN employees e ON r.seller_id = e.id
      WHERE (
          r.status <> 'cancelled'
          OR COALESCE(NULLIF(r.paid_amount, 0), r.deposit, 0) > 0
          OR EXISTS (SELECT 1 FROM rental_payments rp_any WHERE rp_any.rental_id = r.id)
        )
        AND r.booking_date >= $1::date AND r.booking_date < $2::date
        ${branchFilterRentals}
      ORDER BY r.booking_date ASC, r.id ASC
    `, params),

    // 3. Rental Return Delay Fines
    db.query(`
      SELECT 
        r.id,
        ('غرامة-' || COALESCE(r.branch_invoice_number, r.id)::text) as invoice_number,
        TO_CHAR(r.actual_return_date, 'YYYY-MM-DD') as invoice_date,
        '12:00 PM' as invoice_time,
        ('غرامة تأخير إيجار #' || COALESCE(r.branch_invoice_number, r.id)::text || COALESCE(' (' || i.name || ')', '')) as description,
        r.fine_amount as total_amount,
        CASE WHEN r.notes LIKE '%خصم%من التأمين%' THEN 0 ELSE r.fine_amount END as paid_amount,
        0 as remaining_amount,
        COALESCE(e.name, 'غير محدد') as seller_name,
        TO_CHAR(r.actual_return_date, 'YYYY-MM-DD') as delivery_date,
        CASE
          WHEN r.notes LIKE '%خصم%من التأمين%' THEN 'deposit'
          WHEN r.notes LIKE '%(فيزا)%' OR r.notes LIKE '%(card)%' OR r.notes LIKE '%(visa)%' THEN 'visa'
          WHEN r.notes LIKE '%(انستاباي)%' OR r.notes LIKE '%(instapay)%' OR r.notes LIKE '%(bank)%' THEN 'bank_transfer'
          WHEN r.notes LIKE '%(محفظة)%' OR r.notes LIKE '%(wallet)%' THEN 'wallet'
          ELSE 'cash'
        END as payment_method,
        CASE
          WHEN r.notes LIKE '%خصم%من التأمين%' THEN 'deposit'
          WHEN r.notes LIKE '%(فيزا)%' OR r.notes LIKE '%(card)%' OR r.notes LIKE '%(visa)%' THEN 'visa'
          WHEN r.notes LIKE '%(انستاباي)%' OR r.notes LIKE '%(instapay)%' OR r.notes LIKE '%(bank)%' THEN 'bank_transfer'
          WHEN r.notes LIKE '%(محفظة)%' OR r.notes LIKE '%(wallet)%' THEN 'wallet'
          ELSE 'cash'
        END as raw_payment_method,
        CASE
          WHEN r.notes LIKE '%خصم%من التأمين%' THEN 0
          WHEN r.notes LIKE '%(فيزا)%' OR r.notes LIKE '%(card)%' OR r.notes LIKE '%(visa)%' THEN 0
          WHEN r.notes LIKE '%(انستاباي)%' OR r.notes LIKE '%(instapay)%' OR r.notes LIKE '%(bank)%' THEN 0
          WHEN r.notes LIKE '%(محفظة)%' OR r.notes LIKE '%(wallet)%' THEN 0
          ELSE r.fine_amount
        END as cash_amount,
        CASE
          WHEN r.notes LIKE '%(فيزا)%' OR r.notes LIKE '%(card)%' OR r.notes LIKE '%(visa)%' THEN r.fine_amount
          ELSE 0
        END as card_amount,
        CASE
          WHEN r.notes LIKE '%(انستاباي)%' OR r.notes LIKE '%(instapay)%' OR r.notes LIKE '%(bank)%' THEN r.fine_amount
          ELSE 0
        END as bank_transfer_amount,
        CASE
          WHEN r.notes LIKE '%(محفظة)%' OR r.notes LIKE '%(wallet)%' THEN r.fine_amount
          ELSE 0
        END as wallet_amount,
        null as payment_splits,
        'rental_fine' as transaction_type,
        'غرامة تأخير' as type_label
      FROM rentals r
      LEFT JOIN rental_inventory i ON COALESCE(r.rental_inventory_id, r.inventory_id) = i.id
      LEFT JOIN employees e ON r.seller_id = e.id
      WHERE r.status = 'returned'
        AND COALESCE(r.fine_amount, 0) > 0
        AND r.actual_return_date >= $1::date AND r.actual_return_date < $2::date
        ${branchFilterRentals}
      ORDER BY r.actual_return_date ASC, r.id ASC
    `, params),

    // 4. Tailoring Payments Received
    db.query(`
      SELECT 
        tp.id,
        COALESCE(t.invoice_number, 'تفصيل-' || t.id::text) as invoice_number,
        TO_CHAR(tp.payment_date, 'YYYY-MM-DD') as invoice_date,
        TO_CHAR(tp.payment_date, 'HH12:MI AM') as invoice_time,
        ('تفصيل: ' || COALESCE(t.product_description, 'طلب تفصيل') || CASE WHEN tp.is_remainder THEN ' (دفعة متبقية)' ELSE ' (عربون تفصيل)' END) as description,
        CASE WHEN tp.is_remainder THEN tp.amount ELSE t.total_amount END as total_amount,
        tp.amount as paid_amount,
        CASE WHEN tp.is_remainder THEN 0 ELSE GREATEST(t.total_amount - tp.amount, 0) END as remaining_amount,
        COALESCE(e.name, 'غير محدد') as seller_name,
        TO_CHAR(COALESCE(t.due_date, tp.payment_date::date), 'YYYY-MM-DD') as delivery_date,
        ${normalizedPaymentMethodSql("COALESCE(tp.payment_method, t.payment_method, 'cash')")} as payment_method,
        COALESCE(tp.payment_method, t.payment_method, 'cash') as raw_payment_method,
        CASE WHEN ${normalizedPaymentMethodSql("COALESCE(tp.payment_method, t.payment_method, 'cash')")} = 'cash' THEN tp.amount ELSE 0 END as cash_amount,
        CASE WHEN ${normalizedPaymentMethodSql("COALESCE(tp.payment_method, t.payment_method, 'cash')")} = 'visa' THEN tp.amount ELSE 0 END as card_amount,
        CASE WHEN ${normalizedPaymentMethodSql("COALESCE(tp.payment_method, t.payment_method, 'cash')")} = 'bank_transfer' THEN tp.amount ELSE 0 END as bank_transfer_amount,
        CASE WHEN ${normalizedPaymentMethodSql("COALESCE(tp.payment_method, t.payment_method, 'cash')")} = 'wallet' THEN tp.amount ELSE 0 END as wallet_amount,
        null as payment_splits,
        'tailoring' as transaction_type,
        'تفصيل' as type_label
      FROM tailoring_payments tp
      JOIN tailoring_orders t ON tp.tailoring_order_id = t.id
      LEFT JOIN employees e ON t.seller_id = e.id
      WHERE tp.payment_date >= $1::date AND tp.payment_date < $2::date
        ${branchFilterTailoring}
      ORDER BY tp.payment_date ASC, tp.id ASC
    `, params),

    // 5. Sales Returns
    db.query(`
      SELECT 
        ret.id,
        o.id as order_id,
        COALESCE(o.branch_invoice_number::text, o.id::text) as branch_inv_no,
        COALESCE(o.status, 'returned') as order_status,
        ret.reason as return_reason,
        ('مرتجع-' || COALESCE(o.branch_invoice_number::text, o.id::text)) as invoice_number,
        TO_CHAR(ret.return_date, 'YYYY-MM-DD') as invoice_date,
        TO_CHAR(ret.return_date, 'HH12:MI AM') as invoice_time,
        ('مرتجع فاتورة #' || COALESCE(o.branch_invoice_number::text, o.id::text) || COALESCE(' (' || ret.reason || ')', '')) as description,
        -ret.total_return_amount as total_amount,
        -ret.total_return_amount as paid_amount,
        0 as remaining_amount,
        COALESCE(e.name, oe.name, 'غير محدد') as seller_name,
        TO_CHAR(ret.return_date, 'YYYY-MM-DD') as delivery_date,
        ${normalizedPaymentMethodSql("COALESCE(ret.refund_method, o.payment_method, 'cash')")} as payment_method,
        COALESCE(ret.refund_method, o.payment_method) as raw_payment_method,
        CASE WHEN ${normalizedPaymentMethodSql("COALESCE(ret.refund_method, o.payment_method, 'cash')")} = 'cash' THEN -ret.total_return_amount ELSE 0 END as cash_amount,
        CASE WHEN ${normalizedPaymentMethodSql("COALESCE(ret.refund_method, o.payment_method, 'cash')")} IN ('card', 'visa') THEN -ret.total_return_amount ELSE 0 END as card_amount,
        CASE WHEN ${normalizedPaymentMethodSql("COALESCE(ret.refund_method, o.payment_method, 'cash')")} IN ('bank_transfer', 'instapay') THEN -ret.total_return_amount ELSE 0 END as bank_transfer_amount,
        CASE WHEN ${normalizedPaymentMethodSql("COALESCE(ret.refund_method, o.payment_method, 'cash')")} = 'wallet' THEN -ret.total_return_amount ELSE 0 END as wallet_amount,
        null as payment_splits,
        'return' as transaction_type,
        CASE WHEN o.status = 'partially_returned' THEN 'مرتجع جزئي' ELSE 'مرتجع كلي' END as type_label
      FROM returns ret
      JOIN orders o ON ret.order_id = o.id
      LEFT JOIN employees e ON ret.seller_id = e.id
      LEFT JOIN employees oe ON o.seller_id = oe.id
      WHERE ret.return_date >= $1::date AND ret.return_date < $2::date
        ${branchFilterReturns}
      ORDER BY ret.return_date ASC, ret.id ASC
    `, params),

    // 6. Employee Advances
    db.query(`
      SELECT 
        et.id,
        et.employee_id,
        e.name as employee_name,
        et.amount,
        COALESCE(et.notes, '') as notes,
        TO_CHAR(et.transaction_date, 'YYYY-MM-DD') as transaction_date
      FROM employee_transactions et
      JOIN employees e ON et.employee_id = e.id
      WHERE et.type = 'advance'
        AND et.transaction_date >= $1::date AND et.transaction_date < $2::date
        ${branchFilterEmp}
      ORDER BY et.id ASC
    `, params),

    // 7. Expenses
    db.query(`
      SELECT 
        e.id,
        COALESCE(NULLIF(e.notes, ''), e.category, 'مصروفات آخرى') as description,
        e.amount,
        ${normalizedPaymentMethodSql('e.payment_method')} as payment_method,
        e.payment_method as raw_payment_method,
        e.category,
        TO_CHAR(e.expense_date, 'YYYY-MM-DD') as expense_date
      FROM expenses e
      WHERE e.is_deleted IS NOT TRUE
        AND COALESCE(e.category, '') <> 'bonus'
        AND e.expense_date >= $1::date AND e.expense_date < $2::date
        ${branchFilterExp}
      ORDER BY e.id ASC
    `, params),

    // 8. Attendance & Hours (include VM / multi-branch & transferred staff for accurate branch attribution)
    db.query(`
      SELECT 
        e.id as employee_id,
        e.name as employee_name,
        e.branch_id as employee_branch_id,
        COALESCE(e.branch_scope, 'single') as branch_scope,
        e.branch_ids as branch_ids,
        a.id as attendance_id,
        a.branch_id as attendance_branch_id,
        ab.name as attendance_branch_name,
        TO_CHAR(a.check_in, 'HH12:MI AM') as check_in,
        TO_CHAR(a.check_out, 'HH12:MI AM') as check_out,
        TO_CHAR(a.check_in, 'HH24:MI') as check_in_24,
        TO_CHAR(a.check_out, 'HH24:MI') as check_out_24,
        COALESCE(a.total_hours, 0) as total_hours,
        COALESCE(a.notes, '') as notes,
        COALESCE(a.status, 'absent') as status,
        e.basic_salary
      FROM employees e
      LEFT JOIN attendance a ON a.employee_id = e.id AND a.date = $1::date
      LEFT JOIN branches ab ON a.branch_id = ab.id
      WHERE e.status = 'active'
      ORDER BY e.id ASC
    `, [range.start]),

    // 9. Supplier Cash Payments made from drawer on this date
    db.query(`
      SELECT 
        st.id,
        st.supplier_id,
        s.name as supplier_name,
        s.code as supplier_code,
        st.amount,
        COALESCE(NULLIF(st.notes, ''), 'سداد دفعة للمورد') as notes,
        st.branch_id,
        COALESCE(st.payment_method, 'cash') as payment_method,
        COALESCE(st.paid_from_drawer, true) as paid_from_drawer,
        TO_CHAR(st.transaction_date, 'YYYY-MM-DD') as transaction_date,
        TO_CHAR(st.transaction_date, 'HH12:MI AM') as transaction_time
      FROM supplier_transactions st
      JOIN suppliers s ON st.supplier_id = s.id
      WHERE st.transaction_type = 'payment'
        AND COALESCE(st.paid_from_drawer, TRUE) IS TRUE
        AND COALESCE(st.payment_method, 'cash') IN ('cash', 'نقدي', 'كاش')
        AND st.transaction_date >= $1::date AND st.transaction_date < $2::date
        ${branchFilterSupplierPayment}
      ORDER BY st.id ASC
    `, params),

    // 10. Order Remaining Payments settled today
    db.query(`
      SELECT 
        op.id,
        ('سداد متبقي فاتورة #' || COALESCE(o.branch_invoice_number::text, o.id::text)) as invoice_number,
        TO_CHAR(op.payment_date, 'YYYY-MM-DD') as invoice_date,
        TO_CHAR(op.payment_date, 'HH12:MI AM') as invoice_time,
        ('سداد متبقي فاتورة #' || COALESCE(o.branch_invoice_number::text, o.id::text) || COALESCE(' - ' || c.name, '')) as description,
        0 as total_amount,
        op.amount as paid_amount,
        0 as remaining_amount,
        COALESCE(e.name, 'غير محدد') as seller_name,
        TO_CHAR(op.payment_date::date, 'YYYY-MM-DD') as delivery_date,
        ${normalizedPaymentMethodSql('op.payment_method')} as payment_method,
        op.payment_method as raw_payment_method,
        CASE WHEN ${normalizedPaymentMethodSql('op.payment_method')} = 'cash' THEN op.amount ELSE 0 END as cash_amount,
        CASE WHEN ${normalizedPaymentMethodSql('op.payment_method')} IN ('card', 'visa') THEN op.amount ELSE 0 END as card_amount,
        CASE WHEN ${normalizedPaymentMethodSql('op.payment_method')} IN ('bank_transfer', 'instapay') THEN op.amount ELSE 0 END as bank_transfer_amount,
        CASE WHEN ${normalizedPaymentMethodSql('op.payment_method')} = 'wallet' THEN op.amount ELSE 0 END as wallet_amount,
        null as payment_splits,
        'order_payment' as transaction_type,
        'سداد متبقي' as type_label
      FROM order_payments op
      JOIN orders o ON op.order_id = o.id
      LEFT JOIN customers c ON o.customer_id = c.id
      LEFT JOIN employees e ON op.seller_id = e.id
      WHERE op.payment_date >= $1::date AND op.payment_date < $2::date
        ${branchFilterOrderPayments}
      ORDER BY op.payment_date ASC, op.id ASC
    `, params),

    // 11. Rental Remaining Payments & Cancellation Refunds settled today
    db.query(`
      SELECT 
        rp.id,
        rp.rental_id,
        COALESCE(r.branch_invoice_number, r.id) as branch_inv_no,
        COALESCE(rp.payment_type, CASE WHEN rp.amount < 0 THEN 'cancellation_refund' ELSE 'settlement' END) as payment_type,
        CASE
          WHEN COALESCE(rp.payment_type, '') = 'cancellation_refund' OR rp.amount < 0
            THEN ('مرتجع إلغاء عقد-' || COALESCE(r.branch_invoice_number, r.id)::text)
          ELSE ('سداد متبقي عقد-' || COALESCE(r.branch_invoice_number, r.id)::text)
        END as invoice_number,
        TO_CHAR(rp.payment_date, 'YYYY-MM-DD') as invoice_date,
        TO_CHAR(rp.payment_date, 'HH12:MI AM') as invoice_time,
        CASE
          WHEN COALESCE(rp.payment_type, '') = 'cancellation_refund' OR rp.amount < 0
            THEN COALESCE(NULLIF(rp.notes, ''), ('مرتجع إلغاء حجز إيجار عقد #' || COALESCE(r.branch_invoice_number, r.id)::text || COALESCE(' - ' || c.name, '')))
          ELSE ('سداد متبقي إيجار #' || COALESCE(r.branch_invoice_number, r.id)::text || COALESCE(' - ' || c.name, ''))
        END as description,
        CASE WHEN COALESCE(rp.payment_type, '') = 'cancellation_refund' OR rp.amount < 0 THEN rp.amount ELSE 0 END as total_amount,
        rp.amount as paid_amount,
        0 as remaining_amount,
        COALESCE(e.name, 'غير محدد') as seller_name,
        TO_CHAR(rp.payment_date::date, 'YYYY-MM-DD') as delivery_date,
        ${normalizedPaymentMethodSql('rp.payment_method')} as payment_method,
        rp.payment_method as raw_payment_method,
        CASE WHEN ${normalizedPaymentMethodSql('rp.payment_method')} = 'cash' THEN rp.amount ELSE 0 END as cash_amount,
        CASE WHEN ${normalizedPaymentMethodSql('rp.payment_method')} IN ('card', 'visa') THEN rp.amount ELSE 0 END as card_amount,
        CASE WHEN ${normalizedPaymentMethodSql('rp.payment_method')} IN ('bank_transfer', 'instapay') THEN rp.amount ELSE 0 END as bank_transfer_amount,
        CASE WHEN ${normalizedPaymentMethodSql('rp.payment_method')} = 'wallet' THEN rp.amount ELSE 0 END as wallet_amount,
        null as payment_splits,
        CASE
          WHEN COALESCE(rp.payment_type, '') = 'cancellation_refund' OR rp.amount < 0 THEN 'rental_refund'
          ELSE 'rental_payment'
        END as transaction_type,
        CASE
          WHEN COALESCE(rp.payment_type, '') = 'cancellation_refund' OR rp.amount < 0 THEN 'مرتجع إلغاء حجز'
          ELSE 'سداد متبقي إيجار'
        END as type_label
      FROM rental_payments rp
      JOIN rentals r ON rp.rental_id = r.id
      LEFT JOIN customers c ON r.customer_id = c.id
      LEFT JOIN employees e ON rp.seller_id = e.id
      WHERE rp.payment_date >= $1::date AND rp.payment_date < $2::date
        ${branchFilterRentalPayments}
      ORDER BY rp.payment_date ASC, rp.id ASC
    `, params),

    // 12. Rental Pickups (استلامات الإيجار المنفذة في هذا اليوم للبدل المحجوزة مسبقاً)
    db.query(`
      SELECT 
        r.id,
        COALESCE(r.branch_invoice_number, r.id) as branch_inv_no,
        COALESCE(r.rental_group_uuid::text, r.id::text) as rental_group_key,
        COALESCE(ri.name, 'بدلة تأجير') as item_name,
        COALESCE(c.name, '') as customer_name,
        ('استلام عقد-' || COALESCE(r.branch_invoice_number, r.id)::text) as invoice_number,
        TO_CHAR(COALESCE(r.actual_pickup_date, r.pickup_date), 'YYYY-MM-DD') as invoice_date,
        '02:00 PM' as invoice_time,
        ('استلام بدلة تأجير: ' || COALESCE(ri.name, 'بدلة تأجير') || COALESCE(' - ' || c.name, '')) as description,
        r.total_price as total_amount,
        0 as paid_amount,
        COALESCE(r.remaining, 0) as remaining_amount,
        COALESCE(e.name, 'غير محدد') as seller_name,
        TO_CHAR(r.pickup_date, 'YYYY-MM-DD') as delivery_date,
        'cash' as payment_method,
        'cash' as raw_payment_method,
        0 as cash_amount,
        0 as card_amount,
        0 as bank_transfer_amount,
        0 as wallet_amount,
        null as payment_splits,
        'rental_pickup' as transaction_type,
        'استلام إيجار' as type_label
      FROM rentals r
      LEFT JOIN rental_inventory ri ON r.rental_inventory_id = ri.id
      LEFT JOIN customers c ON r.customer_id = c.id
      LEFT JOIN employees e ON r.seller_id = e.id
      WHERE r.status IN ('active', 'returned')
        AND r.pickup_date >= $1::date AND r.pickup_date < $2::date
        AND NOT (r.booking_date >= $1::date AND r.booking_date < $2::date)
        ${branchFilterRentals}
      ORDER BY r.pickup_date ASC, r.id ASC
    `, params),

    // 13. Salary Payments made in cash from drawer on this date
    db.query(`
      SELECT
        et.id,
        et.employee_id,
        e.name as employee_name,
        et.amount,
        COALESCE(NULLIF(et.notes, ''), 'صرف راتب من الدرج') as notes,
        COALESCE(et.branch_id, e.branch_id) as branch_id,
        COALESCE(et.payment_method, 'cash') as payment_method,
        COALESCE(et.paid_from_drawer, FALSE) as paid_from_drawer,
        TO_CHAR(et.transaction_date, 'YYYY-MM-DD') as transaction_date
      FROM employee_transactions et
      JOIN employees e ON et.employee_id = e.id
      WHERE et.type = 'salary_payment'
        AND COALESCE(et.paid_from_drawer, FALSE) IS TRUE
        AND COALESCE(et.payment_method, 'cash') IN ('cash', 'نقدي', 'كاش')
        AND et.transaction_date >= $1::date AND et.transaction_date < $2::date
        ${branchFilterEmp}
      ORDER BY et.id ASC
    `, params),
  ]);

  const mapSplits = (row) => {
    let splits = Array.isArray(row.payment_splits)
      ? row.payment_splits
      : (typeof row.payment_splits === 'string'
          ? (() => { try { return JSON.parse(row.payment_splits); } catch { return null; } })()
          : (row.payment_splits || null));

    const settledTotal = Number(row.settled_total || 0);
    if (Array.isArray(splits) && settledTotal > 0) {
      const hadRemainingTag = splits.some((s) => s && s.type === 'remaining_payment');
      if (hadRemainingTag) {
        splits = splits.filter((s) => !s || s.type !== 'remaining_payment');
      } else {
        // Rebuild initial splits from the already-subtracted bucket columns
        splits = [];
      }
    }

    if ((!splits || splits.length === 0) && (row.payment_method === 'split' || row.raw_payment_method === 'split' || settledTotal > 0)) {
      splits = [];
      if (Number(row.cash_amount) > 0) splits.push({ method: 'cash', amount: Number(row.cash_amount) });
      if (Number(row.card_amount) > 0) splits.push({ method: 'card', amount: Number(row.card_amount) });
      if (Number(row.bank_transfer_amount) > 0) splits.push({ method: 'bank_transfer', amount: Number(row.bank_transfer_amount) });
      if (Number(row.wallet_amount) > 0) splits.push({ method: 'wallet', amount: Number(row.wallet_amount) });
      if (splits.length === 0) splits = null;
    }

    return {
      ...row,
      payment_splits: splits,
      seller_name: row.seller_name || 'غير محدد',
      cashier_name: row.seller_name || 'غير محدد',
      delivery_date: row.delivery_date,
      pickup_date: row.delivery_date,
      invoice_date: row.invoice_date,
      order_date_cairo: row.invoice_date,
      invoice_number: row.invoice_number,
      branch_invoice_number: row.invoice_number,
      total_amount: Number(row.total_amount || 0),
      paid_amount: Number(row.paid_amount || 0),
      remaining_amount: Number(row.remaining_amount || 0),
    };
  };

  const groupRentalDailyRows = (rawRows, isPickup = false) => {
    const grpMap = new Map();
    for (const r of (rawRows || [])) {
      const key = r.rental_group_key || String(r.id);
      if (!grpMap.has(key)) {
        grpMap.set(key, {
          ...r,
          _items: r.item_name ? [r.item_name] : [],
        });
      } else {
        const g = grpMap.get(key);
        if (r.item_name) g._items.push(r.item_name);
        g.total_amount = Number(g.total_amount || 0) + Number(r.total_amount || 0);
        g.paid_amount = Number(g.paid_amount || 0) + Number(r.paid_amount || 0);
        g.remaining_amount = Number(g.remaining_amount || 0) + Number(r.remaining_amount || 0);
        g.cash_amount = Number(g.cash_amount || 0) + Number(r.cash_amount || 0);
        g.card_amount = Number(g.card_amount || 0) + Number(r.card_amount || 0);
        g.bank_transfer_amount = Number(g.bank_transfer_amount || 0) + Number(r.bank_transfer_amount || 0);
        g.wallet_amount = Number(g.wallet_amount || 0) + Number(r.wallet_amount || 0);
        g.settled_total = Number(g.settled_total || 0) + Number(r.settled_total || 0);
        if (!g.payment_splits && r.payment_splits) g.payment_splits = r.payment_splits;
      }
    }
    return Array.from(grpMap.values()).map((g) => {
      const uniqueItems = Array.from(new Set(g._items));
      const itemsText = uniqueItems.join(' + ');
      const custText = g.customer_name ? ` - ${g.customer_name}` : '';
      const cancelTag = g.rental_status === 'cancelled' ? ' [ملغي]' : '';
      return mapSplits({
        ...g,
        description: isPickup
          ? `استلام بدلة تأجير: ${itemsText || 'بدلة تأجير'}${custText}`
          : `إيجار: ${itemsText || 'صنف مؤجر'}${custText}${cancelTag}`,
      });
    });
  };

  // Enrich returns with exact returned item names, colors, sizes, and partial vs full label
  let rawReturnRows = returnsRes.rows || [];
  if (rawReturnRows.length > 0) {
    const retIds = Array.from(new Set(rawReturnRows.map((r) => Number(r.id)).filter(Boolean)));
    const itemsByReturnId = new Map();
    if (retIds.length > 0) {
      try {
        const ph = retIds.map((_, idx) => `$${idx + 1}`).join(', ');
        const { rows: retItemRows } = await db.query(
          `SELECT ri.return_id, ri.quantity, COALESCE(NULLIF(TRIM(ri.color), ''), i.color) AS color,
                  COALESCE(ri.size, i.size_cut) AS size, COALESCE(i.name, 'صنف') AS item_name
           FROM return_items ri
           LEFT JOIN inventory i ON ri.inventory_id = i.id
           WHERE ri.return_id IN (${ph})
           ORDER BY ri.id ASC`,
          retIds
        );
        for (const it of (retItemRows || [])) {
          const rid = Number(it.return_id);
          if (!itemsByReturnId.has(rid)) itemsByReturnId.set(rid, []);
          itemsByReturnId.get(rid).push(it);
        }
      } catch {}
    }
    rawReturnRows = rawReturnRows.map((row) => {
      const retItems = itemsByReturnId.get(Number(row.id)) || [];
      const isPartial = String(row.order_status || '') === 'partially_returned';
      const prefix = isPartial ? 'مرتجع جزئي' : 'مرتجع كلي';
      const itemsSummary = retItems.map((it) => {
        const meta = [it.color, it.size].filter(Boolean).join(' - ');
        return `${it.item_name}${meta ? ` (${meta})` : ''}${Number(it.quantity) > 1 ? ` ×${it.quantity}` : ''}`;
      }).join(' + ');
      const reasonSuffix = row.return_reason ? ` (${row.return_reason})` : '';
      return {
        ...row,
        description: `${prefix} فاتورة #${row.branch_inv_no}${itemsSummary ? `: ${itemsSummary}` : ''}${reasonSuffix}`,
      };
    });
  }

  // Disambiguate split settlement rows for the same rental so two identical lines don't confuse accountants
  let rawRentalPaymentRows = (rentalPaymentsRes?.rows || []);
  const methodLabelAr = (pm) => {
    const m = String(pm || '').toLowerCase();
    if (m === 'bank_transfer' || m === 'instapay') return 'انستاباي';
    if (m === 'card' || m === 'visa') return 'فيزا';
    if (m === 'wallet') return 'فودافون كاش';
    return 'كاش';
  };
  const settlementCountByInv = new Map();
  for (const rp of rawRentalPaymentRows) {
    if (rp.transaction_type === 'rental_payment') {
      const k = rp.invoice_number;
      settlementCountByInv.set(k, (settlementCountByInv.get(k) || 0) + 1);
    }
  }
  rawRentalPaymentRows = rawRentalPaymentRows.map((rp) => {
    if (rp.transaction_type === 'rental_payment' && (settlementCountByInv.get(rp.invoice_number) || 0) > 1) {
      return {
        ...rp,
        description: `${rp.description} (${methodLabelAr(rp.payment_method)})`,
      };
    }
    return rp;
  });

  const mappedOrders = ordersRes.rows.map(mapSplits);
  const mappedRentals = groupRentalDailyRows(rentalsRes.rows, false);
  const mappedRentalFines = rentalFinesRes.rows.map(mapSplits);
  const mappedTailoring = tailoringRes.rows.map(mapSplits);
  const mappedReturns = rawReturnRows.map(mapSplits);
  const mappedOrderPayments = (orderPaymentsRes?.rows || []).map(mapSplits);
  const mappedRentalPayments = rawRentalPaymentRows.map(mapSplits);
  const mappedRentalPickups = groupRentalDailyRows(rentalPickupsRes?.rows || [], true);

  // Unified list of all daily transactions for tables and Excel export
  const allDailyTransactions = [
    ...mappedOrders,
    ...mappedRentals,
    ...mappedRentalFines,
    ...mappedTailoring,
    ...mappedReturns,
    ...mappedOrderPayments,
    ...mappedRentalPayments,
    ...mappedRentalPickups,
  ];

  const advancesRaw = advancesRes.rows.map(row => ({
    ...row,
    amount: Number(row.amount || 0),
  }));

  // Aggregate multiple advances for the same employee on the same day into 1 row with breakdown details
  const advancesAggMap = new Map();
  for (const adv of advancesRaw) {
    const key = adv.employee_id ? `id_${adv.employee_id}` : `name_${adv.employee_name}`;
    if (!advancesAggMap.has(key)) {
      advancesAggMap.set(key, {
        id: adv.id,
        employee_id: adv.employee_id,
        employee_name: adv.employee_name,
        amount: adv.amount,
        count: 1,
        transaction_date: adv.transaction_date,
        breakdown: [{ id: adv.id, amount: adv.amount, notes: adv.notes || '' }],
        raw_notes: adv.notes ? [adv.notes] : [],
      });
    } else {
      const agg = advancesAggMap.get(key);
      agg.amount = Math.round((agg.amount + adv.amount) * 100) / 100;
      agg.count += 1;
      agg.breakdown.push({ id: adv.id, amount: adv.amount, notes: adv.notes || '' });
      if (adv.notes) agg.raw_notes.push(adv.notes);
    }
  }
  const advances = Array.from(advancesAggMap.values()).map((agg) => {
    const partsText = agg.breakdown.map((b) => `${b.amount}`).join(' + ');
    const notesCombined = agg.raw_notes.length > 0 ? agg.raw_notes.join(' | ') : '';
    const displayNotes = agg.count > 1
      ? `${agg.count} سحبات (${partsText})${notesCombined ? ` — ${notesCombined}` : ''}`
      : notesCombined;
    return {
      id: agg.id,
      employee_id: agg.employee_id,
      employee_name: agg.employee_name,
      amount: agg.amount,
      count: agg.count,
      breakdown: agg.breakdown,
      notes: displayNotes,
      transaction_date: agg.transaction_date,
    };
  });

  const expenses = expensesRes.rows.map(row => ({
    ...row,
    amount: Number(row.amount || 0),
  }));

  // Load employee branch transfer history for accurate historical branch attribution
  const transfersByEmp = new Map();
  try {
    const trRes = await db.query(
      `SELECT employee_id, from_branch_id, to_branch_id, TO_CHAR(effective_date, 'YYYY-MM-DD') as effective_date
       FROM employee_branch_transfers
       ORDER BY effective_date ASC, id ASC`
    );
    for (const tr of (trRes.rows || [])) {
      const eId = Number(tr.employee_id);
      if (!transfersByEmp.has(eId)) transfersByEmp.set(eId, []);
      transfersByEmp.get(eId).push(tr);
    }
  } catch {}

  const resolveHistoricalBranchId = (empRow, targetDateStr) => {
    const history = transfersByEmp.get(Number(empRow.employee_id));
    if (!history || history.length === 0) return Number(empRow.employee_branch_id || 0);
    if (targetDateStr < history[0].effective_date) {
      return Number(history[0].from_branch_id || empRow.employee_branch_id || 0);
    }
    let resolved = Number(empRow.employee_branch_id || 0);
    for (const tr of history) {
      if (targetDateStr >= tr.effective_date) {
        resolved = Number(tr.to_branch_id || resolved);
      }
    }
    return resolved;
  };

  const employeeScopeIncludesBranch = (empRow, bId) => {
    if (!bId) return true;
    const scope = String(empRow.branch_scope || 'single').toLowerCase();
    if (scope === 'all') return true;
    if (scope === 'selected') {
      try {
        const parsed = typeof empRow.branch_ids === 'string' ? JSON.parse(empRow.branch_ids) : empRow.branch_ids;
        if (Array.isArray(parsed) && parsed.map(Number).includes(Number(bId))) return true;
      } catch {}
    }
    return false;
  };

  const filteredAttendanceRows = reportBranchId
    ? attendanceRes.rows.filter((row) => {
        const attendedHere = row.attendance_branch_id && Number(row.attendance_branch_id) === Number(reportBranchId);
        if (attendedHere) return true;
        const isMultiBranch = employeeScopeIncludesBranch(row, reportBranchId);
        if (isMultiBranch) return true;
        const histBranch = resolveHistoricalBranchId(row, range.start);
        return histBranch === Number(reportBranchId);
      })
    : attendanceRes.rows;

  const attendance = filteredAttendanceRows.map(row => {
    const notesStr = String(row.notes || '');
    const rawStatusStr = String(row.status || 'absent');
    const attendedOtherBranch = Boolean(
      reportBranchId &&
      row.attendance_id &&
      row.attendance_branch_id &&
      Number(row.attendance_branch_id) !== Number(reportBranchId) &&
      rawStatusStr !== 'absent' &&
      rawStatusStr !== 'leave'
    );
    const statusStr = attendedOtherBranch ? 'present_other_branch' : rawStatusStr;
    const effectiveNotes = attendedOtherBranch
      ? `حاضر في فرع ${row.attendance_branch_name || `#${row.attendance_branch_id}`}${notesStr ? ` (${notesStr})` : ''}`
      : (notesStr || (statusStr === 'leave' ? 'إجازة' : ''));

    const isAbsentOrLeave = !attendedOtherBranch && (statusStr === 'absent' || statusStr === 'leave' || notesStr.includes('غياب') || notesStr.includes('إجازة') || notesStr.includes('جاز'));
    let workedMinutes = 0;
    if (isAbsentOrLeave || attendedOtherBranch) {
      workedMinutes = 0;
    } else if (row.check_in_24 && row.check_out_24) {
      workedMinutes = computeWorkedMinutes(row.check_in_24, row.check_out_24);
    } else if (row.check_in && row.check_out) {
      workedMinutes = computeWorkedMinutes(row.check_in, row.check_out);
    } else {
      workedMinutes = Math.round(Math.max(0, Number(row.total_hours || 0)) * 60);
    }
    const hours = Math.round((workedMinutes / 60) * 100) / 100;
    return {
      ...row,
      status: statusStr,
      notes: effectiveNotes,
      check_in: attendedOtherBranch ? '' : (formatTime12HourAmPm(row.check_in_24 || row.check_in) || row.check_in),
      check_out: attendedOtherBranch ? '' : (formatTime12HourAmPm(row.check_out_24 || row.check_out) || row.check_out),
      total_hours: hours,
      worked_minutes: Math.round(workedMinutes),
      hours_formatted: workedMinutes > 0 ? formatHoursAsHHMM(workedMinutes, { isMinutes: true }) : '',
      basic_salary: Number(row.basic_salary || 0),
    };
  });

  const supplierPayments = ((supplierPaymentsRes && supplierPaymentsRes.rows) || []).map(row => ({
    ...row,
    amount: Number(row.amount || 0),
  }));

  const salaryDrawerPayments = ((salaryDrawerPaymentsRes && salaryDrawerPaymentsRes.rows) || []).map(row => ({
    ...row,
    amount: Number(row.amount || 0),
  }));

  const totalSales = Math.round(
    allDailyTransactions
      .filter(inv => !['order_payment', 'rental_payment', 'rental_pickup'].includes(inv.transaction_type))
      .reduce((sum, inv) => sum + inv.total_amount, 0) * 100
  ) / 100;
  const totalPaid = Math.round(allDailyTransactions.reduce((sum, inv) => sum + inv.paid_amount, 0) * 100) / 100;
  const totalAdvances = Math.round(advances.reduce((sum, adv) => sum + adv.amount, 0) * 100) / 100;
  const totalExpenses = Math.round(expenses.reduce((sum, exp) => sum + exp.amount, 0) * 100) / 100;
  const totalSupplierPayments = Math.round(supplierPayments.reduce((sum, sp) => sum + sp.amount, 0) * 100) / 100;
  const totalSalaryCashPayments = Math.round(salaryDrawerPayments.reduce((sum, sp) => sum + sp.amount, 0) * 100) / 100;
  const cashExpenses = Math.round(expenses.reduce((sum, exp) => {
    return exp.payment_method === 'cash' ? sum + exp.amount : sum;
  }, 0) * 100) / 100;
  const totalDeductions = Math.round((totalAdvances + cashExpenses + totalSupplierPayments + totalSalaryCashPayments) * 100) / 100;

  let cashCollected = 0;
  let cardCollected = 0;
  let bankCollected = 0;
  let walletCollected = 0;

  allDailyTransactions.forEach(inv => {
    if (inv.payment_splits && Array.isArray(inv.payment_splits) && inv.payment_splits.length > 0) {
      inv.payment_splits.forEach(s => {
        const m = (s.method || '').toLowerCase();
        const a = Number(s.amount || 0);
        if (m === 'cash') cashCollected += a;
        else if (m === 'card' || m === 'visa') cardCollected += a;
        else if (m === 'bank_transfer' || m === 'bank' || m === 'instapay') bankCollected += a;
        else if (m === 'wallet') walletCollected += a;
        else if (m === 'customer_credit' || m === 'store_credit') { /* pre-paid customer wallet; do not add to drawer */ }
        else cashCollected += a;
      });
    } else if (
      Number(inv.cash_amount || 0) !== 0 ||
      Number(inv.card_amount || 0) !== 0 ||
      Number(inv.bank_transfer_amount || 0) !== 0 ||
      Number(inv.wallet_amount || 0) !== 0
    ) {
      cashCollected += Number(inv.cash_amount || 0);
      cardCollected += Number(inv.card_amount || 0);
      bankCollected += Number(inv.bank_transfer_amount || 0);
      walletCollected += Number(inv.wallet_amount || 0);
    } else {
      const pm = (inv.payment_method || '').toLowerCase();
      const rawPm = (inv.raw_payment_method || '').toLowerCase();
      const amount = Number(inv.paid_amount !== undefined && inv.paid_amount !== null ? inv.paid_amount : (inv.total_amount || 0));
      if (['cash', 'نقدي', 'كاش'].includes(pm) || ['cash', 'نقدي', 'كاش'].includes(rawPm)) cashCollected += amount;
      else if (['visa', 'card', 'فيزا', 'بطاقة'].includes(pm) || ['visa', 'card', 'credit', 'فيزا'].includes(rawPm)) cardCollected += amount;
      else if (['bank_transfer', 'instapay', 'انستاباي', 'تحويل بنكي', 'bank'].includes(pm) || ['bank_transfer', 'instapay', 'bank', 'انستاباي'].includes(rawPm)) bankCollected += amount;
      else if (['wallet', 'محفظة', 'فودافون'].includes(pm) || ['wallet', 'vodafone'].includes(rawPm)) walletCollected += amount;
      else if (['customer_credit', 'store_credit', 'credit', 'رصيد_عميل', 'رصيد عميل', 'deposit', 'تأمين', 'خصم من التأمين', 'debt', 'آجل', 'مديونية'].includes(pm) || ['customer_credit', 'deposit', 'debt'].includes(rawPm)) { /* non-cash; do not inflate drawer */ }
      else cashCollected += amount;
    }
  });

  // Include manual customer wallet top-ups (type = 'deposit') in drawer/bank collections
  try {
    const cwtParams = [range.start, range.end];
    const cwtBranchFilter = reportBranchId ? ' AND branch_id = $3' : '';
    if (reportBranchId) cwtParams.push(reportBranchId);
    const cwtRes = await db.query(`
      SELECT COALESCE(payment_method, 'cash') AS payment_method, COALESCE(SUM(amount), 0) AS total
      FROM customer_wallet_transactions
      WHERE type = 'deposit'
        AND direction = 'credit'
        AND created_at >= $1::date AND created_at < $2::date${cwtBranchFilter}
      GROUP BY COALESCE(payment_method, 'cash')
    `, cwtParams);
    for (const row of (cwtRes.rows || [])) {
      const m = normalizePaymentMethod(row.payment_method || 'cash');
      const amt = Number(row.total || 0);
      if (m === 'cash') cashCollected += amt;
      else if (m === 'card') cardCollected += amt;
      else if (m === 'bank_transfer') bankCollected += amt;
      else if (m === 'wallet') walletCollected += amt;
    }
  } catch {}

  cashCollected = Math.round(cashCollected * 100) / 100;
  cardCollected = Math.round(cardCollected * 100) / 100;
  bankCollected = Math.round(bankCollected * 100) / 100;
  walletCollected = Math.round(walletCollected * 100) / 100;

  const physicalCashInDrawer = Math.round((cashCollected - cashExpenses - totalAdvances - totalSupplierPayments - totalSalaryCashPayments) * 100) / 100;
  const electronicCollectedTotal = Math.round((cardCollected + bankCollected + walletCollected) * 100) / 100;
  // Matches physical cash exactly so non-cash / store-credit returns never skew the drawer
  const cashDrawerExcel = physicalCashInDrawer;

  const paymentMethods = [
    { method: 'cash', total_amount: cashCollected, total: cashCollected },
    { method: 'visa', total_amount: cardCollected, total: cardCollected },
    { method: 'bank_transfer', total_amount: bankCollected, total: bankCollected },
    { method: 'wallet', total_amount: walletCollected, total: walletCollected },
  ].filter(p => p.total !== 0);

  const branding = await getBranchBranding(db, reportBranchId);

  return {
    date,
    branch_id: reportBranchId,
    branch_name: branding.branchName,
    branch_clean_name: branding.cleanName,
    report_title: branding.titles.daily,
    branding,
    sales_invoices: allDailyTransactions,
    orders_only: mappedOrders,
    rental_invoices: mappedRentals.concat(mappedRentalFines),
    tailoring_invoices: mappedTailoring,
    returns_invoices: mappedReturns,
    advances,
    advances_raw: advancesRaw,
    expenses,
    attendance,
    supplier_payments: supplierPayments,
    salary_drawer_payments: salaryDrawerPayments,
    payment_methods: paymentMethods,
    summary: {
      total_sales: totalSales,
      total_paid: totalPaid,
      total_advances: totalAdvances,
      total_expenses: totalExpenses,
      total_supplier_cash_payments: totalSupplierPayments,
      supplier_cash_payments: totalSupplierPayments,
      total_salary_cash_payments: totalSalaryCashPayments,
      salary_cash_payments: totalSalaryCashPayments,
      total_deductions: totalDeductions,
      cash_in_drawer: physicalCashInDrawer,
      physical_cash_in_drawer: physicalCashInDrawer,
      cash_drawer: physicalCashInDrawer,
      gross_cash_drawer: Math.round((cashCollected - cashExpenses) * 100) / 100,
      net_cash: physicalCashInDrawer,
      cash_drawer_excel: cashDrawerExcel,
      cash_collected: cashCollected,
      card_collected: cardCollected,
      visa_collected: cardCollected,
      bank_collected: bankCollected,
      instapay_collected: bankCollected,
      wallet_collected: walletCollected,
      electronic_collections: cardCollected + bankCollected + walletCollected,
      cash_expenses: cashExpenses,
    }
  };
}

async function getMonthlyOhdaReport(query = {}, user = null) {
  let month = query.month;
  if (!month || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    month = (await getDatabaseCairoNow(db)).month;
  }
  const reportBranchId = getReportBranchId(user, query);

  const [yearStr, monthStr] = month.split('-');
  const year = parseInt(yearStr, 10);
  const monthNum = parseInt(monthStr, 10);
  const daysInMonth = new Date(year, monthNum, 0).getDate();

  const monthStart = `${month}-01`;
  const monthEnd = addDays(`${month}-${String(daysInMonth).padStart(2, '0')}`, 1);

  const empFilter = reportBranchId
    ? `WHERE (
         e.branch_id = $1
         OR EXISTS (
           SELECT 1 FROM employee_transactions et
           WHERE et.employee_id = e.id AND et.type = 'advance' AND et.branch_id = $1
             AND et.transaction_date >= $2::date AND et.transaction_date < $3::date
         )
         OR EXISTS (
           SELECT 1 FROM attendance a
           WHERE a.employee_id = e.id AND a.branch_id = $1
             AND a.date >= $2::date AND a.date < $3::date
         )
       )`
    : '';
  const empParams = reportBranchId ? [reportBranchId, monthStart, monthEnd] : [];

  const [cairoNow, employeesRes, attendanceRes, advancesRes, adjustmentsRes] = await Promise.all([
    getDatabaseCairoNow(db),
    db.query(`
      SELECT e.id, e.name, e.basic_salary, e.branch_id, e.status, e.join_date, e.end_date, b.name as branch_name
      FROM employees e
      LEFT JOIN branches b ON e.branch_id = b.id
      ${empFilter}
      ORDER BY e.id ASC
    `, empParams),

    db.query(`
      SELECT 
        a.employee_id,
        a.branch_id as attendance_branch_id,
        ab.name as attendance_branch_name,
        TO_CHAR(a.date, 'YYYY-MM-DD') as date,
        a.status,
        a.notes,
        a.check_in,
        a.check_out,
        a.total_hours
      FROM attendance a
      JOIN employees e ON a.employee_id = e.id
      LEFT JOIN branches ab ON a.branch_id = ab.id
      WHERE a.date >= $1::date AND a.date < $2::date
    `, [monthStart, monthEnd]),

    db.query(`
      SELECT 
        et.employee_id,
        TO_CHAR(et.transaction_date, 'YYYY-MM-DD') as date,
        et.amount,
        et.notes
      FROM employee_transactions et
      JOIN employees e ON et.employee_id = e.id
      WHERE et.type = 'advance'
        AND et.transaction_date >= $1::date AND et.transaction_date < $2::date
        ${reportBranchId ? 'AND COALESCE(et.branch_id, e.branch_id) = $3' : ''}
    `, [monthStart, monthEnd, ...(reportBranchId ? [reportBranchId] : [])]),

    db.query(`
      SELECT apa.*
      FROM employee_payroll_adjustments apa
      JOIN employees e ON apa.employee_id = e.id
      WHERE apa.month = $1
        ${reportBranchId ? 'AND e.branch_id = $2' : ''}
    `, reportBranchId ? [month, reportBranchId] : [month])
  ]);

  const arabicDayNames = ['الأحد', 'الأثنين', 'الثلاثاء', 'الاربعاء', 'الخميس', 'الجمعة', 'السبت'];
  const daysMeta = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const dStr = String(d).padStart(2, '0');
    const dateObj = new Date(`${month}-${dStr}T00:00:00Z`);
    const dayOfWeek = dateObj.getUTCDay();
    daysMeta.push({
      day: d,
      date: `${month}-${dStr}`,
      dayName: arabicDayNames[dayOfWeek],
    });
  }

  const attendanceMap = new Map();
  const attendanceByEmp = new Map();
  attendanceRes.rows.forEach(row => {
    const day = row.day || (row.date ? parseInt(String(row.date).slice(8, 10), 10) : null);
    if (day) attendanceMap.set(`${row.employee_id}_${day}`, row);
    const eId = Number(row.employee_id);
    if (!attendanceByEmp.has(eId)) attendanceByEmp.set(eId, []);
    attendanceByEmp.get(eId).push(row);
  });

  const adjByEmp = new Map();
  adjustmentsRes.rows.forEach((row) => {
    adjByEmp.set(Number(row.employee_id), row);
  });

  const advancesMap = new Map();
  advancesRes.rows.forEach(row => {
    const day = row.day || (row.date ? parseInt(String(row.date).slice(8, 10), 10) : null);
    if (day) {
      const key = `${row.employee_id}_${day}`;
      advancesMap.set(key, (advancesMap.get(key) || 0) + Number(row.amount || 0));
    }
  });

  const ohdaActiveEmpIds = new Set([
    ...attendanceRes.rows.map((r) => Number(r.employee_id)),
    ...advancesRes.rows.map((r) => Number(r.employee_id)),
    ...adjustmentsRes.rows.map((r) => Number(r.employee_id)),
  ]);

  const employees = employeesRes.rows
    .filter((emp) => shouldIncludeEmployeeInMonth(emp, month, ohdaActiveEmpIds.has(Number(emp.id))))
    .map(emp => {
    const empId = emp.id;
    const adj = adjByEmp.get(Number(empId)) || null;
    const calc = calculateEmployeeMonthlyPayroll({
      employee: emp,
      month,
      currentCairoMonth: cairoNow.month,
      attendanceRows: attendanceByEmp.get(Number(empId)) || [],
      transactionRows: [],
      adjustment: adj,
    });
    const basicSalary = calc.basic_salary;
    const dailyRate = Math.round(calc.daily_rate);

    const days = [];
    let advances1to10 = 0;
    let advances11to20 = 0;
    let advances21toEnd = 0;
    let totalAdvances = 0;
    let totalAttendance = 0;

    for (let d = 1; d <= daysInMonth; d++) {
      const att = attendanceMap.get(`${empId}_${d}`);
      const adv = advancesMap.get(`${empId}_${d}`) || 0;

      let isPresent = 0;
      if (att) {
        const isAbsent = (att.status === 'absent') || (att.notes && att.notes.includes('غياب'));
        if (!isAbsent && (att.status === 'present' || att.status === 'leave' || Number(att.total_hours) > 0 || att.check_in)) {
          isPresent = 1;
        }
      }

      if (isPresent) totalAttendance += 1;
      if (adv > 0) {
        totalAdvances += adv;
        if (d <= 10) advances1to10 += adv;
        else if (d <= 20) advances11to20 += adv;
        else advances21toEnd += adv;
      }

      const isDayAbsentOrLeave = att && (
        att.status === 'absent' ||
        att.status === 'leave' ||
        (att.notes && (att.notes.includes('غياب') || att.notes.includes('إجازة') || att.notes.includes('جاز')))
      );
      let dayMinutes = 0;
      if (isDayAbsentOrLeave) {
        dayMinutes = 0;
      } else if (att?.check_in && att?.check_out) {
        dayMinutes = computeWorkedMinutes(att.check_in, att.check_out);
      } else {
        dayMinutes = Math.round(Math.max(0, Number(att?.total_hours || 0)) * 60);
      }
      const dayHours = Math.round((dayMinutes / 60) * 100) / 100;

      days.push({
        day: d,
        attendance: isPresent,
        advance: adv,
        notes: att?.notes || '',
        total_hours: dayHours,
        worked_minutes: Math.round(dayMinutes),
        hours_formatted: dayMinutes > 0 ? formatHoursAsHHMM(dayMinutes, { isMinutes: true }) : '',
      });
    }

    const hasWorkDaysOrBasicOverride = Boolean(
      adj && (
        (adj.work_days !== null && adj.work_days !== undefined) ||
        (adj.basic_salary_override !== null && adj.basic_salary_override !== undefined)
      )
    );
    const monthEntitlement = (hasWorkDaysOrBasicOverride || calc.default_work_days < 30)
      ? calc.earned_base_salary
      : (totalAttendance >= 26 ? basicSalary : totalAttendance * dailyRate);

    return {
      employee_id: empId,
      employee_name: emp.name,
      branch_name: emp.branch_name,
      basic_salary: basicSalary,
      has_basic_salary_override: calc.has_basic_salary_override,
      has_saved_adjustment: calc.has_saved_adjustment,
      daily_rate: dailyRate,
      days,
      advances_1_to_10: advances1to10,
      advances_11_to_20: advances11to20,
      advances_21_to_31: advances21toEnd,
      total_advances: totalAdvances,
      total_attendance: totalAttendance,
      month_entitlement: monthEntitlement,
    };
  });

  const totalAdvances1to10 = employees.reduce((s, e) => s + (e.advances_1_to_10 || 0), 0);
  const totalAdvances11to20 = employees.reduce((s, e) => s + (e.advances_11_to_20 || 0), 0);
  const totalAdvances21to31 = employees.reduce((s, e) => s + (e.advances_21_to_31 || 0), 0);
  const totalAdvancesAll = employees.reduce((s, e) => s + (e.total_advances || 0), 0);
  const totalAttendanceAll = employees.reduce((s, e) => s + (e.total_attendance || 0), 0);
  const totalEntitlementAll = employees.reduce((s, e) => s + (e.month_entitlement || 0), 0);
  const branding = await getBranchBranding(db, reportBranchId);

  return {
    month,
    branch_id: reportBranchId,
    branch_name: branding.branchName,
    branch_clean_name: branding.cleanName,
    report_title: branding.titles.ohda,
    branding,
    daysInMonth,
    daysMeta,
    employees,
    summary: {
      total_employees: employees.length,
      total_attendance: totalAttendanceAll,
      total_advances_1_10: totalAdvances1to10,
      total_advances_11_20: totalAdvances11to20,
      total_advances_21_31: totalAdvances21to31,
      total_advances: totalAdvancesAll,
      total_entitlement: totalEntitlementAll,
    },
  };
}

async function getMonthlySalarySheet(query = {}, user = null) {
  const cairoNow = await getDatabaseCairoNow(db);
  const currentCairoMonth = cairoNow.month;
  let month = query.month;
  if (!month || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    month = currentCairoMonth;
  }
  const reportBranchId = getReportBranchId(user, query);

  const [yearStr, monthStr] = month.split('-');
  const year = parseInt(yearStr, 10);
  const monthNum = parseInt(monthStr, 10);
  const daysInMonth = new Date(year, monthNum, 0).getDate();

  const monthStart = `${month}-01`;
  const monthEnd = addDays(`${month}-${String(daysInMonth).padStart(2, '0')}`, 1);

  const empWhere = reportBranchId
    ? `WHERE (
         e.branch_id = $1
         OR EXISTS (
           SELECT 1 FROM employee_transactions et2
           WHERE et2.employee_id = e.id AND COALESCE(et2.branch_id, e.branch_id) = $1
             AND et2.transaction_date >= $2::date AND et2.transaction_date < $3::date
         )
         OR EXISTS (
           SELECT 1 FROM attendance a2
           WHERE a2.employee_id = e.id AND COALESCE(a2.branch_id, e.branch_id) = $1
             AND a2.date >= $2::date AND a2.date < $3::date
         )
       )`
    : '';
  const empParams = reportBranchId ? [reportBranchId, monthStart, monthEnd] : [];

  const [employeesRes, attendanceRes, transactionsRes, adjustmentsRes, salesRes] = await Promise.all([
    db.query(`
      SELECT e.id, e.name, e.basic_salary, COALESCE(e.commission_rate, 0) as commission_rate, e.branch_id, e.status, e.join_date, e.end_date, b.name as branch_name
      FROM employees e
      LEFT JOIN branches b ON e.branch_id = b.id
      ${empWhere}
      ORDER BY e.id ASC
    `, empParams),

    db.query(`
      SELECT 
        a.employee_id,
        a.branch_id as attendance_branch_id,
        ab.name as attendance_branch_name,
        a.status,
        a.notes,
        a.check_in,
        a.check_out,
        COALESCE(a.total_hours, 0) as total_hours
      FROM attendance a
      JOIN employees e ON a.employee_id = e.id
      LEFT JOIN branches ab ON a.branch_id = ab.id
      WHERE a.date >= $1::date AND a.date < $2::date
    `, [monthStart, monthEnd]),

    db.query(`
      SELECT 
        et.employee_id,
        et.type,
        et.amount,
        et.notes
      FROM employee_transactions et
      JOIN employees e ON et.employee_id = e.id
      WHERE et.transaction_date >= $1::date AND et.transaction_date < $2::date
        ${reportBranchId ? 'AND COALESCE(et.branch_id, e.branch_id) = $3' : ''}
    `, [monthStart, monthEnd, ...(reportBranchId ? [reportBranchId] : [])]),

    db.query(`
      SELECT adj.*
      FROM employee_payroll_adjustments adj
      JOIN employees e ON adj.employee_id = e.id
      WHERE adj.month = $1
        ${reportBranchId ? `AND (
          e.branch_id = $2
          OR EXISTS (SELECT 1 FROM employee_transactions et2 WHERE et2.employee_id = e.id AND COALESCE(et2.branch_id, e.branch_id) = $2 AND et2.transaction_date >= $3::date AND et2.transaction_date < $4::date)
          OR EXISTS (SELECT 1 FROM attendance a2 WHERE a2.employee_id = e.id AND COALESCE(a2.branch_id, e.branch_id) = $2 AND a2.date >= $3::date AND a2.date < $4::date)
        )` : ''}
    `, [month, ...(reportBranchId ? [reportBranchId, monthStart, monthEnd] : [])]),

    db.query(`
      SELECT o.seller_id AS employee_id,
             COALESCE(SUM(GREATEST(0, o.total_amount - COALESCE((
               SELECT SUM(ret.total_return_amount) FROM returns ret WHERE ret.order_id = o.id
             ), 0))), 0) AS total_sales
      FROM orders o
      JOIN employees e ON o.seller_id = e.id
      WHERE o.order_date >= $1::date AND o.order_date < $2::date
        AND COALESCE(o.status, 'completed') NOT IN ('cancelled', 'canceled', 'returned', 'ملغاة', 'ملغي')
        ${reportBranchId ? 'AND o.branch_id = $3' : ''}
      GROUP BY o.seller_id
    `, [monthStart, monthEnd, ...(reportBranchId ? [reportBranchId] : [])]),
  ]);

  const attByEmp = new Map();
  attendanceRes.rows.forEach((r) => {
    const k = Number(r.employee_id);
    if (!attByEmp.has(k)) attByEmp.set(k, []);
    attByEmp.get(k).push(r);
  });

  const txByEmp = new Map();
  transactionsRes.rows.forEach((r) => {
    const k = Number(r.employee_id);
    if (!txByEmp.has(k)) txByEmp.set(k, []);
    txByEmp.get(k).push(r);
  });

  const adjByEmp = new Map();
  adjustmentsRes.rows.forEach((r) => {
    adjByEmp.set(Number(r.employee_id), r);
  });

  const salesByEmp = new Map();
  salesRes.rows.forEach((r) => {
    salesByEmp.set(Number(r.employee_id), Number(r.total_sales || 0));
  });

  const salarySheet = employeesRes.rows
    .filter((emp) => {
      const k = Number(emp.id);
      const hasActivity = attByEmp.has(k) || txByEmp.has(k) || adjByEmp.has(k) || salesByEmp.has(k);
      return shouldIncludeEmployeeInMonth(emp, month, hasActivity);
    })
    .map((emp) => {
      const k = Number(emp.id);
      const calc = calculateEmployeeMonthlyPayroll({
        employee: emp,
        month,
        currentCairoMonth,
        attendanceRows: attByEmp.get(k) || [],
        transactionRows: txByEmp.get(k) || [],
        adjustment: adjByEmp.get(k) || null,
        monthlySalesAmount: salesByEmp.get(k) || 0,
      });

      return {
        employee_id: emp.id,
        employee_name: emp.name,
        branch_name: emp.branch_name,
        status: emp.status || 'active',
        join_date: emp.join_date,
        end_date: emp.end_date,
        actual_hours: calc.actual_hours,
        actual_hours_formatted: calc.actual_hours_formatted,
        required_hours: calc.required_hours,
        delay_hours: calc.delay_hours,
        delay_hours_formatted: calc.delay_hours_formatted,
        delay_deduction: calc.delay_deduction,
        has_delay_override: calc.has_delay_override,
        overtime_hours: calc.overtime_hours,
        overtime_hours_formatted: calc.overtime_hours_formatted,
        overtime_amount: calc.overtime_amount,
        has_overtime_override: calc.has_overtime_override,
        basic_salary: calc.basic_salary,
        daily_rate: calc.daily_rate,
        work_days: calc.work_days,
        default_work_days: calc.default_work_days,
        earned_base_salary: calc.earned_base_salary,
        allowed_leave_days: calc.allowed_leave_days,
        unused_leave_days: calc.unused_leave_days,
        unused_leave_amount: calc.unused_leave_amount,
        effective_unused_leave_enabled: calc.effective_unused_leave_enabled,
        allowances: calc.manual_bonuses,
        commissions: calc.commissions,
        transportation_allowance: calc.transportation_allowance,
        previous_dues: calc.previous_dues,
        gross_salary: calc.gross_salary,
        advances: calc.advances,
        absent_days: calc.absent_days,
        absent_deduction: calc.absent_deduction,
        leave_days: calc.leave_days,
        leave_deduction: calc.leave_deduction,
        half_days: calc.half_days,
        half_day_deduction: calc.half_day_deduction,
        penalty_days: calc.penalty_days,
        penalty_days_amount: calc.penalty_days_amount,
        other_deductions: calc.manual_deductions,
        old_advances: calc.old_advances,
        old_debts: calc.old_advances,
        external_debts: calc.external_debts,
        salary_payments: calc.salary_payments,
        net_salary: calc.net_salary,
        remaining_balance: calc.remaining_balance,
        has_saved_adjustment: calc.has_saved_adjustment,
      };
    });

  const summary = {
    total_employees: salarySheet.length,
    total_basic_salaries: salarySheet.reduce((s, e) => s + (e.basic_salary || 0), 0),
    total_earned_base_salaries: salarySheet.reduce((s, e) => s + (e.earned_base_salary || 0), 0),
    total_gross_salaries: salarySheet.reduce((s, e) => s + (e.gross_salary || 0), 0),
    total_net_salary: salarySheet.reduce((s, e) => s + (e.net_salary || 0), 0),
    total_remaining_balance: salarySheet.reduce((s, e) => s + (e.remaining_balance || 0), 0),
    total_salary_payments: salarySheet.reduce((s, e) => s + (e.salary_payments || 0), 0),
    total_advances: salarySheet.reduce((s, e) => s + (e.advances || 0), 0),
    total_old_advances: salarySheet.reduce((s, e) => s + (e.old_advances || 0), 0),
    total_previous_dues: salarySheet.reduce((s, e) => s + (e.previous_dues || 0), 0),
    total_unused_leave_amount: salarySheet.reduce((s, e) => s + (e.unused_leave_amount || 0), 0),
    total_actual_hours: salarySheet.reduce((s, e) => s + (e.actual_hours || 0), 0),
    total_delay_hours: salarySheet.reduce((s, e) => s + (e.delay_hours || 0), 0),
    total_overtime_hours: salarySheet.reduce((s, e) => s + (e.overtime_hours || 0), 0),
    total_overtime_amount: salarySheet.reduce((s, e) => s + (e.overtime_amount || 0), 0),
    total_absent_days: salarySheet.reduce((s, e) => s + (e.absent_days || 0), 0),
    total_absent_deductions: salarySheet.reduce((s, e) => s + (e.absent_deduction || 0), 0),
    total_leave_days: salarySheet.reduce((s, e) => s + (e.leave_days || 0), 0),
    total_leave_deductions: salarySheet.reduce((s, e) => s + (e.leave_deduction || 0), 0),
    total_half_days: salarySheet.reduce((s, e) => s + (e.half_days || 0), 0),
    total_half_day_deductions: salarySheet.reduce((s, e) => s + (e.half_day_deduction || 0), 0),
    total_delay_deductions: salarySheet.reduce((s, e) => s + (e.delay_deduction || 0), 0),
    total_penalty_days_amount: salarySheet.reduce((s, e) => s + (e.penalty_days_amount || 0), 0),
    total_other_deductions: salarySheet.reduce((s, e) => s + (e.other_deductions || 0), 0),
  };

  const branding = await getBranchBranding(db, reportBranchId);

  return {
    month,
    branch_id: reportBranchId,
    branch_name: branding.branchName,
    branch_clean_name: branding.cleanName,
    report_title: branding.titles.salary,
    branding,
    employees: salarySheet,
    summary,
  };
}

const DEFAULT_KPI_TARGET = 50000;
let _hasEmployeeMonthlyTargetColCache = null;

async function hasEmployeeMonthlyTargetCol() {
  const isSqlite = Boolean(db._isBranchMode || db.sqlite);
  if (!isSqlite && _hasEmployeeMonthlyTargetColCache === true) return true;
  try {
    if (isSqlite) {
      const res = await db.query('PRAGMA table_info(employees)');
      return (res.rows || []).some((c) => String(c.name || '').toLowerCase() === 'monthly_target');
    }
    const res = await db.query(`
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'employees'
        AND column_name = 'monthly_target'
      LIMIT 1
    `);
    const found = (res.rows || []).length > 0;
    if (found) _hasEmployeeMonthlyTargetColCache = true;
    return found;
  } catch {
    return false;
  }
}

async function getSalesKpiReport(query = {}, user = null) {
  let month = query.month;
  if (!month || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    month = (await getDatabaseCairoNow(db)).month;
  }
  const reportBranchId = getReportBranchId(user, query);

  const parsedDefaultTarget = Number(query.default_target);
  const defaultTarget = (
    query.default_target !== undefined
    && query.default_target !== null
    && query.default_target !== ''
    && Number.isFinite(parsedDefaultTarget)
    && parsedDefaultTarget > 0
  ) ? parsedDefaultTarget : DEFAULT_KPI_TARGET;

  const [yearStr, monthStr] = month.split('-');
  const year = parseInt(yearStr, 10);
  const monthNum = parseInt(monthStr, 10);
  const daysInMonth = new Date(year, monthNum, 0).getDate();

  const monthStart = `${month}-01`;
  const monthEnd = addDays(`${month}-${String(daysInMonth).padStart(2, '0')}`, 1);

  const hasTargetCol = await hasEmployeeMonthlyTargetCol();
  const targetSelectSql = hasTargetCol ? 'e.monthly_target' : 'NULL AS monthly_target';
  const targetGroupBySql = hasTargetCol ? ', e.monthly_target' : '';

  const empBranchFilter = reportBranchId ? 'AND e.branch_id = $3' : '';
  const orderBranchFilter = reportBranchId ? 'AND o.branch_id = $3' : '';
  const params = [monthStart, monthEnd];
  if (reportBranchId) params.push(reportBranchId);

  const res = await db.query(`
    SELECT 
      e.id as seller_id,
      e.name as seller_name,
      COALESCE(b.name, '-') as branch_name,
      ${targetSelectSql},
      COALESCE(SUM(CASE WHEN o.id IS NOT NULL THEN COALESCE(o.total_amount, 0) ELSE 0 END), 0) as gross_sales,
      COALESCE(SUM(CASE WHEN o.id IS NOT NULL THEN COALESCE(ret.returned_amount, 0) ELSE 0 END), 0) as returned_amount,
      COALESCE(SUM(CASE WHEN o.id IS NOT NULL THEN GREATEST(0, COALESCE(o.total_amount, 0) - COALESCE(ret.returned_amount, 0)) ELSE 0 END), 0) as total_sales,
      COALESCE(SUM(CASE WHEN o.id IS NOT NULL THEN GREATEST(0, COALESCE(o.paid_amount, 0) - COALESCE(ret.returned_amount, 0)) ELSE 0 END), 0) as total_paid,
      COUNT(o.id)::int as orders_count
    FROM employees e
    LEFT JOIN branches b ON e.branch_id = b.id
    LEFT JOIN orders o ON o.seller_id = e.id
      AND COALESCE(o.status, 'completed') NOT IN ('cancelled', 'canceled', 'returned', 'ملغاة', 'ملغي')
      AND o.order_date >= $1::date AND o.order_date < $2::date
      ${orderBranchFilter}
    LEFT JOIN (
      SELECT order_id, COALESCE(SUM(total_return_amount), 0) AS returned_amount
      FROM returns
      GROUP BY order_id
    ) ret ON ret.order_id = o.id
    WHERE e.status = 'active'
      ${empBranchFilter}
    GROUP BY e.id, e.name, b.name${targetGroupBySql}
    ORDER BY total_sales DESC, e.name ASC
  `, params);

  const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
  const sellers = res.rows.map(row => {
    const rawMonthlyTarget = hasTargetCol ? row.monthly_target : null;
    const hasCustomTarget = (
      rawMonthlyTarget !== null
      && rawMonthlyTarget !== undefined
      && rawMonthlyTarget !== ''
      && Number.isFinite(Number(rawMonthlyTarget))
      && Number(rawMonthlyTarget) >= 0
    );
    const customTarget = hasCustomTarget ? Number(rawMonthlyTarget) : null;
    const target = hasCustomTarget ? customTarget : defaultTarget;
    const grossSales = round2(row.gross_sales);
    const returnedAmount = round2(row.returned_amount);
    const totalSales = round2(row.total_sales);
    const totalPaid = round2(row.total_paid);
    const ordersCount = Number(row.orders_count || 0);
    const achievementPercentage = target > 0
      ? Math.round((totalSales / target) * 100 * 10) / 10
      : 0;

    return {
      seller_id: row.seller_id,
      seller_name: row.seller_name,
      branch_name: row.branch_name,
      gross_sales: grossSales,
      returned_amount: returnedAmount,
      total_sales: totalSales,
      total_paid: totalPaid,
      orders_count: ordersCount,
      monthly_target: customTarget,
      target,
      has_custom_target: hasCustomTarget,
      achievement_percentage: achievementPercentage,
    };
  });

  const totalSales = round2(sellers.reduce((sum, s) => sum + s.total_sales, 0));
  const grossSales = round2(sellers.reduce((sum, s) => sum + s.gross_sales, 0));
  const totalReturned = round2(sellers.reduce((sum, s) => sum + s.returned_amount, 0));
  const totalOrders = sellers.reduce((sum, s) => sum + s.orders_count, 0);
  const totalTarget = round2(sellers.reduce((sum, s) => sum + s.target, 0));
  const overallAchievement = totalTarget > 0
    ? Math.round((totalSales / totalTarget) * 100 * 10) / 10
    : 0;
  const sellersWithTarget = sellers.filter(s => s.target > 0);
  const averageAchievement = sellersWithTarget.length > 0
    ? Math.round((sellersWithTarget.reduce((sum, s) => sum + s.achievement_percentage, 0) / sellersWithTarget.length) * 10) / 10
    : 0;

  const branding = await getBranchBranding(db, reportBranchId);

  return {
    month,
    branch_id: reportBranchId,
    branch_name: branding.branchName,
    branch_clean_name: branding.cleanName,
    report_title: branding.titles.kpi,
    branding,
    sellers,
    summary: {
      total_sales: totalSales,
      gross_sales: grossSales,
      total_returned: totalReturned,
      total_orders: totalOrders,
      total_target: totalTarget,
      default_target: defaultTarget,
      overall_achievement: overallAchievement,
      average_achievement: averageAchievement,
    }
  };
}

/**
 * Consolidated 30-day Master Report (MASTER SHEET data provider)
 */
async function getMonthlyMasterReport(query = {}, user = null) {
  let month = query.month;
  if (!month || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    month = (await getDatabaseCairoNow(db)).month;
  }
  const reportBranchId = getReportBranchId(user, query);

  const branding = await getBranchBranding(db, reportBranchId);

  const [yearStr, monthStr] = month.split('-');
  const year = parseInt(yearStr, 10);
  const monthNum = parseInt(monthStr, 10);
  const daysInMonth = new Date(year, monthNum, 0).getDate();

  const dayIndices = Array.from({ length: daysInMonth }, (_, i) => i + 1);
  const [daysData, ohdaData, salaryData, kpiData] = await Promise.all([
    Promise.all(dayIndices.map(async (d) => {
      const dateStr = `${month}-${String(d).padStart(2, '0')}`;
      const dayData = await getExtendedDailyReport({ date: dateStr, branch_id: reportBranchId }, user);
      const day20Cols = buildDaily20ColumnRows(dayData, { date: dateStr, minRows: 0 });
      return {
        day: d,
        day_number: d,
        date: dateStr,
        rows: day20Cols.rows,
        summary: day20Cols.summary,
        data: dayData
      };
    })),
    getMonthlyOhdaReport({ month, branch_id: reportBranchId }, user),
    getMonthlySalarySheet({ month, branch_id: reportBranchId }, user),
    getSalesKpiReport({ month, branch_id: reportBranchId }, user),
  ]);

  const totalMonthlySales = daysData.reduce((sum, item) => sum + (item.summary?.total_sales || item.data?.summary?.total_sales || 0), 0);
  const totalMonthlyPaid = daysData.reduce((sum, item) => sum + (item.summary?.total_paid || item.data?.summary?.total_paid || 0), 0);
  const totalMonthlyAdvances = daysData.reduce((sum, item) => sum + (item.summary?.total_advances || item.data?.summary?.total_advances || 0), 0);
  const totalMonthlyExpenses = daysData.reduce((sum, item) => sum + (item.summary?.total_expenses || item.data?.summary?.total_expenses || 0), 0);
  const totalMonthlyElectronic = daysData.reduce((sum, item) => sum + (item.summary?.total_electronic || item.data?.summary?.electronic_collections || 0), 0);
  const totalMonthlyDeductionsK77 = daysData.reduce((sum, item) => sum + (item.summary?.total_drawer_deductions || 0), 0);
  const totalMonthlyDrawerCashD77 = daysData.reduce((sum, item) => sum + (item.summary?.net_cash_drawer || 0), 0);

  return {
    month,
    daysInMonth,
    branch_id: reportBranchId,
    branch_name: branding.branchName,
    branch_clean_name: branding.cleanName,
    report_title: branding.titles.master,
    branding,
    days: daysData,
    ohda: ohdaData,
    salary: salaryData,
    kpi: kpiData,
    summary: {
      total_sales: Math.round(totalMonthlySales * 100) / 100,
      total_paid: Math.round(totalMonthlyPaid * 100) / 100,
      total_paid_cash: Math.round(totalMonthlyPaid * 100) / 100,
      total_advances: Math.round(totalMonthlyAdvances * 100) / 100,
      total_expenses: Math.round(totalMonthlyExpenses * 100) / 100,
      total_electronic: Math.round(totalMonthlyElectronic * 100) / 100,
      total_drawer_deductions: Math.round(totalMonthlyDeductionsK77 * 100) / 100,
      total_drawer_cash: Math.round(totalMonthlyDrawerCashD77 * 100) / 100,
      total_cash_drawer: Math.round(totalMonthlyDrawerCashD77 * 100) / 100,
      net_cash_drawer: Math.round(totalMonthlyDrawerCashD77 * 100) / 100,
    }
  };
}

async function updateDailyAttendanceQuick(data = {}, user = null) {
  if (!user) {
    const err = new Error('Unauthorized');
    err.statusCode = 401;
    throw err;
  }
  const { employee_id, date, check_in, check_out, notes, status } = data || {};
  if (!employee_id || !date) {
    const err = new Error('employee_id and date are required');
    err.statusCode = 400;
    throw err;
  }

  const empRes = await db.query('SELECT branch_id, name, shift_start, shift_end FROM employees WHERE id = $1', [employee_id]);
  if (empRes.rows.length === 0) {
    const err = new Error('Employee not found');
    err.statusCode = 404;
    throw err;
  }
  const emp = empRes.rows[0];
  if (user && !hasBranchAccess(user, emp.branch_id)) {
    const err = new Error('Forbidden: Cannot modify employees from other branches');
    err.statusCode = 403;
    throw err;
  }

  const existingAttRes = await db.query(
    'SELECT check_in, check_out, total_hours, notes, status FROM attendance WHERE employee_id = $1 AND date = $2',
    [employee_id, date]
  );
  const existingAtt = existingAttRes.rows[0];

  const hasCheckInField = Object.prototype.hasOwnProperty.call(data || {}, 'check_in');
  const hasCheckOutField = Object.prototype.hasOwnProperty.call(data || {}, 'check_out');

  const effectiveCheckIn = hasCheckInField
    ? (check_in !== null && check_in !== '' ? check_in : null)
    : (existingAtt?.check_in ? String(existingAtt.check_in).slice(0, 8) : null);

  const effectiveCheckOut = hasCheckOutField
    ? (check_out !== null && check_out !== '' ? check_out : null)
    : (existingAtt?.check_out ? String(existingAtt.check_out).slice(0, 8) : null);

  let resolvedStatus = status || (existingAtt?.status || 'present');
  const notesStr = String(notes !== undefined && notes !== null ? notes : (existingAtt?.notes || ''));
  if (notesStr.includes('غياب')) resolvedStatus = 'absent';
  else if (notesStr.includes('جاز') || notesStr.includes('إجازة')) resolvedStatus = 'leave';
  else if (notesStr.includes('نص يوم')) resolvedStatus = 'half_day';
  else if (effectiveCheckIn && effectiveCheckOut) resolvedStatus = 'completed';
  else if (effectiveCheckIn) resolvedStatus = 'present';

  const metrics = computeAttendanceMetrics({
    checkIn: effectiveCheckIn,
    checkOut: effectiveCheckOut,
    shiftStart: emp.shift_start,
    shiftEnd: emp.shift_end,
    status: resolvedStatus,
    notes: notesStr,
  });

  let totalHours = metrics.total_hours;
  const explicitHours = data.total_hours !== undefined && data.total_hours !== null && data.total_hours !== ''
    ? Number(data.total_hours)
    : null;
  if (resolvedStatus !== 'absent' && resolvedStatus !== 'leave') {
    if (explicitHours !== null && Number.isFinite(explicitHours) && explicitHours > 0 && (!effectiveCheckIn || !effectiveCheckOut)) {
      totalHours = Math.round(explicitHours * 100) / 100;
    } else if (!effectiveCheckIn && !effectiveCheckOut && !hasCheckInField && !hasCheckOutField && existingAtt?.total_hours) {
      totalHours = Math.round((Number(existingAtt.total_hours) || 0) * 100) / 100;
    }
  } else {
    totalHours = 0;
  }

  const attBranchId = data?.branch_id ? Number(data.branch_id) : (emp?.branch_id ? Number(emp.branch_id) : null);
  const res = await db.query(`
    INSERT INTO attendance (employee_id, branch_id, date, check_in, check_out, total_hours, late_minutes, early_departure_minutes, overtime_minutes, notes, status)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    ON CONFLICT (employee_id, date)
    DO UPDATE SET
      branch_id = COALESCE(attendance.branch_id, EXCLUDED.branch_id),
      check_in = EXCLUDED.check_in,
      check_out = EXCLUDED.check_out,
      total_hours = EXCLUDED.total_hours,
      late_minutes = EXCLUDED.late_minutes,
      early_departure_minutes = EXCLUDED.early_departure_minutes,
      overtime_minutes = EXCLUDED.overtime_minutes,
      notes = EXCLUDED.notes,
      status = EXCLUDED.status
    RETURNING *
  `, [
    employee_id,
    attBranchId,
    date,
    metrics.check_in,
    metrics.check_out,
    totalHours,
    metrics.late_minutes,
    metrics.early_departure_minutes,
    metrics.overtime_minutes,
    notesStr || null,
    resolvedStatus
  ]);

  try {
    const { queueSyncOperation } = require('../../database/sync.helpers');
    if (res.rows[0]) {
      const row = res.rows[0];
      await queueSyncOperation(db, null, 'attendance', 'upsert', row.id, emp.branch_id, {
        ...row,
        total_hours: Math.round((Number(row.total_hours) || 0) * 100) / 100,
        late_minutes: Math.round(Number(row.late_minutes) || 0),
        early_departure_minutes: Math.round(Number(row.early_departure_minutes) || 0),
        overtime_minutes: Math.round(Number(row.overtime_minutes) || 0),
      });
    }
  } catch {}

  return {
    success: true,
    ...res.rows[0],
    attendance: res.rows[0],
  };
}

module.exports = {
  getDashboard,
  getTopProductsByBranch,
  getProfitReport,
  getMonthlyReport: getProfitReport,
  getMonthlyHistory,
  getDailyHistory,
  getTopProductsReport,
  getDailyReport,
  getExtendedDailyReport,
  getDailyAccountingReport: getExtendedDailyReport,
  getShiftClosingReport: getExtendedDailyReport,
  getMonthlyOhdaReport,
  getMonthlySalarySheet,
  getSalesKpiReport,
  getMonthlyMasterReport,
  updateDailyAttendanceQuick,
  getSummaryReport,
  getSalesReport,
  getRentalsReport,
  getExpensesReport,
  getInventoryReport,
};

