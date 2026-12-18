// lib/product-bans.js
// Product-on-gateway bans, managed from Settings > Product Bans.
// The subthingy owns the bans (product_gateway_bans table); this module only
// calls its admin API with the same URL and Admin token as lib/refunds.js:
//   GET    /api/product-bans          active bans
//   GET    /api/product-bans/options  products and the gateways each can use
//   POST   /api/product-bans          add a manual ban
//   DELETE /api/product-bans/{id}     lift a ban

const API_URL = (process.env.SUBTHINGY_API_URL || '').replace(/\/+$/, '');
const API_TOKEN = process.env.SUBTHINGY_API_TOKEN || '';
const API_TIMEOUT_MS = Number(process.env.SUBTHINGY_API_TIMEOUT_MS) || 30000;

function isConfigured() {
  return Boolean(API_URL && API_TOKEN);
}

class SubthingyError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function call(method, path, body) {
  if (!isConfigured()) {
    throw new SubthingyError('SUBTHINGY_API_URL and SUBTHINGY_API_TOKEN must be set in .env', 500);
  }

  let res;
  try {
    res = await fetch(`${API_URL}/api${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${API_TOKEN}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err.name === 'TimeoutError' || err.name === 'AbortError';
    throw new SubthingyError(
      timedOut ? 'The subthingy did not answer in time' : `Could not reach the subthingy: ${err.message}`,
      502
    );
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    // non-JSON answer; handled below
  }

  if (!res.ok) {
    const msg = (data && (data.message || data.error)) || `Subthingy answered HTTP ${res.status}`;
    // Pass validation / not-found answers through; anything else is an upstream failure.
    throw new SubthingyError(msg, [404, 422].includes(res.status) ? res.status : 502);
  }
  return data;
}

async function listBans() {
  const data = await call('GET', '/product-bans');
  return { bans: data.bans || [], serverTime: data.server_time || null };
}

async function listOptions() {
  const data = await call('GET', '/product-bans/options');
  return data.products || [];
}

async function addBan({ productId, gatewayId, minutes, reason }, username) {
  return call('POST', '/product-bans', {
    product_id: productId,
    gateway_id: gatewayId,
    minutes,
    reason,
    created_by: username || 'report app',
  });
}

async function liftBan(id, username) {
  return call('DELETE', `/product-bans/${id}`, { lifted_by: username || 'report app' });
}

module.exports = { isConfigured, call, listBans, listOptions, addBan, liftBan, SubthingyError };
