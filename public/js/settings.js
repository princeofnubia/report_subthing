const $ = (id) => document.getElementById(id);
const toast = $('toast');

function showToast(message, isError = false) {
  toast.textContent = message;
  toast.className = 'toast show' + (isError ? ' danger' : '');
  setTimeout(() => {
    toast.className = 'toast';
  }, 2600);
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str == null ? '' : String(str);
  return div.innerHTML;
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    window.location.href = '/login.html';
    throw new Error('Signed out');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// ---------------------------------------------------------------- tabs
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.tab;
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab-panel').forEach((p) => {
      p.style.display = p.id === `panel-${tab}` ? '' : 'none';
    });
  });
});

// ---------------------------------------------------------------- product bans
let products = [];
// Gateway id -> { id, name, products: [product, ...] }, built from the options.
let gateways = new Map();
let activeBans = [];
let banOffsetMs = 0;
let banBusy = false;
// Product ids ticked for the chosen gateway.
const selected = new Set();

function buildGateways() {
  gateways = new Map();
  for (const p of products) {
    for (const g of p.gateways || []) {
      const key = String(g.id);
      if (!gateways.has(key)) gateways.set(key, { id: g.id, name: g.name, products: [] });
      gateways.get(key).products.push(p);
    }
  }
}

function fillGateways() {
  const sel = $('banGateway');
  const keep = sel.value;
  const list = Array.from(gateways.values()).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  let html = '<option value="">Pick a gateway</option>';
  for (const g of list) {
    html += `<option value="${g.id}">${escapeHtml(g.name)} (${g.id}) · ${g.products.length} products</option>`;
  }
  sel.innerHTML = html;
  if (keep && gateways.has(keep)) sel.value = keep;
}

// The active ban stopping this product on this gateway, if any: a ban on
// this gateway, or a ban on all gateways.
function banFor(productId, gatewayId) {
  return activeBans.find((b) => String(b.product_id) === String(productId)
    && (b.gateway_id === null || String(b.gateway_id) === String(gatewayId))) || null;
}

function currentGateway() {
  return gateways.get($('banGateway').value) || null;
}

// Products on the chosen gateway that aren't banned yet. With visibleOnly,
// just those the filter shows (what "Select all" ticks).
function bannableProducts(visibleOnly = false) {
  const g = currentGateway();
  if (!g) return [];
  const q = visibleOnly ? $('banFilter').value.trim().toLowerCase() : '';
  return g.products.filter((p) => !banFor(p.id, g.id) && (!q || p.name.toLowerCase().includes(q)));
}

function renderProducts() {
  const g = currentGateway();
  $('banProductsWrap').style.display = g ? '' : 'none';
  if (!g) {
    updateBanButtons();
    return;
  }
  const q = $('banFilter').value.trim().toLowerCase();
  const shown = g.products.filter((p) => !q || p.name.toLowerCase().includes(q));

  const byNetwork = new Map();
  for (const p of shown) {
    const key = p.network || 'Other';
    if (!byNetwork.has(key)) byNetwork.set(key, []);
    byNetwork.get(key).push(p);
  }

  let html = '';
  for (const [network, list] of byNetwork) {
    html += `<div class="ban-group">${escapeHtml(network)}</div>`;
    for (const p of list.sort((a, b) => a.name.localeCompare(b.name))) {
      const ban = banFor(p.id, g.id);
      const off = p.available ? '' : ' <span class="field-hint">(inactive)</span>';
      const state = ban
        ? `<span class="status-badge failed">Banned${ban.gateway_id === null ? ' on all gateways' : ''}</span> <span class="field-hint">${escapeHtml(formatEnds(ban.expires_at, banOffsetMs))}</span>`
        : '';
      html += `<div class="ban-row${ban ? ' banned' : ''}">
        <label class="ban-check ban-name">
          <input type="checkbox" data-product="${p.id}" ${ban ? 'disabled' : ''} ${selected.has(String(p.id)) ? 'checked' : ''} />
          <span>${escapeHtml(p.name)}${off}</span>
        </label>
        <span class="ban-state">${state}</span>
      </div>`;
    }
  }
  $('banProducts').innerHTML = html || '<div class="ban-row"><span class="field-hint">No products match.</span></div>';

  const banned = g.products.filter((p) => banFor(p.id, g.id)).length;
  $('banProductsCount').textContent = `${g.products.length} products${banned ? `, ${banned} already banned` : ''}`;
  updateBanButtons();
}

