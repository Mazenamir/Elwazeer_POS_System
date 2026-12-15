-- 038_order_item_colors_and_rental_refunds.sql
-- 1) Persist exact sold/returned variant color on order_items and return_items
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS color VARCHAR(100);
ALTER TABLE return_items ADD COLUMN IF NOT EXISTS color VARCHAR(100);

-- Backfill order_items.color from single-color inventory_sizes variant or parent inventory color where unambiguous
UPDATE order_items oi
SET color = sub.resolved_color
FROM (
  SELECT
    oi2.id AS order_item_id,
    COALESCE(
      (
        SELECT NULLIF(TRIM(isz.color_name), '')
        FROM inventory_sizes isz
        WHERE isz.inventory_id = oi2.inventory_id
          AND COALESCE(isz.branch_id, o.branch_id, 1) = COALESCE(o.branch_id, 1)
          AND LOWER(TRIM(COALESCE(isz.size_name, ''))) = LOWER(TRIM(COALESCE(oi2.size, '')))
          AND NULLIF(TRIM(isz.color_name), '') IS NOT NULL
        GROUP BY NULLIF(TRIM(isz.color_name), '')
        HAVING COUNT(*) = 1
        LIMIT 1
      ),
      NULLIF(TRIM(i.color), '')
    ) AS resolved_color
  FROM order_items oi2
  JOIN orders o ON o.id = oi2.order_id
  LEFT JOIN inventory i ON i.id = oi2.inventory_id
  WHERE oi2.color IS NULL
) sub
WHERE oi.id = sub.order_item_id
  AND sub.resolved_color IS NOT NULL
  AND sub.resolved_color NOT LIKE '%,%';

-- 2) Rental payment classification & idempotent sync UUID (supports negative cancellation_refund entries)
ALTER TABLE rental_payments ADD COLUMN IF NOT EXISTS payment_type VARCHAR(30) DEFAULT 'settlement';
ALTER TABLE rental_payments ADD COLUMN IF NOT EXISTS offline_uuid UUID;
CREATE UNIQUE INDEX IF NOT EXISTS idx_rental_payments_offline_uuid
  ON rental_payments (offline_uuid)
  WHERE offline_uuid IS NOT NULL;

-- 3) Reconcile inventory_branches & inventory stock_level when inventory_sizes has positive stock
WITH size_totals AS (
  SELECT
    isz.inventory_id,
    COALESCE(isz.branch_id, 1) AS b_id,
    SUM(GREATEST(COALESCE(isz.stock_level, 0), 0))::int AS total_sz
  FROM inventory_sizes isz
  GROUP BY isz.inventory_id, COALESCE(isz.branch_id, 1)
  HAVING SUM(GREATEST(COALESCE(isz.stock_level, 0), 0)) > 0
)
INSERT INTO inventory_branches (inventory_id, branch_id, stock_level)
SELECT st.inventory_id, st.b_id, st.total_sz
FROM size_totals st
WHERE EXISTS (SELECT 1 FROM inventory i WHERE i.id = st.inventory_id)
  AND EXISTS (SELECT 1 FROM branches b WHERE b.id = st.b_id)
ON CONFLICT (inventory_id, branch_id)
DO UPDATE SET stock_level = GREATEST(COALESCE(inventory_branches.stock_level, 0), EXCLUDED.stock_level)
WHERE COALESCE(inventory_branches.stock_level, 0) < EXCLUDED.stock_level;

WITH branch_totals AS (
  SELECT
    ib.inventory_id,
    SUM(GREATEST(COALESCE(ib.stock_level, 0), 0))::int AS total_br
  FROM inventory_branches ib
  GROUP BY ib.inventory_id
  HAVING SUM(GREATEST(COALESCE(ib.stock_level, 0), 0)) > 0
)
UPDATE inventory i
SET stock_level = GREATEST(COALESCE(i.stock_level, 0), bt.total_br)
FROM branch_totals bt
WHERE i.id = bt.inventory_id
  AND COALESCE(i.stock_level, 0) < bt.total_br;
