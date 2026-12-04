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

const intFmt = new Intl.NumberFormat();
const moneyFmt = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const gbFmt = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const naira = (n) => `₦${moneyFmt.format(n)}`;

function yesterdayStr() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return d.toLocaleDateString('en-CA'); // YYYY-MM-DD in local time
}

async function api(url, options) {
  const res = await fetch(url, options);
  if (res.status === 401) {
    window.location.href = '/login.html';
    throw new Error('Not authenticated');
  }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

// ======================================================================
// USER FILTER (shared by both forms)
// ======================================================================

const userValue = (inputId) => $(inputId).value.trim();
const isValidUser = (v) => v === '' || /^[1-9]\d*$/.test(v);

// Returns false (and complains) if the box holds something that isn't a user_id.
function checkUser(inputId) {
  if (isValidUser(userValue(inputId))) return true;
  showToast('user_id must be a positive whole number', true);
  $(inputId).focus();
  return false;
}

// "#102 Bello Telecoms" or "user #102".
function userLabel(userId, userName) {
  return userName ? `#${userId} ${userName}` : `user #${userId}`;
}

// Fill a box's suggestion list from a response's `users`.
function fillSuggestions(listId, users) {
  $(listId).innerHTML = (users || [])
    .map(
      (u) =>
        `<option value="${u.userId}">${escapeHtml(u.userName || `User ${u.userId}`)} · ${intFmt.format(u.totalCount)} txns · ${naira(u.successfulAmount)}</option>`
    )
    .join('');
}

function syncClear(inputId, clearId) {
  $(clearId).style.display = userValue(inputId) ? '' : 'none';
}

function wireUserBox(inputId, clearId, onApply) {
  $(inputId).addEventListener('input', () => syncClear(inputId, clearId));
  $(inputId).addEventListener('change', onApply);
  $(clearId).addEventListener('click', () => {
    $(inputId).value = '';
    syncClear(inputId, clearId);
    onApply();
  });
}

// ======================================================================
// ONE DAY
// ======================================================================

function dayParams() {
  return { date: $('dayDate').value, network: $('dayNetwork').value, user_id: userValue('dayUser') };
}

function renderDay(data) {
  const { rows, totals } = data;
  const netLabel = data.network === 'ALL' ? 'all networks' : data.network;
  const forUser = data.userId ? ` for ${userLabel(data.userId, data.userName)}` : '';

  fillSuggestions('dayUserList', data.users);
  syncClear('dayUser', 'dayUserClear');

  if (!data.fetched) {
    $('dayStatusLabel').textContent = 'Not queried yet';
  } else {
    const when = data.fetchedAt ? new Date(data.fetchedAt).toLocaleString() : '';
    $('dayStatusLabel').textContent = when ? `Saved ${when}` : 'Saved';
  }

  // A day saved before stats were split by user can't be filtered by user.
  if (data.userId && data.notSplitByUser) {
    $('dayWarn').textContent = `${data.date} was saved before stats were split by user, so it can't be filtered by user yet. Click Query to save it again.`;
    $('dayWarn').style.display = 'block';
  } else {
    $('dayWarn').style.display = 'none';
  }

  if (rows.length === 0) {
    $('dayTiles').style.display = 'none';
    $('dayTable').style.display = 'none';
    $('dayEmpty').style.display = 'block';
    $('dayEmpty').textContent = data.fetched
      ? `No ${netLabel} transactions${forUser} on ${data.date}.`
      : `${data.date} hasn't been queried yet. Click Query to pull it from the transactions database.`;
    return;
  }

  $('tileTotal').textContent = intFmt.format(totals.totalCount);
  $('tileSuccess').textContent = intFmt.format(totals.successfulCount);
  $('tileAmount').textContent = moneyFmt.format(totals.successfulAmount);
  $('tileGb').textContent = gbFmt.format(totals.successfulGb);
  $('dayTiles').style.display = '';

  $('dayBody').innerHTML = rows
    .map(
      (r) => `
      <tr>
        <td>${escapeHtml(r.prod_name)}</td>
        <td>${escapeHtml(r.network)}</td>
        <td class="num">${intFmt.format(r.total_count)}</td>
        <td class="num">${intFmt.format(r.successful_count)}</td>
        <td class="num">${moneyFmt.format(r.successful_amount)}</td>
        <td class="num">${gbFmt.format(r.successful_gb)}</td>
      </tr>`
    )
    .join('');
  $('dayTable').style.display = '';
  $('dayEmpty').style.display = 'none';
}

// Show what's already saved for the chosen day/network/user (no DB query).
async function loadStoredDay() {
  if (!$('dayDate').value || !checkUser('dayUser')) return;
  try {
    renderDay(await api(`/api/transactions/day?${new URLSearchParams(dayParams())}`));
  } catch (err) {
    showToast(err.message, true);
  }
}

$('dayForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!checkUser('dayUser')) return;
  const btn = $('dayFetchBtn');
  btn.disabled = true;
  btn.textContent = 'Querying…';
  try {
    const data = await api('/api/transactions/fetch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(dayParams()),
    });
    renderDay(data);
    showToast(`Saved stats for ${data.date}`);
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Query';
  }
});

$('dayDate').addEventListener('change', loadStoredDay);
$('dayNetwork').addEventListener('change', loadStoredDay);
wireUserBox('dayUser', 'dayUserClear', loadStoredDay);

// ======================================================================
// RANGE
// ======================================================================