function updateBanButtons() {
  const g = currentGateway();
  // Ticks count even when the filter hides them, but only while the product
  // is still bannable (a ban may have arrived since).
  const picked = bannableProducts().filter((p) => selected.has(String(p.id))).length;
  const visible = bannableProducts(true);
  const visiblePicked = visible.filter((p) => selected.has(String(p.id))).length;
  $('banSubmit').textContent = picked ? `Ban selected (${picked})` : 'Ban selected';
  $('banSubmit').disabled = banBusy || !picked;
  // "Ban all" ignores the filter, so its count does too. Redrawing also
  // cancels a pending confirm, so a stale second click can't ban everything.
  const allBannable = g ? g.products.filter((p) => !banFor(p.id, g.id)).length : 0;
  $('banAll').dataset.armed = '';
  $('banAll').textContent = g ? `Ban all products (${allBannable})` : 'Ban all products';
  $('banAll').disabled = banBusy || !allBannable;
  const all = $('banSelectAll');
  all.checked = visible.length > 0 && visiblePicked === visible.length;
  all.indeterminate = visiblePicked > 0 && visiblePicked < visible.length;
  all.disabled = banBusy || !visible.length;
}

async function loadOptions() {
  try {
    const data = await api('GET', '/api/settings/product-bans/options');
    products = data.products || [];
    buildGateways();
    fillGateways();
    renderProducts();
  } catch (err) {
    $('banGateway').innerHTML = '<option value="">Could not load gateways</option>';
    showToast(err.message, true);
  }
}

// "in 8 min", "in 3 h 20 min", or a date for long bans.
function formatEnds(expiresAt, offsetMs) {
  if (!expiresAt) return 'Until lifted';
  const end = new Date(expiresAt.replace(' ', 'T'));
  const mins = Math.round((end.getTime() - (Date.now() + offsetMs)) / 60000);
  if (mins <= 0) return 'Ending now';
  if (mins < 60) return `in ${mins} min`;
  if (mins < 48 * 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m ? `in ${h} h ${m} min` : `in ${h} h`;
  }
  return expiresAt.slice(0, 16);
}

function renderBans(bans, serverTime) {
  // Subthingy times are its local time; measure "time left" against its clock.
  const offsetMs = serverTime ? new Date(serverTime.replace(' ', 'T')).getTime() - Date.now() : 0;
  activeBans = bans;
  banOffsetMs = offsetMs;
  if (!banBusy) renderProducts();

  $('bansTabCount').textContent = bans.length;
  $('bansCount').textContent = bans.length ? `${bans.length} active` : '';
  $('bansTable').style.display = bans.length ? '' : 'none';
  $('bansEmpty').style.display = bans.length ? 'none' : '';

  $('bansBody').innerHTML = bans
    .map((b) => {
      const gateway = b.gateway_id === null ? '<b>All gateways</b>' : `${escapeHtml(b.gateway_name)} (${b.gateway_id})`;
      const source = b.source === 'auto' ? 'Automatic' : `Manual${b.created_by ? ', ' + escapeHtml(b.created_by) : ''}`;
      const detail = b.source === 'auto' && b.context && b.context.message
        ? `<div class="field-hint" style="margin-top:2px;">${escapeHtml(b.context.message.slice(0, 120))}</div>`
        : '';
      return `<tr>
        <td>${escapeHtml(b.product_name)}${b.network ? ` <span class="field-hint">${escapeHtml(b.network)}</span>` : ''}</td>
        <td>${gateway}</td>
        <td>${escapeHtml(b.reason)}${detail}</td>
        <td>${source}</td>
        <td>${formatEnds(b.expires_at, offsetMs)}</td>
        <td style="text-align:right;"><button type="button" class="btn-ghost" data-lift="${b.id}">Lift</button></td>
      </tr>`;
    })
    .join('');
}

