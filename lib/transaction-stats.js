// lib/transaction-stats.js
// Backs the Transactions page:
//   - fetchAndStoreDay(date): aggregates one day's transactions per user and
//     product from the transactions DB (via the same mysql CLI + defaults file
//     the report job uses) and saves them into the local
//     transaction_daily_stats table, replacing whatever was stored for that
//     date before.
//   - getDayStats(date, network, userId): reads one stored day back.
//   - getRangeStats(from, to, network, userId): stored rows for a date range,
//     plus totals and a list of dates in the range that haven't been fetched.
//   - buildRangeWorkbook(...): Excel export of a range, with a grand total.
// Every read takes an optional userId: without it, the per-user rows are
// summed back up per product; with it, only that user's rows are used.

const { spawn } = require('child_process');
const ExcelJS = require('exceljs');
const { pool, isValidDate, extractGbFromProductName, MYSQL_BIN } = require('./report-job');

const MYSQL_DEFAULTS_FILE = process.env.REPORT_MYSQL_DEFAULTS_FILE || '/root/.my.cnf.do';
const REPORT_TABLE = process.env.REPORT_DB_TABLE || 'database.transactions';
// Same derivation as lib/report-job.js: users table sits next to transactions.
const USERS_TABLE =
  process.env.REPORT_USERS_TABLE || REPORT_TABLE.replace(/\.[^.]+$/, '.users');
const INSERT_CHUNK = 500;

// Refund credits are stored with a per-transaction product name, e.g.
// "Refund for transaction ID : 1269 with recipient : 0813...". Grouping on
// that makes every refund its own product, so they all share one name.
const REFUND_PRODUCT = 'Refunds';
const REFUND_NAME_PATTERN = 'Refund for transaction ID%';

const NETWORKS = ['MTN', 'GLO', 'AIRTEL', '9MOBILE', 'OTHER'];
const MAX_RANGE_DAYS = 366;

// Work out the network from the product name, e.g. "MTN 1GB SME" -> MTN.
function networkOf(prodName) {
  const name = (prodName || '').toUpperCase();
  if (/\bMTN\b/.test(name)) return 'MTN';
  if (/\bGLO\b/.test(name)) return 'GLO';
  if (/\bAIRTEL\b/.test(name)) return 'AIRTEL';
  if (/\b(9MOBILE|ETISALAT)\b/.test(name)) return '9MOBILE';
  return 'OTHER';
}

function normalizeNetwork(network) {
  if (!network) return null;
  const n = String(network).toUpperCase();
  return NETWORKS.includes(n) ? n : undefined;
}

// Every YYYY-MM-DD from `from` to `to`, inclusive.
function datesBetween(from, to) {
  const out = [];
  const d = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (d <= end) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

function validateRange(from, to) {
  if (!isValidDate(from) || !isValidDate(to)) {
    return 'Valid from and to dates (YYYY-MM-DD) are required';
  }
  if (from > to) return 'The from date must be on or before the to date';
  if (datesBetween(from, to).length > MAX_RANGE_DAYS) {
    return `Date range can be at most ${MAX_RANGE_DAYS} days`;
  }
  return null;
}

// ---------- Query the transactions DB through the mysql CLI ----------
// Aggregation happens inside MySQL, so only one row per product comes back
// regardless of how many transactions the day had.
// The success rule (app_response contains "successful") is the same one the
// emailed report uses in computeReportStats, so the numbers match.
// Run one SQL statement against the transactions DB through the mysql CLI.
// Resolves to an array of rows, each an array of column strings (tab-split,
// no header row). mysql prints SQL NULL as the string "NULL".
function runTransactionsQuery(sql) {
  return new Promise((resolve, reject) => {
    const child = spawn(MYSQL_BIN, [`--defaults-extra-file=${MYSQL_DEFAULTS_FILE}`, '-B', '-N', '-e', sql]);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (err) => reject(new Error(`Could not run mysql CLI: ${err.message}`)));
    child.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(`Transactions query failed: ${stderr.trim() || `mysql exited with code ${code}`}`));
      }
      resolve(
        stdout
          .split(/\r?\n/)
          .filter((line) => line.length > 0)
          .map((line) => line.split('\t'))
      );
    });
  });
}

