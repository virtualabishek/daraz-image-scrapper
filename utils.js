import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const MANIFEST_HEADERS = [
  'page',
  'alt_title',
  'saved_filename',
  'high_res_url',
  'original_src',
  'product_url',
  'file_size_bytes',
];

const MIME_EXTENSION_MAP = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/pjpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'image/svg+xml': '.svg',
};

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Pause execution for a given number of milliseconds.
 */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sleep for a randomized duration between minMs and maxMs (inclusive).
 */
export async function randomDelay(minMs, maxMs) {
  const min = Math.min(minMs, maxMs);
  const max = Math.max(minMs, maxMs);
  const delay = Math.floor(Math.random() * (max - min + 1)) + min;
  await sleep(delay);
  return delay;
}

/**
 * Normalize protocol-relative URLs (//...) to https://.
 */
export function normalizeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('//')) {
    return `https:${trimmed}`;
  }
  return trimmed;
}

/**
 * Strip LazCDN / Alibaba resize suffixes after the original image extension.
 * Example: .../hash.jpg_200x200q90.avif -> .../hash.jpg
 */
export function resolveHighResUrl(src) {
  const normalized = normalizeUrl(src);
  if (!normalized) return '';
  return normalized.replace(/(\.(?:jpg|jpeg|png|webp))_.*$/i, '$1');
}

/**
 * Build ordered, deduplicated candidate download URLs:
 * 1. Stripped high-res original URL
 * 2. _720x720q80.jpg variant (if high-res differs from original)
 * 3. Original catalog src URL
 */
export function buildCandidateImageUrls(originalSrc) {
  const normalized = normalizeUrl(originalSrc);
  if (!normalized) return [];

  const highRes = resolveHighResUrl(normalized);
  const candidates = [highRes];

  if (highRes !== normalized && /\.(?:jpg|jpeg|png|webp)$/i.test(highRes)) {
    candidates.push(`${highRes}_720x720q80.jpg`);
  }

  candidates.push(normalized);
  return [...new Set(candidates.filter(Boolean))];
}

/**
 * Generate a short deterministic hex hash from a URL string.
 */
export function shortUrlHash(url, length = 6) {
  return crypto.createHash('sha256').update(String(url)).digest('hex').slice(0, length);
}

/**
 * Sanitize product alt title into a safe filename stem capped at maxLength chars.
 */
export function sanitizeFilename(altTitle, maxLength = 120) {
  let name = String(altTitle ?? '')
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');

  if (name.length > maxLength) {
    name = name.slice(0, maxLength).replace(/[.\s]+$/g, '');
  }

  if (!name) {
    name = 'untitled_product';
  }

  if (WINDOWS_RESERVED_NAMES.test(name)) {
    name = `${name}_item`;
  }

  return name;
}

/**
 * Derive file extension accurately from HTTP Content-Type header.
 */
export function getExtensionFromContentType(contentType, fallbackUrl = '') {
  const mime = String(contentType ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();

  if (MIME_EXTENSION_MAP[mime]) {
    return MIME_EXTENSION_MAP[mime];
  }

  if (mime.startsWith('image/')) {
    const subtype = mime.slice('image/'.length).replace(/[^a-z0-9]/g, '');
    if (subtype) {
      return `.${subtype === 'jpeg' ? 'jpg' : subtype}`;
    }
  }

  const urlMatch = String(fallbackUrl).match(/\.(jpg|jpeg|png|webp|avif|gif)(?:$|\?)/i);
  if (urlMatch) {
    return `.${urlMatch[1].toLowerCase() === 'jpeg' ? 'jpg' : urlMatch[1].toLowerCase()}`;
  }

  return '.jpg';
}

/**
 * Validate HTTP response status, Content-Type, and minimum byte length.
 */
export function validateImageResponse({ status, contentType, buffer, minBytes = 1024 }) {
  if (status !== 200) {
    return { valid: false, reason: `Unexpected HTTP status ${status}` };
  }

  const normalizedType = String(contentType ?? '').trim().toLowerCase();
  if (!normalizedType.startsWith('image/')) {
    return { valid: false, reason: `Invalid Content-Type "${contentType || 'none'}"` };
  }

  if (!Buffer.isBuffer(buffer) || buffer.length <= minBytes) {
    const size = Buffer.isBuffer(buffer) ? buffer.length : 0;
    return { valid: false, reason: `Image too small (${size} bytes <= ${minBytes} bytes)` };
  }

  return { valid: true };
}

/**
 * Load existing filenames in outputDir (lowercased) to prevent overwrites across runs.
 */
export function loadUsedFilenames(outputDir) {
  fs.mkdirSync(outputDir, { recursive: true });
  const entries = fs.readdirSync(outputDir);
  return new Set(entries.map((name) => name.toLowerCase()));
}

/**
 * Resolve a collision-free filename, appending a 6-char URL hash suffix on duplicate titles.
 * Must be called without awaiting between check and Set registration so concurrent workers never collide.
 */
export function reserveUniqueFilename({
  baseName,
  ext,
  sourceUrl,
  usedFilenames,
  outputDir,
  maxLength = 120,
}) {
  const isTaken = (candidate) =>
    usedFilenames.has(candidate.toLowerCase()) ||
    fs.existsSync(path.join(outputDir, candidate));

  const primary = `${baseName}${ext}`;
  if (!isTaken(primary)) {
    usedFilenames.add(primary.toLowerCase());
    return primary;
  }

  const hash = shortUrlHash(sourceUrl, 6);
  const maxBaseLen = Math.max(1, maxLength - hash.length - 1);
  const trimmedBase = baseName.slice(0, maxBaseLen).replace(/[.\s]+$/g, '') || 'product';

  const hashed = `${trimmedBase}_${hash}${ext}`;
  if (!isTaken(hashed)) {
    usedFilenames.add(hashed.toLowerCase());
    return hashed;
  }

  let counter = 2;
  while (true) {
    const suffix = `_${hash}_${counter}`;
    const stemLimit = Math.max(1, maxLength - suffix.length);
    const stem = baseName.slice(0, stemLimit).replace(/[.\s]+$/g, '') || 'product';
    const candidate = `${stem}${suffix}${ext}`;
    if (!isTaken(candidate)) {
      usedFilenames.add(candidate.toLowerCase());
      return candidate;
    }
    counter += 1;
  }
}

/**
 * Ensure parent directory exists for a file path.
 */
export async function ensureParentDir(filePath) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
}

