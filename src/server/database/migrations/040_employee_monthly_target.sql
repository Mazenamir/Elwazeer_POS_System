-- Add optional per-employee monthly sales KPI target column to employees table
-- NULL means use default target (50000) in KPI report; 0 or positive number is an explicit custom target.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS monthly_target NUMERIC(12, 2) DEFAULT NULL;
