const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');

// Lightweight .env loader (does not override non-empty environment variables)
function safeHomedir() {
  try {
    return os.homedir();
  } catch (_) {
    return (process.env.HOME || '').trim();
  }
}

function expandHomePath(p) {
  const cleaned = String(p ?? '').replace(/\r+$/, '').trim();
  if (!cleaned) return '';
  if (cleaned === '~') return safeHomedir() || cleaned;
  if (cleaned.startsWith('~/')) {
    const home = safeHomedir();
    return home ? path.join(home, cleaned.slice(2)) : cleaned;
  }
  return cleaned;
}

function isShellHostnameCollision(val) {
  const trimmed = String(val ?? '').replace(/\r+$/, '').trim();
  if (!trimmed) return false;
  if (net.isIP(trimmed) !== 0 || trimmed.toLowerCase() === 'localhost') return false;
  try {
    return trimmed === os.hostname();
  } catch (_) {
    return false;
  }
}

function parseEnvContent(content) {
  const result = {};
  const clean = String(content).replace(/^\uFEFF/, '');
  for (const rawLine of clean.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^export\s+/.test(line)) {
      line = line.replace(/^export\s+/, '').trim();
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let val = line.slice(eqIdx + 1).trim();
    const quote = val[0];
    if (quote === '"' || quote === "'" || quote === '`') {
      let parsed = '';
      let closed = false;
      for (let i = 1; i < val.length; i++) {
        const ch = val[i];
        if (quote === '"' && ch === '\\' && i + 1 < val.length) {
          const next = val[i + 1];
          if (next === 'n') parsed += '\n';
          else if (next === 'r') parsed += '\r';
          else if (next === 't') parsed += '\t';
          else parsed += next;
          i += 1;
          continue;
        }
        if (ch === quote) {
          closed = true;
          break;
        }
        parsed += ch;
      }
      val = closed ? parsed : val.slice(1);
    } else {
      val = val.replace(/\s+#.*$/, '').trim();
    }
    result[key] = val;
  }
  return result;
}

function loadDotEnv(explicitPaths = null) {
  const explicitEnvFile = expandHomePath(process.env.PONYPALS_ENV_FILE || '');
  const candidates = explicitPaths
    ? explicitPaths.map(p => ({ path: expandHomePath(p), required: false })).filter(c => c.path)
    : [
        explicitEnvFile ? { path: explicitEnvFile, required: true } : null,
        { path: path.join(process.cwd(), '.env'), required: false },
        { path: path.join(__dirname, '.env'), required: false }
      ].filter(Boolean);

  // On Linux (e.g. zsh, VPS, containers), HOST is often pre-set by the shell to os.hostname()
  const hadShellHostCollision = isShellHostnameCollision(process.env.HOST);
  const loadedFiles = [];
  const seen = new Set();

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate.path);
    if (seen.has(resolved)) continue;
    seen.add(resolved);

    let stat;
    try {
      stat = fsSync.statSync(resolved);
    } catch (err) {
      if (candidate.required) {
        console.warn(`[PonyPals757] Warning: PONYPALS_ENV_FILE could not be accessed (${resolved}): ${err.message}`);
      } else if (err && err.code && err.code !== 'ENOENT') {
        console.warn(`[PonyPals757] Warning: could not access env file ${resolved}: ${err.message}`);
      }
      continue;
    }

    if (!stat.isFile()) {
      if (candidate.required) {
        console.warn(`[PonyPals757] Warning: PONYPALS_ENV_FILE is not a regular file: ${resolved}`);
      }
      continue;
    }

    try {
      const parsed = parseEnvContent(fsSync.readFileSync(resolved, 'utf-8'));
      for (const [key, val] of Object.entries(parsed)) {
        const current = process.env[key];
        const isEmpty = current === undefined || String(current).replace(/\r+$/, '') === '';
        const allowHostOverride = key === 'HOST' && hadShellHostCollision && isShellHostnameCollision(current);
        if (isEmpty || allowHostOverride) {
          process.env[key] = val;
        }
      }
      loadedFiles.push(resolved);
    } catch (err) {
      console.warn(`[PonyPals757] Warning: could not read env file ${resolved}: ${err.message}`);
    }
  }

  return loadedFiles;
}
const LOADED_ENV_FILES = loadDotEnv();

function resolveBindHost() {
  const explicit = (process.env.PONYPALS_HOST || '').replace(/\r+$/, '').trim();
  if (explicit) return explicit;
  const hostEnv = (process.env.HOST || '').replace(/\r+$/, '').trim();
  if (!hostEnv) return '127.0.0.1';
  if (isShellHostnameCollision(hostEnv)) {
    return '127.0.0.1';
  }
  return hostEnv;
}

function resolveBindPort() {
  const raw = (process.env.PONYPALS_PORT || process.env.PORT || '').replace(/\r+$/, '').trim();
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 3000;
}

