'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');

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

async function writeFileDurable(targetPath, jsonStr, options = {}) {
  const dir = path.dirname(targetPath);
  if (!fsSync.existsSync(dir)) {
    fsSync.mkdirSync(dir, { recursive: true, mode: options.dirMode || 0o755 });
  }
  const fileMode = options.mode;
  const writeOpts = fileMode ? { encoding: 'utf-8', mode: fileMode } : 'utf-8';
  const tempPath = `${targetPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;

  await fs.writeFile(tempPath, jsonStr, writeOpts);
  try {
    await fs.rename(tempPath, targetPath);
  } catch (_) {
    try { await fs.unlink(tempPath); } catch (__) {}
    // Fallback for bind-mounted files or filesystems that disallow rename over target
    await fs.writeFile(targetPath, jsonStr, writeOpts);
  }
  if (fileMode) {
    try { await fs.chmod(targetPath, fileMode); } catch (_) {}
  }
}

function createRequestStore({ dataDir, seedRequestsFile, configuredRequestsFile }) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'data';
  const tmpRequestsFile = path.join(os.tmpdir(), `ponypals757-${uid}`, 'ponypals-requests.json');

  let activeRequestsFile = configuredRequestsFile
    ? path.resolve(configuredRequestsFile)
    : path.join(dataDir, 'requests.json');
  const requestsFile = activeRequestsFile;

  function ensureRequestsFileInitialized(filePath) {
    if (fsSync.existsSync(filePath)) return;
    const reqDir = path.dirname(filePath);
    if (!fsSync.existsSync(reqDir)) {
      fsSync.mkdirSync(reqDir, { recursive: true, mode: 0o700 });
    }
    if (fsSync.existsSync(seedRequestsFile)) {
      fsSync.copyFileSync(seedRequestsFile, filePath);
      try { fsSync.chmodSync(filePath, 0o600); } catch (_) {}
    } else {
      fsSync.writeFileSync(filePath, '[]\n', { encoding: 'utf-8', mode: 0o600 });
    }
  }

  // Safely ensure data directory exists
  try {
    if (!fsSync.existsSync(dataDir)) {
      fsSync.mkdirSync(dataDir, { recursive: true });
    }
  } catch (_) {}

  // Ensure active requests file exists and is writable; otherwise fall back to private tmp dir
  try {
    ensureRequestsFileInitialized(activeRequestsFile);
  } catch (_) {}

  if (!configuredRequestsFile && !isPathWritable(activeRequestsFile)) {
    console.warn(`[PonyPals757] Warning: ${activeRequestsFile} is not writable; falling back to ${tmpRequestsFile}`);
    activeRequestsFile = tmpRequestsFile;
    try {
      ensureRequestsFileInitialized(activeRequestsFile);
    } catch (_) {}
  }

  let inMemoryRequests = [];
  try {
    if (fsSync.existsSync(activeRequestsFile)) {
      const initial = JSON.parse(fsSync.readFileSync(activeRequestsFile, 'utf-8'));
      if (Array.isArray(initial)) inMemoryRequests = initial;
    }
  } catch (_) {}

  let diskPersistenceOk = true;
  let requestsMutex = Promise.resolve();

  function isRequestsPath(filePath) {
    return filePath === requestsFile || filePath === activeRequestsFile;
  }

  function withRequestsLock(fn) {
    const next = requestsMutex.then(fn, fn);
    requestsMutex = next.catch(() => {});
    return next;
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
    } catch (_) {
      return fallback;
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
      if (!configuredRequestsFile && activeRequestsFile !== tmpRequestsFile) {
        try {
          await writeFileDurable(tmpRequestsFile, jsonStr, { mode: 0o600, dirMode: 0o700 });
          activeRequestsFile = tmpRequestsFile;
          diskPersistenceOk = true;
          console.warn(`[PonyPals757] Warning: ${requestsFile} not writable (${err.message}); persisted to ${tmpRequestsFile}.`);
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

  return {
    requestsFile,
    withRequestsLock,
    readJson,
    writeJson
  };
}

module.exports = {
  createRequestStore,
  writeFileDurable
};
