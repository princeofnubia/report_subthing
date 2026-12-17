-- Migration: merge per-transaction refund rows in transaction_daily_stats
-- Refund credits have a unique product name each ("Refund for transaction ID
-- : 1269 with recipient : ..."), so days saved before this fix show every
-- refund as its own product. This merges them into one "Refunds" row per
-- date and user. New fetches already save them that way.
--   mysql -u your_db_user -p your_database < migration-refund-grouping.sql

START TRANSACTION;

INSERT INTO transaction_daily_stats
  (stat_date, user_id, user_name, network, prod_name, total_count, successful_count, successful_amount, successful_gb, fetched_at)
SELECT stat_date, user_id, MAX(user_name), 'OTHER', 'Refunds',
       SUM(total_count), SUM(successful_count), SUM(successful_amount), SUM(successful_gb), MAX(fetched_at)
FROM transaction_daily_stats
WHERE prod_name LIKE 'Refund for transaction ID%'
GROUP BY stat_date, user_id
ON DUPLICATE KEY UPDATE
  total_count = total_count + VALUES(total_count),
  successful_count = successful_count + VALUES(successful_count),
  successful_amount = successful_amount + VALUES(successful_amount),
  successful_gb = successful_gb + VALUES(successful_gb);

DELETE FROM transaction_daily_stats WHERE prod_name LIKE 'Refund for transaction ID%';

COMMIT;
