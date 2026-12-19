-- 039_rental_stock_transfers.sql
-- Extend stock_transfers to support rental inventory inter-branch transfers

ALTER TABLE stock_transfers
  ADD COLUMN IF NOT EXISTS inventory_type TEXT NOT NULL DEFAULT 'sales';

ALTER TABLE stock_transfers
  ADD COLUMN IF NOT EXISTS rental_inventory_id INTEGER REFERENCES rental_inventory(id) ON DELETE CASCADE;

ALTER TABLE stock_transfers
  ALTER COLUMN inventory_id DROP NOT NULL;

CREATE INDEX IF NOT EXISTS idx_stock_transfers_rental_inv
  ON stock_transfers (rental_inventory_id)
  WHERE rental_inventory_id IS NOT NULL;
