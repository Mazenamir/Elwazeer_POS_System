-- Migration 035: Ensure attendance.total_hours is NUMERIC(5, 2) instead of INTEGER
-- Prevents PostgreSQL 22P02 ("invalid input syntax for type integer: \"11.17\"")
-- on central databases whose attendance table predates 001_core_schema.sql.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'attendance'
      AND column_name = 'total_hours'
      AND data_type IN ('integer', 'smallint', 'bigint')
  ) THEN
    ALTER TABLE attendance
      ALTER COLUMN total_hours TYPE NUMERIC(5, 2)
      USING total_hours::numeric(5, 2);
    ALTER TABLE attendance
      ALTER COLUMN total_hours SET DEFAULT 0;
  END IF;
END $$;