async function loadBans() {
  try {
    const data = await api('GET', '/api/settings/product-bans');
    renderBans(data.bans || [], data.serverTime);
  } catch (err) {
    showToast(err.message, true);
  }
}

$('banGateway').addEventListener('change', () => {
  selected.clear();
  $('banFilter').value = '';
  $('banProgress').textContent = '';
  renderProducts();
});

$('banFilter').addEventListener('input', renderProducts);

$('banProducts').addEventListener('change', (e) => {
  const box = e.target.closest('input[data-product]');
  if (!box) return;
  if (box.checked) selected.add(box.dataset.product);
  else selected.delete(box.dataset.product);
  updateBanButtons();
});

// Select all ticks every bannable product the filter shows.
$('banSelectAll').addEventListener('change', (e) => {
  for (const p of bannableProducts(true)) {
    if (e.target.checked) selected.add(String(p.id));
    else selected.delete(String(p.id));
  }
  renderProducts();
});

// Bans the given products on the chosen gateway, one request at a time so
// progress shows and one failure doesn't stop the rest.
async function banProducts(list) {
  const g = currentGateway();
  const reason = $('banReason').value.trim();
  if (!g) return showToast('Pick a gateway', true);
  if (!list.length) return showToast('Pick at least one product', true);
  if (!reason) {
    $('banReason').focus();
    return showToast('Enter a reason', true);
  }

  const minutes = $('banDuration').value ? Number($('banDuration').value) : null;
  banBusy = true;
  updateBanButtons();
  let done = 0;
  const failed = [];
  for (const p of list) {
    $('banProgress').textContent = `Banning ${done + 1} of ${list.length}…`;
    try {
      await api('POST', '/api/settings/product-bans', { productId: p.id, gatewayId: g.id, minutes, reason });
      selected.delete(String(p.id));
    } catch (err) {
      failed.push(`${p.name}: ${err.message}`);
    }
    done += 1;
  }
  banBusy = false;

  const ok = list.length - failed.length;
  $('banProgress').textContent = failed.length ? `${ok} banned, ${failed.length} failed. ${failed.slice(0, 3).join('; ')}` : '';
  showToast(failed.length ? `${ok} banned, ${failed.length} failed` : `${ok} product${ok === 1 ? '' : 's'} banned on ${g.name}`, failed.length > 0);
  if (ok) $('banReason').value = '';
  await loadBans();
}

$('banForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (banBusy) return;
  banProducts(bannableProducts().filter((p) => selected.has(String(p.id))));
});

// "Ban all" asks for a second click instead of a browser dialog. It bans
// every product on the gateway not already banned (ignoring the filter).
$('banAll').addEventListener('click', () => {
  if (banBusy) return;
  const btn = $('banAll');
  const g = currentGateway();
  if (!g) return;
  const all = g.products.filter((p) => !banFor(p.id, g.id));
  if (btn.dataset.armed !== '1') {
    btn.dataset.armed = '1';
    btn.textContent = `Confirm: ban all ${all.length} on ${g.name}`;
    setTimeout(() => {
      if (btn.dataset.armed === '1') {
        btn.dataset.armed = '';
        updateBanButtons();
      }
    }, 4000);
    return;
  }
  btn.dataset.armed = '';
  banProducts(all);
});

// Lift asks for a second click instead of a browser dialog.
$('bansBody').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-lift]');
  if (!btn) return;
  if (btn.dataset.armed !== '1') {
    btn.dataset.armed = '1';
    btn.textContent = 'Confirm lift';
    setTimeout(() => {
      if (btn.isConnected && btn.dataset.armed === '1') {
        btn.dataset.armed = '';
        btn.textContent = 'Lift';
      }
    }, 4000);
    return;
  }
  btn.disabled = true;
  try {
    await api('DELETE', `/api/settings/product-bans/${btn.dataset.lift}`);
    showToast('Ban lifted');
  } catch (err) {
    showToast(err.message, true);
  }
  await loadBans();
});

$('logoutBtn').addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST' });
  window.location.href = '/login.html';
});

(function init() {
  loadOptions();
  loadBans();
  // Automatic bans come and go; keep the table current.
  setInterval(loadBans, 30000);
})();
