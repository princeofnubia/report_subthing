// lib/monitor.js
// Backs the Monitor page: a live view of refunds and gateway health, read
// from the transactions DB through the same mysql CLI the other pages use.
//
// Every query is read-only and filtered on created_at. Results are cached
// per query (MONITOR_REFRESH_SECONDS, default 30; the hourly chart for
// MONITOR_HOURLY_SECONDS, default 120), and concurrent requests share one
// in-flight query, so any number of open Monitor tabs cost the production
// database the same as one.

const { REPORT_TABLE, runTransactionsQuery } = require('./transaction-stats');

const REFRESH_SECONDS = Math.max(10, Number(process.env.MONITOR_REFRESH_SECONDS) || 30);
const HOURLY_SECONDS = Math.max(REFRESH_SECONDS, Number(process.env.MONITOR_HOURLY_SECONDS) || 120);
const ALERT_PCT = Number(process.env.MONITOR_ALERT_PCT) || 5;

// Tables that sit next to transactions in the same database.
function sibling(name) {
  return REPORT_TABLE.includes('.') ? REPORT_TABLE.replace(/\.[^.]+$/, `.${name}`) : name;
}
const T = REPORT_TABLE;
const PRODUCTS = process.env.REPORT_PRODUCTS_TABLE || sibling('products');
const BANS = process.env.REPORT_PRODUCT_BANS_TABLE || sibling('product_gateway_bans');

// Purchases only: wallet funding and refund credits are trans_type 'Deposit'.
const PURCHASE = "trans_type <> 'Deposit'";
const REFUNDED = "app_response = 'Refunded'";
const SUCCESSFUL = "LOWER(app_response) LIKE '%successful%'";
const PENDING = "LOWER(app_response) LIKE '%pending%'";

// Strip tabs and newlines so text can't break the CLI's tab-separated output.
const clean = (expr) => `REPLACE(REPLACE(${expr}, '\\t', ' '), '\\n', ' ')`;

const num = (v) => (v === undefined || v === 'NULL' || v === '' ? 0 : Number(v) || 0);
const str = (v) => (v === undefined || v === 'NULL' ? null : v);
const pct = (part, whole) => (whole > 0 ? Math.round((1000 * part) / whole) / 10 : 0);

// ---------------------------------------------------------------- queries

async function querySummary() {
  const raw = await runTransactionsQuery(`
    SELECT DATE_FORMAT(NOW(), '%Y-%m-%d %H:%i:%s'),
           SUM(created_at >= NOW() - INTERVAL 15 MINUTE),
           SUM(created_at >= NOW() - INTERVAL 15 MINUTE AND ${REFUNDED}),
           SUM(created_at >= NOW() - INTERVAL 15 MINUTE AND ${SUCCESSFUL}),
           COUNT(*),
           SUM(${REFUNDED}),
           SUM(${SUCCESSFUL}),
           SUM(${PENDING})
    FROM ${T}
    WHERE created_at >= NOW() - INTERVAL 60 MINUTE AND ${PURCHASE};`);
  const c = raw[0] || [];
  const m15 = { orders: num(c[1]), refunded: num(c[2]), successful: num(c[3]) };
  const m60 = { orders: num(c[4]), refunded: num(c[5]), successful: num(c[6]), pending: num(c[7]) };
  m15.refundPct = pct(m15.refunded, m15.orders);
  m60.refundPct = pct(m60.refunded, m60.orders);
  return { dbNow: str(c[0]), last15: m15, last60: m60 };
}

async function queryHourly() {
  const raw = await runTransactionsQuery(`
    SELECT DATE_FORMAT(created_at, '%Y-%m-%d %H:00'), COUNT(*), SUM(${REFUNDED})
    FROM ${T}
    WHERE created_at >= DATE_FORMAT(NOW() - INTERVAL 23 HOUR, '%Y-%m-%d %H:00:00') AND ${PURCHASE}
    GROUP BY 1 ORDER BY 1;`);
  return raw.map((c) => {
    const orders = num(c[1]);
    const refunded = num(c[2]);
    return { hour: c[0], orders, refunded, refundPct: pct(refunded, orders) };
  });
}

