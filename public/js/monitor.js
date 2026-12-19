// Monitor page: polls /api/monitor and redraws. The server caches each query,
// so polling here never adds load on the transactions DB beyond one query
// per refresh interval, however many tabs are open.

const $ = (id) => document.getElementById(id);
const fmt = (n) => Number(n || 0).toLocaleString('en-US');
const pctText = (n) => `${Number(n || 0).toFixed(1)}%`;

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str == null ? '' : String(str);
  return div.innerHTML;
}

function showToast(message, isError = false) {
  const toast = $('toast');
  toast.textContent = message;
  toast.className = 'toast show' + (isError ? ' danger' : '');
  setTimeout(() => { toast.className = 'toast'; }, 2600);
}

let refreshSeconds = 30;
let timer = null;
let paused = false;
let lastOkAt = 0;
let loading = false;

// ---------------------------------------------------------------- fetch loop

async function load() {
  if (loading) return;
  loading = true;
  try {
    const res = await fetch('/api/monitor');
    if (res.status === 401) {
      window.location.href = '/login.html';
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    lastOkAt = Date.now();
    if (data.refreshSeconds && data.refreshSeconds !== refreshSeconds) {
      refreshSeconds = data.refreshSeconds;
      schedule();
    }
    render(data);
    fillHealthProducts(data.products);
    loadHealth();
  } catch (err) {
    showToast(err.message || 'Could not load monitor data', true);
  } finally {
    loading = false;
    updateStatus();
  }
}

function schedule() {
  clearInterval(timer);
  if (!paused) timer = setInterval(load, refreshSeconds * 1000);
}

let dbNowText = '';

function updateStatus() {
  const dot = $('liveDot');
  if (paused) {
    dot.className = 'live-dot off';
    $('statusText').textContent = `Paused. ${dbNowText}`;
    return;
  }
  const stale = !lastOkAt || Date.now() - lastOkAt > refreshSeconds * 2500;
  dot.className = 'live-dot ' + (stale ? 'stale' : 'on');
  $('statusText').textContent = stale
    ? `Data may be out of date. Retrying every ${refreshSeconds} seconds.`
    : `Live. ${dbNowText} Refreshes every ${refreshSeconds} seconds.`;
}

// ---------------------------------------------------------------- render

function render(d) {
  const alertPct = d.alertPct || 5;
  dbNowText = d.summary && d.summary.dbNow ? `Database time ${d.summary.dbNow.slice(11)}.` : '';

  const errs = Object.entries(d.errors || {});
  $('errorBox').style.display = errs.length ? '' : 'none';
  $('errorBox').innerHTML = errs.map(([k, v]) => `<div><b>${escapeHtml(k)}</b> failed: ${escapeHtml(v)}</div>`).join('');

  renderSummary(d.summary, alertPct);
  renderAlert(d, alertPct);
  renderHourly(d.hourly, alertPct);
  renderOutcomes(d.outcomes);
  renderGateways(d.gateways);
  if (d.gatewaySuccess) {
    successData = d.gatewaySuccess;
    renderSuccess();
  }
  renderProducts(d.products, alertPct);
  renderReasons(d.reasons);
  renderBodies201(d.bodies201);
  renderBans(d.bans);
}

function renderSummary(s, alertPct) {
  if (!s) return;
  const a = s.last15;
  const b = s.last60;
  $('rate15').textContent = pctText(a.refundPct);
  $('rate15Sub').textContent = `${fmt(a.refunded)} of ${fmt(a.orders)} orders`;
  $('rate60').textContent = pctText(b.refundPct);
  $('rate60Sub').textContent = `${fmt(b.refunded)} of ${fmt(b.orders)} orders`;
  $('orders15').textContent = fmt(a.orders);
  $('orders15Sub').textContent = `${fmt(a.successful)} successful`;
  $('pending60').textContent = fmt(b.pending);
  $('tileRate15').classList.toggle('bad', a.refundPct >= alertPct && a.orders > 0);
  document.title = a.orders > 0 && a.refundPct >= alertPct
    ? `${pctText(a.refundPct)} refunds · Monitor`
    : 'Monitor';
}

function renderAlert(d, alertPct) {
  const box = $('alertBox');
  const s = d.summary;
  // Ignore tiny samples, e.g. 1 refund out of 3 orders at 4am.
  if (!s || s.last15.orders < 50 || s.last15.refundPct < alertPct) {
    box.style.display = 'none';
    return;
  }
  const parts = [`Refunds are at ${pctText(s.last15.refundPct)} over the last 15 minutes: ${fmt(s.last15.refunded)} of ${fmt(s.last15.orders)} orders.`];
  const topProduct = (d.products || [])[0];
  if (topProduct) parts.push(`Most refunds: ${topProduct.name}, ${pctText(topProduct.refundPct)} refunded.`);
  const topReason = (d.reasons || [])[0];
  if (topReason) parts.push(`Most common reply: ${topReason.gateway ? `gateway ${topReason.gateway}` : 'no gateway'}, "${topReason.reason}".`);
  box.innerHTML = parts.map(escapeHtml).join(' ');
  box.style.display = '';
}

function renderHourly(rows, alertPct) {
  const el = $('hourlyChart');
  if (!rows) return;
  if (!rows.length) {
    el.innerHTML = '<div class="empty-state">No orders in the last 24 hours.</div>';
    return;
  }
  const W = 1000, H = 230, left = 40, right = 10, y0 = 22, bottom = 196;
  const plotW = W - left - right;
  const band = plotW / rows.length;
  const peak = Math.max(...rows.map((r) => r.refundPct), alertPct);
  const yMax = Math.max(10, Math.ceil(peak / 10) * 10);
  const y = (v) => bottom - (v / yMax) * (bottom - y0);
  const ticks = [];
  for (let v = 0; v <= yMax; v += yMax <= 20 ? 5 : 10) ticks.push(v);

  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Refund rate by hour, last 24 hours">`;
  for (const v of ticks) {
    svg += `<line class="grid" x1="${left}" x2="${W - right}" y1="${y(v)}" y2="${y(v)}"/>`;
    svg += `<text x="${left - 6}" y="${y(v) + 4}" text-anchor="end">${v}%</text>`;
  }
  rows.forEach((r, i) => {
    const x = left + i * band;
    const cls = r.refundPct >= alertPct ? 'bar bad' : r.refundPct >= 1 ? 'bar warn' : 'bar';
    const h = Math.max(bottom - y(r.refundPct), r.refundPct > 0 ? 1 : 0);
    const last = i === rows.length - 1;
    svg += `<rect class="${cls}" x="${x + 2}" y="${bottom - h}" width="${band - 4}" height="${h}">`
      + `<title>${escapeHtml(r.hour)}${last ? ' (hour in progress)' : ''}: ${pctText(r.refundPct)} refunded, ${fmt(r.refunded)} of ${fmt(r.orders)} orders</title></rect>`;
    if (r.refundPct >= alertPct) {
      svg += `<text class="value" x="${x + band / 2}" y="${bottom - h - 5}" text-anchor="middle">${Math.round(r.refundPct)}%</text>`;
    }
    const hour = r.hour.slice(11, 13);
    if (Number(hour) % 3 === 0 || last) {
      svg += `<text x="${x + band / 2}" y="${bottom + 16}" text-anchor="middle">${last ? 'now' : `${hour}:00`}</text>`;
    }
  });
  svg += `<line class="threshold" x1="${left}" x2="${W - right}" y1="${y(alertPct)}" y2="${y(alertPct)}"/>`;
  // Left end: the quiet night hours keep this corner clear of bars.
  svg += `<text class="threshold-label" x="${left + 6}" y="${y(alertPct) - 5}">alert at ${alertPct}%</text>`;
  svg += `<line class="axis" x1="${left}" x2="${W - right}" y1="${bottom}" y2="${bottom}"/>`;
  svg += '</svg>';
  el.innerHTML = svg;
}

function emptyRow(cols, text) {
  return `<tr><td colspan="${cols}"><span class="empty-inline">${escapeHtml(text)}</span></td></tr>`;
}

function renderGateways(rows) {
  if (!rows) return;
  $('gatewaysBody').innerHTML = rows.length
    ? rows.map((g) => {
        // A gateway that usually delivers but has gone quiet is the signal
        // that preceded the 17 Dec spike.
        const stopped = g.usual15 >= 20 && g.last15 === 0;
        const change = g.changePct === null ? 'new' : `${g.changePct > 0 ? '+' : ''}${g.changePct}%`;
        const changeCls = g.changePct !== null && g.changePct <= -50 ? 'num bad' : 'num';
        return `<tr class="${stopped ? 'row-stopped' : ''}">
          <td class="mono">${escapeHtml(g.gateway)}${stopped ? ' <span class="status-badge failed">stopped</span>' : ''}</td>
          <td class="num">${fmt(g.last15)}</td>
          <td class="num">${fmt(g.usual15)}</td>
          <td class="${changeCls}">${change}</td>
        </tr>`;
      }).join('')
    : emptyRow(4, 'No successful orders in the last 75 minutes.');
}

function renderProducts(rows, alertPct) {
  if (!rows) return;
  $('productsBody').innerHTML = rows.length
    ? rows.map((p) => `<tr>
        <td>${escapeHtml(p.name)}<div class="sub">${escapeHtml(p.productId || '')}</div></td>
        <td class="num">${fmt(p.orders)}</td>
        <td class="num">${fmt(p.refunded)}</td>
        <td class="num ${p.refundPct >= alertPct ? 'bad' : ''}">${pctText(p.refundPct)}</td>
      </tr>`).join('')
    : emptyRow(4, 'No refunds in the last 30 minutes.');
}

function renderReasons(rows) {
  if (!rows) return;
  $('reasonsBody').innerHTML = rows.length
    ? rows.map((r) => `<tr>
        <td class="mono">${escapeHtml(r.gateway || '–')}</td>
        <td class="reason">${escapeHtml(r.reason)}</td>
        <td class="num">${escapeHtml(r.httpCode || '')}</td>
        <td class="num">${fmt(r.attempts)}</td>
      </tr>`).join('')
    : emptyRow(4, 'No refunded orders in the last 15 minutes.');
}

function renderBodies201(rows) {
  if (!rows) return;
  $('bodies201Body').innerHTML = rows.length
    ? rows.map((r) => `<tr>
        <td class="mono">${escapeHtml(r.gateway || '–')}</td>
        <td class="reason mono">${escapeHtml(r.body)}</td>
        <td class="num">${fmt(r.count)}</td>
      </tr>`).join('')
    : emptyRow(3, 'No HTTP 201 replies in refunded orders in the last 30 minutes.');
}

// Today's bans show the time only; older ones show the date too.
function banTime(ts) {
  if (!ts) return '';
  const today = new Date().toLocaleDateString('en-CA');
  return ts.slice(0, 10) === today ? ts.slice(11) : ts.slice(0, 16);
}

function renderBans(rows) {
  if (!rows) return;
  $('bansCount').textContent = rows.length >= 200 ? 'First 200' : `${fmt(rows.length)} active`;
  $('bansBody').innerHTML = rows.length
    ? rows.map((b) => `<tr>
        <td class="mono">${b.gateway === 'all' ? 'All gateways' : escapeHtml(b.gateway)}</td>
        <td>${escapeHtml(b.productName || b.productId)}<div class="sub">${escapeHtml(b.productId)}</div></td>
        <td>${escapeHtml(b.source)}</td>
        <td class="reason">${escapeHtml(b.reason)}</td>
        <td class="mono">${escapeHtml(banTime(b.createdAt))}</td>
        <td class="mono">${b.expiresAt ? escapeHtml(banTime(b.expiresAt)) : 'No expiry'}</td>
      </tr>`).join('')
    : emptyRow(6, 'No active product bans.');
}

// ---------------------------------------------------------------- outcomes today

function outcomeClass(reply) {
  const r = (reply || '').toLowerCase();
  if (r.includes('successful')) return '';
  if (r.includes('pending')) return 'neutral';
  return 'low';
}

function renderOutcomes(d) {
  if (!d) return;
  $('outcomesTotal').textContent = `${fmt(d.total)} orders`;
  const row = (label, count, sharePct, cls, extraCls = '') => `<tr class="${extraCls}">
      <td class="reason">${label}</td>
      <td><div class="score-cell"><div class="score-track"><div class="score-fill ${cls}" style="width:${sharePct}%"></div></div><span class="score-num">${pctText(sharePct)}</span></div></td>
      <td class="num">${fmt(count)}</td>
    </tr>`;
  let html = d.rows.map((r) => row(escapeHtml(r.reply), r.count, r.sharePct, outcomeClass(r.reply))).join('');
  if (d.other) {
    html += row(`<i>Other replies (${fmt(d.other.kinds)} kinds)</i>`, d.other.count, d.other.sharePct, 'neutral');
  }
  $('outcomesBody').innerHTML = html || emptyRow(3, 'No orders yet today.');
}

// ---------------------------------------------------------------- success rate

let successData = null;
// Kept here, not read from the <select>, for the same reason as healthProductId.
let successProductId = '';
// Products seen since the page opened, so a choice survives a quiet refresh.
const successProductNames = new Map();

const msText = (ms) => (ms == null ? '–' : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`);

function renderSuccess() {
  const d = successData;
  for (const p of d.products) successProductNames.set(String(p.productId), p.name);

  const sel = $('successProduct');
  let html = '<option value="">All products</option>';
  for (const [id, name] of successProductNames) {
    html += `<option value="${escapeHtml(id)}">${escapeHtml(name)} (${escapeHtml(id)})</option>`;
  }
  sel.innerHTML = html;
  sel.value = successProductId;

  const product = successProductId ? d.products.find((p) => String(p.productId) === successProductId) : null;
  const rows = successProductId ? (product ? product.gateways : []) : d.overall;
  const calls = rows.reduce((s, g) => s + g.calls, 0);
  $('successScope').textContent = `${successProductId ? successProductNames.get(successProductId) || successProductId : 'All products'} · ${fmt(calls)} calls`;

  $('successBody').innerHTML = rows.length
    ? rows.map((g) => {
        const finished = g.successful + g.failed;
        const rate = finished ? g.successPct : null;
        const cls = rate === null ? 'neutral' : rate < 50 ? 'low' : '';
        return `<tr>
          <td>${escapeHtml(g.name || '')}<div class="sub">${escapeHtml(g.gateway)}</div></td>
          <td><div class="score-cell"><div class="score-track"><div class="score-fill ${cls}" style="width:${rate || 0}%"></div></div><span class="score-num">${rate === null ? '–' : pctText(rate)}</span></div></td>
          <td class="num">${fmt(g.calls)}</td>
          <td class="num">${fmt(g.successful)}</td>
          <td class="num ${g.failed > g.successful ? 'bad' : ''}">${fmt(g.failed)}</td>
          <td class="num">${fmt(g.pending)}</td>
          <td class="num">${msText(g.avgMs)}</td>
        </tr>`;
      }).join('')
    : emptyRow(7, successProductId ? 'No gateway calls for this product in the last 15 minutes.' : 'No gateway calls in the last 15 minutes.');
}

$('successProduct').addEventListener('change', (e) => {
  successProductId = e.target.value;
  if (successData) renderSuccess();
});

// ---------------------------------------------------------------- health scores

// Products offered in the picker: those refunding now, plus whatever is
// already selected, so the choice survives a refresh.
const healthProductNames = new Map();
// The chosen product lives here, not in the <select>, so a browser restoring
// form state on reload can't pick a product nobody chose.
let healthProductId = '';

function fillHealthProducts(products) {
  for (const p of products || []) {
    if (p.productId) healthProductNames.set(String(p.productId), p.name);
  }
  const sel = $('healthProduct');
  let html = '<option value="">All products</option>';
  for (const [id, name] of healthProductNames) {
    html += `<option value="${escapeHtml(id)}">${escapeHtml(name)} (${escapeHtml(id)})</option>`;
  }
  sel.innerHTML = html;
  sel.value = healthProductId;
}

let healthLoading = false;

async function loadHealth() {
  if (healthLoading) return;
  healthLoading = true;
  const productId = healthProductId;
  try {
    const res = await fetch(`/api/monitor/gateway-health${productId ? `?product_id=${encodeURIComponent(productId)}` : ''}`);
    if (res.status === 401) {
      window.location.href = '/login.html';
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    renderHealth(data);
  } catch (err) {
    showHealthNote(`Could not load scores: ${err.message}`);
    $('healthBody').innerHTML = '';
  } finally {
    healthLoading = false;
  }
}

function showHealthNote(text) {
  $('healthNote').textContent = text || '';
  $('healthNote').style.display = text ? '' : 'none';
}

const SOURCE_TEXT = {
  product: 'This product',
  all: 'All products',
  none: 'Too little data',
};

function renderHealth(d) {
  if (!d.configured) {
    $('healthMode').textContent = '';
    showHealthNote('Scores need SUBTHINGY_API_URL and SUBTHINGY_API_TOKEN in .env.');
    $('healthBody').innerHTML = '';
    return;
  }
  const modeText = { off: 'Routing off', shadow: 'Routing in shadow mode', on: 'Routing on' }[d.mode] || d.mode;
  $('healthMode').textContent = `${modeText} · last ${d.windowMinutes} min`;
  showHealthNote(d.mode === 'off'
    ? 'Health routing is off, so nothing is being recorded. Set GATEWAY_HEALTH_ROUTING=shadow on the subthingy to start collecting scores.'
    : '');

  const rows = d.gateways || [];
  $('healthBody').innerHTML = rows.length
    ? rows.map((g) => {
        const pct = Math.round(g.score * 100);
        const cls = g.ban ? 'banned' : g.source === 'none' ? 'neutral' : g.score < 0.3 ? 'low' : '';
        const success = g.attempts > 0 ? `${Math.round((100 * g.successes) / g.attempts)}%` : '–';
        const avg = g.avg_ms == null ? '–' : g.avg_ms >= 1000 ? `${(g.avg_ms / 1000).toFixed(1)} s` : `${g.avg_ms} ms`;
        return `<tr${g.ban ? ' class="row-banned"' : ''}>
          <td>${escapeHtml(g.name || '')}<div class="sub">${escapeHtml(g.id)}</div></td>
          <td>${healthStatusCell(g)}</td>
          <td><div class="score-cell"><div class="score-track"><div class="score-fill ${cls}" style="width:${pct}%"></div></div><span class="score-num">${g.score.toFixed(2)}</span></div></td>
          <td class="num">${success}</td>
          <td class="num">${fmt(g.attempts)}</td>
          <td class="num">${avg}</td>
          <td>${escapeHtml(SOURCE_TEXT[g.source] || g.source)}</td>
        </tr>`;
      }).join('')
    : emptyRow(7, 'No gateways found.');
}

// Ban type, reason and end time as the subthingy reports them. In the
// all-products view, also how many products are banned on the gateway.
function healthStatusCell(g) {
  const lines = [];
  if (g.ban) {
    const b = g.ban;
    const what = b.type === 'product'
      ? (b.whole_product ? 'Product paused' : 'Product banned')
      : 'Gateway banned';
    const who = b.source === 'manual' ? ' · manual' : b.source === 'auto' ? ' · auto' : '';
    lines.push(`<span class="status-badge failed">${escapeHtml(what)}</span>`);
    const detail = [b.reason, b.expires_at ? `until ${banUntilText(b.expires_at)}` : 'no end time']
      .filter(Boolean).join(' · ');
    lines.push(`<div class="sub">${escapeHtml(detail + who)}</div>`);
  } else {
    lines.push('<span class="status-badge success">Open</span>');
  }
  if (g.products_banned > 0) {
    lines.push(`<div class="sub">${fmt(g.products_banned)} product${g.products_banned === 1 ? '' : 's'} banned here</div>`);
  }
  return lines.join('');
}

// "2026-12-19 14:05:30" from the subthingy (app time): show the time only
// when it is today, so the column stays narrow.
function banUntilText(expiresAt) {
  const s = String(expiresAt);
  const today = new Date();
  const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  return s.startsWith(ymd) ? s.slice(11) : s;
}

$('healthProduct').addEventListener('change', (e) => {
  healthProductId = e.target.value;
  loadHealth();
});

// ---------------------------------------------------------------- controls

$('pauseBtn').addEventListener('click', () => {
  paused = !paused;
  $('pauseBtn').textContent = paused ? 'Resume' : 'Pause';
  schedule();
  if (!paused) load();
  updateStatus();
});

$('logoutBtn').addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST' });
  window.location.href = '/login.html';
});

// Keep the "stale" indicator honest between refreshes.
setInterval(updateStatus, 5000);

load();
schedule();
