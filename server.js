'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const {
  expandHomePath,
  parseEnvContent,
  loadDotEnv: loadDotEnvBase,
  resolveBindHost,
  resolveBindPort
} = require('./lib/env');
const { createRequestStore } = require('./lib/storage');
const {
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  LOGIN_WINDOW_MS,
  BOOKING_WINDOW_MS,
  getAdminConfig,
  safeEqual,
  parseCookies,
  isHttpsRequest,
  getClientIp,
  isSameOriginHeaderValid,
  buildSessionCookie,
  createAuthService
} = require('./lib/auth');
const {
  sanitizeForLog,
  validateBookingPayload,
  validatePatchPayload
} = require('./lib/validation');
const {
  securityHeaders,
  sendText,
  sendHtml,
  sendJson,
  parseJsonBody,
  createStaticServer
} = require('./lib/http');
const {
  renderAdminLoginPage,
  renderAdminUnconfiguredPage
} = require('./lib/templates');
const {
  getDiscordWebhookUrl,
  isValidDiscordWebhookUrl,
  sendDiscordOrderNotification
} = require('./lib/discord');

function loadDotEnv(explicitPaths = null) {
  return loadDotEnvBase(explicitPaths, __dirname);
}

const LOADED_ENV_FILES = loadDotEnv();
const HOST = resolveBindHost();
const PORT = resolveBindPort();

const DATA_DIR = path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const IMAGES_DIR = path.join(PUBLIC_DIR, 'images');
const SEED_REQUESTS_FILE = path.join(DATA_DIR, 'requests.json');
const PONIES_FILE = path.join(DATA_DIR, 'ponies.json');
const PACKAGES_FILE = path.join(DATA_DIR, 'packages.json');

const MAX_STORED_REQUESTS = 10000;
const CUSTOM_LOGO_NAMES = ['logo.png', 'logo.svg', 'logo.webp', 'logo.jpg', 'logo.jpeg'];
const GALLERY_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

const configuredRequestsFile = expandHomePath((process.env.PONYPALS_REQUESTS_FILE || '').trim());
const store = createRequestStore({
  dataDir: DATA_DIR,
  seedRequestsFile: SEED_REQUESTS_FILE,
  configuredRequestsFile
});
const { requestsFile: REQUESTS_FILE, withRequestsLock, readJson, writeJson } = store;

const auth = createAuthService();
const serveStatic = createStaticServer({ publicDir: PUBLIC_DIR });

async function listGalleryPhotos() {
  try {
    const entries = await fs.readdir(IMAGES_DIR, { withFileTypes: true });
    return entries
      .filter(entry => entry.isFile())
      .map(entry => entry.name)
      .filter(name => !name.startsWith('.') && !/^logo\./i.test(name) && GALLERY_IMAGE_EXTS.has(path.extname(name).toLowerCase()))
      .sort((a, b) => {
        const aHero = /^hero\./i.test(a) ? 0 : 1;
        const bHero = /^hero\./i.test(b) ? 0 : 1;
        if (aHero !== bHero) return aHero - bHero;
        return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
      })
      .map(name => ({
        filename: name,
        url: `/images/${encodeURIComponent(name)}`,
        label: path.basename(name, path.extname(name)).replace(/[-_]+/g, ' ')
      }));
  } catch (_) {
    return [];
  }
}

