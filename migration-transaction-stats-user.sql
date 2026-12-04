-- Migration: per-user transaction stats (Transactions page user_id filter)
-- Only needed if you ran migration-transaction-stats.sql BEFORE user_id was
-- added to it. A fresh install already has these columns, and this would then
-- fail with "Duplicate column name"; that error is harmless.
--   mysql -u your_db_user -p your_database < migration-transaction-stats-user.sql
--
-- Rows saved before this migration get user_id = 0 ("not split by user").
-- They still count in the all-users totals. To filter those days by user,
-- query them again on the Transactions page, which re-saves them per user.

ALTER TABLE transaction_daily_stats
  ADD COLUMN user_id INT NOT NULL DEFAULT 0 AFTER stat_date,
  ADD COLUMN user_name VARCHAR(255) NULL AFTER user_id,
  DROP INDEX unique_date_product,
  ADD UNIQUE KEY unique_date_user_product (stat_date, user_id, prod_name),
  ADD KEY idx_date_user (stat_date, user_id);
