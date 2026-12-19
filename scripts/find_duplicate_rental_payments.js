#!/usr/bin/env node
/**
 * Read-only diagnostic script to detect potential duplicate rental_payments
 * on either PostgreSQL (default project DB config) or SQLite (--sqlite <path>).
 *
 * NEVER executes INSERT / UPDATE / DELETE / ALTER.
 *
 * Usage:
 *   node scripts/find_duplicate_rental_payments.js
 *   node scripts/find_duplicate_rental_payments.js --sqlite path/to/branch.sqlite
 *   node scripts/find_duplicate_rental_payments.js --days 1
 *   node scripts/find_duplicate_rental_payments.js --invoice 140
 *   node scripts/find_duplicate_rental_payments.js --json
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

function parseArgs(argv) {
  const opts = {
    sqlitePath: null,
    daysWindow: 1,
    invoiceFilter: null,
    asJson: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--sqlite' && argv[i + 1]) {
      opts.sqlitePath = path.resolve(argv[++i]);
    } else if (arg.startsWith('--sqlite=')) {
      opts.sqlitePath = path.resolve(arg.slice('--sqlite='.length));
    } else if (arg === '--days' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 0) opts.daysWindow = Math.floor(n);
    } else if (arg.startsWith('--days=')) {
      const n = Number(arg.slice('--days='.length));
      if (Number.isFinite(n) && n >= 0) opts.daysWindow = Math.floor(n);
    } else if (arg === '--invoice' && argv[i + 1]) {
      opts.invoiceFilter = String(argv[++i]).replace(/^RENT#/i, '').replace(/^#/i, '').trim();
    } else if (arg.startsWith('--invoice=')) {
      opts.invoiceFilter = arg.slice('--invoice='.length).replace(/^RENT#/i, '').replace(/^#/i, '').trim();
    } else if (arg === '--json') {
      opts.asJson = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(`
Usage / الاستخدام:
  node scripts/find_duplicate_rental_payments.js [options]

Options:
  --sqlite <path>   Read directly from a SQLite branch database file (read-only)
  --days <n>        Max day difference to flag duplicates (default: 1 = same/consecutive day)
  --invoice <num>   Filter by branch_invoice_number or rental_id (e.g. 140)
  --json            Print raw JSON report instead of formatted text
`);
      process.exit(0);
    }
  }
  return opts;
}

function toDayKey(rawDate) {
  if (!rawDate) return null;
  if (rawDate instanceof Date && !Number.isNaN(rawDate.getTime())) {
    return rawDate.toISOString().slice(0, 10);
  }
  const str = String(rawDate).trim();
  const match = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  return null;
}

function dayDiffAbs(dayA, dayB) {
  if (!dayA || !dayB) return Infinity;
  const a = Date.UTC(Number(dayA.slice(0, 4)), Number(dayA.slice(5, 7)) - 1, Number(dayA.slice(8, 10)));
  const b = Date.UTC(Number(dayB.slice(0, 4)), Number(dayB.slice(5, 7)) - 1, Number(dayB.slice(8, 10)));
  return Math.abs(a - b) / (24 * 60 * 60 * 1000);
}

function normalizeAmount(val) {
  const n = Number(val || 0);
  return Number.isFinite(n) ? n.toFixed(2) : '0.00';
}

async function fetchPaymentsSqlite(sqlitePath) {
  if (!fs.existsSync(sqlitePath)) {
    throw new Error(`SQLite file not found: ${sqlitePath}`);
  }
  const { DatabaseSync } = require('node:sqlite');
  const sDb = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const rCols = new Set(sDb.prepare('PRAGMA table_info(rentals)').all().map((c) => c.name));
    const rpCols = new Set(sDb.prepare('PRAGMA table_info(rental_payments)').all().map((c) => c.name));

    const branchInvExpr = rCols.has('branch_invoice_number') ? 'r.branch_invoice_number' : 'NULL';
    const groupUuidExpr = rCols.has('rental_group_uuid') ? 'r.rental_group_uuid' : 'NULL';
    const statusExpr = rCols.has('status') ? 'r.status' : 'NULL';
    const remainingExpr = rCols.has('remaining') ? 'r.remaining' : 'NULL';
    const paidExpr = rCols.has('paid_amount') ? 'r.paid_amount' : 'NULL';
    const pmtTypeExpr = rpCols.has('payment_type') ? 'rp.payment_type' : "'settlement'";
    const offlineUuidExpr = rpCols.has('offline_uuid') ? 'rp.offline_uuid' : 'NULL';

    const sql = `
      SELECT
        rp.id,
        rp.rental_id,
        rp.amount,
        rp.payment_method,
        ${pmtTypeExpr} AS payment_type,
        rp.payment_date,
        rp.branch_id,
        rp.notes,
        ${offlineUuidExpr} AS offline_uuid,
        ${branchInvExpr} AS branch_invoice_number,
        ${groupUuidExpr} AS rental_group_uuid,
        ${statusExpr} AS rental_status,
        ${remainingExpr} AS rental_remaining,
        ${paidExpr} AS rental_paid_amount,
        c.name AS customer_name
      FROM rental_payments rp
      LEFT JOIN rentals r ON r.id = rp.rental_id
      LEFT JOIN customers c ON c.id = r.customer_id
      ORDER BY rp.rental_id ASC, rp.payment_date ASC, rp.id ASC
    `;
    return sDb.prepare(sql).all();
  } finally {
    sDb.close();
  }
}

async function fetchPaymentsProjectDb() {
  const db = require('../src/server/database/connection');
  if (db.sqlite) {
    // Project itself is running in branch SQLite mode; query read-only
    const sql = `
      SELECT
        rp.id,
        rp.rental_id,
        rp.amount,
        rp.payment_method,
        COALESCE(rp.payment_type, 'settlement') AS payment_type,
        rp.payment_date,
        rp.branch_id,
        rp.notes,
        rp.offline_uuid,
        r.branch_invoice_number,
        r.rental_group_uuid,
        r.status AS rental_status,
        r.remaining AS rental_remaining,
        r.paid_amount AS rental_paid_amount,
        c.name AS customer_name
      FROM rental_payments rp
      LEFT JOIN rentals r ON r.id = rp.rental_id
      LEFT JOIN customers c ON c.id = r.customer_id
      ORDER BY rp.rental_id ASC, rp.payment_date ASC, rp.id ASC
    `;
    const res = await db.query(sql);
    return { rows: res.rows || [], mode: 'sqlite (project config)', cleanup: null };
  }

  const sql = `
    SELECT
      rp.id,
      rp.rental_id,
      rp.amount,
      rp.payment_method,
      COALESCE(rp.payment_type, 'settlement') AS payment_type,
      rp.payment_date,
      rp.branch_id,
      rp.notes,
      rp.offline_uuid,
      r.branch_invoice_number,
      r.rental_group_uuid::text AS rental_group_uuid,
      r.status AS rental_status,
      r.remaining AS rental_remaining,
      r.paid_amount AS rental_paid_amount,
      c.name AS customer_name
    FROM rental_payments rp
    LEFT JOIN rentals r ON r.id = rp.rental_id
    LEFT JOIN customers c ON c.id = r.customer_id
    ORDER BY rp.rental_id ASC, rp.payment_date ASC, rp.id ASC
  `;
  const res = await db.query(sql);
  return {
    rows: res.rows || [],
    mode: 'postgresql (project config)',
    cleanup: async () => {
      if (db.pool && typeof db.pool.end === 'function') {
        await db.pool.end();
      }
    },
  };
}

function detectDuplicateClusters(rows, daysWindow) {
  // Group payments by (groupKey, exact amount)
  // groupKey is rental_group_uuid when present, otherwise rental_id
  const buckets = new Map();
  for (const row of rows) {
    const amtKey = normalizeAmount(row.amount);
    if (Number(amtKey) === 0) continue;
    const grpKey = row.rental_group_uuid
      ? `grp:${row.rental_group_uuid}`
      : `rid:${row.rental_id}`;
    const bucketKey = `${grpKey}|amt:${amtKey}`;
    if (!buckets.has(bucketKey)) buckets.set(bucketKey, []);
    buckets.get(bucketKey).push({
      ...row,
      day_key: toDayKey(row.payment_date),
      amount_num: Number(amtKey),
    });
  }

  const clusters = [];
  for (const items of buckets.values()) {
    if (items.length < 2) continue;
    // Sort chronologically by day_key then id
    items.sort((a, b) => {
      const da = a.day_key || '';
      const db = b.day_key || '';
      if (da !== db) return da.localeCompare(db);
      return Number(a.id) - Number(b.id);
    });

    // Build connected clusters within daysWindow
    let current = [items[0]];
    for (let i = 1; i < items.length; i += 1) {
      const prev = current[current.length - 1];
      const curr = items[i];
      if (dayDiffAbs(prev.day_key, curr.day_key) <= daysWindow) {
        current.push(curr);
      } else {
        if (current.length >= 2) clusters.push(current);
        current = [curr];
      }
    }
    if (current.length >= 2) clusters.push(current);
  }

  return clusters.map((payments) => {
    const first = payments[0];
    const distinctUuids = new Set(payments.map((p) => p.offline_uuid).filter(Boolean));
    const totalDuplicatedAmount = Number(
      (first.amount_num * (payments.length - 1)).toFixed(2)
    );
    return {
      rental_id: first.rental_id,
      rental_group_uuid: first.rental_group_uuid || null,
      branch_id: first.branch_id || null,
      branch_invoice_number: first.branch_invoice_number ?? null,
      customer_name: first.customer_name || 'غير معروف',
      rental_status: first.rental_status || null,
      rental_paid_amount: Number(first.rental_paid_amount || 0),
      rental_remaining: Number(first.rental_remaining || 0),
      amount: first.amount_num,
      count: payments.length,
      potential_excess_amount: totalDuplicatedAmount,
      distinct_offline_uuids: distinctUuids.size,
      payments: payments.map((p) => ({
        id: p.id,
        rental_id: p.rental_id,
        amount: p.amount_num,
        payment_method: p.payment_method,
        payment_type: p.payment_type,
        payment_date: p.payment_date instanceof Date ? p.payment_date.toISOString() : p.payment_date,
        day_key: p.day_key,
        offline_uuid: p.offline_uuid || null,
        notes: p.notes || '',
      })),
    };
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let mode = '';
  let rows = [];
  let cleanup = null;

  try {
    if (opts.sqlitePath) {
      mode = `sqlite (${opts.sqlitePath})`;
      rows = await fetchPaymentsSqlite(opts.sqlitePath);
    } else {
      const loaded = await fetchPaymentsProjectDb();
      mode = loaded.mode;
      rows = loaded.rows;
      cleanup = loaded.cleanup;
    }

    if (opts.invoiceFilter) {
      rows = rows.filter(
        (r) =>
          String(r.branch_invoice_number ?? '') === opts.invoiceFilter ||
          String(r.rental_id ?? '') === opts.invoiceFilter
      );
    }

    const clusters = detectDuplicateClusters(rows, opts.daysWindow);
    const totalExcess = Number(
      clusters.reduce((sum, c) => sum + c.potential_excess_amount, 0).toFixed(2)
    );

    if (opts.asJson) {
      console.log(
        JSON.stringify(
          {
            mode,
            read_only: true,
            days_window: opts.daysWindow,
            invoice_filter: opts.invoiceFilter,
            scanned_payments: rows.length,
            duplicate_clusters_count: clusters.length,
            potential_excess_total: totalExcess,
            clusters,
          },
          null,
          2
        )
      );
      return;
    }

    console.log('================================================================');
    console.log('  فحص دفعات الإيجار المكررة (قراءة فقط / Read-Only Diagnostic)');
    console.log('================================================================');
    console.log(`المصدر / Source       : ${mode}`);
    console.log(`نافذة الأيام / Window  : <= ${opts.daysWindow} day(s)`);
    if (opts.invoiceFilter) {
      console.log(`فلتر الفاتورة / Filter : #${opts.invoiceFilter}`);
    }
    console.log(`إجمالي الدفعات المفحوصة : ${rows.length}`);
    console.log(`مجموعات التكرار المحتملة: ${clusters.length}`);
    console.log(`إجمالي المبالغ الزائدة المحتملة: ${totalExcess.toFixed(2)} ج.م`);
    console.log('----------------------------------------------------------------');

    if (clusters.length === 0) {
      console.log('لا توجد دفعات مكررة محتملة ضمن المعايير المحددة.');
      console.log('No potential duplicate rental_payments found.');
      return;
    }

    clusters.forEach((c, idx) => {
      const invLabel = c.branch_invoice_number != null ? `RENT#${c.branch_invoice_number}` : `ID#${c.rental_id}`;
      console.log(
        `\n[${idx + 1}] ${invLabel} (rental_id=${c.rental_id}, branch=${c.branch_id ?? '-'}) | العميل: ${c.customer_name}`
      );
      console.log(
        `    الحالة: ${c.rental_status ?? '-'} | المدفوع بالعقد: ${c.rental_paid_amount.toFixed(2)} | المتبقي بالعقد: ${c.rental_remaining.toFixed(2)}`
      );
      console.log(
        `    المبلغ المتكرر: ${c.amount.toFixed(2)} ج.م × ${c.count} مرات | زيادة محتملة: ${c.potential_excess_amount.toFixed(2)} ج.م`
      );
      for (const p of c.payments) {
        console.log(
          `      - payment_id=${p.id} | date=${p.payment_date || '-'} | method=${p.payment_method} | type=${p.payment_type} | uuid=${p.offline_uuid || 'NULL'} | notes="${p.notes}"`
        );
      }
    });

    console.log('\n----------------------------------------------------------------');
    console.log('ملاحظة: هذا السكريبت للقراءة فقط ولم يقم بحذف أو تعديل أي بيانات.');
    console.log('NOTE: Read-only report. No rows were modified or deleted.');
  } finally {
    if (cleanup) {
      try {
        await cleanup();
      } catch {}
    }
  }
}

main().catch((err) => {
  console.error('[find_duplicate_rental_payments] Error:', err.message);
  process.exit(1);
});