const HOST = resolveBindHost();
const PORT = resolveBindPort();
const DATA_DIR = path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const REAL_PUBLIC_DIR = (() => {
  try {
    return fsSync.realpathSync(PUBLIC_DIR);
  } catch (_) {
    return path.resolve(PUBLIC_DIR);
  }
})();
const IMAGES_DIR = path.join(PUBLIC_DIR, 'images');
const SEED_REQUESTS_FILE = path.join(DATA_DIR, 'requests.json');
const PONIES_FILE = path.join(DATA_DIR, 'ponies.json');
const PACKAGES_FILE = path.join(DATA_DIR, 'packages.json');

const SESSION_COOKIE_NAME = 'ponypals_admin_session';
const SESSION_TTL_SECONDS = 12 * 60 * 60; // 12 hours
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const LOGIN_MAX_FAILURES = 10;
const BOOKING_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const BOOKING_MAX_REQUESTS = 10;
const MAX_RATE_LIMIT_ENTRIES = 10000;
const MAX_REVOKED_TOKENS = 10000;
const MAX_JSON_BODY_BYTES = 32 * 1024; // 32 KB
const MAX_STORED_REQUESTS = 10000;
const ALLOWED_STATUSES = new Set(['Pending', 'Confirmed', 'Completed', 'Cancelled']);
const CUSTOM_LOGO_NAMES = ['logo.png', 'logo.svg', 'logo.webp', 'logo.jpg', 'logo.jpeg'];
const GALLERY_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const loginAttempts = new Map();
const bookingAttempts = new Map();
const revokedTokens = new Map();

const PRIVATE_TMP_DIR = path.join(
  os.tmpdir(),
  `ponypals757-${typeof process.getuid === 'function' ? process.getuid() : 'data'}`
);
const TMP_REQUESTS_FILE = path.join(PRIVATE_TMP_DIR, 'ponypals-requests.json');
const configuredRequestsFile = expandHomePath((process.env.PONYPALS_REQUESTS_FILE || '').trim());
let activeRequestsFile = configuredRequestsFile
  ? path.resolve(configuredRequestsFile)
  : path.join(DATA_DIR, 'requests.json');
const REQUESTS_FILE = activeRequestsFile;

function isPathWritable(targetPath) {
  try {
    if (fsSync.existsSync(targetPath)) {
      fsSync.accessSync(targetPath, fsSync.constants.W_OK);
      return true;
    }
    const dir = path.dirname(targetPath);
    if (fsSync.existsSync(dir)) {
      fsSync.accessSync(dir, fsSync.constants.W_OK);
      return true;
    }
    return false;
  } catch (_) {
    return false;
  }
}

function ensureRequestsFileInitialized(filePath) {
  if (fsSync.existsSync(filePath)) return;
  const reqDir = path.dirname(filePath);
  if (!fsSync.existsSync(reqDir)) {
    fsSync.mkdirSync(reqDir, { recursive: true, mode: 0o700 });
  }
  if (fsSync.existsSync(SEED_REQUESTS_FILE)) {
    fsSync.copyFileSync(SEED_REQUESTS_FILE, filePath);
    try { fsSync.chmodSync(filePath, 0o600); } catch (_) {}
  } else {
    fsSync.writeFileSync(filePath, '[]\n', { encoding: 'utf-8', mode: 0o600 });
  }
}

// Safely ensure data directory exists
try {
  if (!fsSync.existsSync(DATA_DIR)) {
    fsSync.mkdirSync(DATA_DIR, { recursive: true });
  }
} catch (_) {}

// Ensure active requests file exists and is writable; otherwise fall back to private tmp dir
try {
  ensureRequestsFileInitialized(activeRequestsFile);
} catch (_) {}

if (!configuredRequestsFile && !isPathWritable(activeRequestsFile)) {
  console.warn(`[PonyPals757] Warning: ${activeRequestsFile} is not writable; falling back to ${TMP_REQUESTS_FILE}`);
  activeRequestsFile = TMP_REQUESTS_FILE;
  try {
    ensureRequestsFileInitialized(activeRequestsFile);
  } catch (_) {}
}

// In-memory cache and persistence state
let inMemoryRequests = [];
try {
  if (fsSync.existsSync(activeRequestsFile)) {
    const initial = JSON.parse(fsSync.readFileSync(activeRequestsFile, 'utf-8'));
    if (Array.isArray(initial)) inMemoryRequests = initial;
  }
} catch (_) {}
let diskPersistenceOk = true;
let requestsMutex = Promise.resolve();

function withRequestsLock(fn) {
  const next = requestsMutex.then(fn, fn);
  requestsMutex = next.catch(() => {});
  return next;
}

// Auth & security helpers
function getAdminConfig() {
  return {
    username: (process.env.ADMIN_USER || '').replace(/\r+$/, '').trim() || 'admin',
    password: (process.env.ADMIN_PASSWORD || '').replace(/\r+$/, ''),
    sessionSecret: (process.env.ADMIN_SESSION_SECRET || '').replace(/\r+$/, '')
  };
}

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest();
}