function findCustomLogoPath() {
  for (const name of CUSTOM_LOGO_NAMES) {
    const candidate = path.join(IMAGES_DIR, name);
    if (fsSync.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function decodeRequestId(pathname) {
  try {
    return decodeURIComponent(pathname.slice('/api/requests/'.length));
  } catch (_) {
    return null;
  }
}

function requireAdminApiAuth(req, res, options = {}) {
  const config = getAdminConfig();
  if (!config.password) {
    sendJson(req, res, 503, {
      success: false,
      message: 'Admin portal is currently unavailable.'
    }, { noStore: true });
    return false;
  }

  const result = auth.authenticateAdmin(req, config);
  if (result.rateLimited) {
    sendJson(req, res, 429, {
      success: false,
      message: 'Too many failed sign-in attempts. Please wait 15 minutes and try again.'
    }, {
      noStore: true,
      extraHeaders: { 'Retry-After': String(Math.ceil(LOGIN_WINDOW_MS / 1000)) }
    });
    return false;
  }

  if (!result.authenticated) {
    sendJson(req, res, 401, {
      success: false,
      message: 'Authentication required'
    }, { noStore: true });
    return false;
  }

  if (options.mutation && result.method === 'cookie' && !isSameOriginHeaderValid(req)) {
    sendJson(req, res, 403, {
      success: false,
      message: 'Cross-origin request rejected'
    }, { noStore: true });
    return false;
  }

  return true;
}

async function handleApiRequest(req, res, method, pathname) {
  // POST /api/admin/login
  if (pathname === '/api/admin/login' && method === 'POST') {
    const config = getAdminConfig();
    if (!config.password) {
      return sendJson(req, res, 503, {
        success: false,
        message: 'Admin portal is currently unavailable.'
      }, { noStore: true });
    }

    if (!isSameOriginHeaderValid(req)) {
      return sendJson(req, res, 403, {
        success: false,
        message: 'Cross-origin request rejected'
      }, { noStore: true });
    }

    const ip = getClientIp(req);
    if (auth.isRateLimited(ip)) {
      return sendJson(req, res, 429, {
        success: false,
        message: 'Too many failed sign-in attempts. Please wait 15 minutes and try again.'
      }, {
        noStore: true,
        extraHeaders: { 'Retry-After': String(Math.ceil(LOGIN_WINDOW_MS / 1000)) }
      });
    }

    const body = await parseJsonBody(req);
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!safeEqual(username, config.username) || !safeEqual(password, config.password)) {
      auth.recordLoginFailure(ip);
      return sendJson(req, res, 401, {
        success: false,
        message: 'Invalid username or password.'
      }, { noStore: true });
    }

    auth.clearLoginFailures(ip);
    const token = auth.signSessionToken(config.username, config);
    const cookie = buildSessionCookie(token, SESSION_TTL_SECONDS, isHttpsRequest(req));
    return sendJson(req, res, 200, { success: true }, {
      noStore: true,
      extraHeaders: { 'Set-Cookie': cookie }
    });
  }

  // POST /api/admin/logout
  if (pathname === '/api/admin/logout' && method === 'POST') {
    if (!isSameOriginHeaderValid(req)) {
      return sendJson(req, res, 403, {
        success: false,
        message: 'Cross-origin request rejected'
      }, { noStore: true });
    }
    const config = getAdminConfig();
    const cookies = parseCookies(req);
    if (cookies[SESSION_COOKIE_NAME]) {
      auth.revokeSessionToken(cookies[SESSION_COOKIE_NAME], config);
    }
    const cookie = buildSessionCookie('', 0, isHttpsRequest(req));
    return sendJson(req, res, 200, { success: true }, {
      noStore: true,
      extraHeaders: { 'Set-Cookie': cookie }
    });
  }

  // GET /api/ponies
  if (pathname === '/api/ponies' && method === 'GET') {
    const ponies = await readJson(PONIES_FILE, []);
    return sendJson(req, res, 200, { success: true, ponies });
  }

  // GET /api/packages
  if (pathname === '/api/packages' && method === 'GET') {
    const pkgData = await readJson(PACKAGES_FILE, { packages: [], addOns: [] });
    return sendJson(req, res, 200, { success: true, ...pkgData });
  }

  // GET /api/photos
  if (pathname === '/api/photos' && method === 'GET') {
    const photos = await listGalleryPhotos();
    return sendJson(req, res, 200, { success: true, photos });
  }

  // GET /api/stats (Admin protected)
  if (pathname === '/api/stats' && method === 'GET') {
    if (!requireAdminApiAuth(req, res)) return;
    const requests = await readJson(REQUESTS_FILE, []);
    const total = requests.length;
    const pending = requests.filter(r => r.status === 'Pending').length;
    const confirmed = requests.filter(r => r.status === 'Confirmed').length;
    const revenue = requests
      .filter(r => r.status === 'Confirmed')
      .reduce((sum, r) => sum + (Number(r.estimatedTotal) || 0), 0);
    return sendJson(req, res, 200, { success: true, total, pending, confirmed, revenue }, { noStore: true });
  }

  // GET /api/requests (Admin protected)
  if (pathname === '/api/requests' && method === 'GET') {
    if (!requireAdminApiAuth(req, res)) return;
    const requests = await readJson(REQUESTS_FILE, []);
    requests.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    return sendJson(req, res, 200, { success: true, requests }, { noStore: true });
  }

  // POST /api/requests (User booking request)
  if (pathname === '/api/requests' && method === 'POST') {
    if (!isSameOriginHeaderValid(req)) {
      return sendJson(req, res, 403, {
        success: false,
        message: 'Cross-origin request rejected'
      }, { noStore: true });
    }

    const ip = getClientIp(req);
    if (!auth.checkAndRecordBookingAttempt(ip)) {
      return sendJson(req, res, 429, {
        success: false,
        message: 'Too many requests submitted recently. Please wait a few minutes and try again.'
      }, {
        noStore: true,
        extraHeaders: { 'Retry-After': String(Math.ceil(BOOKING_WINDOW_MS / 1000)) }
      });
    }

    const body = await parseJsonBody(req);
    const pkgData = await readJson(PACKAGES_FILE, { packages: [], addOns: [] });
    const { errors, bookingData } = validateBookingPayload(body, pkgData);

    if (errors.length > 0) {
      return sendJson(req, res, 400, {
        success: false,
        message: 'Validation failed',
        errors
      }, { noStore: true });
    }

    const created = await withRequestsLock(async () => {
      const currentRequests = await readJson(REQUESTS_FILE, []);
      if (currentRequests.length >= MAX_STORED_REQUESTS) {
        return { limitReached: true };
      }

      const existingIds = new Set(currentRequests.map(r => r.id));
      let newId;
      do {
        newId = `REQ-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      } while (existingIds.has(newId));

      const newBooking = {
        id: newId,
        createdAt: new Date().toISOString(),
        ...bookingData
      };

      currentRequests.unshift(newBooking);
      await writeJson(REQUESTS_FILE, currentRequests);
      return { booking: newBooking };
    });

    if (created.limitReached) {
      return sendJson(req, res, 503, {
        success: false,
        message: 'We are temporarily unable to accept new requests. Please call us directly.'
      }, { noStore: true });
    }

    console.log(`[PonyPals757] New party request created: ${created.booking.id} by ${sanitizeForLog(created.booking.parentName)}`);

    Promise.resolve(notifyDiscord(created.booking)).catch(err => {
      console.warn(`[PonyPals757] Discord webhook unexpected error for ${created.booking.id}: ${err && err.message ? err.message : err}`);
    });

    return sendJson(req, res, 201, {
      success: true,
      message: 'Hooray! Your party request has been received. We will contact you within 24 hours to confirm!',
      booking: created.booking
    }, { noStore: true });
  }

  // PATCH /api/requests/:id (Admin protected)
  if (pathname.startsWith('/api/requests/') && method === 'PATCH') {
    if (!requireAdminApiAuth(req, res, { mutation: true })) return;
    const id = decodeRequestId(pathname);
    if (id === null) {
      return sendJson(req, res, 400, { success: false, message: 'Invalid request ID' }, { noStore: true });
    }

    const body = await parseJsonBody(req);
    const patchError = validatePatchPayload(body);
    if (patchError) {
      return sendJson(req, res, 400, { success: false, message: patchError }, { noStore: true });
    }

    const updatedBooking = await withRequestsLock(async () => {
      const currentRequests = await readJson(REQUESTS_FILE, []);
      const index = currentRequests.findIndex(r => r.id === id);
      if (index === -1) return null;

      if (body.status) currentRequests[index].status = body.status;
      if (body.notes !== undefined) currentRequests[index].adminNotes = body.notes;

      await writeJson(REQUESTS_FILE, currentRequests);
      return currentRequests[index];
    });

    if (!updatedBooking) {
      return sendJson(req, res, 404, { success: false, message: 'Request not found' }, { noStore: true });
    }

    return sendJson(req, res, 200, { success: true, booking: updatedBooking }, { noStore: true });
  }

  // DELETE /api/requests/:id (Admin protected)
  if (pathname.startsWith('/api/requests/') && method === 'DELETE') {
    if (!requireAdminApiAuth(req, res, { mutation: true })) return;
    const id = decodeRequestId(pathname);
    if (id === null) {
      return sendJson(req, res, 400, { success: false, message: 'Invalid request ID' }, { noStore: true });
    }

    const deleted = await withRequestsLock(async () => {
      const currentRequests = await readJson(REQUESTS_FILE, []);
      const filtered = currentRequests.filter(r => r.id !== id);
      if (filtered.length === currentRequests.length) return false;
      await writeJson(REQUESTS_FILE, filtered);
      return true;
    });

    if (!deleted) {
      return sendJson(req, res, 404, { success: false, message: 'Request not found' }, { noStore: true });
    }

    return sendJson(req, res, 200, { success: true, message: 'Request deleted successfully' }, { noStore: true });
  }

  return sendJson(req, res, 404, { success: false, message: 'API route not found' }, { noStore: true });
}

function handleAdminRoute(req, res, staticPath) {
  const config = getAdminConfig();
  const isScript = staticPath === '/js/admin.js';

  if (!config.password) {
    if (isScript) {
      return sendText(req, res, 503, 'Service unavailable', { 'Cache-Control': 'no-store' });
    }
    return sendHtml(req, res, 503, renderAdminUnconfiguredPage());
  }

  const result = auth.authenticateAdmin(req, config);
  if (result.rateLimited) {
    const retryMessage = isScript
      ? 'Too many failed sign-in attempts'
      : 'Too many failed sign-in attempts. Please wait 15 minutes and try again.';
    return sendText(req, res, 429, retryMessage, {
      'Cache-Control': 'no-store',
      'Retry-After': String(Math.ceil(LOGIN_WINDOW_MS / 1000))
    });
  }

  if (!result.authenticated) {
    if (isScript) {
      return sendText(req, res, 401, 'Authentication required', { 'Cache-Control': 'no-store' });
    }
    if (staticPath === '/admin.html') {
      res.writeHead(302, securityHeaders(req, { Location: '/admin', 'Cache-Control': 'no-store' }));
      return res.end();
    }
    return sendHtml(req, res, 200, renderAdminLoginPage());
  }

  const target = isScript
    ? path.join(PUBLIC_DIR, 'js', 'admin.js')
    : path.join(PUBLIC_DIR, 'admin.html');
  return serveStatic(req, res, target, { noStore: true });
}

async function handleRequest(req, res) {
  const method = String(req.method || 'GET').toUpperCase();
  let parsedUrl;
  try {
    // Parse against a fixed local base so untrusted Host headers cannot throw ERR_INVALID_URL
    parsedUrl = new URL(req.url || '/', 'http://localhost');
  } catch (_) {
    return sendText(req, res, 400, 'Bad Request');
  }
  const pathname = parsedUrl.pathname;

  if (method === 'OPTIONS') {
    return sendText(req, res, 405, 'Method Not Allowed');
  }

  // --- REST API ROUTES ---
  if (pathname.startsWith('/api/')) {
    try {
      return await handleApiRequest(req, res, method, pathname);
    } catch (apiErr) {
      if (apiErr && typeof apiErr.statusCode === 'number' && apiErr.statusCode >= 400 && apiErr.statusCode < 500) {
        return sendJson(req, res, apiErr.statusCode, { success: false, message: apiErr.message }, { noStore: true });
      }
      console.error('API Error:', apiErr);
      return sendJson(req, res, 500, { success: false, message: 'Internal server error' }, { noStore: true });
    }
  }

  // --- STATIC WEB PAGES & ASSETS ---
  if (method === 'GET' || method === 'HEAD') {
    let decodedPath;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch (_) {
      return sendText(req, res, 400, 'Bad Request');
    }

    if (decodedPath.includes('\0')) {
      return sendText(req, res, 400, 'Bad Request');
    }

    const staticPath = path.posix.normalize(decodedPath);

    // Block hidden files / dotfiles (e.g. /.env, /.git, /images/.DS_Store)
    const segments = staticPath.split('/').filter(Boolean);
    if (segments.some(seg => seg.startsWith('.'))) {
      return sendText(req, res, 404, 'File not found');
    }

    if (staticPath === '/' || staticPath === '/index.html') {
      return serveStatic(req, res, path.join(PUBLIC_DIR, 'index.html'));
    }

    if (staticPath === '/photos' || staticPath === '/photos/' || staticPath === '/photos.html') {
      return serveStatic(req, res, path.join(PUBLIC_DIR, 'photos.html'));
    }

    if (staticPath === '/logo') {
      const logoPath = findCustomLogoPath();
      if (!logoPath) {
        return sendText(req, res, 404, 'Custom logo not configured', { 'Cache-Control': 'no-cache' });
      }
      return serveStatic(req, res, logoPath);
    }

    if (staticPath === '/admin' || staticPath === '/admin/' || staticPath === '/admin.html' || staticPath === '/js/admin.js') {
      return handleAdminRoute(req, res, staticPath);
    }

    return serveStatic(req, res, path.join(PUBLIC_DIR, staticPath));
  }

  return sendText(req, res, 405, 'Method Not Allowed');
}

const server = http.createServer(handleRequest);
// Harden HTTP timeouts against slowloris / slow-read attacks while remaining compatible with Caddy reverse_proxy
server.headersTimeout = 15000;
server.requestTimeout = 30000;
server.keepAliveTimeout = 65000;
server.maxHeadersCount = 100;

let notifyDiscord = sendDiscordOrderNotification;

if (require.main === module) {
  const adminConfigured = Boolean(getAdminConfig().password);
  const webhookUrl = getDiscordWebhookUrl();
  const discordStatus = !webhookUrl
    ? 'not configured'
    : (isValidDiscordWebhookUrl(webhookUrl) ? 'enabled' : 'INVALID DISCORD_WEBHOOK_URL');
  server.on('error', err => {
    console.error(`[PonyPals757] Failed to start server on http://${HOST}:${PORT}: ${err.message}`);
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    console.log('====================================================');
    console.log(`PonyPals757 Server listening on http://${HOST}:${PORT}`);
    if (LOADED_ENV_FILES.length > 0) {
      console.log(`Env loaded from: ${LOADED_ENV_FILES.join(', ')}`);
    }
    console.log(`Website: http://${HOST}:${PORT}`);
    console.log(`Photos: http://${HOST}:${PORT}/photos`);
    console.log(`Admin Dashboard: http://${HOST}:${PORT}/admin (${adminConfigured ? 'auth enabled' : 'LOCKED - set ADMIN_PASSWORD'})`);
    console.log(`Discord Webhook: ${discordStatus}`);
    console.log('====================================================');
  });
}

handleRequest.server = server;
handleRequest.handleRequest = handleRequest;
handleRequest.readJson = readJson;
handleRequest.writeJson = writeJson;
handleRequest.parseEnvContent = parseEnvContent;
handleRequest.loadDotEnv = loadDotEnv;
handleRequest.resolveBindHost = resolveBindHost;
handleRequest.resolveBindPort = resolveBindPort;
handleRequest.HOST = HOST;
handleRequest.PORT = PORT;
handleRequest._resetRateLimits = () => auth.resetRateLimits();
handleRequest._setDiscordNotifier = fn => {
  notifyDiscord = typeof fn === 'function' ? fn : sendDiscordOrderNotification;
};

module.exports = handleRequest;
