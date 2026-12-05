-- Migration 036: Customer Wallet Ledger & Credit Payment Tracking
-- Tracks all deposits, return credits, overpayments, and wallet payments per customer,
-- plus customer_credit_amount and wallet_overpayment_amount on orders and rentals.

CREATE TABLE IF NOT EXISTS customer_wallet_transactions (
  id SERIAL PRIMARY KEY,
  customer_id INT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  type VARCHAR(50) NOT NULL, -- 'deposit' | 'return_credit' | 'overpayment' | 'payment' | 'admin_adjustment'
  direction VARCHAR(10) NOT NULL, -- 'credit' | 'debit'
  amount NUMERIC(12,2) NOT NULL,
  balance_before NUMERIC(12,2) DEFAULT 0,
  balance_after NUMERIC(12,2) DEFAULT 0,
  payment_method VARCHAR(50) DEFAULT 'cash', -- 'cash' | 'card' | 'bank_transfer' | 'wallet' | 'customer_credit' | 'return_credit'
  reference_type VARCHAR(50), -- 'order' | 'rental' | 'return' | 'order_payment' | 'rental_payment' | 'manual'
  reference_id INT,
  reference_uuid TEXT,
  branch_id INT REFERENCES branches(id),
  created_by INT REFERENCES users(id),
  notes TEXT,
  offline_uuid UUID UNIQUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_cwt_customer_date ON customer_wallet_transactions(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cwt_branch_date ON customer_wallet_transactions(branch_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cwt_reference ON customer_wallet_transactions(reference_type, reference_id);

ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_credit_amount NUMERIC(12,2) DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS wallet_overpayment_amount NUMERIC(12,2) DEFAULT 0;

ALTER TABLE rentals ADD COLUMN IF NOT EXISTS customer_credit_amount NUMERIC(12,2) DEFAULT 0;
ALTER TABLE rentals ADD COLUMN IF NOT EXISTS wallet_overpayment_amount NUMERIC(12,2) DEFAULT 0;