/**
 * Load persistent resume state from downloaded.json.
 */
export async function loadDownloadedState(stateFilePath) {
  try {
    const raw = await fsp.readFile(stateFilePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.downloaded && typeof parsed.downloaded === 'object') {
      return {
        updatedAt: parsed.updatedAt || null,
        count: Object.keys(parsed.downloaded).length,
        lastCompletedPage: Number.isInteger(parsed.lastCompletedPage) ? parsed.lastCompletedPage : 0,
        lastBaseUrl: typeof parsed.lastBaseUrl === 'string' ? parsed.lastBaseUrl : null,
        downloaded: parsed.downloaded,
      };
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn(`[WARN] Could not parse state file (${stateFilePath}), starting fresh: ${err.message}`);
    }
  }

  return {
    updatedAt: null,
    count: 0,
    lastCompletedPage: 0,
    lastBaseUrl: null,
    downloaded: {},
  };
}

/**
 * Atomically persist resume state to downloaded.json.
 */
export async function saveDownloadedState(stateFilePath, state) {
  await ensureParentDir(stateFilePath);
  const payload = {
    updatedAt: new Date().toISOString(),
    count: Object.keys(state.downloaded).length,
    lastCompletedPage: Number.isInteger(state.lastCompletedPage) ? state.lastCompletedPage : 0,
    lastBaseUrl: state.lastBaseUrl || null,
    downloaded: state.downloaded,
  };
  const tmpPath = `${stateFilePath}.tmp`;
  await fsp.writeFile(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  await fsp.rename(tmpPath, stateFilePath);
}

/**
 * Escape a single CSV field per RFC 4180.
 */
export function escapeCsvField(value) {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Append a completed download entry to manifest.csv (writing headers if file is new/empty).
 */
export async function appendManifestRow(manifestFilePath, row) {
  await ensureParentDir(manifestFilePath);

  let needsHeader = false;
  try {
    const stat = await fsp.stat(manifestFilePath);
    needsHeader = stat.size === 0;
  } catch (err) {
    if (err.code === 'ENOENT') {
      needsHeader = true;
    } else {
      throw err;
    }
  }

  let chunk = '';
  if (needsHeader) {
    chunk += `${MANIFEST_HEADERS.join(',')}\n`;
  }

  const values = MANIFEST_HEADERS.map((col) => escapeCsvField(row[col]));
  chunk += `${values.join(',')}\n`;

  await fsp.appendFile(manifestFilePath, chunk, 'utf8');
}

/**
 * Append a timestamped error entry to errors.log without crashing.
 */
export async function logError(errorLogPath, { page, altTitle, urls, reason }) {
  try {
    await ensureParentDir(errorLogPath);
    const timestamp = new Date().toISOString();
    const urlList = Array.isArray(urls) ? urls.join(' | ') : String(urls ?? '');
    const line = `[${timestamp}] page=${page ?? '-'} alt="${String(altTitle ?? '').replace(/\s+/g, ' ')}" reason="${reason}" urls=[${urlList}]\n`;
    await fsp.appendFile(errorLogPath, line, 'utf8');
  } catch (logErr) {
    console.error(`[WARN] Failed to write to error log: ${logErr.message}`);
  }
}

/**
 * Create a simple async mutex for serializing file writes.
 */
export function createMutex() {
  let chain = Promise.resolve();
  return function runExclusive(fn) {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };
}

/**
 * Execute workerFn across items with bounded concurrency.
 */
export async function runWithConcurrency(items, concurrency, workerFn) {
  if (!items.length) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) return;
      results[current] = await workerFn(items[current], current);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}
