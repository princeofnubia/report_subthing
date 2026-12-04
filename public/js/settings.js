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

function fillProducts() {
  const sel = $('banProduct');
  const byNetwork = new Map();
  for (const p of products) {
    const key = p.network || 'Other';
    if (!byNetwork.has(key)) byNetwork.set(key, []);
    byNetwork.get(key).push(p);
  }
  let html = '<option value="">Pick a product</option>';
  for (const [network, list] of byNetwork) {
    html += `<optgroup label="${escapeHtml(network)}">`;
    for (const p of list) {
      const off = p.available ? '' : ' (inactive)';
      html += `<option value="${p.id}">${escapeHtml(p.name)}${off}</option>`;
    }
    html += '</optgroup>';
  }
  sel.innerHTML = html;
}

function fillGateways() {
  const sel = $('banGateway');
  const product = products.find((p) => String(p.id) === $('banProduct').value);
  if (!product) {
    sel.innerHTML = '<option value="">Pick a product first</option>';
    sel.disabled = true;
    return;
  }
  let html = '<option value="">Pick a gateway</option>';
  for (const g of product.gateways) {
    html += `<option value="${g.id}">${escapeHtml(g.name)} (${g.id})</option>`;
  }
  html += '<option value="all">All gateways</option>';
  sel.innerHTML = html;
  sel.disabled = false;
}

async function loadOptions() {
  try {
    const data = await api('GET', '/api/settings/product-bans/options');
    products = data.products || [];
    fillProducts();
  } catch (err) {
    $('banProduct').innerHTML = '<option value="">Could not load products</option>';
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

$('banProduct').addEventListener('change', fillGateways);

$('banForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const productId = $('banProduct').value;
  const gateway = $('banGateway').value;
  const reason = $('banReason').value.trim();
  if (!productId) return showToast('Pick a product', true);
  if (!gateway) return showToast('Pick a gateway', true);
  if (!reason) return showToast('Enter a reason', true);

  const btn = $('banSubmit');
  btn.disabled = true;
  try {
    await api('POST', '/api/settings/product-bans', {
      productId: Number(productId),
      gatewayId: gateway === 'all' ? null : Number(gateway),
      minutes: $('banDuration').value ? Number($('banDuration').value) : null,
      reason,
    });
    showToast('Product banned');
    $('banReason').value = '';
    await loadBans();
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
  }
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
