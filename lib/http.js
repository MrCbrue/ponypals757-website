'use strict';

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { isHttpsRequest } = require('./auth');

const MAX_JSON_BODY_BYTES = 32 * 1024; // 32 KB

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

function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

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

function isHeadRequest(req) {
  return Boolean(req && req.method && req.method.toUpperCase() === 'HEAD');
}

function sendText(req, res, statusCode, message, extraHeaders = {}) {
  res.writeHead(statusCode, securityHeaders(req, {
    'Content-Type': 'text/plain; charset=utf-8',
    ...extraHeaders
  }));
  res.end(isHeadRequest(req) ? undefined : message);
}

function sendHtml(req, res, statusCode, html, extraHeaders = {}) {
  const buf = Buffer.from(html, 'utf-8');
  res.writeHead(statusCode, securityHeaders(req, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    ...extraHeaders
  }));
  res.end(isHeadRequest(req) ? undefined : buf);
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

function createStaticServer({ publicDir }) {
  const realPublicDir = (() => {
    try {
      return fsSync.realpathSync(publicDir);
    } catch (_) {
      return path.resolve(publicDir);
    }
  })();

  return async function serveStatic(req, res, filePath, options = {}) {
    try {
      if (String(filePath).includes('\0')) {
        return sendText(req, res, 400, 'Bad Request');
      }

      // Resolve absolute path and prevent directory traversal
      const safePath = path.resolve(filePath);
      if (safePath !== publicDir && !safePath.startsWith(publicDir + path.sep)) {
        return sendText(req, res, 403, 'Access forbidden');
      }

      // Restrict served static files to known web asset extensions
      const ext = path.extname(safePath).toLowerCase();
      const contentType = MIME_TYPES[ext];
      if (!contentType) {
        return sendText(req, res, 404, 'File not found');
      }

      // Resolve symlinks to prevent escaping publicDir via symbolic links
      const realTarget = await fs.realpath(safePath);
      if (realTarget !== realPublicDir && !realTarget.startsWith(realPublicDir + path.sep)) {
        return sendText(req, res, 403, 'Access forbidden');
      }

      const stats = await fs.stat(realTarget);
      if (!stats.isFile()) {
        return sendText(req, res, 404, 'File not found');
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

      if (isHeadRequest(req)) {
        res.writeHead(200, securityHeaders(req, extraHeaders));
        return res.end();
      }

      const content = await fs.readFile(realTarget);
      extraHeaders['Content-Length'] = content.length;
      res.writeHead(200, securityHeaders(req, extraHeaders));
      res.end(content);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
        return sendText(req, res, 404, 'File not found');
      }
      return sendText(req, res, 500, 'Internal server error');
    }
  };
}

module.exports = {
  MIME_TYPES,
  DEFAULT_CSP,
  createHttpError,
  securityHeaders,
  sendText,
  sendHtml,
  sendJson,
  parseJsonBody,
  createStaticServer
};