function safeEqual(a, b) {
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

function getSessionKey(config) {
  // Always mix ADMIN_PASSWORD so rotating the password invalidates all prior sessions
  const secretBase = config.sessionSecret || 'ponypals-admin-session-v1';
  return crypto.createHmac('sha256', secretBase).update(config.password).digest();
}

function signSessionToken(username, config) {
  const payload = Buffer.from(JSON.stringify({
    u: username,
    jti: crypto.randomBytes(16).toString('hex'),
    exp: Date.now() + SESSION_TTL_SECONDS * 1000
  }), 'utf-8').toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionKey(config)).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function pruneRevokedTokens() {
  const now = Date.now();
  for (const [jti, exp] of revokedTokens) {
    if (exp <= now) revokedTokens.delete(jti);
  }
  while (revokedTokens.size > MAX_REVOKED_TOKENS) {
    const oldestKey = revokedTokens.keys().next().value;
    revokedTokens.delete(oldestKey);
  }
}

function parseVerifiedSessionPayload(token, config) {
  if (!token || !config.password) return null;
  const parts = String(token).split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = crypto.createHmac('sha256', getSessionKey(config)).update(payloadB64).digest();
  let actualSig;
  try {
    actualSig = Buffer.from(sigB64, 'base64url');
  } catch (_) {
    return null;
  }
  if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
    return null;
  }

  try {
    const data = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8'));
    if (!data || typeof data.exp !== 'number' || data.exp <= Date.now()) return null;
    if (!safeEqual(data.u || '', config.username)) return null;
    if (data.jti && revokedTokens.has(data.jti)) return null;
    return data;
  } catch (_) {
    return null;
  }
}

function verifySessionToken(token, config) {
  return parseVerifiedSessionPayload(token, config) !== null;
}

function revokeSessionToken(token, config) {
  const payload = parseVerifiedSessionPayload(token, config);
  if (payload && typeof payload.jti === 'string' && payload.jti) {
    pruneRevokedTokens();
    revokedTokens.set(payload.jti, payload.exp);
  }
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const cookies = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      cookies[name] = decodeURIComponent(val);
    } catch (_) {
      cookies[name] = val;
    }
  }
  return cookies;
}

function isTrustedProxy(req) {
  const remote = (req.socket && req.socket.remoteAddress) || '';
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
}

function isHttpsRequest(req) {
  if (req.socket && req.socket.encrypted) return true;
  if (!isTrustedProxy(req)) return false;
  const rawProto = String(req.headers['x-forwarded-proto'] || '');
  const parts = rawProto.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const proto = parts[parts.length - 1] || '';
  return proto === 'https';
}

function getClientIp(req) {
  const remote = (req.socket && req.socket.remoteAddress) || 'unknown';
  if (isTrustedProxy(req) && req.headers['x-forwarded-for']) {
    // Use the rightmost entry added by Caddy to prevent client-side X-Forwarded-For spoofing
    const parts = String(req.headers['x-forwarded-for']).split(',').map(s => s.trim()).filter(Boolean);
    if (parts.length > 0) {
      return parts[parts.length - 1];
    }
  }
  return remote;
}

function pruneRateLimitMap(map, windowMs) {
  const now = Date.now();
  for (const [key, entry] of map) {
    if (now - entry.windowStart > windowMs) {
      map.delete(key);
    }
  }
  while (map.size >= MAX_RATE_LIMIT_ENTRIES) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
}

function isRateLimited(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry) return false;
  if (now - entry.windowStart > LOGIN_WINDOW_MS) {
    loginAttempts.delete(ip);
    return false;
  }
  return entry.failures >= LOGIN_MAX_FAILURES;
}

function recordLoginFailure(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now - entry.windowStart > LOGIN_WINDOW_MS) {
    if (loginAttempts.size >= MAX_RATE_LIMIT_ENTRIES) {
      pruneRateLimitMap(loginAttempts, LOGIN_WINDOW_MS);
    }
    loginAttempts.set(ip, { failures: 1, windowStart: now });
  } else {
    entry.failures += 1;
  }
}

function clearLoginFailures(ip) {
  loginAttempts.delete(ip);
}

function checkAndRecordBookingAttempt(ip) {
  const now = Date.now();
  const entry = bookingAttempts.get(ip);
  if (!entry || now - entry.windowStart > BOOKING_WINDOW_MS) {
    if (bookingAttempts.size >= MAX_RATE_LIMIT_ENTRIES) {
      pruneRateLimitMap(bookingAttempts, BOOKING_WINDOW_MS);
    }
    bookingAttempts.set(ip, { count: 1, windowStart: now });
    return true;
  }
  if (entry.count >= BOOKING_MAX_REQUESTS) {
    return false;
  }
  entry.count += 1;
  return true;
}

