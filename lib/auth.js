'use strict';

const crypto = require('node:crypto');
const { stripCR } = require('./env');

const SESSION_COOKIE_NAME = 'ponypals_admin_session';
const SESSION_TTL_SECONDS = 12 * 60 * 60; // 12 hours
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const LOGIN_MAX_FAILURES = 10;
const BOOKING_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const BOOKING_MAX_REQUESTS = 10;
const MAX_RATE_LIMIT_ENTRIES = 10000;
const MAX_REVOKED_TOKENS = 10000;

function getAdminConfig() {
  return {
    username: stripCR(process.env.ADMIN_USER).trim() || 'admin',
    password: stripCR(process.env.ADMIN_PASSWORD),
    sessionSecret: stripCR(process.env.ADMIN_SESSION_SECRET)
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

function isSameOriginHeaderValid(req) {
  const host = String(req.headers.host || '').trim().toLowerCase();
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (!host) return false;
    try {
      return new URL(String(origin)).host.toLowerCase() === host;
    } catch (_) {
      return false;
    }
  }
  const referer = req.headers.referer;
  if (referer !== undefined) {
    if (!host) return false;
    try {
      return new URL(String(referer)).host.toLowerCase() === host;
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

function createAuthService() {
  const loginAttempts = new Map();
  const bookingAttempts = new Map();
  const revokedTokens = new Map();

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

  function signSessionToken(username, config) {
    const payload = Buffer.from(JSON.stringify({
      u: username,
      jti: crypto.randomBytes(16).toString('hex'),
      exp: Date.now() + SESSION_TTL_SECONDS * 1000
    }), 'utf-8').toString('base64url');
    const sig = crypto.createHmac('sha256', getSessionKey(config)).update(payload).digest('base64url');
    return `${payload}.${sig}`;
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

  function revokeSessionToken(token, config) {
    const payload = parseVerifiedSessionPayload(token, config);
    if (payload && typeof payload.jti === 'string' && payload.jti) {
      pruneRevokedTokens();
      revokedTokens.set(payload.jti, payload.exp);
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
    if (parseVerifiedSessionPayload(cookies[SESSION_COOKIE_NAME], config) !== null) {
      return { authenticated: true, rateLimited: false, method: 'cookie' };
    }
    const basic = verifyBasicAuth(req, config);
    if (basic.valid) {
      return { authenticated: true, rateLimited: false, method: 'basic' };
    }
    return { authenticated: false, rateLimited: basic.rateLimited, method: null };
  }

  function resetRateLimits() {
    loginAttempts.clear();
    bookingAttempts.clear();
    revokedTokens.clear();
  }

  return {
    signSessionToken,
    revokeSessionToken,
    isRateLimited,
    recordLoginFailure,
    clearLoginFailures,
    checkAndRecordBookingAttempt,
    authenticateAdmin,
    resetRateLimits
  };
}

module.exports = {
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
};
