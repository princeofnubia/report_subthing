// lib/gateway-health.js
// Health-based routing scores for the Monitor page. The subthingy keeps the
// counts in its shared cache; this only calls its admin API, with the same
// URL and Admin token as lib/product-bans.js:
//   GET /api/gateway-health               every gateway, all products
//   GET /api/gateway-health?product_id=N  the gateways product N lists

const { isConfigured, call } = require('./product-bans');

async function getScores(productId) {
  const query = productId ? `?product_id=${encodeURIComponent(productId)}` : '';
  const data = await call('GET', `/gateway-health${query}`);
  return {
    mode: data.mode || 'off',
    windowMinutes: data.window_minutes || 15,
    product: data.product || null,
    gateways: data.gateways || [],
    serverTime: data.server_time || null,
  };
}

module.exports = { isConfigured, getScores };