function verifyBasicAuth(req, config) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Basic ') || !config.password) {
    return { attempted: false, valid: false, rateLimited: false };
  }
  const ip = getClientIp(req);
  if (isRateLimited(ip)) {
    return { attempted: true, valid: false, rateLimited: true };
  }
  let decoded = '';
  try {
    decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf-8');
  } catch (_) {
    recordLoginFailure(ip);
    return { attempted: true, valid: false, rateLimited: false };
  }
  const sep = decoded.indexOf(':');
  if (sep === -1) {
    recordLoginFailure(ip);
    return { attempted: true, valid: false, rateLimited: false };
  }
  const user = decoded.slice(0, sep);
  const pass = decoded.slice(sep + 1);
  if (safeEqual(user, config.username) && safeEqual(pass, config.password)) {
    clearLoginFailures(ip);
    return { attempted: true, valid: true, rateLimited: false };
  }
  recordLoginFailure(ip);
  return { attempted: true, valid: false, rateLimited: false };
}

function authenticateAdmin(req, config) {
  if (!config.password) {
    return { authenticated: false, rateLimited: false, method: null };
  }
  const cookies = parseCookies(req);
  if (verifySessionToken(cookies[SESSION_COOKIE_NAME], config)) {
    return { authenticated: true, rateLimited: false, method: 'cookie' };
  }
  const basic = verifyBasicAuth(req, config);
  if (basic.valid) {
    return { authenticated: true, rateLimited: false, method: 'basic' };
  }
  return { authenticated: false, rateLimited: basic.rateLimited, method: null };
}

function isAdminAuthenticated(req, config) {
  return authenticateAdmin(req, config).authenticated;
}

function isSameOriginHeaderValid(req) {
  const host = String(req.headers.host || '').trim().toLowerCase();
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (!host) return false;
    try {
      const parsedOrigin = new URL(String(origin));
      return parsedOrigin.host.toLowerCase() === host;
    } catch (_) {
      return false;
    }
  }
  const referer = req.headers.referer;
  if (referer !== undefined) {
    if (!host) return false;
    try {
      const parsedReferer = new URL(String(referer));
      return parsedReferer.host.toLowerCase() === host;
    } catch (_) {
      return false;
    }
  }
  return true;
}

function buildSessionCookie(value, maxAgeSeconds, secure) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSeconds}`
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

const DEFAULT_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ');

function securityHeaders(req, extra = {}) {
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': DEFAULT_CSP
  };
  if (req && isHttpsRequest(req)) {
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }
  return { ...headers, ...extra };
}

function sendHtml(req, res, statusCode, html, extraHeaders = {}) {
  const buf = Buffer.from(html, 'utf-8');
  const isHead = req && req.method && req.method.toUpperCase() === 'HEAD';
  res.writeHead(statusCode, securityHeaders(req, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    ...extraHeaders
  }));
  res.end(isHead ? undefined : buf);
}

function renderAdminLoginPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Owner Sign In | PonyPals757</title>
  <meta name="robots" content="noindex">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Karla:wght@400;500;700&family=Young+Serif&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/css/style.css">
  <style>
    .login-wrap { min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; }
    .login-card { width: 100%; max-width: 400px; background: var(--card); border: 1px solid var(--line); border-radius: var(--radius-lg); padding: 36px 32px; box-shadow: var(--shadow-md); }
    .login-card h1 { font-size: 1.8rem; margin-bottom: 6px; }
    .login-card p { font-size: 0.95rem; margin-bottom: 24px; }
    .login-back { display: inline-block; margin-top: 18px; font-size: 0.9rem; color: var(--ink-faint); }
  </style>
</head>
<body>
  <main class="login-wrap">
    <div class="login-card">
      <h1>Owner portal</h1>
      <p>Sign in to view and manage party requests.</p>
      <div id="loginError" class="form-error" role="alert"></div>
      <form id="adminLoginForm" method="POST" action="/api/admin/login">
        <div class="field">
          <label for="username">Username</label>
          <input type="text" id="username" name="username" class="input" autocomplete="username" required autofocus>
        </div>
        <div class="field">
          <label for="password">Password</label>
          <input type="password" id="password" name="password" class="input" autocomplete="current-password" required>
        </div>
        <button type="submit" id="loginBtn" class="btn btn-primary" style="width: 100%; margin-top: 8px;">Sign in</button>
      </form>
      <a href="/" class="login-back">Back to website</a>
    </div>
  </main>
  <script src="/js/login.js"></script>
</body>
</html>`;
}

function renderAdminUnconfiguredPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Owner Portal Unavailable | PonyPals757</title>
  <meta name="robots" content="noindex">
  <link rel="stylesheet" href="/css/style.css">
</head>
<body>
  <main class="container" style="max-width: 560px; padding: 80px 24px;">
    <h1 style="font-size: 1.9rem; margin-bottom: 12px;">Owner portal is unavailable</h1>
    <p>Sign-in is currently disabled. Please contact the site administrator to complete configuration.</p>
    <p style="margin-top: 18px;"><a href="/" class="text-link">Back to website</a></p>
  </main>
