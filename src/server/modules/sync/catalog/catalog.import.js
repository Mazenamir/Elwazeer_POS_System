const db = require('../../../database/connection');
const config = require('../../../config/env');
const offlineStore = require('../offline.store');
const { fetchWithTimeout, normalizeArabicName, parseSyncBool } = require('../sync.utils');
const { state } = require('../sync.state');

async function importCatalogIntoBranch(catalog, targetSqlite = null, options = {}) {
  const { fullReset = false, expectedResetToken = null } = options || {};
  const baseSqlite = targetSqlite || db.sqlite;
  if (!baseSqlite) {
    return { ok: false, message: 'SQLite database instance not available' };
  }

  const executeImport = (activeSqlite) => {
    const sqlite = activeSqlite;

    // Check for Central Server Reset token during catalog import (atomic inside import transaction)
    const serverResetToken = expectedResetToken || catalog.system_reset_token || (Array.isArray(catalog.settings) ? catalog.settings.find((s) => s.key === 'system_reset_token')?.value : null);
    let shouldResetLocal = Boolean(fullReset);
    if (!shouldResetLocal && serverResetToken && serverResetToken !== 'initial') {
      let localResetToken = null;
      try {
        const tokenRow = sqlite.prepare("SELECT value FROM settings WHERE key = 'system_reset_token'").get();
        localResetToken = tokenRow?.value || null;
      } catch {}
      if (localResetToken !== serverResetToken) {
        shouldResetLocal = true;
      }
    }

    if (shouldResetLocal) {
      console.warn(`[Sync] Atomic branch reset during catalog import (server token: ${serverResetToken}). Resetting local tables...`);
      const tablesToWipe = [
        'orders', 'order_items', 'order_payments', 'returns', 'return_items',
        'rentals', 'rental_payments', 'tailoring_orders', 'tailoring_payments', 'alterations',
        'expenses', 'attendance', 'employee_payroll_adjustments', 'employee_transactions', 'stock_transfers',
        'supplier_transactions', 'supply_records', 'worn_products', 'customer_wallet_transactions', 'sync_queue', 'notification_reads',
        ...(fullReset ? [
          'inventory_branches', 'inventory_sizes', 'inventory',
          'rental_inventory_branches', 'rental_inventory',
          'customers', 'suppliers', 'employees',
        ] : []),
      ];
      for (const t of tablesToWipe) {
        try { sqlite.exec(`DELETE FROM ${t};`); } catch {}
      }
      if (fullReset) {
        try { sqlite.exec("DELETE FROM users WHERE role != 'admin';"); } catch {}
      }
      try {
        const quoted = tablesToWipe.map((t) => `'${t}'`).join(', ');
        sqlite.exec(`DELETE FROM sqlite_sequence WHERE name IN (${quoted});`);
      } catch {}
      if (serverResetToken) {
        try {
          sqlite.prepare("INSERT INTO settings (key, value) VALUES ('system_reset_token', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(serverResetToken);
        } catch {}
      }
    }

    // Preload all pending sync_queue & offlineStore entries ONCE per import (replaces 16 redundant queries)
    const pendingByEntityType = new Map();
    const getOrCreateBucket = (type) => {
      let bucket = pendingByEntityType.get(type);
      if (!bucket) {
        bucket = { ids: new Set(), uuids: new Set(), groupUuids: new Set() };
        pendingByEntityType.set(type, bucket);
      }
      return bucket;
    };
    try {
      const allPendingRows = sqlite.prepare(
        "SELECT entity_type, entity_id, payload FROM sync_queue WHERE status IN ('pending', 'processing', 'retry', 'failed', 'dead_letter')"
      ).all();
      for (const r of allPendingRows) {
        if (!r.entity_type) continue;
        const bucket = getOrCreateBucket(r.entity_type);
        if (r.entity_id) bucket.ids.add(Number(r.entity_id));
        try {
          const p = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
          if (p?.id) bucket.ids.add(Number(p.id));
          if (p?.rental_id) bucket.ids.add(Number(p.rental_id));
          if (Array.isArray(p?.rental_ids)) {
            for (const rid of p.rental_ids) {
              if (rid) bucket.ids.add(Number(rid));
            }
          }
          if (p?.offline_uuid) bucket.uuids.add(String(p.offline_uuid));
          if (p?.rental_offline_uuid) bucket.uuids.add(String(p.rental_offline_uuid));
          if (p?.order?.offline_uuid) bucket.uuids.add(String(p.order.offline_uuid));
          if (p?.rental?.offline_uuid) bucket.uuids.add(String(p.rental.offline_uuid));
          if (p?.rental_group_uuid) bucket.groupUuids.add(String(p.rental_group_uuid));
          if (p?.rental?.rental_group_uuid) bucket.groupUuids.add(String(p.rental.rental_group_uuid));
          if (p?.operation_uuid) bucket.uuids.add(String(p.operation_uuid));
        } catch {}
      }
    } catch {}
    try {
      const localOps = offlineStore.pending(1000) || [];
      for (const op of localOps) {
        if (!op.entity_type) continue;
        const bucket = getOrCreateBucket(op.entity_type);
        const p = op.payload || {};
        if (p?.id) bucket.ids.add(Number(p.id));
        if (p?.rental_id) bucket.ids.add(Number(p.rental_id));
        if (Array.isArray(p?.rental_ids)) {
          for (const rid of p.rental_ids) {
            if (rid) bucket.ids.add(Number(rid));
          }
        }
        if (p?.offline_uuid) bucket.uuids.add(String(p.offline_uuid));
        if (p?.rental_offline_uuid) bucket.uuids.add(String(p.rental_offline_uuid));
        if (p?.rental_group_uuid) bucket.groupUuids.add(String(p.rental_group_uuid));
        if (p?.rental?.rental_group_uuid) bucket.groupUuids.add(String(p.rental.rental_group_uuid));
        if (op.operation_uuid) bucket.uuids.add(String(op.operation_uuid));
      }
    } catch {}

    const getPendingSyncTracker = (entityTypes) => {
      const ids = new Set();
      const uuids = new Set();
      const groupUuids = new Set();
      const typesList = Array.isArray(entityTypes) ? entityTypes : [entityTypes];
      for (const t of typesList) {
        const bucket = pendingByEntityType.get(t);
        if (!bucket) continue;
        for (const id of bucket.ids) ids.add(id);
        for (const u of bucket.uuids) uuids.add(u);
        if (bucket.groupUuids) {
          for (const gu of bucket.groupUuids) groupUuids.add(gu);
        }
      }
      return { ids, uuids, groupUuids };
    };

    const ensuredColsCache = new Map();
    const ensureCol = (table, column, typeDef) => {
      try {
        let colsSet = ensuredColsCache.get(table);
        if (!colsSet) {
          colsSet = new Set(sqlite.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name.toLowerCase()));
          ensuredColsCache.set(table, colsSet);
        }
        const colLower = column.toLowerCase();
        if (!colsSet.has(colLower)) {
          sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${typeDef}`);
          colsSet.add(colLower);
        }
      } catch {}
    };

    // 1. Users
    if (Array.isArray(catalog.users)) {
      ensureCol('users', 'token_version', 'INTEGER DEFAULT 1');
      let pendingUserIds = new Set();
      let pendingUsernames = new Set();
      try {
        const pendingRows = sqlite.prepare("SELECT entity_id, payload FROM sync_queue WHERE entity_type = 'user' AND status IN ('pending', 'processing')").all();
        for (const r of pendingRows) {
          if (r.entity_id) pendingUserIds.add(Number(r.entity_id));
          try {
            const p = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
            if (p?.id) pendingUserIds.add(Number(p.id));
            if (p?.username) pendingUsernames.add(String(p.username));
          } catch {}
        }
      } catch {}

      let authServiceMod = null;
      try { authServiceMod = require('../../auth/auth.service'); } catch {}
      const findUserPwdStmt = sqlite.prepare('SELECT password_hash FROM users WHERE id = ?');
      const cleanStaleUserStmt = sqlite.prepare("DELETE FROM users WHERE username = ? AND id != ?");
      const uStmt = sqlite.prepare(`
        INSERT INTO users (id, username, password_hash, role, branch_id, permissions, employee_id, full_name, branch_scope, branch_ids, token_version)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          username = excluded.username,
          password_hash = CASE
            WHEN excluded.password_hash IS NOT NULL AND excluded.password_hash != '' THEN excluded.password_hash
            ELSE users.password_hash
          END,
          role = excluded.role,
          branch_id = excluded.branch_id,
          permissions = excluded.permissions,
          employee_id = excluded.employee_id,
          full_name = COALESCE(excluded.full_name, users.full_name),
          branch_scope = COALESCE(excluded.branch_scope, users.branch_scope),
          branch_ids = COALESCE(excluded.branch_ids, users.branch_ids),
          token_version = COALESCE(excluded.token_version, users.token_version)
      `);
      for (const u of catalog.users) {
        if (pendingUserIds.has(Number(u.id)) || pendingUsernames.has(String(u.username))) continue;
        cleanStaleUserStmt.run(u.username, u.id);
        let perms = [];
        try {
          perms = typeof u.permissions === 'string' ? JSON.parse(u.permissions) : (u.permissions || []);
        } catch {
          perms = [];
        }

        const isAllScopeRole = u.role === 'admin' || u.role === 'accountant' || /^(acct|hesabat|accountant|حسابات)/i.test(u.username || '');
        let bScope = isAllScopeRole ? 'all' : (u.branch_scope || 'single');
        let bIds = typeof u.branch_ids === 'object' ? JSON.stringify(u.branch_ids) : (u.branch_ids || '[]');
        if (u.username === 'دمنهور' && (!u.branch_scope || u.branch_scope === 'single')) {
          bScope = 'selected';
          bIds = '[9, 10]';
        }

        let pwdHash = (u.password_hash !== null && u.password_hash !== undefined && u.password_hash !== '')
          ? u.password_hash
          : null;
        if (!pwdHash) {
          const existingUser = findUserPwdStmt.get(u.id);
          pwdHash = existingUser?.password_hash || '$2b$10$temporarySanitizedUserPasswordHashFallback00000000000000000';
        }

        uStmt.run(u.id, u.username, pwdHash, u.role, (u.branch_id !== undefined && u.branch_id !== null) ? u.branch_id : null, JSON.stringify(perms), u.employee_id || null, u.full_name || null, bScope, bIds, Number(u.token_version || 1));
        if (typeof authServiceMod?.invalidateUserCache === 'function') {
          try { authServiceMod.invalidateUserCache(u.id); } catch {}
        }
      }

      // Reconcile and purge deleted users from SQLite
      // If a non-admin user exists in SQLite but is not in catalog.users and has no pending sync, delete them
      try {
        const validServerUserIds = new Set(catalog.users.map((u) => Number(u.id)));
        const allLocalUsers = sqlite.prepare("SELECT id, username FROM users WHERE role != 'admin'").all();
        const deleteUserStmt = sqlite.prepare("DELETE FROM users WHERE id = ?");
        for (const lu of allLocalUsers) {
          if (!validServerUserIds.has(Number(lu.id)) && !pendingUserIds.has(Number(lu.id)) && !pendingUsernames.has(String(lu.username))) {
            deleteUserStmt.run(lu.id);
            try {
              const authService = require('../../auth/auth.service');
              authService.revokeUserId(lu.id);
            } catch {}
            console.log(`[Sync] Pruned deleted user #${lu.id} (${lu.username}) from branch SQLite (deleted on server)`);
          }
        }
      } catch (userReconcileErr) {
        console.warn('[Sync] User reconcile warning:', userReconcileErr.message);
      }
      try {
        const authService = require('../../auth/auth.service');
        if (typeof authService.invalidateUserCache === 'function') {
          authService.invalidateUserCache();
        }
      } catch {}
    }

    // 2. Branches
    if (Array.isArray(catalog.branches)) {
      let pendingBranchIds = new Set();
      try {
        const pendingRows = sqlite.prepare("SELECT entity_id, branch_id FROM sync_queue WHERE entity_type = 'branch' AND status IN ('pending', 'processing', 'retry')").all();
        for (const r of pendingRows) {
          if (r.entity_id) pendingBranchIds.add(Number(r.entity_id));
          if (r.branch_id) pendingBranchIds.add(Number(r.branch_id));
        }
      } catch {}

      const bStmt = sqlite.prepare(`
        INSERT INTO branches (id, name, location, type, is_main_warehouse, phone, logo_url, invoice_logo_height, invoice_logo_spacing, invoice_logo_filter, invoice_logo_bg_enabled, invoice_logo_bg_start, invoice_logo_bg_end, allowed_gender, rentals_enabled, cashier_footer, rental_footer)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          location = excluded.location,
          type = excluded.type,
          is_main_warehouse = excluded.is_main_warehouse,
          phone = excluded.phone,
          logo_url = excluded.logo_url,
          invoice_logo_height = excluded.invoice_logo_height,
          invoice_logo_spacing = excluded.invoice_logo_spacing,
          invoice_logo_filter = excluded.invoice_logo_filter,
          invoice_logo_bg_enabled = excluded.invoice_logo_bg_enabled,
          invoice_logo_bg_start = excluded.invoice_logo_bg_start,
          invoice_logo_bg_end = excluded.invoice_logo_bg_end,
          allowed_gender = excluded.allowed_gender,
          rentals_enabled = excluded.rentals_enabled,
          cashier_footer = COALESCE(excluded.cashier_footer, branches.cashier_footer),
          rental_footer = COALESCE(excluded.rental_footer, branches.rental_footer)
      `);
      for (const b of catalog.branches) {
        if (pendingBranchIds.has(Number(b.id))) continue;
        let gender = b.allowed_gender || 'both';
        if ([2, 3, 4, 5, 6, 7, 8, 9].includes(Number(b.id))) gender = 'men';
        if (Number(b.id) === 10) gender = 'women';
        bStmt.run(
          b.id, b.name, b.location || null, b.type || null, b.is_main_warehouse ? 1 : 0,
          b.phone || null, b.logo_url || null, b.invoice_logo_height || 160, b.invoice_logo_spacing || 8,
          b.invoice_logo_filter || 'black', b.invoice_logo_bg_enabled ? 1 : 0,
          b.invoice_logo_bg_start || '#ffffff', b.invoice_logo_bg_end || '#ffffff',
          gender,
          b.rentals_enabled !== undefined ? (b.rentals_enabled ? 1 : 0) : 1,
          b.cashier_footer || null,
          b.rental_footer || null
        );
      }
    }

    // 3. Settings
    if (Array.isArray(catalog.settings)) {
      let pendingSettingKeys = new Set();
      try {
        const pendingRows = sqlite.prepare("SELECT payload FROM sync_queue WHERE entity_type = 'settings' AND status IN ('pending', 'processing', 'retry')").all();
        for (const r of pendingRows) {
          try {
            const p = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
            if (p?.key) pendingSettingKeys.add(String(p.key));
            if (p?.base_key) pendingSettingKeys.add(String(p.base_key));
          } catch {}
        }
      } catch {}

      const sStmt = sqlite.prepare(`
        INSERT INTO settings (key, value)
        VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = CASE
          WHEN excluded.key LIKE '%_password_hash' AND (excluded.value IS NULL OR excluded.value = '') THEN settings.value
          ELSE excluded.value
        END
      `);
      for (const s of catalog.settings) {
        if (s.key && pendingSettingKeys.has(String(s.key))) continue;
        if (s.key && s.key.endsWith('_password_hash') && (s.value === null || s.value === undefined || s.value === '')) {
          continue;
        }
        sStmt.run(s.key, s.value);
      }
    }

    // 4. Inventory
    if (Array.isArray(catalog.inventory)) {
      // Gather all unsynced local product creations BEFORE upserting
      // so catalog pulls NEVER overwrite or soft-delete locally created products awaiting sync or retry.
      const pendingCreationIds = new Set();
      const pendingCreationBarcodes = new Set();
      try {
        const pendingRows = sqlite.prepare(
          "SELECT entity_id, payload FROM sync_queue WHERE entity_type IN ('product', 'inventory') AND action = 'create' AND status IN ('pending', 'processing', 'retry', 'failed', 'dead_letter')"
        ).all();
        for (const r of pendingRows) {
          if (r.entity_id) pendingCreationIds.add(Number(r.entity_id));
          if (r.payload) {
            try {
              const p = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
              if (p?.barcode && String(p.barcode).trim()) {
                pendingCreationBarcodes.add(String(p.barcode).trim());
              }
            } catch {}
          }
        }
      } catch {}

      const findStaleBarcodeStmt = sqlite.prepare("SELECT id FROM inventory WHERE barcode = ? AND id != ? AND barcode IS NOT NULL AND barcode != ''");
      const findLocalInvByIdStmt = sqlite.prepare('SELECT id, name, barcode FROM inventory WHERE id = ?');
      const invStmt = sqlite.prepare(`
        INSERT INTO inventory (id, name, category, size_cut, color, barcode, stock_level, min_stock_level, preferred_supplier_id, price, cost_price, image_url, is_deleted, color_id, size_id, wholesale_price, semi_wholesale_price, gender)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          category = excluded.category,
          size_cut = excluded.size_cut,
          color = excluded.color,
          barcode = excluded.barcode,
          stock_level = excluded.stock_level,
          min_stock_level = excluded.min_stock_level,
          preferred_supplier_id = excluded.preferred_supplier_id,
          price = excluded.price,
          cost_price = excluded.cost_price,
          image_url = excluded.image_url,
          is_deleted = excluded.is_deleted,
          color_id = excluded.color_id,
          size_id = excluded.size_id,
          wholesale_price = excluded.wholesale_price,
          semi_wholesale_price = excluded.semi_wholesale_price,
          gender = excluded.gender
      `);
      for (const i of catalog.inventory) {
        if (pendingCreationIds.has(Number(i.id))) {
          const localRow = findLocalInvByIdStmt.get(i.id);
          const localBc = String(localRow?.barcode || '').trim();
          const incBc = String(i.barcode || '').trim();
          const sameItem = localRow && (
            (localBc && incBc && localBc === incBc) ||
            (!localBc && !incBc && normalizeArabicName(localRow.name) === normalizeArabicName(i.name))
          );
          if (localRow && !sameItem) continue;
        }
        if (i.barcode) {
          const dupInvs = findStaleBarcodeStmt.all(i.barcode, i.id);
          for (const dupInv of dupInvs) {
            if (pendingCreationIds.has(Number(dupInv.id))) continue;
            try { sqlite.prepare('UPDATE order_items SET inventory_id = ? WHERE inventory_id = ?').run(i.id, dupInv.id); } catch {}
            try { sqlite.prepare('UPDATE return_items SET inventory_id = ? WHERE inventory_id = ?').run(i.id, dupInv.id); } catch {}
            try { sqlite.prepare('UPDATE supply_records SET inventory_id = ? WHERE inventory_id = ?').run(i.id, dupInv.id); } catch {}
            try { sqlite.prepare('UPDATE stock_transfers SET inventory_id = ? WHERE inventory_id = ?').run(i.id, dupInv.id); } catch {}
            try { sqlite.prepare('UPDATE worn_products SET inventory_id = ? WHERE inventory_id = ?').run(i.id, dupInv.id); } catch {}
            try { sqlite.prepare('UPDATE alterations SET inventory_id = ? WHERE inventory_id = ?').run(i.id, dupInv.id); } catch {}
            try { sqlite.prepare('DELETE FROM inventory_branches WHERE inventory_id = ?').run(dupInv.id); } catch {}
            try { sqlite.prepare('DELETE FROM inventory_sizes WHERE inventory_id = ?').run(dupInv.id); } catch {}
            sqlite.prepare('DELETE FROM inventory WHERE id = ?').run(dupInv.id);
          }
        }
        invStmt.run(
          i.id, i.name, i.category || null, i.size_cut || null, i.color || null,
          i.barcode || null, i.stock_level || 0, i.min_stock_level || 5,
          i.preferred_supplier_id || null, i.price || 0, i.cost_price || 0,
          i.image_url || null, i.is_deleted ? 1 : 0,
          i.color_id || null, i.size_id || null, i.wholesale_price || 0, i.semi_wholesale_price || 0, i.gender || 'both'
        );
      }

      // Explicit deleted IDs from server
      if (Array.isArray(catalog.deleted_inventory_ids) && catalog.deleted_inventory_ids.length > 0) {
        const delStmt = sqlite.prepare('UPDATE inventory SET is_deleted = 1 WHERE id = ?');
        for (const delId of catalog.deleted_inventory_ids) {
          if (!pendingCreationIds.has(Number(delId))) {
            delStmt.run(delId);
          }
        }
      }

      // Reconcile items omitted/removed from server catalog:
      // Any inventory in branch SQLite that is NOT in incoming catalog
      // and NOT a locally created unsynced item in sync_queue should be marked deleted!
      try {
        const incomingIds = new Set(catalog.inventory.map((i) => Number(i.id)));
        const incomingBarcodes = new Set(catalog.inventory.map((i) => String(i.barcode || '').trim()).filter(Boolean));

        const allLocalItems = sqlite.prepare("SELECT id, barcode FROM inventory WHERE is_deleted = 0").all();
        const markDeletedStmt = sqlite.prepare("UPDATE inventory SET is_deleted = 1 WHERE id = ?");
        for (const item of allLocalItems) {
          const cleanBc = String(item.barcode || '').trim();
          const hasMatchingBarcode = cleanBc && incomingBarcodes.has(cleanBc);
          const isPendingLocal = pendingCreationIds.has(Number(item.id)) || (cleanBc && pendingCreationBarcodes.has(cleanBc));
          if (!incomingIds.has(Number(item.id)) && !isPendingLocal && !hasMatchingBarcode) {
            markDeletedStmt.run(item.id);
          }
        }
      } catch (reconcileErr) {
        console.warn('[Sync] Inventory reconcile warning:', reconcileErr.message);
      }
    }

    // 5. Inventory Branches
    if (Array.isArray(catalog.inventory_branches)) {
      const ibStmt = sqlite.prepare(`
        INSERT INTO inventory_branches (inventory_id, branch_id, stock_level)
        VALUES (?, ?, ?)
        ON CONFLICT(inventory_id, branch_id) DO UPDATE SET stock_level = excluded.stock_level
      `);
      for (const ib of catalog.inventory_branches) {
        ibStmt.run(ib.inventory_id, ib.branch_id, ib.stock_level || 0);
      }
    }

    // 6. Rental Inventory
    if (Array.isArray(catalog.rental_inventory)) {
      // Gather all unsynced local rental creations BEFORE upserting (including failed / dead_letter)
      const pendingRentalCreationIds = new Set();
      const pendingRentalCreationBarcodes = new Set();
      try {
        const pendingRows = sqlite.prepare(
          "SELECT entity_id, payload FROM sync_queue WHERE entity_type = 'rental_inventory' AND action IN ('create', 'update', 'transfer_from_sales') AND status IN ('pending', 'processing', 'retry', 'failed', 'dead_letter')"
        ).all();
        for (const r of pendingRows) {
          if (r.entity_id) pendingRentalCreationIds.add(Number(r.entity_id));
          if (r.payload) {
            try {
              const p = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
              if (p?.barcode && String(p.barcode).trim()) {
                pendingRentalCreationBarcodes.add(String(p.barcode).trim());
              }
            } catch {}
          }
        }
      } catch {}

      const cleanStaleRentalBarcodeStmt = sqlite.prepare("DELETE FROM rental_inventory WHERE barcode = ? AND id != ? AND barcode IS NOT NULL AND barcode != ''");
      const findLocalRentalInvByIdStmt = sqlite.prepare('SELECT id, name, barcode FROM rental_inventory WHERE id = ?');
      const riStmt = sqlite.prepare(`
        INSERT INTO rental_inventory (id, name, category, size_cut, color, barcode, price, image_url, is_deleted, stock_level, color_id, size_id, gender)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          category = excluded.category,
          size_cut = excluded.size_cut,
          color = excluded.color,
          barcode = excluded.barcode,
          price = excluded.price,
          image_url = excluded.image_url,
          is_deleted = excluded.is_deleted,
          stock_level = excluded.stock_level,
          color_id = excluded.color_id,
          size_id = excluded.size_id,
          gender = excluded.gender
      `);
      for (const ri of catalog.rental_inventory) {
        if (pendingRentalCreationIds.has(Number(ri.id))) {
          const localRow = findLocalRentalInvByIdStmt.get(ri.id);
          const localBc = String(localRow?.barcode || '').trim();
          const incBc = String(ri.barcode || '').trim();
          const sameItem = localRow && (
            (localBc && incBc && localBc === incBc) ||
            (!localBc && !incBc && normalizeArabicName(localRow.name) === normalizeArabicName(ri.name))
          );
          if (localRow && !sameItem) continue;
        }
        if (ri.barcode) cleanStaleRentalBarcodeStmt.run(ri.barcode, ri.id);
        riStmt.run(
          ri.id, ri.name, ri.category || null, ri.size_cut || null, ri.color || null,
          ri.barcode || null, ri.price || 0, ri.image_url || null, ri.is_deleted ? 1 : 0, ri.stock_level || 0,
          ri.color_id || null, ri.size_id || null, ri.gender || 'both'
        );
      }

      // Explicit deleted rental IDs from server
      if (Array.isArray(catalog.deleted_rental_ids) && catalog.deleted_rental_ids.length > 0) {
        const delRentalStmt = sqlite.prepare('UPDATE rental_inventory SET is_deleted = 1 WHERE id = ?');
        for (const delId of catalog.deleted_rental_ids) {
          if (!pendingRentalCreationIds.has(Number(delId))) {
            delRentalStmt.run(delId);
          }
        }
      }

      // Reconcile rental inventory omitted/removed from server catalog:
      try {
        const incomingRentalIds = new Set(catalog.rental_inventory.map((r) => Number(r.id)));
        const incomingRentalBarcodes = new Set(catalog.rental_inventory.map((r) => String(r.barcode || '').trim()).filter(Boolean));

        const allLocalRentals = sqlite.prepare("SELECT id, barcode FROM rental_inventory WHERE is_deleted = 0").all();
        const markRentalDeletedStmt = sqlite.prepare("UPDATE rental_inventory SET is_deleted = 1 WHERE id = ?");
        for (const item of allLocalRentals) {
          const cleanBc = String(item.barcode || '').trim();
          const hasMatchingBarcode = cleanBc && incomingRentalBarcodes.has(cleanBc);
          const isPendingLocal = pendingRentalCreationIds.has(Number(item.id)) || (cleanBc && pendingRentalCreationBarcodes.has(cleanBc));
          if (!incomingRentalIds.has(Number(item.id)) && !isPendingLocal && !hasMatchingBarcode) {
            markRentalDeletedStmt.run(item.id);
          }
        }
      } catch (reconcileErr) {
        console.warn('[Sync] Rental inventory reconcile warning:', reconcileErr.message);
      }
    }

    // 7. Rental Inventory Branches
    if (Array.isArray(catalog.rental_inventory_branches)) {
      const ribStmt = sqlite.prepare(`
        INSERT INTO rental_inventory_branches (rental_inventory_id, branch_id, stock_level)
        VALUES (?, ?, ?)
        ON CONFLICT(rental_inventory_id, branch_id) DO UPDATE SET stock_level = excluded.stock_level
      `);
      for (const rib of catalog.rental_inventory_branches) {
        ribStmt.run(rib.rental_inventory_id, rib.branch_id, rib.stock_level || 0);
      }
    }

    // 8. Colors & Sizes
    if (Array.isArray(catalog.colors)) {
      const cleanDupColorStmt = sqlite.prepare('DELETE FROM colors WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND id != ?');
      const cStmt = sqlite.prepare('INSERT INTO colors (id, name) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name');
      for (const c of catalog.colors) {
        if (c.name) cleanDupColorStmt.run(c.name, c.id);
        cStmt.run(c.id, c.name);
      }
    }
    if (Array.isArray(catalog.sizes)) {
      const cleanDupSizeStmt = sqlite.prepare('DELETE FROM sizes WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND id != ?');
      const sStmt = sqlite.prepare('INSERT INTO sizes (id, name) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name');
      for (const s of catalog.sizes) {
        if (s.name) cleanDupSizeStmt.run(s.name, s.id);
        sStmt.run(s.id, s.name);
      }
    }
    if (Array.isArray(catalog.inventory_sizes)) {
      try { sqlite.exec('ALTER TABLE inventory_sizes ADD COLUMN color_name TEXT'); } catch {}
      try { sqlite.exec('ALTER TABLE inventory_sizes ADD COLUMN barcode TEXT'); } catch {}

      const findStmt = sqlite.prepare(`
        SELECT id FROM inventory_sizes
        WHERE inventory_id = ?
          AND LOWER(TRIM(size_name)) = LOWER(TRIM(?))
          AND LOWER(TRIM(COALESCE(color_name, ''))) = LOWER(TRIM(?))
          AND (branch_id = ? OR (? = 1 AND branch_id IS NULL))
        LIMIT 1
      `);
      const updateStmt = sqlite.prepare(`
        UPDATE inventory_sizes
        SET stock_level = ?, barcode = COALESCE(?, barcode), size_id = COALESCE(?, size_id), updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `);
      const insertStmt = sqlite.prepare(`
        INSERT INTO inventory_sizes (inventory_id, size_id, size_name, color_name, barcode, stock_level, branch_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      const incomingSizeKeys = new Set();
      for (const isz of catalog.inventory_sizes) {
        const sizeName = String(isz.size_name || '').trim();
        const colorName = String(isz.color_name || '').trim();
        const branchId = isz.branch_id || 1;
        const barcode = isz.barcode || null;
        const stockLevel = Number(isz.stock_level) || 0;
        const sizeId = isz.size_id || null;

        incomingSizeKeys.add(`${Number(isz.inventory_id)}::${branchId}::${sizeName.toLowerCase()}::${colorName.toLowerCase()}`);

        const existing = findStmt.get(isz.inventory_id, sizeName, colorName, branchId, branchId);
        if (existing) {
          updateStmt.run(stockLevel, barcode, sizeId, existing.id);
        } else {
          insertStmt.run(isz.inventory_id, sizeId, sizeName, colorName, barcode, stockLevel, branchId);
        }
      }

      try {
        const pendingSizeAffecting = getPendingSyncTracker(['product', 'inventory', 'order', 'sale', 'return', 'stock_transfer']);
        const hasPendingSizeOps = pendingSizeAffecting.ids.size > 0 || pendingSizeAffecting.uuids.size > 0;
        if (!hasPendingSizeOps && Array.isArray(catalog.inventory) && catalog.inventory.length > 0) {
          const syncedInvIds = new Set(catalog.inventory.map((inv) => Number(inv.id)));
          const localSizes = sqlite.prepare('SELECT id, inventory_id, size_name, color_name, branch_id FROM inventory_sizes').all();
          const delSizeRowStmt = sqlite.prepare('DELETE FROM inventory_sizes WHERE id = ?');
          for (const lsz of localSizes) {
            if (!syncedInvIds.has(Number(lsz.inventory_id))) continue;
            const k = `${Number(lsz.inventory_id)}::${lsz.branch_id || 1}::${String(lsz.size_name || '').trim().toLowerCase()}::${String(lsz.color_name || '').trim().toLowerCase()}`;
            if (!incomingSizeKeys.has(k)) {
              delSizeRowStmt.run(lsz.id);
            }
          }
        }
      } catch (szReconcileErr) {
        console.warn('[Sync] Inventory sizes reconcile warning:', szReconcileErr.message);
      }
    }

    // Helper to safely format dates and primitives for SQLite
    const toSqliteDate = (val) => {
      if (!val) return null;
      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
        const parsed = new Date(trimmed);
        if (!Number.isNaN(parsed.getTime())) {
          return new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Africa/Cairo',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(parsed);
        }
        return trimmed.slice(0, 10);
      }
      if (val instanceof Date && !Number.isNaN(val.getTime())) {
        return new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Africa/Cairo',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(val);
      }
      return String(val).slice(0, 10);
    };
    const toSqliteTimestamp = (val) => {
      if (val === null || val === undefined || val === '') return null;
      if (val instanceof Date) return val.toISOString();
      return String(val);
    };
    const toSqliteJson = (val) => {
      if (val === null || val === undefined) return null;
      if (typeof val === 'string') return val;
      try { return JSON.stringify(val); } catch { return null; }
    };

    // 9. Customers
    if (Array.isArray(catalog.customers)) {
      const pendingCustomers = getPendingSyncTracker('customer');
      const findCustByUuidStmt = sqlite.prepare('SELECT id FROM customers WHERE offline_uuid = ? AND id != ?');
      const custStmt = sqlite.prepare(`
        INSERT INTO customers (id, name, initials, email, phone, national_id, join_date, total_spent, wallet_balance, status, branch_id, offline_uuid, pending_sync)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          initials = excluded.initials,
          email = excluded.email,
          phone = excluded.phone,
          national_id = excluded.national_id,
          total_spent = excluded.total_spent,
          wallet_balance = COALESCE(excluded.wallet_balance, customers.wallet_balance),
          status = excluded.status,
          branch_id = excluded.branch_id,
          offline_uuid = COALESCE(excluded.offline_uuid, customers.offline_uuid),
          pending_sync = 0
      `);
      for (const cust of catalog.customers) {
        if (pendingCustomers.ids.has(Number(cust.id)) || (cust.offline_uuid && pendingCustomers.uuids.has(String(cust.offline_uuid)))) continue;
        if (cust.offline_uuid) {
          const dupCust = findCustByUuidStmt.get(cust.offline_uuid, cust.id);
          if (dupCust) {
            try { sqlite.prepare('UPDATE orders SET customer_id = ? WHERE customer_id = ?').run(cust.id, dupCust.id); } catch {}
            try { sqlite.prepare('UPDATE rentals SET customer_id = ? WHERE customer_id = ?').run(cust.id, dupCust.id); } catch {}
            try { sqlite.prepare('UPDATE alterations SET customer_id = ? WHERE customer_id = ?').run(cust.id, dupCust.id); } catch {}
            sqlite.prepare('DELETE FROM customers WHERE id = ?').run(dupCust.id);
          }
        }
        custStmt.run(
          cust.id, cust.name, cust.initials || null, cust.email || null, cust.phone || null,
          cust.national_id || null, toSqliteDate(cust.join_date), Number(cust.total_spent || 0),
          cust.wallet_balance !== undefined && cust.wallet_balance !== null ? Number(cust.wallet_balance) : 0,
          cust.status || 'نشط', cust.branch_id || 1, cust.offline_uuid || null
        );
      }

      // Explicit deleted customer IDs from server
      if (Array.isArray(catalog.deleted_customer_ids) && catalog.deleted_customer_ids.length > 0) {
        const markCustDeletedStmt = sqlite.prepare("UPDATE customers SET status = 'غير نشط', is_active = 0 WHERE id = ?");
        const hardDelCustStmt = sqlite.prepare('DELETE FROM customers WHERE id = ?');
        const checkCustHistStmt = sqlite.prepare(
          'SELECT (SELECT COUNT(*) FROM orders WHERE customer_id = ?) + (SELECT COUNT(*) FROM rentals WHERE customer_id = ?) AS cnt'
        );
        for (const delCustId of catalog.deleted_customer_ids) {
          if (pendingCustomers.ids.has(Number(delCustId))) continue;
          const cnt = checkCustHistStmt.get(delCustId, delCustId)?.cnt || 0;
          if (cnt === 0) {
            hardDelCustStmt.run(delCustId);
          } else {
            markCustDeletedStmt.run(delCustId);
          }
        }
      }

      // Reconcile customers omitted from server catalog
      try {
        const incomingCustIds = new Set(catalog.customers.map((c) => Number(c.id)));
        const allLocalCusts = sqlite.prepare("SELECT id, offline_uuid FROM customers WHERE COALESCE(status, 'نشط') != 'غير نشط'").all();
        const markCustInactiveStmt = sqlite.prepare("UPDATE customers SET status = 'غير نشط', is_active = 0 WHERE id = ?");
        for (const c of allLocalCusts) {
          const isPending = pendingCustomers.ids.has(Number(c.id)) || (c.offline_uuid && pendingCustomers.uuids.has(String(c.offline_uuid)));
          if (!isPending && !incomingCustIds.has(Number(c.id))) {
            const hasOrders = sqlite.prepare("SELECT (SELECT COUNT(*) FROM orders WHERE customer_id = ?) + (SELECT COUNT(*) FROM rentals WHERE customer_id = ?) as cnt").get(c.id, c.id)?.cnt || 0;
            if (hasOrders === 0) {
              sqlite.prepare("DELETE FROM customers WHERE id = ?").run(c.id);
            } else {
              markCustInactiveStmt.run(c.id);
            }
          }
        }
      } catch (custErr) {
        console.warn('[Sync] Customers reconcile warning:', custErr.message);
      }
    }

    // 10. Employees
    if (Array.isArray(catalog.employees)) {
      ensureCol('employees', 'offline_uuid', 'TEXT');
      ensureCol('employees', 'end_date', 'TEXT');
      ensureCol('employees', 'commission_rate', 'REAL DEFAULT 0');
      ensureCol('employees', 'monthly_target', 'REAL DEFAULT NULL');
      try { sqlite.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_offline_uuid ON employees (offline_uuid) WHERE offline_uuid IS NOT NULL'); } catch {}
      const pendingEmps = getPendingSyncTracker('employee');
      const findEmpByUuidStmt = sqlite.prepare('SELECT id FROM employees WHERE offline_uuid = ? AND id != ?');

      const empStmt = sqlite.prepare(`
        INSERT INTO employees (id, name, position, branch_id, branch_scope, branch_ids, basic_salary, commission_rate, monthly_target, phone, join_date, end_date, status, shift_start, shift_end, offline_uuid)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          position = COALESCE(excluded.position, employees.position),
          branch_id = COALESCE(excluded.branch_id, employees.branch_id),
          branch_scope = COALESCE(excluded.branch_scope, employees.branch_scope),
          branch_ids = COALESCE(excluded.branch_ids, employees.branch_ids),
          basic_salary = excluded.basic_salary,
          commission_rate = excluded.commission_rate,
          monthly_target = excluded.monthly_target,
          phone = excluded.phone,
          join_date = COALESCE(excluded.join_date, employees.join_date),
          end_date = excluded.end_date,
          status = excluded.status,
          shift_start = excluded.shift_start,
          shift_end = excluded.shift_end,
          offline_uuid = COALESCE(excluded.offline_uuid, employees.offline_uuid)
      `);
      for (const emp of catalog.employees) {
        if (pendingEmps.ids.has(Number(emp.id)) || (emp.offline_uuid && pendingEmps.uuids.has(String(emp.offline_uuid)))) continue;
        if (emp.offline_uuid) {
          const dupEmp = findEmpByUuidStmt.get(emp.offline_uuid, emp.id);
          if (dupEmp) {
            try {
              sqlite.prepare('DELETE FROM attendance WHERE employee_id = ? AND date IN (SELECT date FROM attendance WHERE employee_id = ?)').run(dupEmp.id, emp.id);
              sqlite.prepare('UPDATE attendance SET employee_id = ? WHERE employee_id = ?').run(emp.id, dupEmp.id);
            } catch {}
            try { sqlite.prepare('UPDATE employee_transactions SET employee_id = ? WHERE employee_id = ?').run(emp.id, dupEmp.id); } catch {}
            try { sqlite.prepare('UPDATE employee_payroll_adjustments SET employee_id = ? WHERE employee_id = ?').run(emp.id, dupEmp.id); } catch {}
            try { sqlite.prepare('UPDATE orders SET seller_id = ? WHERE seller_id = ?').run(emp.id, dupEmp.id); } catch {}
            try { sqlite.prepare('UPDATE returns SET seller_id = ? WHERE seller_id = ?').run(emp.id, dupEmp.id); } catch {}
            try { sqlite.prepare('UPDATE rentals SET seller_id = ? WHERE seller_id = ?').run(emp.id, dupEmp.id); } catch {}
            try { sqlite.prepare('UPDATE rentals SET prepared_by = ? WHERE prepared_by = ?').run(emp.id, dupEmp.id); } catch {}
            try { sqlite.prepare('UPDATE tailoring_orders SET seller_id = ? WHERE seller_id = ?').run(emp.id, dupEmp.id); } catch {}
            try { sqlite.prepare('UPDATE order_payments SET seller_id = ? WHERE seller_id = ?').run(emp.id, dupEmp.id); } catch {}
            try { sqlite.prepare('UPDATE rental_payments SET seller_id = ? WHERE seller_id = ?').run(emp.id, dupEmp.id); } catch {}
            try { sqlite.prepare('UPDATE users SET employee_id = ? WHERE employee_id = ?').run(emp.id, dupEmp.id); } catch {}
            sqlite.prepare('DELETE FROM employees WHERE id = ?').run(dupEmp.id);
          }
        }
        const empBIds = Array.isArray(emp.branch_ids) ? JSON.stringify(emp.branch_ids) : (typeof emp.branch_ids === 'string' ? emp.branch_ids : '[]');
        const empMonthlyTarget = (emp.monthly_target !== null && emp.monthly_target !== undefined && emp.monthly_target !== '' && Number.isFinite(Number(emp.monthly_target)))
          ? Math.max(0, Math.round(Number(emp.monthly_target) * 100) / 100)
          : null;
        empStmt.run(
          emp.id,
          emp.name,
          emp.position || null,
          emp.branch_id || null,
          emp.branch_scope || 'single',
          empBIds,
          Number(emp.basic_salary || 0),
          Number(emp.commission_rate || 0),
          empMonthlyTarget,
          emp.phone || null,
          toSqliteDate(emp.join_date),
          emp.end_date ? toSqliteDate(emp.end_date) : null,
          emp.status || 'active',
          emp.shift_start || null,
          emp.shift_end || null,
          emp.offline_uuid || null
        );
      }

      // Reconcile employees removed/deleted from server catalog
      try {
        const incomingEmpIds = new Set(catalog.employees.map((e) => Number(e.id)));
        const allLocalEmps = sqlite.prepare("SELECT id, offline_uuid FROM employees WHERE status = 'active'").all();
        const markEmpInactiveStmt = sqlite.prepare("UPDATE employees SET status = 'inactive' WHERE id = ?");
        for (const e of allLocalEmps) {
          const isPending = pendingEmps.ids.has(Number(e.id)) || (e.offline_uuid && pendingEmps.uuids.has(String(e.offline_uuid)));
          if (!incomingEmpIds.has(Number(e.id)) && !isPending) {
            markEmpInactiveStmt.run(e.id);
          }
        }
      } catch (empReconcileErr) {
        console.warn('[Sync] Employees reconcile warning:', empReconcileErr.message);
      }
    }

    // 11. Suppliers
    if (Array.isArray(catalog.suppliers)) {
      try { sqlite.exec('ALTER TABLE suppliers ADD COLUMN total_purchases REAL DEFAULT 0'); } catch {}
      try { sqlite.exec('ALTER TABLE suppliers ADD COLUMN total_paid REAL DEFAULT 0'); } catch {}
      try { sqlite.exec('ALTER TABLE suppliers ADD COLUMN gender_category TEXT DEFAULT "كلاهما"'); } catch {}
      try { sqlite.exec('ALTER TABLE suppliers ADD COLUMN company_name TEXT'); } catch {}
      try { sqlite.exec('ALTER TABLE suppliers ADD COLUMN address TEXT'); } catch {}

      const pendingCreationIds = new Set();
      const pendingUpdateIds = new Set();
      try {
        const pendingRows = sqlite.prepare(
          "SELECT entity_id, action FROM sync_queue WHERE entity_type = 'supplier' AND status IN ('pending', 'processing', 'retry', 'failed', 'dead_letter')"
        ).all();
        for (const r of pendingRows) {
          if (!r.entity_id) continue;
          const eid = Number(r.entity_id);
          if (r.action === 'create') pendingCreationIds.add(eid);
          else if (r.action === 'update') pendingUpdateIds.add(eid);
        }
      } catch {}

      const maxCatalogSupId = catalog.suppliers.reduce((m, s) => Math.max(m, Number(s.id) || 0), 0);
      const maxLocalSupId = Number(sqlite.prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM suppliers').get()?.max_id || 0);
      let nextTempSupId = Math.max(maxCatalogSupId, maxLocalSupId, 10000) + 10000;

      const isSameSupplierIdentity = (localRow, incoming) => {
        if (!localRow) return true;
        const localCode = String(localRow.code || '').trim();
        const incCode = String(incoming.code || '').trim();
        if (localCode && incCode && localCode === incCode) return true;
        const localPhone = String(localRow.phone || '').trim();
        const incPhone = String(incoming.phone || '').trim();
        if (localPhone && incPhone && localPhone === incPhone) return true;
        const localName = normalizeArabicName(localRow.name);
        const incName = normalizeArabicName(incoming.name);
        if (localName && incName && localName === incName) return true;
        return false;
      };

      const relocateLocalSupplier = (oldId, newId) => {
        sqlite.prepare('UPDATE suppliers SET id = ? WHERE id = ?').run(newId, oldId);
        try { sqlite.prepare('UPDATE inventory SET preferred_supplier_id = ? WHERE preferred_supplier_id = ?').run(newId, oldId); } catch {}
        try { sqlite.prepare('UPDATE supplier_transactions SET supplier_id = ? WHERE supplier_id = ?').run(newId, oldId); } catch {}
        try { sqlite.prepare('UPDATE supply_records SET supplier_id = ? WHERE supplier_id = ?').run(newId, oldId); } catch {}
        try {
          sqlite.prepare(
            "UPDATE sync_queue SET entity_id = ? WHERE entity_type = 'supplier' AND entity_id = ? AND status IN ('pending', 'processing', 'retry', 'failed', 'dead_letter')"
          ).run(newId, oldId);
        } catch {}
        if (pendingCreationIds.has(oldId)) {
          pendingCreationIds.delete(oldId);
          pendingCreationIds.add(newId);
        }
        if (pendingUpdateIds.has(oldId)) {
          pendingUpdateIds.delete(oldId);
          pendingUpdateIds.add(newId);
        }
      };

      const findLocalSupByIdStmt = sqlite.prepare('SELECT id, name, phone, code FROM suppliers WHERE id = ?');
      const findDupSupByCodeStmt = sqlite.prepare('SELECT id FROM suppliers WHERE code = ? AND id != ?');
      const findDupSupByNameStmt = sqlite.prepare("SELECT id, name, phone FROM suppliers WHERE id != ?");

      const supStmt = sqlite.prepare(`
        INSERT INTO suppliers (
          id, name, initials, code, contact_person, phone, supply_type, balance,
          status, created_at, total_purchases, total_paid, gender_category, company_name, address
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          initials = excluded.initials,
          code = excluded.code,
          contact_person = excluded.contact_person,
          phone = excluded.phone,
          supply_type = excluded.supply_type,
          balance = excluded.balance,
          status = excluded.status,
          created_at = COALESCE(excluded.created_at, suppliers.created_at),
          total_purchases = excluded.total_purchases,
          total_paid = excluded.total_paid,
          gender_category = excluded.gender_category,
          company_name = excluded.company_name,
          address = excluded.address
      `);
      for (const sup of catalog.suppliers) {
        const localAtId = findLocalSupByIdStmt.get(sup.id);
        if (localAtId && !isSameSupplierIdentity(localAtId, sup)) {
          // Local row at sup.id is a DIFFERENT supplier (ID collision between SQLite and PostgreSQL).
          // Relocate the local supplier and all its child records to a safe temporary ID so neither account is overwritten or mixed.
          const tempId = nextTempSupId++;
          relocateLocalSupplier(Number(localAtId.id), tempId);
        } else if (localAtId && (pendingCreationIds.has(Number(sup.id)) || pendingUpdateIds.has(Number(sup.id)))) {
          // Local supplier has unsynced edits/creation awaiting push; preserve local state.
          continue;
        }

        const dupSupRows = [];
        if (sup.code) {
          dupSupRows.push(...findDupSupByCodeStmt.all(sup.code, sup.id));
        }
        if (sup.name) {
          const targetNorm = normalizeArabicName(sup.name);
          const targetPhone = String(sup.phone || '').trim();
          const allOtherSups = findDupSupByNameStmt.all(sup.id);
          for (const cand of allOtherSups) {
            if (normalizeArabicName(cand.name) !== targetNorm) continue;
            const candPhone = String(cand.phone || '').trim();
            if (!targetPhone || !candPhone || candPhone === targetPhone) {
              dupSupRows.push(cand);
            }
          }
        }
        const seenDupIds = new Set();
        for (const dupSup of dupSupRows) {
          if (!dupSup?.id || seenDupIds.has(Number(dupSup.id)) || pendingCreationIds.has(Number(dupSup.id))) continue;
          seenDupIds.add(Number(dupSup.id));
          try { sqlite.prepare('UPDATE inventory SET preferred_supplier_id = ? WHERE preferred_supplier_id = ?').run(sup.id, dupSup.id); } catch {}
          try { sqlite.prepare('UPDATE supplier_transactions SET supplier_id = ? WHERE supplier_id = ?').run(sup.id, dupSup.id); } catch {}
          try { sqlite.prepare('UPDATE supply_records SET supplier_id = ? WHERE supplier_id = ?').run(sup.id, dupSup.id); } catch {}
          sqlite.prepare('DELETE FROM suppliers WHERE id = ?').run(dupSup.id);
        }

        const createdAtStr = sup.created_at
          ? (sup.created_at instanceof Date ? sup.created_at.toISOString() : String(sup.created_at))
          : null;
        supStmt.run(
          sup.id,
          sup.name,
          sup.initials || null,
          sup.code || null,
          sup.contact_person || null,
          sup.phone || null,
          sup.supply_type || null,
          Number(sup.balance || 0),
          sup.status || 'active',
          createdAtStr,
          Number(sup.total_purchases || 0),
          Number(sup.total_paid || 0),
          sup.gender_category || 'كلاهما',
          sup.company_name || null,
          sup.address || null
        );
      }

      // Explicit deleted supplier IDs from server
      if (Array.isArray(catalog.deleted_supplier_ids) && catalog.deleted_supplier_ids.length > 0) {
        const delSupStmt = sqlite.prepare("UPDATE suppliers SET is_active = 0, status = 'inactive', balance = 0 WHERE id = ?");
        for (const delId of catalog.deleted_supplier_ids) {
          if (!pendingCreationIds.has(Number(delId))) {
            delSupStmt.run(delId);
          }
        }
      }

      // Reconcile suppliers removed/deleted from server catalog:
      // Any active supplier in branch SQLite that is NOT in incoming catalog
      // and NOT a locally created unsynced supplier in sync_queue should be marked inactive!
      try {
        const incomingSupIds = new Set(catalog.suppliers.map((s) => Number(s.id)));
        const allLocalSups = sqlite.prepare("SELECT id, phone, name FROM suppliers WHERE is_active = 1").all();
        const markSupInactiveStmt = sqlite.prepare("UPDATE suppliers SET is_active = 0, status = 'inactive', balance = 0 WHERE id = ?");
        for (const item of allLocalSups) {
          if (!incomingSupIds.has(Number(item.id)) && !pendingCreationIds.has(Number(item.id))) {
            markSupInactiveStmt.run(item.id);
          }
        }
      } catch (reconcileErr) {
        console.warn('[Sync] Suppliers reconcile warning:', reconcileErr.message);
      }
    }

    // 12. Expenses
    if (Array.isArray(catalog.expenses)) {
      ensureCol('expenses', 'payment_method', "TEXT DEFAULT 'cash'");
      ensureCol('expenses', 'created_by', 'INTEGER');
      ensureCol('expenses', 'updated_by', 'INTEGER');
      ensureCol('expenses', 'created_at', 'TEXT DEFAULT CURRENT_TIMESTAMP');
      ensureCol('expenses', 'updated_at', 'TEXT DEFAULT CURRENT_TIMESTAMP');
      ensureCol('expenses', 'is_deleted', 'INTEGER DEFAULT 0');
      ensureCol('expenses', 'deleted_by', 'INTEGER');
      ensureCol('expenses', 'deleted_at', 'TEXT');
      ensureCol('expenses', 'pending_sync', 'INTEGER DEFAULT 1');

      const pendingExp = getPendingSyncTracker('expense');
      try {
        const unsyncedExpRows = sqlite.prepare('SELECT id, offline_uuid FROM expenses WHERE pending_sync = 1').all();
        for (const r of unsyncedExpRows) {
          if (r.id) pendingExp.ids.add(Number(r.id));
          if (r.offline_uuid) pendingExp.uuids.add(String(r.offline_uuid));
        }
      } catch {}
      const cleanStaleExpStmt = sqlite.prepare('DELETE FROM expenses WHERE offline_uuid = ? AND id != ?');
      const expStmt = sqlite.prepare(`
        INSERT INTO expenses (
          id, branch_id, category, amount, expense_date, notes, offline_uuid,
          payment_method, created_by, updated_by, created_at, updated_at, is_deleted, deleted_by, deleted_at, pending_sync
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, 0)
        ON CONFLICT(id) DO UPDATE SET
          branch_id = excluded.branch_id,
          category = excluded.category,
          amount = excluded.amount,
          expense_date = excluded.expense_date,
          notes = excluded.notes,
          offline_uuid = COALESCE(excluded.offline_uuid, expenses.offline_uuid),
          payment_method = excluded.payment_method,
          created_by = COALESCE(excluded.created_by, expenses.created_by),
          updated_by = excluded.updated_by,
          updated_at = COALESCE(excluded.updated_at, expenses.updated_at),
          is_deleted = excluded.is_deleted,
          deleted_by = excluded.deleted_by,
          deleted_at = excluded.deleted_at,
          pending_sync = 0
      `);

      const incomingExpIds = new Set();
      for (const exp of catalog.expenses) {
        incomingExpIds.add(Number(exp.id));
        if (pendingExp.ids.has(Number(exp.id)) || (exp.offline_uuid && pendingExp.uuids.has(String(exp.offline_uuid)))) continue;
        if (exp.offline_uuid) {
          cleanStaleExpStmt.run(exp.offline_uuid, exp.id);
        }
        expStmt.run(
          exp.id,
          exp.branch_id || null,
          exp.category || 'other',
          Number(exp.amount || 0),
          toSqliteDate(exp.expense_date),
          exp.notes || null,
          exp.offline_uuid || null,
          exp.payment_method || 'cash',
          exp.created_by || null,
          exp.updated_by || null,
          toSqliteTimestamp(exp.created_at),
          toSqliteTimestamp(exp.updated_at),
          parseSyncBool(exp.is_deleted) ? 1 : 0,
          exp.deleted_by || null,
          toSqliteTimestamp(exp.deleted_at)
        );
      }

      try {
        const localExps = sqlite.prepare('SELECT id, offline_uuid, pending_sync FROM expenses').all();
        const delExpStmt = sqlite.prepare('DELETE FROM expenses WHERE id = ?');
        for (const le of localExps) {
          const isPending = Number(le.pending_sync) === 1 || pendingExp.ids.has(Number(le.id)) || (le.offline_uuid && pendingExp.uuids.has(String(le.offline_uuid)));
          if (!isPending && !incomingExpIds.has(Number(le.id))) {
            delExpStmt.run(le.id);
          }
        }
      } catch {}
    }

    // 13. Attendance
    if (Array.isArray(catalog.attendance)) {
      const pendingAttKeys = new Set();
      try {
        const pendingAttRows = sqlite.prepare("SELECT payload FROM sync_queue WHERE entity_type = 'attendance' AND status IN ('pending', 'processing', 'retry', 'failed')").all();
        for (const r of pendingAttRows) {
          try {
            const p = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
            if (p?.employee_id && p?.date) {
              pendingAttKeys.add(`${Number(p.employee_id)}::${String(p.date).slice(0, 10)}`);
            }
          } catch {}
        }
      } catch {}

      ensureCol('attendance', 'branch_id', 'INTEGER');
      const attStmt = sqlite.prepare(`
        INSERT INTO attendance (
          employee_id, date, check_in, check_out, status, notes,
          total_hours, late_minutes, early_departure_minutes, overtime_minutes, branch_id
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(employee_id, date) DO UPDATE SET
          check_in = excluded.check_in,
          check_out = excluded.check_out,
          status = excluded.status,
          notes = excluded.notes,
          total_hours = excluded.total_hours,
          late_minutes = excluded.late_minutes,
          early_departure_minutes = excluded.early_departure_minutes,
          overtime_minutes = excluded.overtime_minutes,
          branch_id = COALESCE(excluded.branch_id, attendance.branch_id)
      `);

      for (const att of catalog.attendance) {
        const attDate = toSqliteDate(att.date);
        if (!att.employee_id || !attDate) continue;
        if (pendingAttKeys.has(`${Number(att.employee_id)}::${attDate}`)) continue;
        attStmt.run(
          att.employee_id,
          attDate,
          att.check_in ? String(att.check_in) : null,
          att.check_out ? String(att.check_out) : null,
          att.status || 'present',
          att.notes || null,
          Number(att.total_hours || 0),
          Math.round(Number(att.late_minutes || 0)),
          Math.round(Number(att.early_departure_minutes || 0)),
          Math.round(Number(att.overtime_minutes || 0)),
          att.branch_id || null
        );
      }
    }

    // 14. Employee Transactions
    if (Array.isArray(catalog.employee_transactions)) {
      ensureCol('employee_transactions', 'pending_sync', 'INTEGER DEFAULT 1');
      ensureCol('employee_transactions', 'payment_method', "TEXT DEFAULT 'cash'");
      ensureCol('employee_transactions', 'paid_from_drawer', 'INTEGER DEFAULT 0');
      ensureCol('employee_transactions', 'branch_id', 'INTEGER');
      const pendingEmpTx = getPendingSyncTracker('employee_transaction');
      try {
        const unsyncedEtRows = sqlite.prepare('SELECT id, offline_uuid FROM employee_transactions WHERE pending_sync = 1').all();
        for (const r of unsyncedEtRows) {
          if (r.id) pendingEmpTx.ids.add(Number(r.id));
          if (r.offline_uuid) pendingEmpTx.uuids.add(String(r.offline_uuid));
        }
      } catch {}
      const pendingBonusExps = getPendingSyncTracker('expense');
      const cleanStaleEtStmt = sqlite.prepare('DELETE FROM employee_transactions WHERE offline_uuid = ? AND id != ?');
      const etStmt = sqlite.prepare(`
        INSERT INTO employee_transactions (id, employee_id, type, amount, transaction_date, notes, payment_method, paid_from_drawer, branch_id, offline_uuid, pending_sync)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
        ON CONFLICT(id) DO UPDATE SET
          employee_id = excluded.employee_id,
          type = excluded.type,
          amount = excluded.amount,
          transaction_date = excluded.transaction_date,
          notes = excluded.notes,
          payment_method = excluded.payment_method,
          paid_from_drawer = excluded.paid_from_drawer,
          branch_id = COALESCE(excluded.branch_id, employee_transactions.branch_id),
          offline_uuid = COALESCE(excluded.offline_uuid, employee_transactions.offline_uuid),
          pending_sync = 0
      `);

      const incomingEtIds = new Set();
      for (const et of catalog.employee_transactions) {
        incomingEtIds.add(Number(et.id));
        if (pendingEmpTx.ids.has(Number(et.id)) || (et.offline_uuid && pendingEmpTx.uuids.has(String(et.offline_uuid)))) continue;
        if (et.offline_uuid && pendingBonusExps.uuids.has(String(et.offline_uuid))) continue;
        if (et.offline_uuid) {
          cleanStaleEtStmt.run(et.offline_uuid, et.id);
        }
        const etPaidFromDrawer = (et.paid_from_drawer === true || et.paid_from_drawer === 1) ? 1 : 0;
        etStmt.run(
          et.id,
          et.employee_id,
          et.type,
          Number(et.amount || 0),
          toSqliteDate(et.transaction_date),
          et.notes || null,
          et.payment_method || 'cash',
          etPaidFromDrawer,
          et.branch_id || null,
          et.offline_uuid || null
        );
      }

      try {
        const localEts = sqlite.prepare('SELECT id, offline_uuid, pending_sync FROM employee_transactions').all();
        const delEtStmt = sqlite.prepare('DELETE FROM employee_transactions WHERE id = ?');
        for (const letRow of localEts) {
          const isPending = Number(letRow.pending_sync) === 1
            || pendingEmpTx.ids.has(Number(letRow.id))
            || (letRow.offline_uuid && (pendingEmpTx.uuids.has(String(letRow.offline_uuid)) || pendingBonusExps.uuids.has(String(letRow.offline_uuid))));
          if (!isPending && !incomingEtIds.has(Number(letRow.id))) {
            delEtStmt.run(letRow.id);
          }
        }
      } catch {}
    }

    // 14a2. Customer Wallet Transactions
    if (Array.isArray(catalog.customer_wallet_transactions)) {
      ensureCol('customer_wallet_transactions', 'pending_sync', 'INTEGER DEFAULT 1');
      const pendingCwt = getPendingSyncTracker('customer_wallet_transaction');
      try {
        const unsyncedCwt = sqlite.prepare('SELECT id, offline_uuid FROM customer_wallet_transactions WHERE pending_sync = 1').all();
        for (const r of unsyncedCwt) {
          if (r.id) pendingCwt.ids.add(Number(r.id));
          if (r.offline_uuid) pendingCwt.uuids.add(String(r.offline_uuid));
        }
      } catch {}
      const cleanStaleCwtStmt = sqlite.prepare('DELETE FROM customer_wallet_transactions WHERE offline_uuid = ? AND id != ?');
      const cwtStmt = sqlite.prepare(`
        INSERT INTO customer_wallet_transactions (
          id, customer_id, type, direction, amount, balance_before, balance_after,
          payment_method, reference_type, reference_id, reference_uuid, branch_id,
          created_by, notes, offline_uuid, pending_sync, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, COALESCE(?, CURRENT_TIMESTAMP))
        ON CONFLICT(id) DO UPDATE SET
          customer_id = excluded.customer_id,
          type = excluded.type,
          direction = excluded.direction,
          amount = excluded.amount,
          balance_before = excluded.balance_before,
          balance_after = excluded.balance_after,
          payment_method = excluded.payment_method,
          reference_type = excluded.reference_type,
          reference_id = excluded.reference_id,
          reference_uuid = excluded.reference_uuid,
          branch_id = excluded.branch_id,
          created_by = excluded.created_by,
          notes = excluded.notes,
          offline_uuid = COALESCE(excluded.offline_uuid, customer_wallet_transactions.offline_uuid),
          pending_sync = 0,
          created_at = COALESCE(excluded.created_at, customer_wallet_transactions.created_at)
      `);
      const incomingCwtIds = new Set();
      for (const cwt of catalog.customer_wallet_transactions) {
        incomingCwtIds.add(Number(cwt.id));
        if (pendingCwt.ids.has(Number(cwt.id)) || (cwt.offline_uuid && pendingCwt.uuids.has(String(cwt.offline_uuid)))) continue;
        if (cwt.offline_uuid) cleanStaleCwtStmt.run(cwt.offline_uuid, cwt.id);
        cwtStmt.run(
          cwt.id,
          cwt.customer_id,
          cwt.type,
          cwt.direction,
          Number(cwt.amount || 0),
          Number(cwt.balance_before || 0),
          Number(cwt.balance_after || 0),
          cwt.payment_method || 'cash',
          cwt.reference_type || null,
          cwt.reference_id || null,
          cwt.reference_uuid || null,
          cwt.branch_id || null,
          cwt.created_by || null,
          cwt.notes || null,
          cwt.offline_uuid || null,
          toSqliteTimestamp(cwt.created_at)
        );
      }
      try {
        const localCwts = sqlite.prepare('SELECT id, offline_uuid, pending_sync FROM customer_wallet_transactions').all();
        const delCwtStmt = sqlite.prepare('DELETE FROM customer_wallet_transactions WHERE id = ?');
        for (const row of localCwts) {
          const isPending = Number(row.pending_sync) === 1
            || pendingCwt.ids.has(Number(row.id))
            || (row.offline_uuid && pendingCwt.uuids.has(String(row.offline_uuid)));
          if (!isPending && !incomingCwtIds.has(Number(row.id))) {
            delCwtStmt.run(row.id);
          }
        }
      } catch {}
    }

    // 14b. Employee Payroll Adjustments
    if (Array.isArray(catalog.employee_payroll_adjustments)) {
      ensureCol('employee_payroll_adjustments', 'basic_salary_override', 'REAL');
      const pendingAdj = getPendingSyncTracker('employee_payroll_adjustment');
      const adjStmt = sqlite.prepare(`
        INSERT INTO employee_payroll_adjustments (
          id, employee_id, month, basic_salary_override, work_days, allowed_leave_days, include_unused_leave_payout,
          unused_leave_amount_override, required_hours, overtime_amount_override, delay_deduction_override,
          absent_days_override, leave_days_override, half_days_override, penalty_days,
          manual_deductions_override, manual_bonuses_override, commissions, transportation_allowance,
          old_advances, previous_dues, external_debts, notes, updated_by, updated_at, offline_uuid, pending_sync
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
        ON CONFLICT(employee_id, month) DO UPDATE SET
          basic_salary_override = excluded.basic_salary_override,
          work_days = excluded.work_days,
          allowed_leave_days = excluded.allowed_leave_days,
          include_unused_leave_payout = excluded.include_unused_leave_payout,
          unused_leave_amount_override = excluded.unused_leave_amount_override,
          required_hours = excluded.required_hours,
          overtime_amount_override = excluded.overtime_amount_override,
          delay_deduction_override = excluded.delay_deduction_override,
          absent_days_override = excluded.absent_days_override,
          leave_days_override = excluded.leave_days_override,
          half_days_override = excluded.half_days_override,
          penalty_days = excluded.penalty_days,
          manual_deductions_override = excluded.manual_deductions_override,
          manual_bonuses_override = excluded.manual_bonuses_override,
          commissions = excluded.commissions,
          transportation_allowance = excluded.transportation_allowance,
          old_advances = excluded.old_advances,
          previous_dues = excluded.previous_dues,
          external_debts = excluded.external_debts,
          notes = excluded.notes,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at,
          offline_uuid = COALESCE(excluded.offline_uuid, employee_payroll_adjustments.offline_uuid),
          pending_sync = 0
      `);
      const incomingAdjKeys = new Set();
      for (const adj of catalog.employee_payroll_adjustments) {
        incomingAdjKeys.add(`${adj.employee_id}_${adj.month}`);
        if (pendingAdj.ids.has(Number(adj.id)) || (adj.offline_uuid && pendingAdj.uuids.has(String(adj.offline_uuid)))) continue;
        const incUnused = adj.include_unused_leave_payout === null || adj.include_unused_leave_payout === undefined
          ? null
          : ((adj.include_unused_leave_payout === true || adj.include_unused_leave_payout === 1) ? 1 : 0);
        adjStmt.run(
          adj.id,
          adj.employee_id,
          adj.month,
          adj.basic_salary_override ?? null,
          adj.work_days ?? null,
          adj.allowed_leave_days ?? null,
          incUnused,
          adj.unused_leave_amount_override ?? null,
          adj.required_hours ?? null,
          adj.overtime_amount_override ?? null,
          adj.delay_deduction_override ?? null,
          adj.absent_days_override ?? null,
          adj.leave_days_override ?? null,
          adj.half_days_override ?? null,
          Number(adj.penalty_days || 0),
          adj.manual_deductions_override ?? null,
          adj.manual_bonuses_override ?? null,
          Number(adj.commissions || 0),
          Number(adj.transportation_allowance || 0),
          Number(adj.old_advances || 0),
          Number(adj.previous_dues || 0),
          Number(adj.external_debts || 0),
          adj.notes || null,
          adj.updated_by || null,
          adj.updated_at || null,
          adj.offline_uuid || null
        );
      }

      try {
        const localAdjs = sqlite.prepare('SELECT id, employee_id, month, offline_uuid FROM employee_payroll_adjustments').all();
        const delAdjStmt = sqlite.prepare('DELETE FROM employee_payroll_adjustments WHERE id = ?');
        for (const la of localAdjs) {
          const isPending = pendingAdj.ids.has(Number(la.id)) || (la.offline_uuid && pendingAdj.uuids.has(String(la.offline_uuid)));
          if (!isPending && !incomingAdjKeys.has(`${la.employee_id}_${la.month}`)) {
            delAdjStmt.run(la.id);
          }
        }
      } catch {}
    }

    // 15. Tailoring Orders & Tailoring Payments
    if (Array.isArray(catalog.tailoring_orders)) {
      ensureCol('tailoring_orders', 'due_date', 'TEXT');
      ensureCol('tailoring_orders', 'pending_sync', 'INTEGER DEFAULT 1');
      ensureCol('tailoring_payments', 'payment_method', "TEXT DEFAULT 'cash'");
      ensureCol('tailoring_payments', 'offline_uuid', 'TEXT');
      ensureCol('tailoring_payments', 'pending_sync', 'INTEGER DEFAULT 1');

      try {
        const tailTableDef = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='tailoring_orders'").get();
        if (tailTableDef && tailTableDef.sql && /invoice_number\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(tailTableDef.sql)) {
          sqlite.exec(`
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
            INSERT OR IGNORE INTO tailoring_orders_new SELECT
              id, invoice_number, customer_name, customer_phone, product_description, measurements,
              total_amount, paid_amount, remaining_amount, payment_method, status, order_date,
              delivery_date, due_date, notes, seller_id, branch_id, created_by, offline_uuid, pending_sync, created_at
            FROM tailoring_orders;
            DROP TABLE tailoring_orders;
            ALTER TABLE tailoring_orders_new RENAME TO tailoring_orders;
            CREATE INDEX IF NOT EXISTS idx_tailoring_orders_branch_inv ON tailoring_orders(branch_id, invoice_number);
          `);
        }
      } catch {}

      const pendingTailoring = getPendingSyncTracker('tailoring_order');
      const findTailByUuidStmt = sqlite.prepare('SELECT id FROM tailoring_orders WHERE offline_uuid = ? AND id != ?');
      const tailStmt = sqlite.prepare(`
        INSERT INTO tailoring_orders (
          id, invoice_number, customer_name, customer_phone, product_description, measurements,
          total_amount, paid_amount, remaining_amount, payment_method, status, order_date,
          delivery_date, due_date, notes, seller_id, branch_id, created_by, offline_uuid, pending_sync, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, ?, ?, ?, ?, 0, COALESCE(?, CURRENT_TIMESTAMP))
        ON CONFLICT(id) DO UPDATE SET
          invoice_number = excluded.invoice_number,
          customer_name = excluded.customer_name,
          customer_phone = excluded.customer_phone,
          product_description = excluded.product_description,
          measurements = excluded.measurements,
          total_amount = excluded.total_amount,
          paid_amount = excluded.paid_amount,
          remaining_amount = excluded.remaining_amount,
          payment_method = excluded.payment_method,
          status = excluded.status,
          order_date = COALESCE(excluded.order_date, tailoring_orders.order_date),
          delivery_date = excluded.delivery_date,
          due_date = excluded.due_date,
          notes = excluded.notes,
          seller_id = excluded.seller_id,
          branch_id = excluded.branch_id,
          created_by = excluded.created_by,
          offline_uuid = COALESCE(excluded.offline_uuid, tailoring_orders.offline_uuid),
          pending_sync = 0,
          created_at = COALESCE(excluded.created_at, tailoring_orders.created_at)
      `);

      const incomingTailIds = new Set();
      for (const to of catalog.tailoring_orders) {
        incomingTailIds.add(Number(to.id));
        if (pendingTailoring.ids.has(Number(to.id)) || (to.offline_uuid && pendingTailoring.uuids.has(String(to.offline_uuid)))) continue;
        if (to.offline_uuid) {
          const dupTail = findTailByUuidStmt.get(to.offline_uuid, to.id);
          if (dupTail) {
            sqlite.prepare('DELETE FROM tailoring_payments WHERE tailoring_order_id = ?').run(dupTail.id);
            sqlite.prepare('DELETE FROM tailoring_orders WHERE id = ?').run(dupTail.id);
          }
        }
        tailStmt.run(
          to.id,
          String(to.invoice_number || to.id),
          to.customer_name,
          to.customer_phone,
          to.product_description,
          toSqliteJson(to.measurements),
          Number(to.total_amount || 0),
          Number(to.paid_amount || 0),
          Number(to.remaining_amount || 0),
          to.payment_method || 'cash',
          to.status || 'pending',
          toSqliteTimestamp(to.order_date),
          toSqliteDate(to.delivery_date),
          toSqliteDate(to.due_date),
          to.notes || null,
          to.seller_id || null,
          to.branch_id || 1,
          to.created_by || null,
          to.offline_uuid || null,
          toSqliteTimestamp(to.created_at)
        );
      }

      // Remove tailoring orders deleted/cancelled on Central Server
      try {
        const localTails = sqlite.prepare('SELECT id, offline_uuid FROM tailoring_orders').all();
        const delTpStmt = sqlite.prepare('DELETE FROM tailoring_payments WHERE tailoring_order_id = ?');
        const delTailStmt = sqlite.prepare('DELETE FROM tailoring_orders WHERE id = ?');
        for (const lt of localTails) {
          const isPending = pendingTailoring.ids.has(Number(lt.id)) || (lt.offline_uuid && pendingTailoring.uuids.has(String(lt.offline_uuid)));
          if (!isPending && !incomingTailIds.has(Number(lt.id))) {
            delTpStmt.run(lt.id);
            delTailStmt.run(lt.id);
          }
        }
      } catch {}

      if (Array.isArray(catalog.tailoring_payments)) {
        const pmsByOrder = new Map();
        for (const pm of catalog.tailoring_payments) {
          const oid = Number(pm.tailoring_order_id);
          if (!pmsByOrder.has(oid)) pmsByOrder.set(oid, []);
          pmsByOrder.get(oid).push(pm);
        }
        const delTpByOrderStmt = sqlite.prepare('DELETE FROM tailoring_payments WHERE tailoring_order_id = ?');
        const cleanStaleTpUuidStmt = sqlite.prepare('DELETE FROM tailoring_payments WHERE offline_uuid = ? AND id != ?');
        const tpStmt = sqlite.prepare(`
          INSERT INTO tailoring_payments (id, tailoring_order_id, amount, branch_id, payment_date, is_remainder, payment_method, offline_uuid, pending_sync)
          VALUES (?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, 0)
          ON CONFLICT(id) DO UPDATE SET
            tailoring_order_id = excluded.tailoring_order_id,
            amount = excluded.amount,
            branch_id = excluded.branch_id,
            payment_date = COALESCE(excluded.payment_date, tailoring_payments.payment_date),
            is_remainder = excluded.is_remainder,
            payment_method = excluded.payment_method,
            offline_uuid = COALESCE(excluded.offline_uuid, tailoring_payments.offline_uuid),
            pending_sync = 0
        `);

        for (const to of catalog.tailoring_orders) {
          const oid = Number(to.id);
          if (pendingTailoring.ids.has(oid) || (to.offline_uuid && pendingTailoring.uuids.has(String(to.offline_uuid)))) continue;
          delTpByOrderStmt.run(oid);
          const list = pmsByOrder.get(oid) || [];
          for (const pm of list) {
            if (pm.offline_uuid) cleanStaleTpUuidStmt.run(pm.offline_uuid, pm.id);
            tpStmt.run(
              pm.id,
              oid,
              Number(pm.amount || 0),
              pm.branch_id || 1,
              toSqliteTimestamp(pm.payment_date),
              pm.is_remainder ? 1 : 0,
              pm.payment_method || 'cash',
              pm.offline_uuid || null
            );
          }
        }
      }
    }

    // 16. Alterations
    if (Array.isArray(catalog.alterations)) {
      ensureCol('alterations', 'offline_uuid', 'TEXT');
      ensureCol('alterations', 'order_item_id', 'INTEGER');
      ensureCol('alterations', 'product_size', 'TEXT');
      const pendingAlts = getPendingSyncTracker('alteration');
      const cleanStaleAltUuidStmt = sqlite.prepare('DELETE FROM alterations WHERE offline_uuid = ? AND id != ?');
      const altStmt = sqlite.prepare(`
        INSERT INTO alterations (id, order_id, customer_id, branch_id, description, status, due_date, created_at, inventory_id, offline_uuid, order_item_id, product_size)
        VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          order_id = excluded.order_id,
          customer_id = excluded.customer_id,
          branch_id = excluded.branch_id,
          description = excluded.description,
          status = excluded.status,
          due_date = excluded.due_date,
          inventory_id = excluded.inventory_id,
          offline_uuid = COALESCE(excluded.offline_uuid, alterations.offline_uuid),
          order_item_id = COALESCE(excluded.order_item_id, alterations.order_item_id),
          product_size = COALESCE(excluded.product_size, alterations.product_size)
      `);
      const incomingAltIds = new Set();
      for (const alt of catalog.alterations) {
        incomingAltIds.add(Number(alt.id));
        if (pendingAlts.ids.has(Number(alt.id)) || (alt.offline_uuid && pendingAlts.uuids.has(String(alt.offline_uuid)))) continue;
        if (alt.offline_uuid) cleanStaleAltUuidStmt.run(alt.offline_uuid, alt.id);
        altStmt.run(
          alt.id,
          alt.order_id || null,
          alt.customer_id || null,
          alt.branch_id || 1,
          alt.description || '',
          alt.status || 'pending',
          toSqliteDate(alt.due_date),
          toSqliteTimestamp(alt.created_at),
          alt.inventory_id || null,
          alt.offline_uuid || null,
          alt.order_item_id || null,
          alt.product_size || null
        );
      }
      try {
        const localAlts = sqlite.prepare('SELECT id, offline_uuid FROM alterations').all();
        const delAltStmt = sqlite.prepare('DELETE FROM alterations WHERE id = ?');
        for (const la of localAlts) {
          const isPending = pendingAlts.ids.has(Number(la.id)) || (la.offline_uuid && pendingAlts.uuids.has(String(la.offline_uuid)));
          if (!isPending && !incomingAltIds.has(Number(la.id))) {
            delAltStmt.run(la.id);
          }
        }
      } catch {}
    }

    // 17. Orders, Order Items, Order Payments
    if (Array.isArray(catalog.orders)) {
      ensureCol('orders', 'branch_invoice_number', 'TEXT');
      ensureCol('orders', 'invoice_discount', 'REAL DEFAULT 0');
      ensureCol('orders', 'invoice_discount_type', "TEXT DEFAULT 'amount'");
      ensureCol('orders', 'cash_amount', 'REAL DEFAULT 0');
      ensureCol('orders', 'card_amount', 'REAL DEFAULT 0');
      ensureCol('orders', 'wallet_amount', 'REAL DEFAULT 0');
      ensureCol('orders', 'bank_transfer_amount', 'REAL DEFAULT 0');
      ensureCol('orders', 'customer_credit_amount', 'REAL DEFAULT 0');
      ensureCol('orders', 'wallet_overpayment_amount', 'REAL DEFAULT 0');
      ensureCol('orders', 'payment_splits', 'TEXT');
      ensureCol('orders', 'pending_sync', 'INTEGER DEFAULT 1');
      ensureCol('order_items', 'size', 'TEXT');
      ensureCol('order_items', 'color', 'TEXT');
      ensureCol('order_payments', 'offline_uuid', 'TEXT');
      ensureCol('order_payments', 'pending_sync', 'INTEGER DEFAULT 1');

      const pendingOrders = getPendingSyncTracker(['order', 'sale']);
      try {
        const localPendingOrds = sqlite.prepare('SELECT id, offline_uuid FROM orders WHERE pending_sync = 1').all();
        for (const lo of localPendingOrds) {
          if (lo.id) pendingOrders.ids.add(Number(lo.id));
          if (lo.offline_uuid) pendingOrders.uuids.add(String(lo.offline_uuid));
        }
      } catch {}
      const findOrdByUuidStmt = sqlite.prepare('SELECT id FROM orders WHERE offline_uuid = ? AND id != ?');
      const tryPrepare = (sql) => { try { return sqlite.prepare(sql); } catch { return null; } };
      const delDupOrdItemsStmt = tryPrepare('DELETE FROM order_items WHERE order_id = ?');
      const delDupOrdPayStmt = tryPrepare('DELETE FROM order_payments WHERE order_id = ?');
      const updDupRetStmt = tryPrepare('UPDATE returns SET order_id = ? WHERE order_id = ?');
      const updDupAltStmt = tryPrepare('UPDATE alterations SET order_id = ? WHERE order_id = ?');
      const delDupOrdStmt = sqlite.prepare('DELETE FROM orders WHERE id = ?');
      const ordStmt = sqlite.prepare(`
        INSERT INTO orders (
          id, customer_id, seller_id, order_date, total_amount, paid_amount, change_amount,
          status, branch_id, payment_method, total_cost_price, profit,
          invoice_discount, invoice_discount_type, branch_invoice_number,
          cash_amount, card_amount, wallet_amount, bank_transfer_amount, customer_credit_amount, wallet_overpayment_amount, payment_splits,
          offline_uuid, order_source, pending_sync
        )
        VALUES (?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
        ON CONFLICT(id) DO UPDATE SET
          customer_id = excluded.customer_id,
          seller_id = excluded.seller_id,
          order_date = COALESCE(excluded.order_date, orders.order_date),
          total_amount = excluded.total_amount,
          paid_amount = excluded.paid_amount,
          change_amount = excluded.change_amount,
          status = excluded.status,
          branch_id = excluded.branch_id,
          payment_method = excluded.payment_method,
          total_cost_price = excluded.total_cost_price,
          profit = excluded.profit,
          invoice_discount = excluded.invoice_discount,
          invoice_discount_type = excluded.invoice_discount_type,
          branch_invoice_number = excluded.branch_invoice_number,
          cash_amount = excluded.cash_amount,
          card_amount = excluded.card_amount,
          wallet_amount = excluded.wallet_amount,
          bank_transfer_amount = excluded.bank_transfer_amount,
          customer_credit_amount = excluded.customer_credit_amount,
          wallet_overpayment_amount = excluded.wallet_overpayment_amount,
          payment_splits = excluded.payment_splits,
          offline_uuid = COALESCE(excluded.offline_uuid, orders.offline_uuid),
          order_source = excluded.order_source,
          pending_sync = 0
      `);

      for (const ord of catalog.orders) {
        if (pendingOrders.ids.has(Number(ord.id)) || (ord.offline_uuid && pendingOrders.uuids.has(String(ord.offline_uuid)))) continue;
        if (ord.offline_uuid) {
          const dupOrd = findOrdByUuidStmt.get(ord.offline_uuid, ord.id);
          if (dupOrd) {
            if (delDupOrdItemsStmt) try { delDupOrdItemsStmt.run(dupOrd.id); } catch {}
            if (delDupOrdPayStmt) try { delDupOrdPayStmt.run(dupOrd.id); } catch {}
            if (updDupRetStmt) try { updDupRetStmt.run(ord.id, dupOrd.id); } catch {}
            if (updDupAltStmt) try { updDupAltStmt.run(ord.id, dupOrd.id); } catch {}
            delDupOrdStmt.run(dupOrd.id);
          }
        }
        ordStmt.run(
          ord.id,
          ord.customer_id || null,
          ord.seller_id || null,
          toSqliteTimestamp(ord.order_date),
          Number(ord.total_amount || 0),
          Number(ord.paid_amount || 0),
          Number(ord.change_amount || 0),
          ord.status || 'completed',
          ord.branch_id || 1,
          ord.payment_method || 'cash',
          Number(ord.total_cost_price || 0),
          Number(ord.profit || 0),
          Number(ord.invoice_discount || 0),
          ord.invoice_discount_type || 'amount',
          ord.branch_invoice_number !== null && ord.branch_invoice_number !== undefined ? String(ord.branch_invoice_number) : null,
          Number(ord.cash_amount || 0),
          Number(ord.card_amount || 0),
          Number(ord.wallet_amount || 0),
          Number(ord.bank_transfer_amount || 0),
          Number(ord.customer_credit_amount || 0),
          Number(ord.wallet_overpayment_amount || 0),
          toSqliteJson(ord.payment_splits),
          ord.offline_uuid || null,
          ord.order_source || 'pos'
        );
      }

      if (Array.isArray(catalog.order_items)) {
        const itemsByOrder = new Map();
        for (const oi of catalog.order_items) {
          const oid = Number(oi.order_id);
          if (!itemsByOrder.has(oid)) itemsByOrder.set(oid, []);
          itemsByOrder.get(oid).push(oi);
        }
        const delOiStmt = sqlite.prepare('DELETE FROM order_items WHERE order_id = ?');
        const oiStmt = sqlite.prepare(`
          INSERT INTO order_items (id, order_id, inventory_id, quantity, price_at_time, discount, discount_type, size, color)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            order_id = excluded.order_id,
            inventory_id = excluded.inventory_id,
            quantity = excluded.quantity,
            price_at_time = excluded.price_at_time,
            discount = excluded.discount,
            discount_type = excluded.discount_type,
            size = excluded.size,
            color = COALESCE(excluded.color, order_items.color)
        `);
        for (const ord of catalog.orders) {
          const oid = Number(ord.id);
          if (pendingOrders.ids.has(oid) || (ord.offline_uuid && pendingOrders.uuids.has(String(ord.offline_uuid)))) continue;
          delOiStmt.run(oid);
          const list = itemsByOrder.get(oid) || [];
          for (const oi of list) {
            oiStmt.run(
              oi.id,
              oid,
              oi.inventory_id || null,
              Number(oi.quantity || 1),
              Number(oi.price_at_time || 0),
              Number(oi.discount || 0),
              oi.discount_type || 'amount',
              oi.size || null,
              oi.color || null
            );
          }
        }
      }

      if (Array.isArray(catalog.order_payments)) {
        const pmsByOrder = new Map();
        for (const op of catalog.order_payments) {
          const oid = Number(op.order_id);
          if (!pmsByOrder.has(oid)) pmsByOrder.set(oid, []);
          pmsByOrder.get(oid).push(op);
        }
        const delOpStmt = sqlite.prepare('DELETE FROM order_payments WHERE order_id = ?');
        const cleanStaleOpUuidStmt = sqlite.prepare('DELETE FROM order_payments WHERE offline_uuid = ? AND id != ?');
        const opStmt = sqlite.prepare(`
          INSERT INTO order_payments (id, order_id, amount, payment_method, payment_date, branch_id, seller_id, notes, offline_uuid, pending_sync)
          VALUES (?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, ?, 0)
          ON CONFLICT(id) DO UPDATE SET
            order_id = excluded.order_id,
            amount = excluded.amount,
            payment_method = excluded.payment_method,
            payment_date = COALESCE(excluded.payment_date, order_payments.payment_date),
            branch_id = excluded.branch_id,
            seller_id = excluded.seller_id,
            notes = excluded.notes,
            offline_uuid = COALESCE(excluded.offline_uuid, order_payments.offline_uuid),
            pending_sync = 0
        `);
        for (const ord of catalog.orders) {
          const oid = Number(ord.id);
          if (pendingOrders.ids.has(oid) || (ord.offline_uuid && pendingOrders.uuids.has(String(ord.offline_uuid)))) continue;
          delOpStmt.run(oid);
          const list = pmsByOrder.get(oid) || [];
          for (const op of list) {
            if (op.offline_uuid) cleanStaleOpUuidStmt.run(op.offline_uuid, op.id);
            opStmt.run(
              op.id,
              oid,
              Number(op.amount || 0),
              op.payment_method || 'cash',
              toSqliteTimestamp(op.payment_date),
              op.branch_id || 1,
              op.seller_id || null,
              op.notes || null,
              op.offline_uuid || null
            );
          }
        }
      }
    }

    // 18. Returns & Return Items
    if (Array.isArray(catalog.returns)) {
      ensureCol('returns', 'refund_method', "TEXT DEFAULT 'cash'");
      ensureCol('returns', 'pending_sync', 'INTEGER DEFAULT 1');
      ensureCol('return_items', 'size', 'TEXT');
      ensureCol('return_items', 'color', 'TEXT');
      ensureCol('return_items', 'discount', 'REAL DEFAULT 0');
      ensureCol('return_items', 'discount_type', "TEXT DEFAULT 'amount'");

      const pendingReturns = getPendingSyncTracker('return');
      const findRetByUuidStmt = sqlite.prepare('SELECT id FROM returns WHERE offline_uuid = ? AND id != ?');
      const retStmt = sqlite.prepare(`
        INSERT INTO returns (id, order_id, return_date, total_return_amount, reason, seller_id, branch_id, refund_method, offline_uuid, pending_sync)
        VALUES (?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, ?, ?, ?, 0)
        ON CONFLICT(id) DO UPDATE SET
          order_id = excluded.order_id,
          return_date = COALESCE(excluded.return_date, returns.return_date),
          total_return_amount = excluded.total_return_amount,
          reason = excluded.reason,
          seller_id = excluded.seller_id,
          branch_id = excluded.branch_id,
          refund_method = excluded.refund_method,
          offline_uuid = COALESCE(excluded.offline_uuid, returns.offline_uuid),
          pending_sync = 0
      `);

      for (const ret of catalog.returns) {
        if (pendingReturns.ids.has(Number(ret.id)) || (ret.offline_uuid && pendingReturns.uuids.has(String(ret.offline_uuid)))) continue;
        if (ret.offline_uuid) {
          const dupRet = findRetByUuidStmt.get(ret.offline_uuid, ret.id);
          if (dupRet) {
            try { sqlite.prepare('DELETE FROM return_items WHERE return_id = ?').run(dupRet.id); } catch {}
            sqlite.prepare('DELETE FROM returns WHERE id = ?').run(dupRet.id);
          }
        }
        retStmt.run(
          ret.id,
          ret.order_id || null,
          toSqliteTimestamp(ret.return_date),
          Number(ret.total_return_amount || 0),
          ret.reason || null,
          ret.seller_id || null,
          ret.branch_id || 1,
          ret.refund_method || 'cash',
          ret.offline_uuid || null
        );
      }

      if (Array.isArray(catalog.return_items)) {
        const riByRet = new Map();
        for (const ri of catalog.return_items) {
          const rid = Number(ri.return_id);
          if (!riByRet.has(rid)) riByRet.set(rid, []);
          riByRet.get(rid).push(ri);
        }
        const delRiStmt = sqlite.prepare('DELETE FROM return_items WHERE return_id = ?');
        const riStmt = sqlite.prepare(`
          INSERT INTO return_items (id, return_id, inventory_id, quantity, price_at_time, size, color, discount, discount_type)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            return_id = excluded.return_id,
            inventory_id = excluded.inventory_id,
            quantity = excluded.quantity,
            price_at_time = excluded.price_at_time,
            size = excluded.size,
            color = COALESCE(excluded.color, return_items.color),
            discount = excluded.discount,
            discount_type = excluded.discount_type
        `);
        for (const ret of catalog.returns) {
          const rid = Number(ret.id);
          if (pendingReturns.ids.has(rid) || (ret.offline_uuid && pendingReturns.uuids.has(String(ret.offline_uuid)))) continue;
          delRiStmt.run(rid);
          const list = riByRet.get(rid) || [];
          for (const ri of list) {
            riStmt.run(
              ri.id,
              rid,
              ri.inventory_id || null,
              Number(ri.quantity || 1),
              Number(ri.price_at_time || 0),
              ri.size || null,
              ri.color || null,
              Number(ri.discount || 0),
              ri.discount_type || 'amount'
            );
          }
        }
      }
    }

    // 19. Rentals & Rental Payments
    if (Array.isArray(catalog.rentals)) {
      ensureCol('rentals', 'deposit', 'REAL DEFAULT 0');
      ensureCol('rentals', 'remaining', 'REAL DEFAULT 0');
      ensureCol('rentals', 'national_id', 'TEXT');
      ensureCol('rentals', 'id_card_guarantee', 'INTEGER DEFAULT 0');
      ensureCol('rentals', 'sale_order_id', 'INTEGER');
      ensureCol('rentals', 'actual_pickup_date', 'TEXT');
      ensureCol('rentals', 'is_prepared', 'INTEGER DEFAULT 0');
      ensureCol('rentals', 'prepared_at', 'TEXT');
      ensureCol('rentals', 'prepared_by', 'INTEGER');
      ensureCol('rentals', 'prep_notes', 'TEXT');
      ensureCol('rentals', 'cash_amount', 'REAL DEFAULT 0');
      ensureCol('rentals', 'card_amount', 'REAL DEFAULT 0');
      ensureCol('rentals', 'wallet_amount', 'REAL DEFAULT 0');
      ensureCol('rentals', 'bank_transfer_amount', 'REAL DEFAULT 0');
      ensureCol('rentals', 'customer_credit_amount', 'REAL DEFAULT 0');
      ensureCol('rentals', 'wallet_overpayment_amount', 'REAL DEFAULT 0');
      ensureCol('rentals', 'payment_splits', 'TEXT');
      ensureCol('rentals', 'custom_items', 'TEXT');
      ensureCol('rentals', 'pending_sync', 'INTEGER DEFAULT 1');
      ensureCol('rental_payments', 'payment_type', "TEXT DEFAULT 'settlement'");
      ensureCol('rental_payments', 'offline_uuid', 'TEXT');
      ensureCol('rental_payments', 'pending_sync', 'INTEGER DEFAULT 1');

      const pendingRentals = getPendingSyncTracker(['rental', 'rental_status']);
      try {
        const localPendingRents = sqlite.prepare('SELECT id, offline_uuid, rental_group_uuid FROM rentals WHERE pending_sync = 1').all();
        for (const lr of localPendingRents) {
          if (lr.id) pendingRentals.ids.add(Number(lr.id));
          if (lr.offline_uuid) pendingRentals.uuids.add(String(lr.offline_uuid));
          if (lr.rental_group_uuid) pendingRentals.groupUuids.add(String(lr.rental_group_uuid));
        }
        // Also propagate group_uuid protection across all local siblings of any pending rental ID/UUID
        if (pendingRentals.ids.size > 0 || pendingRentals.uuids.size > 0) {
          const allLocalGroups = sqlite.prepare('SELECT id, offline_uuid, rental_group_uuid FROM rentals WHERE rental_group_uuid IS NOT NULL').all();
          for (const gr of allLocalGroups) {
            if (pendingRentals.ids.has(Number(gr.id)) || (gr.offline_uuid && pendingRentals.uuids.has(String(gr.offline_uuid)))) {
              pendingRentals.groupUuids.add(String(gr.rental_group_uuid));
            }
          }
          for (const gr of allLocalGroups) {
            if (pendingRentals.groupUuids.has(String(gr.rental_group_uuid))) {
              pendingRentals.ids.add(Number(gr.id));
              if (gr.offline_uuid) pendingRentals.uuids.add(String(gr.offline_uuid));
            }
          }
        }
      } catch {}
      const findRentByUuidStmt = sqlite.prepare('SELECT id FROM rentals WHERE offline_uuid = ? AND id != ?');
      const rentStmt = sqlite.prepare(`
        INSERT INTO rentals (
          id, customer_id, inventory_id, rental_inventory_id, seller_id, branch_id, branch_invoice_number,
          booking_date, pickup_date, return_date, actual_return_date, actual_pickup_date,
          total_price, deposit_amount, deposit, paid_amount, remaining_amount, remaining,
          status, notes, daily_fine, fine_amount, payment_method, national_id, id_card_guarantee,
          sale_order_id, offline_uuid, rental_group_uuid, is_prepared, prepared_at, prepared_by, prep_notes,
          cash_amount, card_amount, wallet_amount, bank_transfer_amount, customer_credit_amount, wallet_overpayment_amount, payment_splits, custom_items, pending_sync
        )
        VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          COALESCE(?, CURRENT_DATE), ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, 0
        )
        ON CONFLICT(id) DO UPDATE SET
          customer_id = excluded.customer_id,
          inventory_id = excluded.inventory_id,
          rental_inventory_id = excluded.rental_inventory_id,
          seller_id = excluded.seller_id,
          branch_id = excluded.branch_id,
          branch_invoice_number = COALESCE(excluded.branch_invoice_number, rentals.branch_invoice_number),
          booking_date = COALESCE(excluded.booking_date, rentals.booking_date),
          pickup_date = excluded.pickup_date,
          return_date = excluded.return_date,
          actual_return_date = excluded.actual_return_date,
          actual_pickup_date = excluded.actual_pickup_date,
          total_price = excluded.total_price,
          deposit_amount = excluded.deposit_amount,
          deposit = excluded.deposit,
          paid_amount = excluded.paid_amount,
          remaining_amount = excluded.remaining_amount,
          remaining = excluded.remaining,
          status = excluded.status,
          notes = excluded.notes,
          daily_fine = excluded.daily_fine,
          fine_amount = excluded.fine_amount,
          payment_method = excluded.payment_method,
          national_id = excluded.national_id,
          id_card_guarantee = excluded.id_card_guarantee,
          sale_order_id = excluded.sale_order_id,
          offline_uuid = COALESCE(excluded.offline_uuid, rentals.offline_uuid),
          rental_group_uuid = excluded.rental_group_uuid,
          is_prepared = excluded.is_prepared,
          prepared_at = excluded.prepared_at,
          prepared_by = excluded.prepared_by,
          prep_notes = excluded.prep_notes,
          cash_amount = excluded.cash_amount,
          card_amount = excluded.card_amount,
          wallet_amount = excluded.wallet_amount,
          bank_transfer_amount = excluded.bank_transfer_amount,
          customer_credit_amount = excluded.customer_credit_amount,
          wallet_overpayment_amount = excluded.wallet_overpayment_amount,
          payment_splits = excluded.payment_splits,
          custom_items = excluded.custom_items,
          pending_sync = 0
      `);

      for (const r of catalog.rentals) {
        if (
          pendingRentals.ids.has(Number(r.id)) ||
          (r.offline_uuid && pendingRentals.uuids.has(String(r.offline_uuid))) ||
          (r.rental_group_uuid && pendingRentals.groupUuids.has(String(r.rental_group_uuid)))
        ) continue;
        if (r.offline_uuid) {
          const dupR = findRentByUuidStmt.get(r.offline_uuid, r.id);
          if (dupR) {
            try { sqlite.prepare('DELETE FROM rental_payments WHERE rental_id = ?').run(dupR.id); } catch {}
            sqlite.prepare('DELETE FROM rentals WHERE id = ?').run(dupR.id);
          }
        }
        const depVal = Number(r.deposit ?? r.deposit_amount ?? 0);
        const remVal = Number(r.remaining ?? r.remaining_amount ?? 0);
        rentStmt.run(
          r.id,
          r.customer_id || null,
          r.inventory_id || null,
          r.rental_inventory_id || null,
          r.seller_id || null,
          r.branch_id || 1,
          r.branch_invoice_number || null,
          toSqliteDate(r.booking_date),
          toSqliteDate(r.pickup_date) || toSqliteDate(new Date()),
          toSqliteDate(r.return_date) || toSqliteDate(new Date()),
          toSqliteDate(r.actual_return_date),
          toSqliteTimestamp(r.actual_pickup_date),
          Number(r.total_price || 0),
          depVal,
          depVal,
          Number(r.paid_amount || 0),
          remVal,
          remVal,
          r.status || 'booked',
          r.notes || null,
          Number(r.daily_fine ?? 50),
          Number(r.fine_amount || 0),
          r.payment_method || 'cash',
          r.national_id || null,
          r.id_card_guarantee ? 1 : 0,
          r.sale_order_id || null,
          r.offline_uuid || null,
          r.rental_group_uuid || null,
          r.is_prepared ? 1 : 0,
          toSqliteTimestamp(r.prepared_at),
          r.prepared_by || null,
          r.prep_notes || null,
          Number(r.cash_amount || 0),
          Number(r.card_amount || 0),
          Number(r.wallet_amount || 0),
          Number(r.bank_transfer_amount || 0),
          Number(r.customer_credit_amount || 0),
          Number(r.wallet_overpayment_amount || 0),
          toSqliteJson(r.payment_splits),
          toSqliteJson(r.custom_items)
        );
      }

      if (Array.isArray(catalog.rental_payments)) {
        const pmsByRental = new Map();
        for (const rp of catalog.rental_payments) {
          const rid = Number(rp.rental_id);
          if (!pmsByRental.has(rid)) pmsByRental.set(rid, []);
          pmsByRental.get(rid).push(rp);
        }
        const delRpStmt = sqlite.prepare('DELETE FROM rental_payments WHERE rental_id = ?');
        const cleanStaleRpUuidStmt = sqlite.prepare('DELETE FROM rental_payments WHERE offline_uuid = ? AND id != ?');
        const rpStmt = sqlite.prepare(`
          INSERT INTO rental_payments (id, rental_id, amount, payment_method, payment_type, payment_date, branch_id, seller_id, notes, offline_uuid, pending_sync)
          VALUES (?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, ?, 0)
          ON CONFLICT(id) DO UPDATE SET
            rental_id = excluded.rental_id,
            amount = excluded.amount,
            payment_method = excluded.payment_method,
            payment_type = COALESCE(excluded.payment_type, rental_payments.payment_type, 'settlement'),
            payment_date = COALESCE(excluded.payment_date, rental_payments.payment_date),
            branch_id = excluded.branch_id,
            seller_id = excluded.seller_id,
            notes = excluded.notes,
            offline_uuid = COALESCE(excluded.offline_uuid, rental_payments.offline_uuid),
            pending_sync = 0
        `);
        for (const r of catalog.rentals) {
          const rid = Number(r.id);
          if (
            pendingRentals.ids.has(rid) ||
            (r.offline_uuid && pendingRentals.uuids.has(String(r.offline_uuid))) ||
            (r.rental_group_uuid && pendingRentals.groupUuids.has(String(r.rental_group_uuid)))
          ) continue;
          delRpStmt.run(rid);
          const list = pmsByRental.get(rid) || [];
          for (const rp of list) {
            if (rp.offline_uuid) cleanStaleRpUuidStmt.run(rp.offline_uuid, rp.id);
            rpStmt.run(
              rp.id,
              rid,
              Number(rp.amount || 0),
              rp.payment_method || 'cash',
              rp.payment_type || (Number(rp.amount || 0) < 0 ? 'cancellation_refund' : 'settlement'),
              toSqliteTimestamp(rp.payment_date),
              rp.branch_id || 1,
              rp.seller_id || null,
              rp.notes || null,
              rp.offline_uuid || null
            );
          }
        }
      }
    }

    // 20. Supplier Transactions & Supply Records
    const pendingSupOps = getPendingSyncTracker(['supplier_transaction', 'product', 'inventory']);
    const hasPendingSupOps = pendingSupOps.ids.size > 0 || pendingSupOps.uuids.size > 0;

    if (Array.isArray(catalog.supplier_transactions) && !hasPendingSupOps) {
      ensureCol('supplier_transactions', 'payment_method', "TEXT DEFAULT 'cash'");
      ensureCol('supplier_transactions', 'paid_from_drawer', 'INTEGER DEFAULT 1');
      ensureCol('supplier_transactions', 'branch_id', 'INTEGER');

      const stStmt = sqlite.prepare(`
        INSERT INTO supplier_transactions (id, supplier_id, branch_id, transaction_type, amount, payment_method, paid_from_drawer, transaction_date, notes, purchase_batch_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          supplier_id = excluded.supplier_id,
          branch_id = excluded.branch_id,
          transaction_type = excluded.transaction_type,
          amount = excluded.amount,
          payment_method = excluded.payment_method,
          paid_from_drawer = excluded.paid_from_drawer,
          transaction_date = COALESCE(excluded.transaction_date, supplier_transactions.transaction_date),
          notes = excluded.notes,
          purchase_batch_id = excluded.purchase_batch_id
      `);
      const incomingStIds = new Set();
      for (const st of catalog.supplier_transactions) {
        incomingStIds.add(Number(st.id));
        const syncMatch = String(st.notes || '').match(/\[SYNC-([^\]]+)\]/);
        if (syncMatch) {
          try {
            sqlite.prepare('DELETE FROM supplier_transactions WHERE notes LIKE ? AND id != ?').run(`%${syncMatch[0]}%`, st.id);
          } catch {}
        }
        stStmt.run(
          st.id,
          st.supplier_id || null,
          st.branch_id || null,
          st.transaction_type || 'payment',
          Number(st.amount || 0),
          st.payment_method || 'cash',
          st.paid_from_drawer === false || st.paid_from_drawer === 0 ? 0 : 1,
          toSqliteTimestamp(st.transaction_date),
          st.notes || null,
          st.purchase_batch_id || null
        );
      }
      try {
        const localSts = sqlite.prepare('SELECT id FROM supplier_transactions').all();
        const delStStmt = sqlite.prepare('DELETE FROM supplier_transactions WHERE id = ?');
        for (const lst of localSts) {
          if (!incomingStIds.has(Number(lst.id))) {
            delStStmt.run(lst.id);
          }
        }
      } catch {}
    }

    if (Array.isArray(catalog.supply_records) && !hasPendingSupOps) {
      ensureCol('supply_records', 'supplier_transaction_id', 'INTEGER');
      const srStmt = sqlite.prepare(`
        INSERT INTO supply_records (id, supplier_id, inventory_id, branch_id, quantity, supply_date, cost_price, notes, purchase_batch_id, supplier_transaction_id)
        VALUES (?, ?, ?, ?, ?, COALESCE(?, CURRENT_DATE), ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          supplier_id = excluded.supplier_id,
          inventory_id = excluded.inventory_id,
          branch_id = excluded.branch_id,
          quantity = excluded.quantity,
          supply_date = COALESCE(excluded.supply_date, supply_records.supply_date),
          cost_price = excluded.cost_price,
          notes = excluded.notes,
          purchase_batch_id = excluded.purchase_batch_id,
          supplier_transaction_id = excluded.supplier_transaction_id
      `);
      const incomingSrIds = new Set();
      for (const sr of catalog.supply_records) {
        incomingSrIds.add(Number(sr.id));
        srStmt.run(
          sr.id,
          sr.supplier_id || null,
          sr.inventory_id || null,
          sr.branch_id || 1,
          Number(sr.quantity || 0),
          toSqliteDate(sr.supply_date),
          Number(sr.cost_price || 0),
          sr.notes || null,
          sr.purchase_batch_id || null,
          sr.supplier_transaction_id || null
        );
      }
      try {
        const localSrs = sqlite.prepare('SELECT id FROM supply_records').all();
        const delSrStmt = sqlite.prepare('DELETE FROM supply_records WHERE id = ?');
        for (const lsr of localSrs) {
          if (!incomingSrIds.has(Number(lsr.id))) {
            delSrStmt.run(lsr.id);
          }
        }
      } catch {}
    }

    // 21. Worn Products
    if (Array.isArray(catalog.worn_products)) {
      ensureCol('worn_products', 'occurred_at', 'TEXT');
      ensureCol('worn_products', 'reported_by', 'INTEGER');
      ensureCol('worn_products', 'status', "TEXT DEFAULT 'reported'");
      ensureCol('worn_products', 'pending_sync', 'INTEGER DEFAULT 1');
      ensureCol('worn_products', 'color_name', 'TEXT');
      ensureCol('worn_products', 'size_name', 'TEXT');
      ensureCol('worn_products', 'sizes_data', 'TEXT');
      ensureCol('worn_products', 'deduct_stock', 'INTEGER DEFAULT 1');

      const pendingWorn = getPendingSyncTracker('worn_product');
      const cleanStaleWpStmt = sqlite.prepare('DELETE FROM worn_products WHERE offline_uuid = ? AND id != ?');
      const wpStmt = sqlite.prepare(`
        INSERT INTO worn_products (
          id, product_type, inventory_id, rental_inventory_id, branch_id, quantity,
          condition, reason, estimated_loss, notes, reported_by, occurred_at, status,
          created_by, created_at, offline_uuid, pending_sync, color_name, size_name, sizes_data, deduct_stock
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_DATE), ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, 0, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          product_type = excluded.product_type,
          inventory_id = excluded.inventory_id,
          rental_inventory_id = excluded.rental_inventory_id,
          branch_id = excluded.branch_id,
          quantity = excluded.quantity,
          condition = excluded.condition,
          reason = excluded.reason,
          estimated_loss = excluded.estimated_loss,
          notes = excluded.notes,
          reported_by = excluded.reported_by,
          occurred_at = COALESCE(excluded.occurred_at, worn_products.occurred_at),
          status = excluded.status,
          offline_uuid = COALESCE(excluded.offline_uuid, worn_products.offline_uuid),
          color_name = excluded.color_name,
          size_name = excluded.size_name,
          sizes_data = excluded.sizes_data,
          deduct_stock = excluded.deduct_stock,
          pending_sync = 0
      `);
      for (const wp of catalog.worn_products) {
        if (pendingWorn.ids.has(Number(wp.id)) || (wp.offline_uuid && pendingWorn.uuids.has(String(wp.offline_uuid)))) continue;
        if (wp.offline_uuid) cleanStaleWpStmt.run(wp.offline_uuid, wp.id);
        wpStmt.run(
          wp.id,
          wp.product_type || 'sales',
          wp.inventory_id || null,
          wp.rental_inventory_id || null,
          wp.branch_id || 1,
          Number(wp.quantity || 1),
          wp.condition || 'worn',
          wp.reason || null,
          Number(wp.estimated_loss || 0),
          wp.notes || null,
          wp.reported_by || null,
          toSqliteDate(wp.occurred_at),
          wp.status || 'recorded',
          wp.created_by ?? wp.reported_by ?? null,
          toSqliteTimestamp(wp.created_at),
          wp.offline_uuid || null,
          wp.color_name || null,
          wp.size_name || null,
          toSqliteJson(wp.sizes_data),
          wp.deduct_stock === false || wp.deduct_stock === 0 ? 0 : 1
        );
      }
    }

    // 22. Stock Transfers
    if (Array.isArray(catalog.stock_transfers)) {
      ensureCol('stock_transfers', 'updated_at', 'TEXT');
      ensureCol('stock_transfers', 'sizes_data', 'TEXT');
      ensureCol('stock_transfers', 'created_by', 'INTEGER');
      ensureCol('stock_transfers', 'sender_id', 'INTEGER');
      ensureCol('stock_transfers', 'received_by', 'INTEGER');
      ensureCol('stock_transfers', 'sender_name', 'TEXT');
      ensureCol('stock_transfers', 'received_by_name', 'TEXT');
      ensureCol('stock_transfers', 'created_by_name', 'TEXT');
      ensureCol('stock_transfers', 'notes', 'TEXT');
      ensureCol('stock_transfers', 'priority', "TEXT DEFAULT 'normal'");
      ensureCol('stock_transfers', 'offline_uuid', 'TEXT');

      const pendingTransfers = getPendingSyncTracker('stock_transfer');
      const cleanStaleTrUuidStmt = sqlite.prepare('DELETE FROM stock_transfers WHERE offline_uuid = ? AND id != ?');
      const trStmt = sqlite.prepare(`
        INSERT INTO stock_transfers (
          id, inventory_id, from_branch_id, to_branch_id, quantity, transfer_date,
          status, updated_at, sizes_data, created_by, sender_id, received_by,
          sender_name, received_by_name, created_by_name, notes, priority, offline_uuid
        )
        VALUES (?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          inventory_id = excluded.inventory_id,
          from_branch_id = excluded.from_branch_id,
          to_branch_id = excluded.to_branch_id,
          quantity = excluded.quantity,
          transfer_date = COALESCE(excluded.transfer_date, stock_transfers.transfer_date),
          status = excluded.status,
          updated_at = excluded.updated_at,
          sizes_data = excluded.sizes_data,
          created_by = excluded.created_by,
          sender_id = excluded.sender_id,
          received_by = excluded.received_by,
          sender_name = excluded.sender_name,
          received_by_name = excluded.received_by_name,
          created_by_name = excluded.created_by_name,
          notes = excluded.notes,
          priority = excluded.priority,
          offline_uuid = COALESCE(excluded.offline_uuid, stock_transfers.offline_uuid)
      `);
      const incomingTrIds = new Set();
      for (const tr of catalog.stock_transfers) {
        incomingTrIds.add(Number(tr.id));
        if (pendingTransfers.ids.has(Number(tr.id)) || (tr.offline_uuid && pendingTransfers.uuids.has(String(tr.offline_uuid)))) continue;
        if (tr.offline_uuid) cleanStaleTrUuidStmt.run(tr.offline_uuid, tr.id);
        trStmt.run(
          tr.id,
          tr.inventory_id || null,
          tr.from_branch_id || null,
          tr.to_branch_id || null,
          Number(tr.quantity || 0),
          toSqliteTimestamp(tr.transfer_date),
          tr.status || 'completed',
          toSqliteTimestamp(tr.updated_at),
          toSqliteJson(tr.sizes_data),
          tr.created_by || null,
          tr.sender_id || null,
          tr.received_by || null,
          tr.sender_name || null,
          tr.received_by_name || null,
          tr.created_by_name || null,
          tr.notes || null,
          tr.priority || 'normal',
          tr.offline_uuid || null
        );
      }
      try {
        const localTrs = sqlite.prepare('SELECT id, offline_uuid FROM stock_transfers').all();
        const delTrStmt = sqlite.prepare('DELETE FROM stock_transfers WHERE id = ?');
        for (const ltr of localTrs) {
          const isPending = pendingTransfers.ids.has(Number(ltr.id)) || (ltr.offline_uuid && pendingTransfers.uuids.has(String(ltr.offline_uuid)));
          if (!isPending && !incomingTrIds.has(Number(ltr.id))) {
            delTrStmt.run(ltr.id);
          }
        }
      } catch {}
    }

    if (Array.isArray(catalog.employee_branch_transfers)) {
      try {
        const ebtStmt = sqlite.prepare(`
          INSERT INTO employee_branch_transfers (id, employee_id, from_branch_id, to_branch_id, effective_date, notes, transferred_by, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            employee_id = excluded.employee_id,
            from_branch_id = excluded.from_branch_id,
            to_branch_id = excluded.to_branch_id,
            effective_date = excluded.effective_date,
            notes = excluded.notes,
            transferred_by = excluded.transferred_by
        `);
        for (const t of catalog.employee_branch_transfers) {
          ebtStmt.run(
            t.id,
            t.employee_id,
            t.from_branch_id || null,
            t.to_branch_id,
            toSqliteDate(t.effective_date) || toSqliteDate(new Date()),
            t.notes || null,
            t.transferred_by || null,
            toSqliteTimestamp(t.created_at)
          );
        }
      } catch (err) {
        console.warn('Could not import employee_branch_transfers into SQLite:', err.message);
      }
    }

    const importedAt = new Date().toISOString();
    state.lastCatalogImportedAt = importedAt;

    return {
      ok: true,
      imported_at: importedAt,
      counts: {
        users: catalog.users?.length || 0,
        inventory: catalog.inventory?.length || 0,
        customers: catalog.customers?.length || 0,
        branches: catalog.branches?.length || 0,
        expenses: catalog.expenses?.length || 0,
        orders: catalog.orders?.length || 0,
        rentals: catalog.rentals?.length || 0,
        tailoring_orders: catalog.tailoring_orders?.length || 0,
      }
    };
  };

  if ((!targetSqlite || targetSqlite === db.sqlite) && typeof db.transaction === 'function') {
    return await db.transaction(async (tx) => {
      const activeSqlite = tx.sqlite || baseSqlite;
      return executeImport(activeSqlite);
    });
  }

  baseSqlite.exec('BEGIN IMMEDIATE;');
  try {
    const res = executeImport(baseSqlite);
    baseSqlite.exec('COMMIT;');
    return res;
  } catch (err) {
    try { baseSqlite.exec('ROLLBACK;'); } catch {}
    console.error('Failed to import catalog into branch SQLite:', err);
    throw err;
  }
}

async function pullCatalogFromCentral({ force = false, fullReset = false, expectedResetToken = null } = {}) {
  if (!config.SYNC_SERVER_URL) {
    return { ok: false, error: 'SYNC_SERVER_URL is not configured' };
  }

  const url = `${config.SYNC_SERVER_URL}/api/sync/catalog?branch_id=${config.BRANCH_ID || ''}`;
  const headers = {
    'Accept': 'application/json',
    ...(config.SYNC_API_KEY ? { 'x-sync-key': config.SYNC_API_KEY } : {}),
    ...(!force && !fullReset && state.lastCatalogEtag ? { 'If-None-Match': state.lastCatalogEtag } : {}),
  };

  console.log(`[Sync] Pulling latest catalog from central: ${url}`);
  const response = await fetchWithTimeout(url, { method: 'GET', headers }, 25000);

  if (response.status === 304) {
    const nowIso = new Date().toISOString();
    state.lastTransfersDeltaAt = nowIso;
    return {
      ok: true,
      unchanged: true,
      imported_at: state.lastCatalogImportedAt || nowIso,
    };
  }

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Catalog pull failed (${response.status}): ${errText.slice(0, 300)}`);
  }

  const responseEtag = response.headers?.get ? response.headers.get('etag') : null;
  const catalog = await response.json();
  const importResult = await importCatalogIntoBranch(catalog, null, { fullReset, expectedResetToken });
  if (responseEtag) {
    state.lastCatalogEtag = responseEtag;
  }
  if (catalog?.timestamp) {
    state.lastTransfersDeltaAt = catalog.timestamp;
  }
  console.log(`[Sync] Successfully imported catalog at ${importResult.imported_at}:`, importResult.counts);

  return importResult;
}

module.exports = {
  importCatalogIntoBranch,
  pullCatalogFromCentral,
};
