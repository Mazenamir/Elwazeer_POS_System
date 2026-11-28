-- Migration 034: Transfer performance indexes, offline UUID tracking for stock_transfers & alterations, and alteration item/size tracking

CREATE INDEX IF NOT EXISTS idx_stock_transfers_status_from_date
  ON stock_transfers (status, from_branch_id, transfer_date DESC);

CREATE INDEX IF NOT EXISTS idx_stock_transfers_status_to_date
  ON stock_transfers (status, to_branch_id, transfer_date DESC);

CREATE INDEX IF NOT EXISTS idx_stock_transfers_date_id
  ON stock_transfers (transfer_date DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_stock_transfers_inv_status
  ON stock_transfers (inventory_id, status);

CREATE INDEX IF NOT EXISTS idx_stock_transfers_updated_at
  ON stock_transfers (updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_inventory_branches_branch_inv
  ON inventory_branches (branch_id, inventory_id);

CREATE INDEX IF NOT EXISTS idx_inventory_lower_trim_name
  ON inventory (LOWER(TRIM(name)));

ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS offline_uuid UUID;
CREATE UNIQUE INDEX IF NOT EXISTS idx_stock_transfers_offline_uuid
  ON stock_transfers (offline_uuid) WHERE offline_uuid IS NOT NULL;

ALTER TABLE alterations ADD COLUMN IF NOT EXISTS offline_uuid UUID;
CREATE UNIQUE INDEX IF NOT EXISTS idx_alterations_offline_uuid
  ON alterations (offline_uuid) WHERE offline_uuid IS NOT NULL;

ALTER TABLE alterations ADD COLUMN IF NOT EXISTS order_item_id INTEGER;
ALTER TABLE alterations ADD COLUMN IF NOT EXISTS product_size VARCHAR(100);
CREATE INDEX IF NOT EXISTS idx_alterations_order_id ON alterations (order_id);
CREATE INDEX IF NOT EXISTS idx_alterations_branch_created ON alterations (branch_id, created_at DESC);