async function queryDayAggregates(dateStr) {
  if (!isValidDate(dateStr)) {
    throw new Error(`Invalid date: ${dateStr}`);
  }

  // REPLACE() strips tabs/newlines from names so they can't break the
  // tab-separated CLI output.
  const sql = `
      SELECT COALESCE(t.user_id, 0),
             REPLACE(REPLACE(COALESCE(MAX(u.name), ''), '\\t', ' '), '\\n', ' '),
             CASE WHEN t.prod_name LIKE '${REFUND_NAME_PATTERN}' THEN '${REFUND_PRODUCT}' ELSE t.prod_name END AS prod_key,
             COUNT(*) AS total_count,
             SUM(CASE WHEN LOWER(t.app_response) LIKE '%successful%' THEN 1 ELSE 0 END) AS successful_count,
             COALESCE(SUM(CASE WHEN LOWER(t.app_response) LIKE '%successful%' THEN t.cost ELSE 0 END), 0) AS successful_amount
      FROM ${REPORT_TABLE} t
      LEFT JOIN ${USERS_TABLE} u ON t.user_id = u.id
      WHERE t.created_at BETWEEN '${dateStr} 00:00:00' AND '${dateStr} 23:59:59'
      GROUP BY t.user_id, prod_key;
    `;

  const raw = await runTransactionsQuery(sql);
  return raw.map(([userId, userName, prodName, total, successful, amount]) => {
    const prod = !prodName || prodName === 'NULL' ? '(unknown product)' : prodName;
    const successfulCount = Number(successful) || 0;
    return {
      userId: Number(userId) || 0,
      userName: userName || null,
      prodName: prod,
      network: networkOf(prod),
      totalCount: Number(total) || 0,
      successfulCount,
      successfulAmount: Number(amount) || 0,
      successfulGb: extractGbFromProductName(prod) * successfulCount,
    };
  });
}

// ---------- Fetch a day from the transactions DB and save it locally ----------
async function fetchAndStoreDay(dateStr) {
  const rows = await queryDayAggregates(dateStr);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.execute('DELETE FROM transaction_daily_stats WHERE stat_date = ?', [dateStr]);
    // One row per user x product can be thousands of rows on a busy day,
    // so insert in multi-row batches.
    for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
      const values = rows.slice(i, i + INSERT_CHUNK).map((r) => [
        dateStr, r.userId, r.userName, r.network, r.prodName,
        r.totalCount, r.successfulCount, r.successfulAmount, r.successfulGb,
      ]);
      await conn.query(
        `INSERT INTO transaction_daily_stats
           (stat_date, user_id, user_name, network, prod_name, total_count, successful_count, successful_amount, successful_gb)
         VALUES ?`,
        [values]
      );
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  return rows.length;
}

function sumRows(rows) {
  return rows.reduce(
    (acc, r) => {
      acc.totalCount += Number(r.total_count);
      acc.successfulCount += Number(r.successful_count);
      acc.successfulAmount += Number(r.successful_amount);
      acc.successfulGb += Number(r.successful_gb);
      return acc;
    },
    { totalCount: 0, successfulCount: 0, successfulAmount: 0, successfulGb: 0 }
  );
}

function filterClause(network, userId) {
  let sql = '';
  const params = [];
  if (network) {
    sql += ' AND network = ?';
    params.push(network);
  }
  if (userId) {
    sql += ' AND user_id = ?';
    params.push(userId);
  }
  return { sql, params };
}

// Stored rows summed per date + product (across users unless userId is set).
async function selectStored(from, to, network, userId) {
  const f = filterClause(network, userId);
  const [rows] = await pool.execute(
    `SELECT DATE_FORMAT(stat_date, '%Y-%m-%d') AS stat_date, network, prod_name,
            CAST(SUM(total_count) AS UNSIGNED) AS total_count,
            CAST(SUM(successful_count) AS UNSIGNED) AS successful_count,
            SUM(successful_amount) AS successful_amount,
            SUM(successful_gb) AS successful_gb,
            MAX(fetched_at) AS fetched_at
     FROM transaction_daily_stats
     WHERE stat_date BETWEEN ? AND ? ${f.sql}
     GROUP BY stat_date, network, prod_name
     ORDER BY stat_date, network, prod_name`,
    [from, to, ...f.params]
  );
  return rows;
}

