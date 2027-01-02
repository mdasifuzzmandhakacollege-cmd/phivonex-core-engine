-- TASK-V2-08: Non-Destructive Test Cohort Tagging & Cutover Readiness
-- Strictly additive & non-destructive. NEVER deletes or modifies user balances, ledger rows, or settled payouts.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS is_synthetic_test BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS cohort_tag VARCHAR(32) NOT NULL DEFAULT 'PRODUCTION';

CREATE INDEX IF NOT EXISTS idx_users_cohort_tag
  ON users (cohort_tag, is_synthetic_test);

-- Non-destructively tag known synthetic/test email cohorts for reporting & analytics segregation
UPDATE users
SET
  is_synthetic_test = TRUE,
  cohort_tag = 'SYNTHETIC_TEST'
WHERE is_synthetic_test = FALSE
  AND (
    LOWER(email) LIKE '%@phivonex.test%'
    OR LOWER(email) LIKE '%@test.%'
    OR LOWER(email) LIKE '%@example.com%'
    OR LOWER(email) LIKE '%@rollback.local%'
  );
