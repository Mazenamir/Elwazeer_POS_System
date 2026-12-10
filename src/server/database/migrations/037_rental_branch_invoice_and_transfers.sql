-- 037_rental_branch_invoice_and_transfers.sql
-- 1) Per-branch sequential invoice numbering for rentals
ALTER TABLE rentals ADD COLUMN IF NOT EXISTS branch_invoice_number INTEGER;
CREATE INDEX IF NOT EXISTS idx_rentals_branch_invoice_number ON rentals(branch_id, branch_invoice_number);

-- Backfill branch_invoice_number per branch, keeping all rows in the same rental_group_uuid on the same number
WITH grouped AS (
  SELECT
    COALESCE(branch_id, 1) AS b_id,
    COALESCE(rental_group_uuid::text, id::text) AS grp_key,
    MIN(id) AS min_id
  FROM rentals
  WHERE branch_invoice_number IS NULL
  GROUP BY COALESCE(branch_id, 1), COALESCE(rental_group_uuid::text, id::text)
),
existing_max AS (
  SELECT COALESCE(branch_id, 1) AS b_id, COALESCE(MAX(branch_invoice_number), 0) AS max_no
  FROM rentals
  GROUP BY COALESCE(branch_id, 1)
),
numbered AS (
  SELECT
    g.b_id,
    g.grp_key,
    COALESCE(em.max_no, 0) + ROW_NUMBER() OVER (PARTITION BY g.b_id ORDER BY g.min_id ASC) AS next_no
  FROM grouped g
  LEFT JOIN existing_max em ON em.b_id = g.b_id
)
UPDATE rentals r
SET branch_invoice_number = n.next_no
FROM numbered n
WHERE r.branch_invoice_number IS NULL
  AND COALESCE(r.branch_id, 1) = n.b_id
  AND COALESCE(r.rental_group_uuid::text, r.id::text) = n.grp_key;

-- 2) Employee branch transfer history table (for accurate historical attendance attribution)
CREATE TABLE IF NOT EXISTS employee_branch_transfers (
  id SERIAL PRIMARY KEY,
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  from_branch_id INTEGER REFERENCES branches(id) ON DELETE SET NULL,
  to_branch_id INTEGER NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  effective_date DATE NOT NULL DEFAULT CURRENT_DATE,
  notes TEXT,
  transferred_by INTEGER,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_emp_branch_transfers_emp_date
  ON employee_branch_transfers(employee_id, effective_date DESC);

-- 3) Backfill customers.total_spent to include non-cancelled rental invoices not already converted to sales
UPDATE customers c
SET total_spent = GREATEST(
  COALESCE(c.total_spent, 0),
  COALESCE((
    SELECT SUM(COALESCE(o.total_amount, 0))
    FROM orders o
    WHERE o.customer_id = c.id
      AND COALESCE(o.status, 'completed') NOT IN ('cancelled', 'canceled', 'returned')
  ), 0)
  +
  COALESCE((
    SELECT SUM(COALESCE(r.total_price, 0) + COALESCE(r.fine_amount, 0))
    FROM rentals r
    WHERE r.customer_id = c.id
      AND COALESCE(r.status, 'booked') != 'cancelled'
      AND r.sale_order_id IS NULL
  ), 0)
)
WHERE EXISTS (
  SELECT 1 FROM rentals r
  WHERE r.customer_id = c.id
    AND COALESCE(r.status, 'booked') != 'cancelled'
    AND r.sale_order_id IS NULL
);

-- 4) Drop legacy global UNIQUE constraint on tailoring_orders.invoice_number so branches can sync per-branch invoice numbers
ALTER TABLE tailoring_orders DROP CONSTRAINT IF EXISTS tailoring_orders_invoice_number_key;
CREATE INDEX IF NOT EXISTS idx_tailoring_orders_branch_invoice ON tailoring_orders(branch_id, invoice_number);
