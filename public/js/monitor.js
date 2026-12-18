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
  renderGateways(d.gateways);
  renderProducts(d.products, alertPct);
  renderReasons(d.reasons);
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

function renderBans(rows) {
  if (!rows) return;
  $('bansBody').innerHTML = rows.length
    ? rows.map((b) => `<tr>
        <td>${escapeHtml(b.productName || b.productId)}<div class="sub">${escapeHtml(b.productId)}</div></td>
        <td class="mono">${b.gateway === 'all' ? 'All gateways' : escapeHtml(b.gateway)}</td>
        <td>${escapeHtml(b.source)}</td>
        <td class="reason">${escapeHtml(b.reason)}</td>
        <td class="mono">${b.expiresAt ? escapeHtml(b.expiresAt.slice(11)) : 'No expiry'}</td>
      </tr>`).join('')
    : emptyRow(5, 'No active product bans.');
}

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
