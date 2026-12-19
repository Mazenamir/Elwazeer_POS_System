const fs = require('fs');
const path = require('path');
const db = require('./connection');
const config = require('../config/env');
const { DEFAULT_SETTINGS } = require('../../shared/constants/system');

async function runPostgresMigrations() {
  console.log('🔄 Checking PostgreSQL migrations...');

  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(100) PRIMARY KEY,
      applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  const { rows: appliedRows } = await db.query('SELECT version FROM schema_migrations');
  const appliedSet = new Set(appliedRows.map((r) => r.version));

  const migrationsDir = path.join(__dirname, 'migrations');
  const files = fs.readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    if (appliedSet.has(file)) {
      continue;
    }

    console.log(`⏳ Applying migration: ${file}...`);
    const sqlPath = path.join(migrationsDir, file);
    const sql = fs.readFileSync(sqlPath, 'utf8');

    await db.transaction(async (tx) => {
      await tx.query(sql);
      await tx.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
    });

    console.log(`✅ Applied migration: ${file}`);
  }

  // Ensure default system settings exist
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    await db.query(`
      INSERT INTO settings (key, value)
      VALUES ($1, $2)
      ON CONFLICT (key) DO NOTHING
    `, [key, value]);
  }

  // Seed initial branches & users into PostgreSQL if empty (e.g. fresh installation or CI runner)
  try {
    const { rows: branchRows } = await db.query('SELECT COUNT(*) as count FROM branches');
    if (Number(branchRows[0].count) === 0) {
      const seedFile = path.join(__dirname, 'branch_initial_seed.json');
      if (fs.existsSync(seedFile)) {
        const seedData = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
        if (Array.isArray(seedData.branches)) {
          for (const b of seedData.branches) {
            await db.query(`
              INSERT INTO branches (id, name, location, type, is_main_warehouse, phone, logo_url, invoice_logo_height, invoice_logo_spacing, invoice_logo_filter, invoice_logo_bg_enabled, invoice_logo_bg_start, invoice_logo_bg_end, allowed_gender)
              VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
              ON CONFLICT (id) DO NOTHING
            `, [
              b.id, b.name, b.location || null, b.type || null, Boolean(b.is_main_warehouse),
              b.phone || null, b.logo_url || null, b.invoice_logo_height || 160, b.invoice_logo_spacing || 8,
              b.invoice_logo_filter || 'black', Boolean(b.invoice_logo_bg_enabled),
              b.invoice_logo_bg_start || '#ffffff', b.invoice_logo_bg_end || '#ffffff',
              b.allowed_gender || 'both'
            ]);
          }
          await db.query("SELECT setval(pg_get_serial_sequence('branches', 'id'), COALESCE(MAX(id), 1)) FROM branches");
        }
        if (Array.isArray(seedData.users)) {
          for (const u of seedData.users) {
            const perms = typeof u.permissions === 'object' ? JSON.stringify(u.permissions) : (u.permissions || '[]');
            await db.query(`
              INSERT INTO users (id, username, password_hash, role, branch_id, permissions, employee_id)
              VALUES ($1, $2, $3, $4, $5, $6, $7)
              ON CONFLICT (id) DO NOTHING
            `, [u.id, u.username, u.password_hash, u.role, u.branch_id, perms, u.employee_id || null]);
          }
          await db.query("SELECT setval(pg_get_serial_sequence('users', 'id'), COALESCE(MAX(id), 1)) FROM users");
        }
        console.log(`🌱 Seeded initial branches & users into PostgreSQL.`);
      }
    }
  } catch (seedErr) {
    console.warn('Could not seed initial branches & users into PostgreSQL:', seedErr.message);
  }

  // Ensure all-branch access for admin, accountant, and accounting-titled accounts in PostgreSQL
  try {
    await db.query(`
      UPDATE users SET branch_scope = 'all' WHERE (
        role IN ('admin', 'accountant')
        OR LOWER(username) LIKE '%حسابات%'
        OR LOWER(username) LIKE '%hesabat%'
        OR LOWER(username) LIKE '%accountant%'
        OR LOWER(username) LIKE 'acct%'
      ) AND (branch_scope IS NULL OR branch_scope = 'single')
    `);
  } catch {}

  // Allow per-branch tailoring invoice numbers without global UNIQUE collision across branches
  try {
    await db.query('ALTER TABLE tailoring_orders DROP CONSTRAINT IF EXISTS tailoring_orders_invoice_number_key');
    await db.query('CREATE INDEX IF NOT EXISTS idx_tailoring_orders_branch_invoice ON tailoring_orders(branch_id, invoice_number)');
  } catch {}

  console.log('✨ All PostgreSQL migrations are up to date.');
}

