'use strict';

const fsSync = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

function stripCR(value) {
  return String(value ?? '').replace(/\r+$/, '');
}

function safeHomedir() {
  try {
    return os.homedir();
  } catch (_) {
    return (process.env.HOME || '').trim();
  }
}

function expandHomePath(p) {
  const cleaned = stripCR(p).trim();
  if (!cleaned) return '';
  if (cleaned === '~') return safeHomedir() || cleaned;
  if (cleaned.startsWith('~/')) {
    const home = safeHomedir();
    return home ? path.join(home, cleaned.slice(2)) : cleaned;
  }
  return cleaned;
}

function isShellHostnameCollision(val) {
  const trimmed = stripCR(val).trim();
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

// Lightweight .env loader (does not override non-empty environment variables)
function loadDotEnv(explicitPaths = null, baseDir = process.cwd()) {
  const explicitEnvFile = expandHomePath(process.env.PONYPALS_ENV_FILE || '');
  const candidates = explicitPaths
    ? explicitPaths.map(p => ({ path: expandHomePath(p), required: false })).filter(c => c.path)
    : [
        explicitEnvFile ? { path: explicitEnvFile, required: true } : null,
        { path: path.join(process.cwd(), '.env'), required: false },
        { path: path.join(baseDir, '.env'), required: false }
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
        const isEmpty = current === undefined || stripCR(current) === '';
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

function resolveBindHost() {
  const explicit = stripCR(process.env.PONYPALS_HOST).trim();
  if (explicit) return explicit;
  const hostEnv = stripCR(process.env.HOST).trim();
  if (!hostEnv || isShellHostnameCollision(hostEnv)) {
    return '127.0.0.1';
  }
  return hostEnv;
}

function resolveBindPort() {
  const raw = stripCR(process.env.PONYPALS_PORT || process.env.PORT).trim();
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 3000;
}

module.exports = {
  stripCR,
  expandHomePath,
  parseEnvContent,
  loadDotEnv,
  resolveBindHost,
  resolveBindPort
};