</body>
</html>`;
}

// Helpers
function isRequestsPath(filePath) {
  return filePath === REQUESTS_FILE || filePath === activeRequestsFile;
}

async function readJson(filePath, fallback = []) {
  if (isRequestsPath(filePath)) {
    if (!diskPersistenceOk) {
      return [...inMemoryRequests];
    }
    try {
      const content = await fs.readFile(activeRequestsFile, 'utf-8');
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed)) {
        inMemoryRequests = parsed;
        return [...parsed];
      }
      return [...inMemoryRequests];
    } catch (_) {
      return [...inMemoryRequests];
    }
  }

  try {
    const content = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(content);
  } catch (err) {
    return fallback;
  }
}

async function writeFileDurable(targetPath, jsonStr, options = {}) {
  const dir = path.dirname(targetPath);
  if (!fsSync.existsSync(dir)) {
    fsSync.mkdirSync(dir, { recursive: true, mode: options.dirMode || 0o755 });
  }
  const fileMode = options.mode;
  const tempPath = `${targetPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tempPath, jsonStr, fileMode ? { encoding: 'utf-8', mode: fileMode } : 'utf-8');
  try {
    await fs.rename(tempPath, targetPath);
  } catch (renameErr) {
    try { await fs.unlink(tempPath); } catch (_) {}
    // Fallback for bind-mounted files or filesystems that disallow rename over target
    await fs.writeFile(targetPath, jsonStr, fileMode ? { encoding: 'utf-8', mode: fileMode } : 'utf-8');
  }
  if (fileMode) {
    try { await fs.chmod(targetPath, fileMode); } catch (_) {}
  }
}

async function writeJson(filePath, data) {
  const jsonStr = JSON.stringify(data, null, 2);
  if (!isRequestsPath(filePath)) {
    await writeFileDurable(filePath, jsonStr);
    return;
  }

  inMemoryRequests = [...data];
  try {
    await writeFileDurable(activeRequestsFile, jsonStr, { mode: 0o600, dirMode: 0o700 });
    diskPersistenceOk = true;
  } catch (err) {
    if (!configuredRequestsFile && activeRequestsFile !== TMP_REQUESTS_FILE) {
      try {
        await writeFileDurable(TMP_REQUESTS_FILE, jsonStr, { mode: 0o600, dirMode: 0o700 });
        activeRequestsFile = TMP_REQUESTS_FILE;
        diskPersistenceOk = true;
        console.warn(`[PonyPals757] Warning: ${REQUESTS_FILE} not writable (${err.message}); persisted to ${TMP_REQUESTS_FILE}.`);
        return;
      } catch (tmpErr) {
        diskPersistenceOk = false;
        console.warn(`[PonyPals757] Storage note: disk write failed (${tmpErr.message}), keeping requests in memory.`);
        return;
      }
    }
    diskPersistenceOk = false;
    console.warn(`[PonyPals757] Storage note: disk write failed (${err.message}), keeping requests in memory.`);
  }
}

