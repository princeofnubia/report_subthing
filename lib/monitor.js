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

async function queryBans() {
  const raw = await runTransactionsQuery(`
    SELECT b.product_id, ${clean("COALESCE(p.productname, '')")}, COALESCE(b.gateway_id, 'all'), b.source,
           ${clean("LEFT(COALESCE(b.reason, ''), 120)")},
           DATE_FORMAT(b.expires_at, '%Y-%m-%d %H:%i:%s'), DATE_FORMAT(b.updated_at, '%Y-%m-%d %H:%i:%s')
    FROM ${BANS} b
    LEFT JOIN ${PRODUCTS} p ON p.id = b.product_id
    WHERE b.lifted_at IS NULL AND (b.expires_at IS NULL OR b.expires_at > NOW())
    ORDER BY b.updated_at DESC LIMIT 50;`);
  return raw.map((c) => ({
    productId: c[0],
    productName: c[1] || '',
    gateway: c[2],
    source: c[3],
    reason: c[4],
    expiresAt: str(c[5]),
    updatedAt: str(c[6]),
  }));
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
  ['products', REFRESH_SECONDS, queryProducts],
  ['gateways', REFRESH_SECONDS, queryGateways],
  ['reasons', REFRESH_SECONDS, queryReasons],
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