// Per-user totals for a date range (for the user suggestions and the Excel
// "By user" sheet). user_id 0 = rows saved before stats were split by user.
async function selectUsers(from, to, network, limit) {
  const f = filterClause(network, null);
  const [rows] = await pool.query(
    `SELECT user_id, MAX(user_name) AS user_name,
            CAST(SUM(total_count) AS UNSIGNED) AS total_count,
            CAST(SUM(successful_count) AS UNSIGNED) AS successful_count,
            SUM(successful_amount) AS successful_amount,
            SUM(successful_gb) AS successful_gb
     FROM transaction_daily_stats
     WHERE stat_date BETWEEN ? AND ? AND user_id <> 0 ${f.sql}
     GROUP BY user_id
     ORDER BY SUM(successful_amount) DESC, user_id
     ${limit ? `LIMIT ${Number(limit)}` : ''}`,
    [from, to, ...f.params]
  );
  return rows.map((r) => ({
    userId: r.user_id,
    userName: r.user_name,
    totalCount: Number(r.total_count),
    successfulCount: Number(r.successful_count),
    successfulAmount: Number(r.successful_amount),
    successfulGb: Number(r.successful_gb),
  }));
}

// Dates in [from, to] saved before stats were split by user. Filtering those
// by user would silently miss transactions, so the page warns about them.
async function unsplitDates(from, to) {
  const [rows] = await pool.execute(
    `SELECT DISTINCT DATE_FORMAT(stat_date, '%Y-%m-%d') AS d
     FROM transaction_daily_stats
     WHERE stat_date BETWEEN ? AND ? AND user_id = 0
     ORDER BY d`,
    [from, to]
  );
  return rows.map((r) => r.d);
}

// Display name for a user, from whatever we've stored.
async function userNameOf(userId) {
  if (!userId) return null;
  const [rows] = await pool.execute(
    'SELECT user_name FROM transaction_daily_stats WHERE user_id = ? AND user_name IS NOT NULL ORDER BY stat_date DESC LIMIT 1',
    [userId]
  );
  return rows.length ? rows[0].user_name : null;
}

// Dates in [from, to] that have been fetched at least once (any network).
// A fetched day with zero transactions stores no rows, so it can't be told
// apart from an unfetched day here; those show up as "not fetched yet".
async function fetchedDates(from, to) {
  const [rows] = await pool.execute(
    `SELECT DISTINCT DATE_FORMAT(stat_date, '%Y-%m-%d') AS d
     FROM transaction_daily_stats WHERE stat_date BETWEEN ? AND ?`,
    [from, to]
  );
  return new Set(rows.map((r) => r.d));
}

async function getDayStats(dateStr, network, userId) {
  const [rows, fetched, users, unsplit, userName] = await Promise.all([
    selectStored(dateStr, dateStr, network, userId),
    fetchedDates(dateStr, dateStr),
    selectUsers(dateStr, dateStr, network, 500),
    unsplitDates(dateStr, dateStr),
    userNameOf(userId),
  ]);
  return {
    date: dateStr,
    network: network || 'ALL',
    userId: userId || null,
    userName,
    fetched: fetched.has(dateStr),
    fetchedAt: rows.length ? rows[0].fetched_at : null,
    notSplitByUser: unsplit.length > 0,
    users,
    rows,
    totals: sumRows(rows),
  };
}

async function getRangeStats(from, to, network, userId, { allUsers = false } = {}) {
  const [rows, fetched, users, unsplit, userName] = await Promise.all([
    selectStored(from, to, network, userId),
    fetchedDates(from, to),
    // The Excel "By user" sheet wants everyone; the page only needs suggestions.
    selectUsers(from, to, network, allUsers ? null : 500),
    unsplitDates(from, to),
    userNameOf(userId),
  ]);
  const missingDates = datesBetween(from, to).filter((d) => !fetched.has(d));

  // Per-day subtotals, for the on-page preview.
  const byDay = new Map();
  for (const r of rows) {
    if (!byDay.has(r.stat_date)) byDay.set(r.stat_date, []);
    byDay.get(r.stat_date).push(r);
  }
  const days = Array.from(byDay, ([date, dayRows]) => ({ date, ...sumRows(dayRows) }));

  return {
    from,
    to,
    network: network || 'ALL',
    userId: userId || null,
    userName,
    users,
    // Only matters when filtering by user: these days' numbers aren't split.
    unsplitDates: userId ? unsplit : [],
    unsplitDatesAll: unsplit,
    rows,
    days,
    totals: sumRows(rows),
    missingDates,
  };
}

function userLabelOf(range) {
  if (!range.userId) return null;
  return range.userName ? `user ${range.userId} (${range.userName})` : `user ${range.userId}`;
}