async function listGalleryPhotos() {
  try {
    const entries = await fs.readdir(IMAGES_DIR, { withFileTypes: true });
    const photos = entries
      .filter(entry => entry.isFile())
      .map(entry => entry.name)
      .filter(name => {
        if (name.startsWith('.') || /^logo\./i.test(name)) return false;
        return GALLERY_IMAGE_EXTS.has(path.extname(name).toLowerCase());
      })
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
    return photos;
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

function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    const contentLength = Number.parseInt(String(req.headers['content-length'] || ''), 10);
    if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) {
      return reject(createHttpError(413, 'Payload too large'));
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', chunk => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf-8');
      totalBytes += buf.length;
      if (totalBytes > MAX_JSON_BODY_BYTES) {
        settled = true;
        if (typeof req.destroy === 'function') req.destroy();
        return reject(createHttpError(413, 'Payload too large'));
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (totalBytes === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf-8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(createHttpError(400, 'JSON body must be an object'));
        }
        resolve(parsed);
      } catch (_) {
        reject(createHttpError(400, 'Invalid JSON format'));
      }
    });

    req.on('error', err => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sanitizeForLog(value) {
  return String(value ?? '').replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ').slice(0, 120);
}

function isValidCalendarDate(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const EMAIL_RE = /^[^\s@\x00-\x1f\x7f]+@[^\s@\x00-\x1f\x7f]+\.[^\s@\x00-\x1f\x7f]{2,}$/;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2'
};

async function serveStatic(req, res, filePath, options = {}) {
  const isHead = req && req.method && req.method.toUpperCase() === 'HEAD';
  try {
    if (String(filePath).includes('\0')) {
      res.writeHead(400, securityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
      return res.end(isHead ? undefined : 'Bad Request');
    }

    // Resolve absolute path and prevent directory traversal
    const safePath = path.resolve(filePath);
    if (safePath !== PUBLIC_DIR && !safePath.startsWith(PUBLIC_DIR + path.sep)) {
      res.writeHead(403, securityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
      return res.end(isHead ? undefined : 'Access forbidden');
    }

    // Restrict served static files to known web asset extensions
    const ext = path.extname(safePath).toLowerCase();
    const contentType = MIME_TYPES[ext];
    if (!contentType) {
      res.writeHead(404, securityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
      return res.end(isHead ? undefined : 'File not found');
    }

    // Resolve symlinks to prevent escaping PUBLIC_DIR via symbolic links
    const realTarget = await fs.realpath(safePath);
    if (realTarget !== REAL_PUBLIC_DIR && !realTarget.startsWith(REAL_PUBLIC_DIR + path.sep)) {
      res.writeHead(403, securityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
      return res.end(isHead ? undefined : 'Access forbidden');
    }

    const stats = await fs.stat(realTarget);
    if (!stats.isFile()) {
      res.writeHead(404, securityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
      return res.end(isHead ? undefined : 'File not found');
    }

    const extraHeaders = {
      'Content-Type': contentType,
      'Content-Length': stats.size,
      'Cache-Control': options.noStore ? 'no-store' : 'no-cache'
    };
    if (ext === '.svg') {
      // Prevent script execution if an SVG is navigated to directly
      extraHeaders['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
    }

    if (isHead) {
      res.writeHead(200, securityHeaders(req, extraHeaders));
      return res.end();
    }

    const content = await fs.readFile(realTarget);
    extraHeaders['Content-Length'] = content.length;
    res.writeHead(200, securityHeaders(req, extraHeaders));
    res.end(content);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
      res.writeHead(404, securityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
      res.end(isHead ? undefined : 'File not found');
    } else {
      res.writeHead(500, securityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
      res.end(isHead ? undefined : 'Internal server error');
    }
  }
}

function sendJson(req, res, statusCode, data, options = {}) {
  const jsonStr = JSON.stringify(data);
  const headers = securityHeaders(req, {
    'Content-Type': 'application/json; charset=utf-8',
    ...(options.noStore ? { 'Cache-Control': 'no-store' } : {}),
    ...(options.extraHeaders || {})
  });
  res.writeHead(statusCode, headers);
  res.end(jsonStr);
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
  const auth = authenticateAdmin(req, config);
  if (auth.rateLimited) {
    sendJson(req, res, 429, {
      success: false,
      message: 'Too many failed sign-in attempts. Please wait 15 minutes and try again.'
    }, {
      noStore: true,
      extraHeaders: { 'Retry-After': String(Math.ceil(LOGIN_WINDOW_MS / 1000)) }
    });
    return false;
  }
  if (!auth.authenticated) {
    sendJson(req, res, 401, {
      success: false,
      message: 'Authentication required'
    }, { noStore: true });
    return false;
  }
  if (options.mutation && auth.method === 'cookie' && !isSameOriginHeaderValid(req)) {
    sendJson(req, res, 403, {
      success: false,
      message: 'Cross-origin request rejected'
    }, { noStore: true });
    return false;
  }
  return true;
}

async function handleRequest(req, res) {
  const method = String(req.method || 'GET').toUpperCase();
  let parsedUrl;
  try {
    // Parse against a fixed local base so untrusted Host headers cannot throw ERR_INVALID_URL
    parsedUrl = new URL(req.url || '/', 'http://localhost');
  } catch (_) {
    res.writeHead(400, securityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
    return res.end('Bad Request');
  }
  const pathname = parsedUrl.pathname;

  if (method === 'OPTIONS') {
    res.writeHead(405, securityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
    return res.end('Method Not Allowed');
  }

  // --- REST API ROUTES ---
  if (pathname.startsWith('/api/')) {
    try {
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
        if (isRateLimited(ip)) {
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
          recordLoginFailure(ip);
          return sendJson(req, res, 401, {
            success: false,
            message: 'Invalid username or password.'
          }, { noStore: true });
        }

        clearLoginFailures(ip);
        const token = signSessionToken(config.username, config);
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
          revokeSessionToken(cookies[SESSION_COOKIE_NAME], config);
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
        // Return latest first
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
        if (!checkAndRecordBookingAttempt(ip)) {
          return sendJson(req, res, 429, {
            success: false,
            message: 'Too many requests submitted recently. Please wait a few minutes and try again.'
          }, {
            noStore: true,
            extraHeaders: { 'Retry-After': String(Math.ceil(BOOKING_WINDOW_MS / 1000)) }
          });
        }

        const body = await parseJsonBody(req);

        // Validation
        const errors = [];
        const parentName = typeof body.parentName === 'string' ? body.parentName.trim() : '';
        const email = typeof body.email === 'string' ? body.email.trim() : '';
        const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
        const eventDate = typeof body.eventDate === 'string' ? body.eventDate.trim() : '';
        const locationAddress = typeof body.locationAddress === 'string' ? body.locationAddress.trim() : '';
        const packageId = typeof body.packageId === 'string' ? body.packageId.trim() : '';

        if (!parentName) {
          errors.push('Full contact name is required');
        } else if (parentName.length > 120) {
          errors.push('Full contact name must be 120 characters or fewer');
        }

        if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
          errors.push('Valid email address is required');
        }

        if (!phone || phone.length > 40 || phone.replace(/\D/g, '').length < 7) {
          errors.push('Phone number is required');
        }

        if (!eventDate || !isValidCalendarDate(eventDate)) {
          errors.push('Valid party date (YYYY-MM-DD) is required');
        }

        if (!locationAddress) {
          errors.push('Party address or venue location is required');
        } else if (locationAddress.length > 300) {
          errors.push('Party address or venue location must be 300 characters or fewer');
        }

        const pkgData = await readJson(PACKAGES_FILE, { packages: [], addOns: [] });
        const selectedPackage = packageId ? pkgData.packages.find(p => p.id === packageId) : null;
        if (!selectedPackage) {
          errors.push('Please select a valid party package');
        }

        const childName = typeof body.childName === 'string' && body.childName.trim()
          ? body.childName.trim()
          : 'Birthday Star';
        if (childName.length > 100) {
          errors.push('Rider name must be 100 characters or fewer');
        }

        let childAge = null;
        if (body.childAge !== undefined && body.childAge !== null && body.childAge !== '') {
          const parsedAge = Number(body.childAge);
          if (!Number.isInteger(parsedAge) || parsedAge < 1 || parsedAge > 120) {
            errors.push('Rider age must be a whole number between 1 and 120');
          } else {
            childAge = parsedAge;
          }
        }

        let estimatedKids = 10;
        if (body.estimatedKids !== undefined && body.estimatedKids !== null && body.estimatedKids !== '') {
          const parsedKids = Number(body.estimatedKids);
          if (!Number.isInteger(parsedKids) || parsedKids < 1 || parsedKids > 500) {
            errors.push('Estimated riders must be a whole number between 1 and 500');
          } else {
            estimatedKids = parsedKids;
          }
        }

        const eventTime = typeof body.eventTime === 'string' && body.eventTime.trim()
          ? body.eventTime.trim()
          : 'Afternoon (1:00 PM - 3:00 PM)';
        if (eventTime.length > 100) {
          errors.push('Preferred time must be 100 characters or fewer');
        }

        const surfaceType = typeof body.surfaceType === 'string' ? body.surfaceType.trim() : '';
        if (surfaceType.length > 100) {
          errors.push('Surface type must be 100 characters or fewer');
        }

        const partyTheme = typeof body.partyTheme === 'string' ? body.partyTheme.trim() : '';
        if (partyTheme.length > 150) {
          errors.push('Party theme must be 150 characters or fewer');
        }

        const specialRequests = typeof body.specialRequests === 'string' ? body.specialRequests.trim() : '';
        if (specialRequests.length > 2000) {
          errors.push('Special requests must be 2000 characters or fewer');
        }

        const selectedPonies = Array.isArray(body.selectedPonies)
          ? body.selectedPonies
              .filter(p => typeof p === 'string' && p.trim())
              .map(p => p.trim().slice(0, 80))
              .slice(0, 20)
          : [];

        const rawAddOns = Array.isArray(body.addOns) ? body.addOns : [];
        const addOnsList = [];
        let calculatedTotal = selectedPackage ? selectedPackage.price : 0;
        const seenAddOns = new Set();
        for (const addOnId of rawAddOns) {
          if (typeof addOnId !== 'string' || seenAddOns.has(addOnId)) continue;
          const match = pkgData.addOns.find(a => a.id === addOnId);
          if (match) {
            seenAddOns.add(addOnId);
            addOnsList.push(match.id);
            calculatedTotal += match.price;
          }
        }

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
            parentName,
            email,
            phone,
            childName,
            childAge,
            eventDate,
            eventTime,
            locationAddress,
            surfaceType,
            estimatedKids,
            packageId: selectedPackage.id,
            packageName: selectedPackage.name,
            selectedPonies,
            addOns: addOnsList,
            partyTheme,
            specialRequests,
            status: 'Pending',
            estimatedTotal: calculatedTotal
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

        return sendJson(req, res, 201, {
          success: true,
          message: 'Hooray! Your party request has been received. We will contact you within 24 hours to confirm!',
          booking: created.booking
        }, { noStore: true });
      }

      // PATCH /api/requests/:id (Admin protected)
      if (pathname.startsWith('/api/requests/') && method === 'PATCH') {
        if (!requireAdminApiAuth(req, res, { mutation: true })) return;
        let id;
        try {
          id = decodeURIComponent(pathname.slice('/api/requests/'.length));
        } catch (_) {
          return sendJson(req, res, 400, { success: false, message: 'Invalid request ID' }, { noStore: true });
        }
        const body = await parseJsonBody(req);
        if (body.status !== undefined && !ALLOWED_STATUSES.has(body.status)) {
          return sendJson(req, res, 400, { success: false, message: 'Invalid status value' }, { noStore: true });
        }
        if (body.notes !== undefined && (typeof body.notes !== 'string' || body.notes.length > 2000)) {
          return sendJson(req, res, 400, { success: false, message: 'Notes must be a string of 2000 characters or fewer' }, { noStore: true });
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
        let id;
        try {
          id = decodeURIComponent(pathname.slice('/api/requests/'.length));
        } catch (_) {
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
      res.writeHead(400, securityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
      return res.end(method === 'HEAD' ? undefined : 'Bad Request');
    }

    if (decodedPath.includes('\0')) {
      res.writeHead(400, securityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
      return res.end(method === 'HEAD' ? undefined : 'Bad Request');
    }

    const staticPath = path.posix.normalize(decodedPath);

    // Block hidden files / dotfiles (e.g. /.env, /.git, /images/.DS_Store)
    const segments = staticPath.split('/').filter(Boolean);
    if (segments.some(seg => seg.startsWith('.'))) {
      res.writeHead(404, securityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
      return res.end(method === 'HEAD' ? undefined : 'File not found');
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
        res.writeHead(404, securityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' }));
        return res.end(method === 'HEAD' ? undefined : 'Custom logo not configured');
      }
      return serveStatic(req, res, logoPath);
    }

    if (staticPath === '/admin' || staticPath === '/admin/' || staticPath === '/admin.html') {
      const config = getAdminConfig();
      if (!config.password) {
        return sendHtml(req, res, 503, renderAdminUnconfiguredPage());
      }
      const auth = authenticateAdmin(req, config);
      if (auth.rateLimited) {
        res.writeHead(429, securityHeaders(req, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          'Retry-After': String(Math.ceil(LOGIN_WINDOW_MS / 1000))
        }));
        return res.end(method === 'HEAD' ? undefined : 'Too many failed sign-in attempts. Please wait 15 minutes and try again.');
      }
      if (!auth.authenticated) {
        if (staticPath === '/admin.html') {
          res.writeHead(302, securityHeaders(req, { Location: '/admin', 'Cache-Control': 'no-store' }));
          return res.end();
        }
        return sendHtml(req, res, 200, renderAdminLoginPage());
      }
      return serveStatic(req, res, path.join(PUBLIC_DIR, 'admin.html'), { noStore: true });
    }

    if (staticPath === '/js/admin.js') {
      const config = getAdminConfig();
      if (!config.password) {
        res.writeHead(503, securityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }));
        return res.end(method === 'HEAD' ? undefined : 'Service unavailable');
      }
      const auth = authenticateAdmin(req, config);
      if (auth.rateLimited) {
        res.writeHead(429, securityHeaders(req, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          'Retry-After': String(Math.ceil(LOGIN_WINDOW_MS / 1000))
        }));
        return res.end(method === 'HEAD' ? undefined : 'Too many failed sign-in attempts');
      }
      if (!auth.authenticated) {
        res.writeHead(401, securityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }));
        return res.end(method === 'HEAD' ? undefined : 'Authentication required');
      }
      return serveStatic(req, res, path.join(PUBLIC_DIR, 'js', 'admin.js'), { noStore: true });
    }

    // Static asset request
    const candidatePath = path.join(PUBLIC_DIR, staticPath);
    return serveStatic(req, res, candidatePath);
  }

  res.writeHead(405, securityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
  res.end('Method Not Allowed');
}

const server = http.createServer(handleRequest);
// Harden HTTP timeouts against slowloris / slow-read attacks while remaining compatible with Caddy reverse_proxy
server.headersTimeout = 15000;
server.requestTimeout = 30000;
server.keepAliveTimeout = 65000;
server.maxHeadersCount = 100;

if (require.main === module) {
  const adminConfigured = Boolean(getAdminConfig().password);
  server.on('error', err => {
    console.error(`[PonyPals757] Failed to start server on http://${HOST}:${PORT}: ${err.message}`);
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    console.log(`====================================================`);
    console.log(`PonyPals757 Server listening on http://${HOST}:${PORT}`);
    if (LOADED_ENV_FILES.length > 0) {
      console.log(`Env loaded from: ${LOADED_ENV_FILES.join(', ')}`);
    }
    console.log(`Website: http://${HOST}:${PORT}`);
    console.log(`Photos: http://${HOST}:${PORT}/photos`);
    console.log(`Admin Dashboard: http://${HOST}:${PORT}/admin (${adminConfigured ? 'auth enabled' : 'LOCKED - set ADMIN_PASSWORD'})`);
    console.log(`====================================================`);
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
handleRequest._resetRateLimits = () => {
  loginAttempts.clear();
  bookingAttempts.clear();
  revokedTokens.clear();
};

module.exports = handleRequest;