async function queryProducts() {
  const raw = await runTransactionsQuery(`
    SELECT prod_id, ${clean("COALESCE(prod_name, '')")}, COUNT(*), SUM(${REFUNDED}), SUM(${SUCCESSFUL})
    FROM ${T}
    WHERE created_at >= NOW() - INTERVAL 30 MINUTE AND ${PURCHASE}
    GROUP BY prod_id, prod_name
    HAVING SUM(${REFUNDED}) > 0
    ORDER BY 4 DESC LIMIT 12;`);
  return raw.map((c) => {
    const orders = num(c[2]);
    const refunded = num(c[3]);
    return {
      productId: str(c[0]),
      name: c[1] || '(unknown product)',
      orders,
      refunded,
      successful: num(c[4]),
      refundPct: pct(refunded, orders),
    };
  });
}

// sim_id holds the gateway that delivered a successful order. Compares the
// last 15 minutes with the hour before it, so a gateway that has stopped
// delivering stands out.
async function queryGateways() {
  const raw = await runTransactionsQuery(`
    SELECT sim_id,
           SUM(created_at >= NOW() - INTERVAL 15 MINUTE),
           SUM(created_at < NOW() - INTERVAL 15 MINUTE)
    FROM ${T}
    WHERE created_at >= NOW() - INTERVAL 75 MINUTE AND ${SUCCESSFUL} AND ${PURCHASE}
      AND sim_id IS NOT NULL AND sim_id <> ''
    GROUP BY sim_id
    ORDER BY 3 DESC, 2 DESC;`);
  return raw.map((c) => {
    const last15 = num(c[1]);
    const usual15 = Math.round(num(c[2]) / 4);
    return { gateway: c[0], last15, usual15, changePct: usual15 > 0 ? Math.round((100 * (last15 - usual15)) / usual15) : null };
  });
}

// Why refunded orders failed: every gateway attempt logged in actual_response.
// Vendors put their message in different fields, so several are tried.
async function queryReasons() {
  const raw = await runTransactionsQuery(`
    SELECT COALESCE(g.gateway_id, 0),
           ${clean(`LEFT(COALESCE(
              NULLIF(g.err, ''), NULLIF(g.msg1, ''), NULLIF(g.msg2, ''), NULLIF(g.msg3, ''),
              NULLIF(g.detail, ''), NULLIF(g.notice, ''),
              CASE WHEN g.raw LIKE '%<title>%' THEN CONCAT('HTML page: ', REPLACE(REGEXP_SUBSTR(g.raw, '<title>[^<]*'), '<title>', '')) END,
              CONCAT('HTTP ', g.http_code, ', no message'),
              'No message'), 160)`)} AS reason,
           COALESCE(MAX(g.http_code), ''),
           COUNT(*)
    FROM ${T} t,
         JSON_TABLE(t.actual_response, '$[*]' COLUMNS (
           gateway_id INT          PATH '$.gateway_id',
           err        VARCHAR(500) PATH '$.error',
           notice     VARCHAR(500) PATH '$.notice',
           http_code  INT          PATH '$.response.http_code',
           msg1       VARCHAR(500) PATH '$.response.body.message',
           msg2       VARCHAR(500) PATH '$.response.body.msg',
           msg3       VARCHAR(500) PATH '$.response.body.data.msg',
           detail     VARCHAR(500) PATH '$.response.body.detail',
           raw        LONGTEXT     PATH '$.response.body.raw'
         )) g
    WHERE t.created_at >= NOW() - INTERVAL 15 MINUTE AND t.${REFUNDED} AND t.${PURCHASE}
      AND JSON_VALID(t.actual_response)
      -- Routing notes carry no gateway, error or notice; they are not failures.
      AND NOT (g.gateway_id IS NULL AND g.err IS NULL AND g.notice IS NULL)
    GROUP BY 1, reason
    ORDER BY 4 DESC LIMIT 20;`);
  return raw.map((c) => ({ gateway: c[0] === '0' ? null : c[0], reason: c[1], httpCode: str(c[2]) || null, attempts: num(c[3]) }));
}