function rangeParams() {
  return new URLSearchParams({
    from: $('rangeFrom').value,
    to: $('rangeTo').value,
    network: $('rangeNetwork').value,
    user_id: userValue('rangeUser'),
  });
}

function listDates(dates) {
  const shown = dates.slice(0, 15).join(', ');
  const more = dates.length > 15 ? ` and ${dates.length - 15} more` : '';
  return `${shown}${more}`;
}

function renderRangeUsers(data) {
  // Per-user table only makes sense when not already filtered to one user.
  if (data.userId || !data.users.length) {
    $('rangeUsersWrap').style.display = 'none';
    return;
  }
  const top = data.users.slice(0, 50);
  $('rangeUsersLabel').textContent =
    data.users.length > top.length ? `Top ${top.length} of ${intFmt.format(data.users.length)}, by amount` : `${data.users.length} user(s)`;
  $('rangeUsersBody').innerHTML = top
    .map(
      (u) => `
      <tr>
        <td>
          <button type="button" class="user-link" data-user="${u.userId}" title="Show only this user">${escapeHtml(u.userName || `User ${u.userId}`)}</button>
          <div class="sub">#${u.userId}</div>
        </td>
        <td class="num">${intFmt.format(u.totalCount)}</td>
        <td class="num">${intFmt.format(u.successfulCount)}</td>
        <td class="num">${moneyFmt.format(u.successfulAmount)}</td>
        <td class="num">${gbFmt.format(u.successfulGb)}</td>
      </tr>`
    )
    .join('');
  $('rangeUsersWrap').style.display = '';
}

function renderRange(data) {
  fillSuggestions('rangeUserList', data.users);
  syncClear('rangeUser', 'rangeUserClear');

  const notes = [];
  if (data.missingDates.length) {
    notes.push(`${data.missingDates.length} day(s) not queried yet, so not included: ${listDates(data.missingDates)}.`);
  }
  if (data.unsplitDates.length) {
    notes.push(
      `${data.unsplitDates.length} day(s) were saved before stats were split by user, so this user's transactions on them aren't included. Query them again to fix: ${listDates(data.unsplitDates)}.`
    );
  }
  $('rangeMissing').textContent = notes.join(' ');
  $('rangeMissing').style.display = notes.length ? 'block' : 'none';

  const forUser = data.userId ? ` for ${userLabel(data.userId, data.userName)}` : '';
  $('rangeStatusLabel').textContent = `${data.days.length} day(s) with data${forUser}`;
  renderRangeUsers(data);

  if (data.days.length === 0) {
    $('rangeTable').style.display = 'none';
    $('rangeEmpty').textContent = data.userId
      ? `Nothing saved${forUser} in this range.`
      : 'Nothing saved for this range yet. Query the days above first.';
    $('rangeEmpty').style.display = 'block';
    return;
  }

  $('rangeBody').innerHTML = data.days
    .map(
      (d) => `
      <tr>
        <td>${escapeHtml(d.date)}</td>
        <td class="num">${intFmt.format(d.totalCount)}</td>
        <td class="num">${intFmt.format(d.successfulCount)}</td>
        <td class="num">${moneyFmt.format(d.successfulAmount)}</td>
        <td class="num">${gbFmt.format(d.successfulGb)}</td>
      </tr>`
    )
    .join('');
  const t = data.totals;
  $('rangeFoot').innerHTML = `
    <tr>
      <td>Total</td>
      <td class="num">${intFmt.format(t.totalCount)}</td>
      <td class="num">${intFmt.format(t.successfulCount)}</td>
      <td class="num">${moneyFmt.format(t.successfulAmount)}</td>
      <td class="num">${gbFmt.format(t.successfulGb)}</td>
    </tr>`;
  $('rangeTable').style.display = '';
  $('rangeEmpty').style.display = 'none';
}

async function previewRange() {
  if (!$('rangeForm').reportValidity() || !checkUser('rangeUser')) return;
  try {
    renderRange(await api(`/api/transactions/range?${rangeParams()}`));
  } catch (err) {
    showToast(err.message, true);
  }
}

$('rangeForm').addEventListener('submit', (e) => {
  e.preventDefault();
  previewRange();
});
wireUserBox('rangeUser', 'rangeUserClear', previewRange);

// Clicking a name in the "By user" table filters the range to that user.
$('rangeUsersBody').addEventListener('click', (e) => {
  const link = e.target.closest('.user-link');
  if (!link) return;
  $('rangeUser').value = link.dataset.user;
  previewRange();
});

$('rangeDownloadBtn').addEventListener('click', async () => {
  if (!$('rangeForm').reportValidity() || !checkUser('rangeUser')) return;
  const btn = $('rangeDownloadBtn');
  btn.disabled = true;
  try {
    const res = await fetch(`/api/transactions/range/download?${rangeParams()}`);
    if (res.status === 401) {
      window.location.href = '/login.html';
      return;
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'Download failed');
    }
    const blob = await res.blob();
    const match = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = match ? match[1] : 'transactions.xlsx';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(a.href);
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

// ======================================================================
// INIT
// ======================================================================

$('logoutBtn').addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST' });
  window.location.href = '/login.html';
});

(function init() {
  const y = yesterdayStr();
  $('dayDate').value = y;
  $('dayDate').max = y;
  $('rangeTo').value = y;
  const start = new Date();
  start.setDate(1);
  $('rangeFrom').value = start.toLocaleDateString('en-CA');
  if ($('rangeFrom').value > y) $('rangeFrom').value = y;
  loadStoredDay();
})();