async function runBranchSqliteMigrations(targetSqlite = null) {
  console.log('🔄 Initializing Branch SQLite schema...');
  const sqlite = targetSqlite || db.sqlite;
  if (!sqlite) return;

  // Execute baseline SQLite schema with WAL mode
  sqlite.exec(`
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS branches (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      location TEXT,
      type TEXT,
      is_main_warehouse INTEGER DEFAULT 0,
      phone TEXT,
      logo_url TEXT,
      invoice_logo_height INTEGER DEFAULT 160,
      invoice_logo_spacing INTEGER DEFAULT 8,
      invoice_logo_filter TEXT DEFAULT 'black',
      invoice_logo_bg_enabled INTEGER DEFAULT 0,
      invoice_logo_bg_start TEXT DEFAULT '#ffffff',
      invoice_logo_bg_end TEXT DEFAULT '#ffffff',
      allowed_gender TEXT DEFAULT 'both',
      rentals_enabled INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS suppliers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      code TEXT,
      initials TEXT,
      category TEXT,
      contact_person TEXT,
      phone TEXT,
      supply_type TEXT,
      last_supply_date TEXT,
      balance REAL DEFAULT 0,
      total_purchases REAL DEFAULT 0,
      notes TEXT,
      gender_category TEXT DEFAULT 'مشترك',
      is_active INTEGER DEFAULT 1,
      status TEXT DEFAULT 'active',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      initials TEXT,
      email TEXT,
      phone TEXT,
      national_id TEXT,
      join_date TEXT DEFAULT CURRENT_DATE,
      total_spent REAL DEFAULT 0,
      status TEXT DEFAULT 'نشط',
      branch_id INTEGER DEFAULT 1,
      is_active INTEGER DEFAULT 1,
      offline_uuid TEXT UNIQUE,
      pending_sync INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS inventory (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT,
      size_cut TEXT,
      color TEXT,
      barcode TEXT UNIQUE,
      stock_level INTEGER DEFAULT 0,
      min_stock_level INTEGER DEFAULT 5,
      preferred_supplier_id INTEGER,
      price REAL,
      cost_price REAL DEFAULT 0,
      image_url TEXT,
      is_deleted INTEGER DEFAULT 0,
      offline_uuid TEXT UNIQUE,
      pending_sync INTEGER DEFAULT 0,
      color_id INTEGER,
      size_id INTEGER,
      wholesale_price REAL DEFAULT 0,
      semi_wholesale_price REAL DEFAULT 0,
      gender TEXT DEFAULT 'both'
    );

    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER,
      seller_id INTEGER,
      order_date TEXT DEFAULT CURRENT_TIMESTAMP,
      total_amount REAL NOT NULL,
      paid_amount REAL DEFAULT 0,
      change_amount REAL DEFAULT 0,
      status TEXT DEFAULT 'completed',
      branch_id INTEGER DEFAULT 1,
      payment_method TEXT DEFAULT 'cash',
      total_cost_price REAL DEFAULT 0,
      profit REAL DEFAULT 0,
      invoice_discount REAL DEFAULT 0,
      invoice_discount_type TEXT DEFAULT 'amount',
      branch_invoice_number TEXT,
      cash_amount REAL DEFAULT 0,
      card_amount REAL DEFAULT 0,
      wallet_amount REAL DEFAULT 0,
      bank_transfer_amount REAL DEFAULT 0,
      payment_splits TEXT,
      offline_uuid TEXT UNIQUE,
      order_source TEXT DEFAULT 'pos',
      pending_sync INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER,
      inventory_id INTEGER,
      quantity INTEGER NOT NULL,
      price_at_time REAL NOT NULL,
      discount REAL DEFAULT 0,
      discount_type TEXT DEFAULT 'amount',
      size TEXT
    );

    CREATE TABLE IF NOT EXISTS returns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER,
      return_date TEXT DEFAULT CURRENT_TIMESTAMP,
      total_return_amount REAL NOT NULL,
      reason TEXT,
      seller_id INTEGER,
      branch_id INTEGER,
      refund_method TEXT DEFAULT 'cash',
      offline_uuid TEXT UNIQUE,
      pending_sync INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS return_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      return_id INTEGER,
      inventory_id INTEGER,
      quantity INTEGER NOT NULL,
      price_at_time REAL NOT NULL,
      size TEXT
    );

    CREATE TABLE IF NOT EXISTS rentals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER,
      inventory_id INTEGER,
      rental_inventory_id INTEGER,
      seller_id INTEGER,
      branch_id INTEGER,
      booking_date TEXT DEFAULT CURRENT_DATE,
      pickup_date TEXT NOT NULL,
      return_date TEXT NOT NULL,
      actual_return_date TEXT,
      total_price REAL NOT NULL,
      deposit_amount REAL DEFAULT 0,
      deposit REAL DEFAULT 0,
      paid_amount REAL DEFAULT 0,
      remaining_amount REAL DEFAULT 0,
      remaining REAL DEFAULT 0,
      status TEXT DEFAULT 'booked',
      notes TEXT,
      daily_fine REAL DEFAULT 50,
      fine_amount REAL DEFAULT 0,
      payment_method TEXT DEFAULT 'cash',
      national_id TEXT,
      id_card_guarantee INTEGER DEFAULT 0,
      sale_order_id INTEGER,
      offline_uuid TEXT UNIQUE,
      rental_group_uuid TEXT,
      pending_sync INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS rental_inventory (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT,
      size_cut TEXT,
      color TEXT,
      barcode TEXT UNIQUE,
      price REAL DEFAULT 0,
      image_url TEXT,
      is_deleted INTEGER DEFAULT 0,
      stock_level INTEGER DEFAULT 0,
      color_id INTEGER,
      size_id INTEGER,
      gender TEXT DEFAULT 'both'
    );

    CREATE TABLE IF NOT EXISTS employees (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      position TEXT,
      branch_id INTEGER,
      basic_salary REAL NOT NULL DEFAULT 0,
      phone TEXT,
      join_date TEXT DEFAULT CURRENT_DATE,
      shift_start TEXT,
      shift_end TEXT,
      commission_rate REAL DEFAULT 0,
      monthly_target REAL DEFAULT NULL,
      status TEXT DEFAULT 'active',
      offline_uuid TEXT UNIQUE
    );

    CREATE TABLE IF NOT EXISTS attendance (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER,
      date TEXT DEFAULT CURRENT_DATE,
      check_in TEXT,
      check_out TEXT,
      status TEXT DEFAULT 'present',
      notes TEXT,
      total_hours REAL DEFAULT 0,
      late_minutes INTEGER DEFAULT 0,
      early_departure_minutes INTEGER DEFAULT 0,
      overtime_minutes INTEGER DEFAULT 0,
      branch_id INTEGER,
      UNIQUE (employee_id, date)
    );

    CREATE TABLE IF NOT EXISTS employee_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER,
      type TEXT NOT NULL,
      amount REAL NOT NULL,
      transaction_date TEXT DEFAULT CURRENT_DATE,
      notes TEXT,
      offline_uuid TEXT UNIQUE,
      pending_sync INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      branch_id INTEGER,
      category TEXT NOT NULL,
      amount REAL NOT NULL,
      expense_date TEXT DEFAULT CURRENT_DATE,
      notes TEXT,
      offline_uuid TEXT UNIQUE,
      payment_method TEXT DEFAULT 'cash',
      created_by INTEGER,
      updated_by INTEGER,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      is_deleted INTEGER DEFAULT 0,
      deleted_by INTEGER,
      deleted_at TEXT,
      pending_sync INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS tailoring_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_number TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      customer_phone TEXT NOT NULL,
      product_description TEXT NOT NULL,
      measurements TEXT NOT NULL,
      total_amount REAL NOT NULL DEFAULT 0,
      paid_amount REAL NOT NULL DEFAULT 0,
      remaining_amount REAL NOT NULL DEFAULT 0,
      payment_method TEXT NOT NULL DEFAULT 'cash',
      status TEXT NOT NULL DEFAULT 'pending',
      order_date TEXT DEFAULT CURRENT_TIMESTAMP,
      delivery_date TEXT,
      due_date TEXT,
      notes TEXT,
      seller_id INTEGER,
      branch_id INTEGER,
      created_by INTEGER,
      offline_uuid TEXT UNIQUE,
      pending_sync INTEGER DEFAULT 1,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS tailoring_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tailoring_order_id INTEGER,
      amount REAL NOT NULL,
      branch_id INTEGER,
      payment_date TEXT DEFAULT CURRENT_TIMESTAMP,
      is_remainder INTEGER DEFAULT 0,
      payment_method TEXT DEFAULT 'cash',
      offline_uuid TEXT UNIQUE,
      pending_sync INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS order_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER,
      amount REAL NOT NULL,
      payment_method TEXT DEFAULT 'cash',
      payment_date TEXT DEFAULT CURRENT_TIMESTAMP,
      branch_id INTEGER,
      seller_id INTEGER,
      notes TEXT,
      offline_uuid TEXT UNIQUE,
      pending_sync INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS rental_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rental_id INTEGER,
      amount REAL NOT NULL,
      payment_method TEXT DEFAULT 'cash',
      payment_date TEXT DEFAULT CURRENT_TIMESTAMP,
      branch_id INTEGER,
      seller_id INTEGER,
      notes TEXT,
      offline_uuid TEXT UNIQUE,
      pending_sync INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS worn_products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_type TEXT NOT NULL,
      inventory_id INTEGER,
      rental_inventory_id INTEGER,
      branch_id INTEGER,
      quantity INTEGER NOT NULL,
      condition TEXT DEFAULT 'worn',
      reason TEXT,
      estimated_loss REAL DEFAULT 0,
      notes TEXT,
      reported_by INTEGER,
      occurred_at TEXT DEFAULT CURRENT_DATE,
      status TEXT DEFAULT 'reported',
      created_by INTEGER,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      offline_uuid TEXT UNIQUE,
      pending_sync INTEGER DEFAULT 1,
      color_name TEXT,
      size_name TEXT,
      sizes_data TEXT,
      deduct_stock INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS inventory_branches (
      inventory_id INTEGER,
      branch_id INTEGER,
      stock_level INTEGER DEFAULT 0,
      PRIMARY KEY (inventory_id, branch_id)
    );

    CREATE TABLE IF NOT EXISTS rental_inventory_branches (
      rental_inventory_id INTEGER,
      branch_id INTEGER,
      stock_level INTEGER DEFAULT 0,
      PRIMARY KEY (rental_inventory_id, branch_id)
    );

    CREATE TABLE IF NOT EXISTS stock_transfers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inventory_id INTEGER,
      inventory_type TEXT DEFAULT 'sales',
      rental_inventory_id INTEGER,
      from_branch_id INTEGER,
      to_branch_id INTEGER,
      quantity INTEGER NOT NULL,
      transfer_date TEXT DEFAULT CURRENT_TIMESTAMP,
      status TEXT DEFAULT 'completed',
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      sizes_data TEXT,
      created_by INTEGER,
      sender_id INTEGER,
      received_by INTEGER,
      sender_name TEXT,
      received_by_name TEXT,
      created_by_name TEXT,
      notes TEXT,
      priority TEXT DEFAULT 'normal'
    );

    CREATE TABLE IF NOT EXISTS notification_reads (
      notification_id TEXT PRIMARY KEY,
      user_id INTEGER,
      read_at TEXT DEFAULT CURRENT_TIMESTAMP,
      is_dismissed INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS branch_heartbeats (
      branch_id INTEGER PRIMARY KEY,
      last_seen_at TEXT DEFAULT CURRENT_TIMESTAMP,
      is_online INTEGER DEFAULT 1,
      meta TEXT
    );

    CREATE TABLE IF NOT EXISTS supply_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      supplier_id INTEGER,
      inventory_id INTEGER,
      branch_id INTEGER DEFAULT 1,
      quantity INTEGER NOT NULL,
      supply_date TEXT DEFAULT CURRENT_DATE,
      cost_price REAL NOT NULL,
      notes TEXT,
      purchase_batch_id TEXT
    );

    CREATE TABLE IF NOT EXISTS supplier_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      supplier_id INTEGER,
      branch_id INTEGER,
      transaction_type TEXT NOT NULL,
      amount REAL NOT NULL,
      payment_method TEXT DEFAULT 'cash',
      paid_from_drawer INTEGER DEFAULT 1,
      transaction_date TEXT DEFAULT CURRENT_TIMESTAMP,
      notes TEXT,
      purchase_batch_id TEXT
    );

    CREATE TABLE IF NOT EXISTS alterations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER,
      customer_id INTEGER,
      branch_id INTEGER,
      description TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      due_date TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      inventory_id INTEGER
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT DEFAULT 'branch_user',
      branch_id INTEGER,
      permissions TEXT DEFAULT '[]',
      employee_id INTEGER,
      full_name TEXT,
      branch_scope TEXT DEFAULT 'single',
      branch_ids TEXT DEFAULT '[]',
      token_version INTEGER DEFAULT 1,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      username TEXT,
      action TEXT NOT NULL,
      resource_type TEXT,
      resource_id TEXT,
      branch_id INTEGER,
      outcome TEXT DEFAULT 'success',
      details TEXT,
      ip_address TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sync_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      operation_uuid TEXT UNIQUE NOT NULL,
      entity_type TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_id INTEGER,
      branch_id INTEGER,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      synced_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sync_queue_status_attempts ON sync_queue(status, attempts);
    CREATE INDEX IF NOT EXISTS idx_sync_queue_created_at ON sync_queue(created_at DESC);
  `);

  // Seed default system settings into SQLite
  const insertSetting = sqlite.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    insertSetting.run(key, value);
  }

  try {
    sqlite.exec("ALTER TABLE users ADD COLUMN full_name TEXT");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE users ADD COLUMN branch_scope TEXT DEFAULT 'single'");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE users ADD COLUMN branch_ids TEXT DEFAULT '[]'");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE users ADD COLUMN token_version INTEGER DEFAULT 1");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE users ADD COLUMN created_at TEXT DEFAULT CURRENT_TIMESTAMP");
  } catch {}
  try {
    sqlite.exec("UPDATE users SET branch_scope = 'all' WHERE (role = 'admin' OR role = 'accountant' OR LOWER(username) LIKE '%حسابات%' OR LOWER(username) LIKE '%hesabat%' OR LOWER(username) LIKE '%accountant%' OR LOWER(username) LIKE 'acct%') AND (branch_scope IS NULL OR branch_scope = 'single')");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE branches ADD COLUMN rentals_enabled INTEGER DEFAULT 1");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE branches ADD COLUMN allowed_gender TEXT DEFAULT 'both'");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE inventory ADD COLUMN color_id INTEGER");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE inventory ADD COLUMN size_id INTEGER");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE inventory ADD COLUMN wholesale_price REAL DEFAULT 0");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE inventory ADD COLUMN semi_wholesale_price REAL DEFAULT 0");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE inventory ADD COLUMN gender TEXT DEFAULT 'both'");
  } catch {}

  try {
    sqlite.exec("ALTER TABLE rental_inventory ADD COLUMN color_id INTEGER");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE rental_inventory ADD COLUMN size_id INTEGER");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE rental_inventory ADD COLUMN gender TEXT DEFAULT 'both'");
  } catch {}

  try {
    sqlite.exec("ALTER TABLE rentals ADD COLUMN deposit REAL DEFAULT 0");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE rentals ADD COLUMN remaining REAL DEFAULT 0");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE rentals ADD COLUMN national_id TEXT");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE rentals ADD COLUMN id_card_guarantee INTEGER DEFAULT 0");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE rentals ADD COLUMN sale_order_id INTEGER");
  } catch {}

  try {
    sqlite.exec("ALTER TABLE tailoring_orders ADD COLUMN due_date TEXT");
  } catch {}
  try {
    sqlite.exec("UPDATE tailoring_orders SET due_date = delivery_date WHERE due_date IS NULL AND delivery_date IS NOT NULL");
  } catch {}

  // Migrate legacy tailoring_orders if invoice_number has single-column UNIQUE constraint
  try {
    const tailTableDef = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='tailoring_orders'").get();
    if (tailTableDef && tailTableDef.sql && /invoice_number\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(tailTableDef.sql)) {
      sqlite.exec(`
        PRAGMA foreign_keys = OFF;
        CREATE TABLE tailoring_orders_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          invoice_number TEXT NOT NULL,
          customer_name TEXT NOT NULL,
          customer_phone TEXT NOT NULL,
          product_description TEXT NOT NULL,
          measurements TEXT NOT NULL,
          total_amount REAL NOT NULL DEFAULT 0,
          paid_amount REAL NOT NULL DEFAULT 0,
          remaining_amount REAL NOT NULL DEFAULT 0,
          payment_method TEXT NOT NULL DEFAULT 'cash',
          status TEXT NOT NULL DEFAULT 'pending',
          order_date TEXT DEFAULT CURRENT_TIMESTAMP,
          delivery_date TEXT,
          due_date TEXT,
          notes TEXT,
          seller_id INTEGER,
          branch_id INTEGER,
          created_by INTEGER,
          offline_uuid TEXT UNIQUE,
          pending_sync INTEGER DEFAULT 1,
          created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        INSERT OR IGNORE INTO tailoring_orders_new (
          id, invoice_number, customer_name, customer_phone, product_description, measurements,
          total_amount, paid_amount, remaining_amount, payment_method, status, order_date,
          delivery_date, due_date, notes, seller_id, branch_id, created_by, offline_uuid, pending_sync, created_at
        )
        SELECT
          id, invoice_number, customer_name, customer_phone, product_description, measurements,
          total_amount, paid_amount, remaining_amount, payment_method, status, order_date,
          delivery_date, due_date, notes, seller_id, branch_id, created_by, offline_uuid, pending_sync, created_at
        FROM tailoring_orders;
        DROP TABLE tailoring_orders;
        ALTER TABLE tailoring_orders_new RENAME TO tailoring_orders;
        CREATE INDEX IF NOT EXISTS idx_tailoring_orders_branch_inv ON tailoring_orders(branch_id, invoice_number);
        PRAGMA foreign_keys = ON;
      `);
    } else {
      sqlite.exec("CREATE INDEX IF NOT EXISTS idx_tailoring_orders_branch_inv ON tailoring_orders(branch_id, invoice_number)");
    }
  } catch (err) {
    console.warn('Error migrating tailoring_orders unique index in SQLite:', err.message);
  }

  try {
    sqlite.exec("ALTER TABLE suppliers ADD COLUMN code TEXT");
  } catch {}

  try {
    sqlite.exec(`
      UPDATE rentals SET deposit = deposit_amount WHERE deposit IS NULL AND deposit_amount > 0;
      UPDATE rentals SET remaining = remaining_amount WHERE remaining IS NULL AND remaining_amount > 0;
    `);
  } catch {}

  try {
    sqlite.exec("UPDATE branches SET allowed_gender = 'men', type = 'men' WHERE id IN (2, 3, 4, 5, 6, 7, 8, 9)");
    sqlite.exec("UPDATE branches SET allowed_gender = 'women', type = 'women', rentals_enabled = 1 WHERE id = 10");
    sqlite.exec("UPDATE branches SET allowed_gender = 'both' WHERE id = 1");
  } catch {}
  // Missing columns migration across tables for full branch parity
  try { sqlite.exec("ALTER TABLE rentals ADD COLUMN is_prepared INTEGER DEFAULT 0"); } catch {}
  try { sqlite.exec("ALTER TABLE rentals ADD COLUMN prepared_at TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE rentals ADD COLUMN prepared_by INTEGER"); } catch {}
  try { sqlite.exec("ALTER TABLE rentals ADD COLUMN prep_notes TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE rentals ADD COLUMN branch_invoice_number INTEGER"); } catch {}
  try { sqlite.exec("CREATE INDEX IF NOT EXISTS idx_rentals_branch_invoice_number ON rentals(branch_id, branch_invoice_number)"); } catch {}

  // Backfill branch_invoice_number in SQLite for rentals missing it
  try {
    const missingRentals = sqlite.prepare(`
      SELECT COALESCE(branch_id, 1) AS b_id, COALESCE(rental_group_uuid, CAST(id AS TEXT)) AS grp_key, MIN(id) AS min_id
      FROM rentals
      WHERE branch_invoice_number IS NULL
      GROUP BY COALESCE(branch_id, 1), COALESCE(rental_group_uuid, CAST(id AS TEXT))
      ORDER BY b_id ASC, min_id ASC
    `).all();
    if (missingRentals.length > 0) {
      const maxRows = sqlite.prepare(`
        SELECT COALESCE(branch_id, 1) AS b_id, COALESCE(MAX(branch_invoice_number), 0) AS max_no
        FROM rentals
        GROUP BY COALESCE(branch_id, 1)
      `).all();
      const maxByBranch = new Map(maxRows.map((r) => [Number(r.b_id), Number(r.max_no || 0)]));
      const updStmt = sqlite.prepare(`
        UPDATE rentals
        SET branch_invoice_number = ?
        WHERE branch_invoice_number IS NULL
          AND COALESCE(branch_id, 1) = ?
          AND COALESCE(rental_group_uuid, CAST(id AS TEXT)) = ?
      `);
      for (const row of missingRentals) {
        const bId = Number(row.b_id);
        const nextNo = (maxByBranch.get(bId) || 0) + 1;
        maxByBranch.set(bId, nextNo);
        updStmt.run(nextNo, bId, row.grp_key);
      }
    }
  } catch (err) {
    console.warn('Could not backfill rentals.branch_invoice_number in SQLite:', err.message);
  }

  // Employee branch transfer history table in SQLite
  try {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS employee_branch_transfers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id INTEGER NOT NULL,
        from_branch_id INTEGER,
        to_branch_id INTEGER NOT NULL,
        effective_date TEXT NOT NULL DEFAULT CURRENT_DATE,
        notes TEXT,
        transferred_by INTEGER,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_emp_branch_transfers_emp_date ON employee_branch_transfers(employee_id, effective_date DESC);
    `);
  } catch (err) {
    console.warn('Could not create employee_branch_transfers table in SQLite:', err.message);
  }

  // Backfill customers.total_spent in SQLite to include non-cancelled rentals not converted to sales
  try {
    sqlite.exec(`
      UPDATE customers
      SET total_spent = MAX(
        COALESCE(total_spent, 0),
        COALESCE((
          SELECT SUM(COALESCE(o.total_amount, 0))
          FROM orders o
          WHERE o.customer_id = customers.id
            AND COALESCE(o.status, 'completed') NOT IN ('cancelled', 'canceled', 'returned')
        ), 0)
        +
        COALESCE((
          SELECT SUM(COALESCE(r.total_price, 0) + COALESCE(r.fine_amount, 0))
          FROM rentals r
          WHERE r.customer_id = customers.id
            AND COALESCE(r.status, 'booked') != 'cancelled'
            AND r.sale_order_id IS NULL
        ), 0)
      )
      WHERE EXISTS (
        SELECT 1 FROM rentals r
        WHERE r.customer_id = customers.id
          AND COALESCE(r.status, 'booked') != 'cancelled'
          AND r.sale_order_id IS NULL
      );
    `);
  } catch (err) {
    console.warn('Could not backfill customers.total_spent in SQLite:', err.message);
  }

  try { sqlite.exec("ALTER TABLE branches ADD COLUMN cashier_footer TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE branches ADD COLUMN rental_footer TEXT"); } catch {}

  try { sqlite.exec("ALTER TABLE order_items ADD COLUMN size TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE order_items ADD COLUMN color TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE return_items ADD COLUMN size TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE return_items ADD COLUMN color TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE rental_payments ADD COLUMN payment_type TEXT DEFAULT 'settlement'"); } catch {}
  try { sqlite.exec("ALTER TABLE rental_payments ADD COLUMN offline_uuid TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE customers ADD COLUMN wallet_balance REAL DEFAULT 0"); } catch {}
  try { sqlite.exec("ALTER TABLE employees ADD COLUMN join_date TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE employees ADD COLUMN offline_uuid TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE employees ADD COLUMN branch_scope TEXT DEFAULT 'single'"); } catch {}
  try { sqlite.exec("ALTER TABLE employees ADD COLUMN branch_ids TEXT DEFAULT '[]'"); } catch {}
  try { sqlite.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_offline_uuid ON employees (offline_uuid) WHERE offline_uuid IS NOT NULL"); } catch {}
  try { sqlite.exec("ALTER TABLE return_items ADD COLUMN discount REAL DEFAULT 0"); } catch {}
  try { sqlite.exec("ALTER TABLE return_items ADD COLUMN discount_type TEXT DEFAULT 'amount'"); } catch {}

  try { sqlite.exec("ALTER TABLE suppliers ADD COLUMN extra_phone TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE suppliers ADD COLUMN email TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE suppliers ADD COLUMN address TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE suppliers ADD COLUMN city TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE suppliers ADD COLUMN country TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE suppliers ADD COLUMN supplier_type TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE suppliers ADD COLUMN company_name TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE suppliers ADD COLUMN tax_id TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE suppliers ADD COLUMN payment_method TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE suppliers ADD COLUMN payment_terms TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE suppliers ADD COLUMN currency TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE suppliers ADD COLUMN moq INTEGER"); } catch {}
  try { sqlite.exec("ALTER TABLE suppliers ADD COLUMN lead_time INTEGER"); } catch {}
  try { sqlite.exec("ALTER TABLE suppliers ADD COLUMN rating REAL"); } catch {}
  try { sqlite.exec("ALTER TABLE suppliers ADD COLUMN total_paid REAL DEFAULT 0"); } catch {}
  try { sqlite.exec("ALTER TABLE suppliers ADD COLUMN purchase_count INTEGER DEFAULT 0"); } catch {}
  try { sqlite.exec("ALTER TABLE suppliers ADD COLUMN logo_url TEXT"); } catch {}

  try { sqlite.exec("ALTER TABLE supply_records ADD COLUMN supplier_transaction_id INTEGER"); } catch {}

  try { sqlite.exec("ALTER TABLE worn_products ADD COLUMN occurred_at TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE worn_products ADD COLUMN reported_by INTEGER"); } catch {}
  try { sqlite.exec("ALTER TABLE worn_products ADD COLUMN status TEXT DEFAULT 'pending'"); } catch {}
  try { sqlite.exec("ALTER TABLE worn_products ADD COLUMN color_name TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE worn_products ADD COLUMN size_name TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE worn_products ADD COLUMN sizes_data TEXT"); } catch {}
  try { sqlite.exec("ALTER TABLE worn_products ADD COLUMN deduct_stock INTEGER DEFAULT 1"); } catch {}

  try { sqlite.exec("ALTER TABLE customers ADD COLUMN is_active INTEGER DEFAULT 1"); } catch {}
  try { sqlite.exec("ALTER TABLE customers ADD COLUMN wallet_balance REAL DEFAULT 0"); } catch {}

  try { sqlite.exec("ALTER TABLE stock_transfers ADD COLUMN updated_at TEXT"); } catch {}


  // Update existing menswear categories from 'both' to 'men' so women branch (Branch 10) does not see them
  try {
    sqlite.exec(`
      UPDATE inventory 
      SET gender = 'men' 
      WHERE (gender IS NULL OR gender = 'both') 
        AND (
          category LIKE '%SUIT%' 
          OR category LIKE '%suit%' 
          OR category LIKE '%بدل%' 
          OR category IN ('بنطلون', 'قميص', 'قمصان', 'تيشيرت', 'ترنج', 'WALLET', 'KIDS')
        );
    `);
  } catch {}

  function syncBranchUserPermissionsAndScopes(sqliteDb) {
    try {
      sqliteDb.prepare("UPDATE users SET branch_id = 1 WHERE branch_id IS NULL AND role != 'admin'").run();
      const allBranchUsers = sqliteDb.prepare("SELECT id, username, role, permissions, branch_id, branch_scope, branch_ids FROM users").all();
      const requiredBranchPerms = [
        'Dashboard.html',
        'index.html',
        'Barcodes.html',
        'Customers.html',
        'Suppliers.html',
        'Alterations.html',
        'Tailoring.html',
        'Expenses.html',
        'Reports.html',
        'Employees.html',
        'WornProducts.html',
        'Rentals.html',
        'RentalInventory.html',
        'inventory_admin',
      ];

      for (const u of allBranchUsers) {
        if (u.role === 'admin' || u.role === 'accountant' || /^(acct|hesabat|accountant|حسابات)/i.test(u.username || '')) {
          if (u.branch_scope !== 'all') {
            sqliteDb.prepare("UPDATE users SET branch_scope = 'all' WHERE id = ?").run(u.id);
          }
          if (u.role === 'admin') continue;
        }
        let perms = [];
        try {
          perms = JSON.parse(u.permissions || '[]');
        } catch {
          perms = [];
        }
        // Only seed default branch permissions if user has an empty permission set
        if (perms.length === 0) {
          for (const p of requiredBranchPerms) {
            if (!perms.includes(p)) perms.push(p);
          }
        }

        let bScope = u.branch_scope || 'single';
        let bIds = u.branch_ids || '[]';
        if (u.username === 'دمنهور' && (!u.branch_scope || u.branch_scope === 'single')) {
          bScope = 'selected';
          bIds = '[9, 10]';
        }

        sqliteDb.prepare(`
          UPDATE users 
          SET branch_scope = ?, 
              branch_ids = ?,
              permissions = ?
          WHERE id = ?
        `).run(bScope, bIds, JSON.stringify(perms), u.id);
      }
    } catch (err) {
      console.warn('Error updating all branch users in SQLite:', err.message);
    }
  }

  syncBranchUserPermissionsAndScopes(sqlite);

  try {
    sqlite.exec("ALTER TABLE orders ADD COLUMN branch_invoice_number TEXT");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE orders ADD COLUMN invoice_discount REAL DEFAULT 0");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE orders ADD COLUMN invoice_discount_type TEXT DEFAULT 'amount'");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE orders ADD COLUMN cash_amount REAL DEFAULT 0");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE orders ADD COLUMN card_amount REAL DEFAULT 0");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE orders ADD COLUMN wallet_amount REAL DEFAULT 0");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE orders ADD COLUMN bank_transfer_amount REAL DEFAULT 0");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE orders ADD COLUMN payment_splits TEXT");
  } catch {}

  try {
    sqlite.exec("ALTER TABLE supplier_transactions ADD COLUMN payment_method TEXT DEFAULT 'cash'");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE supplier_transactions ADD COLUMN paid_from_drawer INTEGER DEFAULT 1");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE supplier_transactions ADD COLUMN branch_id INTEGER");
  } catch {}

  try {
    sqlite.exec(`
      UPDATE orders
      SET cash_amount = MAX(0, paid_amount - COALESCE(change_amount, 0))
      WHERE (payment_method IN ('cash', 'نقدي', 'كاش') OR payment_method IS NULL)
        AND (cash_amount IS NULL OR cash_amount = 0)
        AND paid_amount > 0
    `);
    sqlite.exec(`
      UPDATE orders
      SET card_amount = paid_amount
      WHERE payment_method IN ('card', 'visa', 'فيزا', 'بطاقة')
        AND (card_amount IS NULL OR card_amount = 0)
        AND paid_amount > 0
    `);
    sqlite.exec(`
      UPDATE orders
      SET wallet_amount = paid_amount
      WHERE payment_method IN ('wallet', 'mobile_wallet', 'فودافون كاش', 'محفظة')
        AND (wallet_amount IS NULL OR wallet_amount = 0)
        AND paid_amount > 0
    `);
    sqlite.exec(`
      UPDATE orders
      SET bank_transfer_amount = paid_amount
      WHERE payment_method IN ('bank_transfer', 'bank', 'transfer', 'انستاباي', 'instapay', 'تحويل بنكي', 'تحويل')
        AND (bank_transfer_amount IS NULL OR bank_transfer_amount = 0)
        AND paid_amount > 0
    `);
  } catch {}

  try {
    sqlite.exec("ALTER TABLE expenses ADD COLUMN payment_method TEXT DEFAULT 'cash'");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE expenses ADD COLUMN created_by INTEGER");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE expenses ADD COLUMN updated_by INTEGER");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE expenses ADD COLUMN created_at TEXT DEFAULT CURRENT_TIMESTAMP");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE expenses ADD COLUMN updated_at TEXT DEFAULT CURRENT_TIMESTAMP");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE expenses ADD COLUMN is_deleted INTEGER DEFAULT 0");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE expenses ADD COLUMN deleted_by INTEGER");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE expenses ADD COLUMN deleted_at TEXT");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE notification_reads ADD COLUMN is_dismissed INTEGER DEFAULT 0");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE rentals ADD COLUMN cash_amount REAL DEFAULT 0");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE rentals ADD COLUMN card_amount REAL DEFAULT 0");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE rentals ADD COLUMN wallet_amount REAL DEFAULT 0");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE rentals ADD COLUMN bank_transfer_amount REAL DEFAULT 0");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE rentals ADD COLUMN payment_splits TEXT");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE rentals ADD COLUMN custom_items TEXT");
  } catch {}
  try {
    sqlite.exec("ALTER TABLE tailoring_payments ADD COLUMN payment_method TEXT DEFAULT 'cash'");
  } catch {}

  try {
    sqlite.exec("ALTER TABLE suppliers ADD COLUMN created_at TEXT");
  } catch {}
  try {
    sqlite.exec("UPDATE suppliers SET created_at = datetime('now') WHERE created_at IS NULL");
  } catch {}
  try {
    sqlite.exec("CREATE INDEX IF NOT EXISTS idx_suppliers_created_at ON suppliers(created_at DESC)");
  } catch {}

  try {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS colors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS sizes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS inventory_sizes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        inventory_id INTEGER NOT NULL,
        size_id INTEGER,
        size_name TEXT NOT NULL,
        color_name TEXT DEFAULT '',
        barcode TEXT,
        stock_level INTEGER DEFAULT 0,
        branch_id INTEGER DEFAULT 1,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_sizes_unique 
        ON inventory_sizes (inventory_id, LOWER(TRIM(size_name)), LOWER(TRIM(COALESCE(color_name, ''))), COALESCE(branch_id, 1));
    CREATE TABLE IF NOT EXISTS sync_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      operation_uuid TEXT UNIQUE NOT NULL,
      entity_type TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_id INTEGER,
      branch_id INTEGER,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      synced_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_sync_queue_status_attempts ON sync_queue(status, attempts);
    CREATE INDEX IF NOT EXISTS idx_sync_queue_created_at ON sync_queue(created_at DESC);
  `);
  } catch (e) {
    console.warn('Error ensuring auxiliary SQLite tables:', e.message);
  }

  // Migrate legacy inventory_sizes if it has the single-color UNIQUE constraint
  try {
    const tableDef = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='inventory_sizes'").get();
    if (tableDef && tableDef.sql && tableDef.sql.includes('UNIQUE(inventory_id, size_name, branch_id)')) {
      const cols = sqlite.prepare("PRAGMA table_info('inventory_sizes')").all().map((c) => c.name);
      const hasColor = cols.includes('color_name');
      const hasBarcode = cols.includes('barcode');
      const selectColor = hasColor ? "COALESCE(color_name, '')" : "''";
      const selectBarcode = hasBarcode ? "barcode" : "NULL";

      sqlite.exec(`
        CREATE TABLE inventory_sizes_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          inventory_id INTEGER NOT NULL,
          size_id INTEGER,
          size_name TEXT NOT NULL,
          color_name TEXT DEFAULT '',
          barcode TEXT,
          stock_level INTEGER DEFAULT 0,
          branch_id INTEGER DEFAULT 1,
          created_at TEXT DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        INSERT OR IGNORE INTO inventory_sizes_new (id, inventory_id, size_id, size_name, color_name, barcode, stock_level, branch_id, created_at, updated_at)
        SELECT id, inventory_id, size_id, size_name, ${selectColor}, ${selectBarcode}, stock_level, branch_id, created_at, updated_at
        FROM inventory_sizes;
        DROP TABLE inventory_sizes;
        ALTER TABLE inventory_sizes_new RENAME TO inventory_sizes;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_sizes_unique 
          ON inventory_sizes (inventory_id, LOWER(TRIM(size_name)), LOWER(TRIM(COALESCE(color_name, ''))), COALESCE(branch_id, 1));
      `);
    }
  } catch (err) {
    console.warn('Error migrating legacy inventory_sizes in SQLite:', err.message);
  }

  try {
    sqlite.exec('ALTER TABLE inventory_sizes ADD COLUMN color_name TEXT');
  } catch {}
  try {
    sqlite.exec('ALTER TABLE inventory_sizes ADD COLUMN barcode TEXT');
  } catch {}
  try {
    sqlite.exec('ALTER TABLE inventory_sizes ADD COLUMN branch_id INTEGER DEFAULT 1');
  } catch {}
  try {
    sqlite.exec('ALTER TABLE inventory_sizes ADD COLUMN created_at TEXT DEFAULT CURRENT_TIMESTAMP');
  } catch {}
  try {
    sqlite.exec('ALTER TABLE inventory_sizes ADD COLUMN updated_at TEXT DEFAULT CURRENT_TIMESTAMP');
  } catch {}
  try {
    sqlite.exec('CREATE INDEX IF NOT EXISTS idx_inventory_sizes_barcode ON inventory_sizes(barcode)');
    sqlite.exec('CREATE INDEX IF NOT EXISTS idx_inventory_barcode ON inventory(barcode)');
    sqlite.exec('CREATE INDEX IF NOT EXISTS idx_inventory_sizes_inv_branch ON inventory_sizes(inventory_id, branch_id)');
    sqlite.exec('CREATE INDEX IF NOT EXISTS idx_inventory_branches_branch_inv ON inventory_branches(branch_id, inventory_id)');
    sqlite.exec('CREATE INDEX IF NOT EXISTS idx_inventory_lower_trim_name ON inventory(LOWER(TRIM(name)))');
  } catch {}
  try {
    sqlite.exec(`
      UPDATE inventory_sizes
      SET color_name = (SELECT color FROM inventory WHERE inventory.id = inventory_sizes.inventory_id)
      WHERE color_name IS NULL OR TRIM(color_name) = ''
    `);
  } catch {}
  // Reconcile SQLite inventory_branches stock_level when inventory_sizes has positive stock
  try {
    sqlite.exec(`
      INSERT INTO inventory_branches (inventory_id, branch_id, stock_level)
      SELECT isz.inventory_id, COALESCE(isz.branch_id, 1), SUM(MAX(COALESCE(isz.stock_level, 0), 0))
      FROM inventory_sizes isz
      GROUP BY isz.inventory_id, COALESCE(isz.branch_id, 1)
      HAVING SUM(MAX(COALESCE(isz.stock_level, 0), 0)) > 0
      ON CONFLICT (inventory_id, branch_id)
      DO UPDATE SET stock_level = MAX(COALESCE(inventory_branches.stock_level, 0), excluded.stock_level)
      WHERE COALESCE(inventory_branches.stock_level, 0) < excluded.stock_level;

      UPDATE inventory
      SET stock_level = MAX(
        COALESCE(stock_level, 0),
        COALESCE((SELECT SUM(MAX(COALESCE(ib.stock_level, 0), 0)) FROM inventory_branches ib WHERE ib.inventory_id = inventory.id), 0)
      )
      WHERE EXISTS (SELECT 1 FROM inventory_branches ib WHERE ib.inventory_id = inventory.id AND ib.stock_level > 0);
    `);
  } catch (err) {
    console.warn('Could not reconcile inventory_branches from inventory_sizes in SQLite:', err.message);
  }
  try {
    sqlite.exec('ALTER TABLE stock_transfers ADD COLUMN sizes_data TEXT');
  } catch {}
  try { sqlite.exec('ALTER TABLE stock_transfers ADD COLUMN created_by INTEGER'); } catch {}
  try { sqlite.exec('ALTER TABLE stock_transfers ADD COLUMN sender_id INTEGER'); } catch {}
  try { sqlite.exec('ALTER TABLE stock_transfers ADD COLUMN received_by INTEGER'); } catch {}
  try { sqlite.exec('ALTER TABLE stock_transfers ADD COLUMN sender_name TEXT'); } catch {}
  try { sqlite.exec('ALTER TABLE stock_transfers ADD COLUMN received_by_name TEXT'); } catch {}
  try { sqlite.exec('ALTER TABLE stock_transfers ADD COLUMN created_by_name TEXT'); } catch {}
  try { sqlite.exec('ALTER TABLE stock_transfers ADD COLUMN notes TEXT'); } catch {}
  try { sqlite.exec("ALTER TABLE stock_transfers ADD COLUMN priority TEXT DEFAULT 'normal'"); } catch {}
  try { sqlite.exec('ALTER TABLE stock_transfers ADD COLUMN offline_uuid TEXT'); } catch {}
  try { sqlite.exec("ALTER TABLE stock_transfers ADD COLUMN inventory_type TEXT DEFAULT 'sales'"); } catch {}
  try { sqlite.exec('ALTER TABLE stock_transfers ADD COLUMN rental_inventory_id INTEGER'); } catch {}
  try { sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_stock_transfers_offline_uuid ON stock_transfers(offline_uuid) WHERE offline_uuid IS NOT NULL'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_stock_transfers_rental_inv ON stock_transfers(rental_inventory_id) WHERE rental_inventory_id IS NOT NULL'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_stock_transfers_status_from_date ON stock_transfers(status, from_branch_id, transfer_date DESC)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_stock_transfers_status_to_date ON stock_transfers(status, to_branch_id, transfer_date DESC)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_stock_transfers_date_id ON stock_transfers(transfer_date DESC, id DESC)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_stock_transfers_inv_status ON stock_transfers(inventory_id, status)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_stock_transfers_updated_at ON stock_transfers(updated_at DESC)'); } catch {}
  try { sqlite.exec('ALTER TABLE alterations ADD COLUMN offline_uuid TEXT'); } catch {}
  try { sqlite.exec('ALTER TABLE alterations ADD COLUMN order_item_id INTEGER'); } catch {}
  try { sqlite.exec('ALTER TABLE alterations ADD COLUMN product_size TEXT'); } catch {}
  try { sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_alterations_offline_uuid ON alterations(offline_uuid) WHERE offline_uuid IS NOT NULL'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_alterations_order_id ON alterations(order_id)'); } catch {}
  try { sqlite.exec('CREATE INDEX IF NOT EXISTS idx_alterations_branch_created ON alterations(branch_id, created_at DESC)'); } catch {}
  try { sqlite.exec('ALTER TABLE returns ADD COLUMN refund_method TEXT DEFAULT \'cash\''); } catch {}
  try { sqlite.exec('ALTER TABLE rentals ADD COLUMN actual_pickup_date TEXT'); } catch {}
  try { sqlite.exec('ALTER TABLE customers ADD COLUMN wallet_balance REAL DEFAULT 0'); } catch {}
  try { sqlite.exec('ALTER TABLE orders ADD COLUMN customer_credit_amount REAL DEFAULT 0'); } catch {}
  try { sqlite.exec('ALTER TABLE orders ADD COLUMN wallet_overpayment_amount REAL DEFAULT 0'); } catch {}
  try { sqlite.exec('ALTER TABLE rentals ADD COLUMN customer_credit_amount REAL DEFAULT 0'); } catch {}
  try { sqlite.exec('ALTER TABLE rentals ADD COLUMN wallet_overpayment_amount REAL DEFAULT 0'); } catch {}
  try {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS customer_wallet_transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        type TEXT NOT NULL,
        direction TEXT NOT NULL,
        amount REAL NOT NULL,
        balance_before REAL DEFAULT 0,
        balance_after REAL DEFAULT 0,
        payment_method TEXT DEFAULT 'cash',
        reference_type TEXT,
        reference_id INTEGER,
        reference_uuid TEXT,
        branch_id INTEGER,
        created_by INTEGER,
        notes TEXT,
        offline_uuid TEXT UNIQUE,
        pending_sync INTEGER DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_cwt_customer_date ON customer_wallet_transactions(customer_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_cwt_branch_date ON customer_wallet_transactions(branch_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_cwt_reference ON customer_wallet_transactions(reference_type, reference_id);
    `);
  } catch (err) {
    console.warn('Could not create customer_wallet_transactions table in SQLite:', err.message);
  }
  try { sqlite.exec('ALTER TABLE employees ADD COLUMN end_date TEXT'); } catch {}
  try { sqlite.exec('ALTER TABLE employees ADD COLUMN commission_rate REAL DEFAULT 0'); } catch {}
  try { sqlite.exec('ALTER TABLE employees ADD COLUMN monthly_target REAL DEFAULT NULL'); } catch {}
  try { sqlite.exec("ALTER TABLE employee_transactions ADD COLUMN payment_method TEXT DEFAULT 'cash'"); } catch {}
  try { sqlite.exec('ALTER TABLE employee_transactions ADD COLUMN paid_from_drawer INTEGER DEFAULT 0'); } catch {}
  try { sqlite.exec('ALTER TABLE employee_transactions ADD COLUMN branch_id INTEGER'); } catch {}
  try { sqlite.exec('ALTER TABLE attendance ADD COLUMN branch_id INTEGER'); } catch {}

  try {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS employee_payroll_adjustments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id INTEGER NOT NULL,
        month TEXT NOT NULL,
        basic_salary_override REAL,
        work_days REAL,
        allowed_leave_days REAL,
        include_unused_leave_payout INTEGER,
        unused_leave_amount_override REAL,
        required_hours REAL,
        overtime_amount_override REAL,
        delay_deduction_override REAL,
        absent_days_override REAL,
        leave_days_override REAL,
        half_days_override REAL,
        penalty_days REAL DEFAULT 0,
        manual_deductions_override REAL,
        manual_bonuses_override REAL,
        commissions REAL DEFAULT 0,
        transportation_allowance REAL DEFAULT 0,
        old_advances REAL DEFAULT 0,
        previous_dues REAL DEFAULT 0,
        external_debts REAL DEFAULT 0,
        notes TEXT,
        updated_by INTEGER,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        offline_uuid TEXT UNIQUE,
        pending_sync INTEGER DEFAULT 0,
        UNIQUE (employee_id, month)
      );
      CREATE INDEX IF NOT EXISTS idx_emp_payroll_adj_month ON employee_payroll_adjustments(month);
      CREATE INDEX IF NOT EXISTS idx_emp_payroll_adj_employee_month ON employee_payroll_adjustments(employee_id, month);
    `);
    try {
      sqlite.exec('ALTER TABLE employee_payroll_adjustments ADD COLUMN basic_salary_override REAL');
    } catch {}
  } catch (err) {
    console.warn('Could not create employee_payroll_adjustments table in SQLite:', err.message);
  }

  // Seed initial users & branches into branch SQLite if empty
  try {
    const userCount = sqlite.prepare('SELECT COUNT(*) as count FROM users').get()?.count || 0;
    if (userCount === 0) {
      const seedFile = path.join(__dirname, 'branch_initial_seed.json');
      if (fs.existsSync(seedFile)) {
        const seedData = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
        if (Array.isArray(seedData.users)) {
          const insertUser = sqlite.prepare(`
            INSERT OR REPLACE INTO users (id, username, password_hash, role, branch_id, permissions, employee_id, branch_scope, branch_ids)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          for (const u of seedData.users) {
            const perms = typeof u.permissions === 'object' ? JSON.stringify(u.permissions) : (u.permissions || '[]');
            let bScope = u.branch_scope || ((u.role === 'admin' || u.role === 'accountant' || /^(acct|hesabat|accountant|حسابات)/i.test(u.username || '')) ? 'all' : 'single');
            let bIds = Array.isArray(u.branch_ids) ? JSON.stringify(u.branch_ids) : (u.branch_ids || '[]');
            if (u.username === 'دمنهور' && (!u.branch_scope || u.branch_scope === 'single')) {
              bScope = 'selected';
              bIds = '[9, 10]';
            }
            insertUser.run(u.id, u.username, u.password_hash, u.role, u.branch_id, perms, u.employee_id || null, bScope, bIds);
          }
          console.log(`🌱 Seeded ${seedData.users.length} initial users into branch SQLite.`);
        }
        if (Array.isArray(seedData.branches)) {
          const insertBranch = sqlite.prepare(`
            INSERT OR REPLACE INTO branches (id, name, location, type, is_main_warehouse, phone, logo_url, invoice_logo_height, invoice_logo_spacing, invoice_logo_filter, invoice_logo_bg_enabled, invoice_logo_bg_start, invoice_logo_bg_end, allowed_gender)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          for (const b of seedData.branches) {
            insertBranch.run(
              b.id, b.name, b.location || null, b.type || null, b.is_main_warehouse ? 1 : 0,
              b.phone || null, b.logo_url || null, b.invoice_logo_height || 160, b.invoice_logo_spacing || 8,
              b.invoice_logo_filter || 'black', b.invoice_logo_bg_enabled ? 1 : 0,
              b.invoice_logo_bg_start || '#ffffff', b.invoice_logo_bg_end || '#ffffff',
              b.allowed_gender || 'both'
            );
          }
        }
      }
    }
  } catch (err) {
    console.warn('Could not seed initial users into SQLite:', err.message);
  }
  syncBranchUserPermissionsAndScopes(sqlite);

  // Always ensure clean static logo URLs for standard branches in SQLite
  try {
    sqlite.exec(`
      UPDATE branches SET logo_url = '/logos/app-icon.png' WHERE id = 1;
      UPDATE branches SET logo_url = '/logos/Antalya logo.png' WHERE id = 2;
      UPDATE branches SET logo_url = '/logos/elwazer.png' WHERE id = 3;
      UPDATE branches SET logo_url = '/logos/men.png' WHERE id IN (4, 5, 6, 7, 8, 9);
      UPDATE branches SET logo_url = '/logos/women.png' WHERE id = 10;
    `);
  } catch (err) {
    console.warn('Could not update static branch logos in SQLite:', err.message);
  }

  // Auto-heal any stuck sync operations in SQLite sync_queue with foreign key issues
  try {
    const brokenOps = sqlite.prepare(`
      SELECT id, status, payload FROM sync_queue
      WHERE (entity_type IN ('product', 'inventory') OR last_error LIKE '%inventory_size_id_fkey%' OR last_error LIKE '%foreign key%')
        AND status IN ('failed', 'dead_letter')
    `).all();
    for (const row of brokenOps) {
      try {
        let p = JSON.parse(row.payload);
        if (p && (p.size_id !== null || p.color_id !== null)) {
          p.size_id = null;
          p.color_id = null;
        }
        sqlite.prepare("UPDATE sync_queue SET payload = ?, status = 'pending', attempts = 0, last_error = NULL WHERE id = ?").run(JSON.stringify(p), row.id);
      } catch {}
    }
  } catch {}

  console.log('✨ Branch SQLite schema initialized successfully.');
}

async function runMigrations() {
  if (config.IS_BRANCH_MODE) {
    await runBranchSqliteMigrations();
  } else {
    await runPostgresMigrations();
  }
}

module.exports = {
  runMigrations,
  runBranchSqliteMigrations,
};