// Success rate of every gateway call in the last 15 minutes, per product.
// actual_response lists each gateway the order went through. Entries with
// duration_ms are real calls (connection errors included); entries without
// it are gateways skipped by a ban, or notes, and are left out. sim_id is the
// gateway that delivered a successful order, or is still waiting on a
// pending one, so a call counts as successful or pending when it went to
// sim_id and the order is successful or pending. Every other call failed.
// The overall per-gateway figures are summed from these rows in JS.
async function queryGatewaySuccess() {
  const raw = await runTransactionsQuery(`
    SELECT g.gateway_id,
           ${clean("COALESCE(MAX(g.gateway_name), '')")},
           COALESCE(t.prod_id, 0),
           ${clean("COALESCE(MAX(t.prod_name), '')")},
           COUNT(*),
           SUM(${SUCCESSFUL} AND CAST(g.gateway_id AS CHAR) = t.sim_id),
           SUM(${PENDING} AND CAST(g.gateway_id AS CHAR) = t.sim_id),
           ROUND(AVG(g.duration_ms))
    FROM ${T} t,
         JSON_TABLE(t.actual_response, '$[*]' COLUMNS (
           gateway_id   INT          PATH '$.gateway_id',
           gateway_name VARCHAR(191) PATH '$.gateway_name',
           duration_ms  DOUBLE       PATH '$.duration_ms'
         )) g
    WHERE t.created_at >= NOW() - INTERVAL 15 MINUTE AND t.${PURCHASE}
      AND JSON_VALID(t.actual_response)
      AND g.duration_ms IS NOT NULL AND g.gateway_id IS NOT NULL
    GROUP BY g.gateway_id, COALESCE(t.prod_id, 0);`);

  const rowOf = (gateway, name) => ({ gateway, name, calls: 0, successful: 0, pending: 0, failed: 0, durationSum: 0 });
  const add = (acc, r) => {
    acc.calls += r.calls;
    acc.successful += r.successful;
    acc.pending += r.pending;
    acc.durationSum += r.avgMs * r.calls;
    if (!acc.name && r.name) acc.name = r.name;
  };
  const finish = (acc) => {
    acc.failed = acc.calls - acc.successful - acc.pending;
    // Pending calls haven't finished, so they're left out of the rate.
    acc.successPct = pct(acc.successful, acc.successful + acc.failed);
    acc.avgMs = acc.calls ? Math.round(acc.durationSum / acc.calls) : null;
    delete acc.durationSum;
    return acc;
  };
  const byRate = (a, b) => a.successPct - b.successPct || b.calls - a.calls;

  const overall = new Map();
  const products = new Map();
  for (const c of raw) {
    const r = {
      gateway: c[0],
      name: c[1] || '',
      calls: num(c[4]),
      successful: num(c[5]),
      pending: num(c[6]),
      avgMs: num(c[7]),
    };
    if (!overall.has(r.gateway)) overall.set(r.gateway, rowOf(r.gateway, r.name));
    add(overall.get(r.gateway), r);

    const productId = c[2];
    if (!products.has(productId)) products.set(productId, { productId, name: c[3] || '(unknown product)', calls: 0, gateways: [] });
    const p = products.get(productId);
    p.calls += r.calls;
    const g = rowOf(r.gateway, r.name);
    add(g, r);
    p.gateways.push(finish(g));
  }

  for (const p of products.values()) p.gateways.sort(byRate);
  return {
    overall: Array.from(overall.values(), finish).sort(byRate),
    // Busiest products first, for the picker.
    products: Array.from(products.values()).sort((a, b) => b.calls - a.calls),
  };
}

// Purchases since midnight today, Lagos time (UTC+1), counted by
// app_response. app_response holds many distinct vendor texts, so the top
// OUTCOME_ROWS are kept and the rest are summed into one "other" row.
const OUTCOME_ROWS = 15;

async function queryOutcomesToday() {
  const raw = await runTransactionsQuery(`
    SELECT ${clean("COALESCE(app_response, '(none)')")}, COUNT(*) AS n
    FROM ${T}
    WHERE ${PURCHASE}
      AND created_at >= DATE(UTC_TIMESTAMP() + INTERVAL 1 HOUR)
    GROUP BY app_response ORDER BY n DESC;`);
  const all = raw.map((c) => ({ reply: c[0], count: num(c[1]) }));
  const total = all.reduce((s, r) => s + r.count, 0);
  const rows = all.slice(0, OUTCOME_ROWS);
  const rest = all.slice(OUTCOME_ROWS);
  const other = rest.length
    ? { kinds: rest.length, count: rest.reduce((s, r) => s + r.count, 0) }
    : null;
  const withPct = (r) => ({ ...r, sharePct: pct(r.count, total) });
  return {
    total,
    rows: rows.map(withPct),
    other: other ? withPct(other) : null,
  };
}