// ---------- Excel export of a stored range ----------
async function buildRangeWorkbook(range) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Transactions');

  const netTitle = range.network === 'ALL' ? 'All networks' : range.network;
  const userTitle = userLabelOf(range);
  sheet.addRow([`Transaction stats — ${netTitle}${userTitle ? ` — ${userTitle}` : ''}`]).font = { bold: true, size: 14 };
  sheet.addRow([`From ${range.from} to ${range.to}`]);
  if (range.missingDates.length) {
    sheet.addRow([`Not fetched yet (excluded): ${range.missingDates.join(', ')}`]).font = { italic: true, color: { argb: 'FFC0392B' } };
  }
  if (range.unsplitDates.length) {
    sheet.addRow([`Saved before stats were split by user, so not included for this user (query them again): ${range.unsplitDates.join(', ')}`]).font = { italic: true, color: { argb: 'FFC0392B' } };
  }
  sheet.addRow([]);

  const header = sheet.addRow(['Date', 'Network', 'Product', 'Total Transactions', 'Successful', 'Successful Amount', 'Successful GB']);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFED7D31' } };
  });

  for (const r of range.rows) {
    sheet.addRow([
      r.stat_date,
      r.network,
      r.prod_name,
      Number(r.total_count),
      Number(r.successful_count),
      Number(r.successful_amount),
      Number(Number(r.successful_gb).toFixed(3)),
    ]);
  }

  const t = range.totals;
  const totalRow = sheet.addRow(['TOTAL', '', '', t.totalCount, t.successfulCount, t.successfulAmount, Number(t.successfulGb.toFixed(3))]);
  totalRow.font = { bold: true };
  totalRow.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFBE4D5' } };
    cell.border = { top: { style: 'thin' } };
  });

  sheet.columns.forEach((col, i) => { col.width = [12, 10, 36, 18, 12, 20, 16][i]; });
  sheet.getColumn(6).numFmt = '#,##0.00';
  sheet.getColumn(7).numFmt = '#,##0.000';

  // Daily summary on a second sheet.
  const daySheet = workbook.addWorksheet('Daily totals');
  daySheet.columns = [
    { header: 'Date', key: 'date', width: 12 },
    { header: 'Total Transactions', key: 'totalCount', width: 18 },
    { header: 'Successful', key: 'successfulCount', width: 12 },
    { header: 'Successful Amount', key: 'successfulAmount', width: 20, style: { numFmt: '#,##0.00' } },
    { header: 'Successful GB', key: 'successfulGb', width: 16, style: { numFmt: '#,##0.000' } },
  ];
  daySheet.getRow(1).font = { bold: true };
  range.days.forEach((d) => daySheet.addRow(d));
  const dayTotal = daySheet.addRow({ date: 'TOTAL', ...t });
  dayTotal.font = { bold: true };

  // Per-user totals on a third sheet (only when not already filtered to one user).
  if (!range.userId && range.users.length) {
    const userSheet = workbook.addWorksheet('By user');
    userSheet.columns = [
      { header: 'User ID', key: 'userId', width: 10 },
      { header: 'Name', key: 'userName', width: 30 },
      { header: 'Total Transactions', key: 'totalCount', width: 18 },
      { header: 'Successful', key: 'successfulCount', width: 12 },
      { header: 'Successful Amount', key: 'successfulAmount', width: 20, style: { numFmt: '#,##0.00' } },
      { header: 'Successful GB', key: 'successfulGb', width: 16, style: { numFmt: '#,##0.000' } },
    ];
    userSheet.getRow(1).font = { bold: true };
    range.users.forEach((u) => userSheet.addRow({ ...u, successfulGb: Number(u.successfulGb.toFixed(3)) }));
    const userTotal = range.users.reduce(
      (acc, u) => {
        acc.totalCount += u.totalCount;
        acc.successfulCount += u.successfulCount;
        acc.successfulAmount += u.successfulAmount;
        acc.successfulGb += u.successfulGb;
        return acc;
      },
      { totalCount: 0, successfulCount: 0, successfulAmount: 0, successfulGb: 0 }
    );
    userSheet.addRow({ userId: 'TOTAL', ...userTotal, successfulGb: Number(userTotal.successfulGb.toFixed(3)) }).font = { bold: true };
    if (range.unsplitDatesAll && range.unsplitDatesAll.length) {
      userSheet.addRow([]);
      userSheet.addRow([`Not included here (saved before stats were split by user): ${range.unsplitDatesAll.join(', ')}`]).font = { italic: true, color: { argb: 'FFC0392B' } };
    }
  }

  return workbook.xlsx.writeBuffer();
}

module.exports = {
  NETWORKS,
  REPORT_TABLE,
  networkOf,
  runTransactionsQuery,
  normalizeNetwork,
  validateRange,
  fetchAndStoreDay,
  getDayStats,
  getRangeStats,
  buildRangeWorkbook,
};