async function queryBans() {
  const raw = await runTransactionsQuery(`
    SELECT b.product_id, ${clean("COALESCE(p.productname, '')")}, COALESCE(b.gateway_id, 'all'), b.source,
           ${clean("LEFT(COALESCE(b.reason, ''), 300)")},
           DATE_FORMAT(b.expires_at, '%Y-%m-%d %H:%i:%s'), DATE_FORMAT(b.updated_at, '%Y-%m-%d %H:%i:%s'),
           DATE_FORMAT(b.created_at, '%Y-%m-%d %H:%i:%s')
    FROM ${BANS} b
    LEFT JOIN ${PRODUCTS} p ON p.id = b.product_id
    WHERE b.lifted_at IS NULL AND (b.expires_at IS NULL OR b.expires_at > NOW())
    ORDER BY b.gateway_id, b.product_id LIMIT 200;`);
  return raw.map((c) => ({
    productId: c[0],
    productName: c[1] || '',
    gateway: c[2],
    source: c[3],
    reason: c[4],
    expiresAt: str(c[5]),
    updatedAt: str(c[6]),
    createdAt: str(c[7]),
  }));
}

// What HTTP 201 replies inside refunded orders actually say, last 30 min.
// Those calls usually show up as "HTTP 201, no message" under the refund
// reasons, because the vendor's body doesn't use any of the usual fields.
async function query201Bodies() {
  const raw = await runTransactionsQuery(`
    SELECT jt.gateway_id, ${clean('LEFT(CAST(jt.body AS CHAR), 300)')} AS body, COUNT(*) AS n
    FROM ${T} t,
         JSON_TABLE(t.actual_response, '$[*]' COLUMNS (
           gateway_id INT  PATH '$.gateway_id',
           http       INT  PATH '$.response.http_code',
           body       JSON PATH '$.response.body'
         )) jt
    WHERE t.created_at > NOW() - INTERVAL 30 MINUTE
      AND t.${REFUNDED}
      AND JSON_VALID(t.actual_response)
      AND jt.http = 201
    GROUP BY 1, 2 ORDER BY n DESC LIMIT 10;`);
  return raw.map((c) => ({ gateway: str(c[0]), body: str(c[1]) || '', count: num(c[2]) }));
}

// ---------------------------------------------------------------- caching

const cache = new Map(); // key -> { at, value, error, inflight }

async function cached(key, ttlSeconds, fn) {
  let entry = cache.get(key);
  if (!entry) {
    entry = {};
    cache.set(key, entry);
  }
  const fresh = entry.at && Date.now() - entry.at < ttlSeconds * 1000;
  if (fresh) return entry;
  if (!entry.inflight) {
    entry.inflight = fn()
      .then((value) => { entry.value = value; entry.error = null; })
      .catch((err) => { entry.error = err.message || String(err); console.error(`Monitor ${key} failed:`, entry.error); })
      .finally(() => { entry.at = Date.now(); entry.inflight = null; });
  }
  await entry.inflight;
  return entry;
}

// Queries run one after another, not in parallel, to keep the load on the
// production database to one statement at a time.
const SECTIONS = [
  ['summary', REFRESH_SECONDS, querySummary],
  ['hourly', HOURLY_SECONDS, queryHourly],
  // Scans the whole day so far, so it refreshes on the slower timer.
  ['outcomes', HOURLY_SECONDS, queryOutcomesToday],
  ['products', REFRESH_SECONDS, queryProducts],
  ['gateways', REFRESH_SECONDS, queryGateways],
  ['gatewaySuccess', REFRESH_SECONDS, queryGatewaySuccess],
  ['reasons', REFRESH_SECONDS, queryReasons],
  ['bodies201', REFRESH_SECONDS, query201Bodies],
  ['bans', REFRESH_SECONDS, queryBans],
];

async function getSnapshot() {
  const out = { refreshSeconds: REFRESH_SECONDS, alertPct: ALERT_PCT, errors: {} };
  for (const [key, ttl, fn] of SECTIONS) {
    const entry = await cached(key, ttl, fn);
    out[key] = entry.value === undefined ? null : entry.value;
    out[`${key}At`] = entry.at ? new Date(entry.at).toISOString() : null;
    if (entry.error) out.errors[key] = entry.error;
  }
  return out;
}

module.exports = { getSnapshot };
