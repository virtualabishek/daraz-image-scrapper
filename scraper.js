import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { chromium } from 'playwright';
import config from './config.js';
import {
  appendManifestRow,
  buildCandidateImageUrls,
  createMutex,
  getExtensionFromContentType,
  loadDownloadedState,
  loadUsedFilenames,
  logError,
  normalizeUrl,
  randomDelay,
  reserveUniqueFilename,
  resolveHighResUrl,
  runWithConcurrency,
  sanitizeFilename,
  saveDownloadedState,
  sleep,
  validateImageResponse,
} from './utils.js';

const CAPTCHA_URL_PATTERN = /(punish|captcha|verify)/i;

const CAPTCHA_SELECTORS = [
  '#nc_1_n1z',
  '.nc-container',
  '#baxia-punish',
  '.baxia-dialog',
  '.sufei-dialog',
  'iframe[src*="captcha"]',
  'iframe[src*="punish"]',
  'iframe[src*="verify"]',
];

/**
 * Build paginated catalog URL for the given page number.
 */
function buildCatalogPageUrl(baseUrl, pageNumber) {
  const url = new URL(baseUrl);
  url.searchParams.set('page', String(pageNumber));
  return url.toString();
}

/**
 * Wait for the user to press ENTER in stdin after solving a captcha in the browser.
 */
function waitForUserEnter() {
  return new Promise((resolve) => {
    console.log(
      '\n[ACTION REQUIRED] Captcha or verification detected! Please solve it in the browser window, then press ENTER in this terminal to resume...'
    );

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      rl.close();
      resolve();
    };

    rl.once('line', finish);
    rl.once('close', finish);
  });
}

/**
 * Detect whether the current page shows a captcha, punish page, or verification challenge.
 */
async function isCaptchaDetected(page) {
  const currentUrl = page.url();
  if (CAPTCHA_URL_PATTERN.test(currentUrl)) {
    return true;
  }

  return page.evaluate((selectors) => {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) {
        const style = window.getComputedStyle(el);
        if (style.display !== 'none' && style.visibility !== 'hidden') {
          return true;
        }
      }
    }

    const text = (document.body?.innerText || '').toLowerCase();
    return (
      text.includes('verify you are human') ||
      text.includes('slide to verify') ||
      text.includes('unusual traffic from your network')
    );
  }, CAPTCHA_SELECTORS);
}

/**
 * Smoothly scroll through the page so lazy-loaded product images replace placeholders with real URLs.
 */
async function scrollAndLoadImages(page) {
  // Wait briefly for initial product grid or empty/captcha state
  await page
    .waitForSelector('img[type="product"], #nc_1_n1z, .nc-container, #baxia-punish', {
      timeout: config.IMAGE_WAIT_TIMEOUT_MS,
    })
    .catch(() => {});

  // Scroll smoothly down in increments until reaching the bottom
  let previousY = -1;
  let stuckIterations = 0;

  while (stuckIterations < 2) {
    await page.evaluate((step) => {
      const maxScroll = Math.max(
        document.body?.scrollHeight || 0,
        document.documentElement?.scrollHeight || 0
      );
      const nextY = Math.min(window.scrollY + step, maxScroll);
      window.scrollTo({ top: nextY, behavior: 'smooth' });
    }, config.SCROLL_STEP_PX);

    await sleep(config.SCROLL_DELAY_MS);

    const metrics = await page.evaluate(() => ({
      currentY: window.scrollY,
      innerHeight: window.innerHeight,
      scrollHeight: Math.max(
        document.body?.scrollHeight || 0,
        document.documentElement?.scrollHeight || 0
      ),
    }));

    const reachedBottom = metrics.currentY + metrics.innerHeight >= metrics.scrollHeight - 10;
    if (reachedBottom || metrics.currentY === previousY) {
      stuckIterations += 1;
    } else {
      stuckIterations = 0;
    }
    previousY = metrics.currentY;
  }

  // Find only placeholder/unloaded product images in a single DOM pass and scroll them into view
  const unloadedIndices = await page.evaluate(() => {
    const imgs = Array.from(document.querySelectorAll('img[type="product"]'));
    const indices = [];
    imgs.forEach((el, idx) => {
      const src = (el.getAttribute('src') || '').trim();
      if (!src || src.startsWith('data:') || !el.complete || el.naturalWidth === 0) {
        indices.push(idx);
      }
    });
    return indices;
  });

  for (const idx of unloadedIndices) {
    const img = page.locator('img[type="product"]').nth(idx);
    await img.scrollIntoViewIfNeeded().catch(() => {});
    await sleep(100);
  }

  // Wait for product images to finish loading real https:// sources
  await page
    .waitForFunction(
      () => {
        const imgs = Array.from(document.querySelectorAll('img[type="product"]'));
        if (imgs.length === 0) return true;
        return imgs.every((img) => {
          const src = (img.getAttribute('src') || '').trim();
          return src && !src.startsWith('data:') && img.complete;
        });
      },
      null,
      { timeout: config.IMAGE_WAIT_TIMEOUT_MS }
    )
    .catch(() => {});
}

/**
 * Extract product image entries and pagination/empty indicators from the current catalog page.
 */
async function extractCatalogData(page) {
  return page.evaluate(() => {
    const imgs = Array.from(document.querySelectorAll('img[type="product"]'));
    const rawItems = imgs.map((img) => {
      const alt = (img.getAttribute('alt') || '').replace(/\s+/g, ' ').trim();
      const rawSrc = (
        img.getAttribute('src') ||
        img.currentSrc ||
        img.getAttribute('data-src') ||
        ''
      ).trim();

      const anchor = img.closest('a');
      const card = img.closest('[data-item-id], [data-qa-locator="product-item"]');
      const href = anchor ? (anchor.href || anchor.getAttribute('href') || '').trim() : '';
      const skuId = card?.getAttribute('data-item-id') || '';

      return { alt, rawSrc, href, skuId };
    });

    const bodyText = (document.body?.innerText || '').toLowerCase();
    const hasEmptyIndicator =
      bodyText.includes('no results found') ||
      bodyText.includes('sorry, no results') ||
      bodyText.includes('search no result') ||
      bodyText.includes('there are no products');

    const nextDisabled = Boolean(
      document.querySelector(
        '.ant-pagination-next.ant-pagination-disabled, li[title="Next Page"][aria-disabled="true"], .ant-pagination-next button[disabled], button[aria-label="Next Page"][disabled]'
      )
    );

    return {
      rawImageCount: imgs.length,
      rawItems,
      hasEmptyIndicator,
      nextDisabled,
    };
  });
}

/**
 * Check whether an error indicates the page navigated mid-evaluation.
 */
function isNavigationContextError(err) {
  const msg = err?.message || '';
  return /Execution context was destroyed|Cannot find context with specified id/i.test(msg);
}

/**
 * Check whether an error indicates the Playwright page/context/browser closed.
 */
function isTargetClosedError(err) {
  const msg = err?.message || '';
  return /Target page, context or browser has been closed|Target closed|Browser has been closed/i.test(msg);
}

/**
 * Scrape and scan a catalog page, pausing cleanly for manual resolution if captcha/verification occurs.
 */
async function scanPageWithCaptchaGuard(page, pageNum) {
  let emptyRescanAttempts = 0;
  let navRetries = 0;

  // Brief settle delay before waiting for product cards/captcha
  await sleep(300);

  while (true) {
    try {
      if (await isCaptchaDetected(page)) {
        console.log(`[WARN] Verification URL/challenge detected: ${page.url()}`);
        await waitForUserEnter();
        await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
        await sleep(1000);
        continue;
      }

      await scrollAndLoadImages(page);

      if (await isCaptchaDetected(page)) {
        console.log(`[WARN] Verification URL/challenge detected after scroll: ${page.url()}`);
        await waitForUserEnter();
        await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
        await sleep(1000);
        continue;
      }

      const catalogData = await extractCatalogData(page);

      if (catalogData.rawImageCount === 0) {
        if (catalogData.hasEmptyIndicator) {
          return { ...catalogData, endOfCatalog: true };
        }

        if (emptyRescanAttempts >= 1 && !CAPTCHA_URL_PATTERN.test(page.url())) {
          console.warn(`[WARN] Page ${pageNum} still has 0 product images after resume. Stopping pagination.`);
          return { ...catalogData, endOfCatalog: true };
        }

        emptyRescanAttempts += 1;
        await waitForUserEnter();
        await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
        await sleep(1000);
        continue;
      }

      return { ...catalogData, endOfCatalog: false };
    } catch (err) {
      if (isNavigationContextError(err) && navRetries < 4) {
        navRetries += 1;
        console.log(`[INFO] Page ${pageNum} navigated/redirected during scan (${page.url()}). Waiting to settle (attempt ${navRetries})...`);
        await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
        await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
        await sleep(1200);
        continue;
      }
      throw err;
    }
  }
}

/**
 * Fetch a single URL with timeout and validation.
 */
async function fetchAndValidateImage(url, userAgent) {
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      'User-Agent': userAgent,
      Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      Referer: 'https://www.daraz.com.np/',
    },
    signal: AbortSignal.timeout(config.DOWNLOAD_TIMEOUT_MS),
  });

  const status = response.status;
  const contentType = response.headers.get('content-type') || '';
  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);

  const validation = validateImageResponse({
    status,
    contentType,
    buffer,
    minBytes: config.MIN_IMAGE_BYTES,
  });

  return {
    ...validation,
    status,
    contentType,
    buffer,
  };
}

/**
 * Download an image trying high-res first, retrying transient errors, and falling back automatically.
 */
async function downloadWithFallback({ item, userAgent }) {
  const candidates = buildCandidateImageUrls(item.originalSrc);
  const errors = [];

  for (const candidateUrl of candidates) {
    const maxAttempts = 1 + config.DOWNLOAD_RETRIES;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const result = await fetchAndValidateImage(candidateUrl, userAgent);
        if (result.valid) {
          return {
            success: true,
            downloadedUrl: candidateUrl,
            contentType: result.contentType,
            buffer: result.buffer,
          };
        }

        errors.push(`${candidateUrl} -> ${result.reason}`);

        // Definitive 4xx (except 429) or invalid content: immediately try next fallback URL
        if (result.status === 404 || (result.status >= 400 && result.status < 500 && result.status !== 429)) {
          break;
        }
      } catch (err) {
        errors.push(`${candidateUrl} (attempt ${attempt}) -> ${err.message}`);
      }

      if (attempt < maxAttempts) {
        const backoff = config.RETRY_BASE_DELAY_MS * attempt + Math.floor(Math.random() * 400);
        await sleep(backoff);
      }
    }
  }

  return {
    success: false,
    candidates,
    reason: errors.join('; '),
  };
}

/**
 * Parse a CLI integer flag supporting `--flag=N` and `--flag N`.
 * Returns undefined when omitted.
 */
function parseIntegerFlag(argv, flagName, { min = 0 } = {}) {
  const prefix = `--${flagName}=`;
  let result = undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    let rawValue = null;

    if (arg.startsWith(prefix)) {
      rawValue = arg.slice(prefix.length);
    } else if (arg === `--${flagName}` && i + 1 < argv.length) {
      rawValue = argv[i + 1];
    }

    if (rawValue !== null) {
      const parsed = Number.parseInt(rawValue, 10);
      if (!Number.isFinite(parsed) || parsed < min) {
        throw new Error(`Invalid --${flagName} value "${rawValue}". Expected an integer >= ${min}.`);
      }
      result = parsed;
    }
  }

  return result;
}

/**
 * Parse a CLI string flag supporting `--flag=VALUE` and `--flag VALUE`.
 * Returns undefined when omitted.
 */
function parseStringFlag(argv, flagName) {
  const prefix = `--${flagName}=`;
  let result = undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith(prefix)) {
      result = arg.slice(prefix.length).trim();
    } else if (arg === `--${flagName}` && i + 1 < argv.length) {
      result = argv[i + 1].trim();
    }
  }

  return result;
}

/**
 * Navigate to a catalog page with retries, backoff, and a commit-wait fallback on final attempt.
 */
async function navigateWithRetry(page, pageUrl, pageNum) {
  const maxAttempts = 1 + (config.PAGE_GOTO_RETRIES ?? 3);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const waitUntil = attempt === maxAttempts ? 'commit' : 'domcontentloaded';
    try {
      await page.goto(pageUrl, {
        waitUntil,
        timeout: config.PAGE_LOAD_TIMEOUT_MS,
      });

      if (waitUntil === 'commit') {
        await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
      }
      return { ok: true };
    } catch (err) {
      const isLast = attempt === maxAttempts;
      console.warn(
        `[WARN] [PAGE ${pageNum}] Navigation attempt ${attempt}/${maxAttempts} failed: ${err.message}`
      );

      if (isLast || isTargetClosedError(err)) {
        return { ok: false, reason: err.message, targetClosed: isTargetClosedError(err) };
      }

      // Reset stuck pending navigation before retrying
      await page.goto('about:blank', { waitUntil: 'commit', timeout: 5000 }).catch(() => {});
      const backoff = 3000 * attempt + Math.floor(Math.random() * 1500);
      console.log(`[INFO] [PAGE ${pageNum}] Retrying navigation in ${(backoff / 1000).toFixed(1)}s...`);
      await sleep(backoff);
    }
  }

  return { ok: false, reason: 'Navigation failed after retries' };
}

/**
 * Main scraper entrypoint.
 */
async function main() {
  const argv = process.argv.slice(2);
  const isTestMode = argv.includes('--test');
  const cliUrl = parseStringFlag(argv, 'url');
  const cliLimit = argv.includes('--no-limit') ? 0 : parseIntegerFlag(argv, 'limit', { min: 0 });
  const cliStartPage = parseIntegerFlag(argv, 'start-page', { min: 1 });
  const cliEndPage = parseIntegerFlag(argv, 'end-page', { min: 1 });

  const baseUrl = cliUrl || config.BASE_URL;
  try {
    new URL(baseUrl);
  } catch {
    throw new Error(`Invalid target URL "${baseUrl}". Please provide a valid http(s) URL.`);
  }

  const maxImages = isTestMode
    ? null
    : cliLimit !== undefined
      ? cliLimit === 0
        ? null
        : cliLimit
      : config.MAX_IMAGES && config.MAX_IMAGES > 0
        ? config.MAX_IMAGES
        : null;

  const outputDir = path.resolve(config.OUTPUT_DIR);
  const stateFile = path.resolve(config.STATE_FILE);
  const manifestFile = path.resolve(config.MANIFEST_FILE);
  const errorLogFile = path.resolve(config.ERROR_LOG_FILE);
  const profileDir = path.resolve(config.BROWSER_PROFILE_DIR);

  const usedFilenames = loadUsedFilenames(outputDir);
  const state = await loadDownloadedState(stateFile);
  const inSessionSeenKeys = new Set();
  for (const [src, entry] of Object.entries(state.downloaded)) {
    inSessionSeenKeys.add(src);
    inSessionSeenKeys.add(resolveHighResUrl(src));
    if (entry?.highResUrl) {
      inSessionSeenKeys.add(resolveHighResUrl(entry.highResUrl));
    }
  }
  const writeMutex = createMutex();

  const canResumePage =
    !isTestMode &&
    cliStartPage === undefined &&
    state.lastCompletedPage > 0 &&
    state.lastBaseUrl === baseUrl;

  const startPage = isTestMode
    ? 1
    : cliStartPage !== undefined
      ? cliStartPage
      : canResumePage
        ? Math.max(config.START_PAGE, state.lastCompletedPage + 1)
        : config.START_PAGE;
  const endPage = isTestMode ? 1 : cliEndPage !== undefined ? cliEndPage : config.END_PAGE;

  const getRemainingQuota = () => {
    if (isTestMode || !maxImages) return Infinity;
    return Math.max(0, maxImages - Object.keys(state.downloaded).length);
  };

  console.log('==============================================');
  console.log(' Daraz Nepal Product Image Collector');
  console.log('==============================================');
  console.log(`Target URL       : ${baseUrl}`);
  console.log(`Mode             : ${isTestMode ? `TEST (--test: Page 1, first ${config.TEST_LIMIT} valid products)` : `FULL (Pages ${startPage}..${endPage})`}`);
  console.log(`Target limit     : ${isTestMode ? `${config.TEST_LIMIT} (test mode)` : maxImages ? `${maxImages} total images` : 'Unlimited'}`);
  console.log(`Output directory : ${outputDir}`);
  console.log(`Resume state     : ${Object.keys(state.downloaded).length} already downloaded${canResumePage ? ` (resuming at page ${startPage})` : ''}`);
  console.log(`Concurrency      : ${config.DOWNLOAD_CONCURRENCY}`);
  console.log(`Headless         : ${config.HEADLESS}`);
  console.log('==============================================\n');

  if (getRemainingQuota() === 0) {
    console.log(`[INFO] Target limit of ${maxImages} images is already reached (${Object.keys(state.downloaded).length} tracked). Nothing to download.`);
    return;
  }

  if (startPage > endPage) {
    console.log(`[INFO] Start page (${startPage}) exceeds END_PAGE (${endPage}). Pass --start-page=1 to rescan earlier pages.`);
    return;
  }

  let context = null;
  let isShuttingDown = false;
  let browserClosed = false;

  const handleShutdown = async (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`\n[INFO] Received ${signal}. Closing browser cleanly...`);
    try {
      await writeMutex(() => saveDownloadedState(stateFile, state));
      if (context && !browserClosed) await context.close();
    } catch {
      // Ignore shutdown cleanup errors
    }
    process.exit(0);
  };

  process.on('SIGINT', () => handleShutdown('SIGINT'));
  process.on('SIGTERM', () => handleShutdown('SIGTERM'));

  let totalSaved = 0;
  let totalSkipped = 0;
  let totalFailed = 0;
  let consecutivePageErrors = 0;
  let unsavedStateCount = 0;

  try {
    context = await chromium.launchPersistentContext(profileDir, {
      headless: config.HEADLESS,
      viewport: { width: 1366, height: 900 },
    });
    context.on('close', () => {
      browserClosed = true;
    });

    let page = context.pages()[0] || (await context.newPage());
    const userAgent = await page.evaluate(() => navigator.userAgent);

    for (let pageNum = startPage; pageNum <= endPage; pageNum += 1) {
      if (isShuttingDown || browserClosed) break;

      if (page.isClosed()) {
        try {
          page = await context.newPage();
        } catch {
          console.warn('\n[WARN] Browser window was closed. Progress saved cleanly.');
          break;
        }
      }

      const pageUrl = buildCatalogPageUrl(baseUrl, pageNum);
      console.log(`[PAGE ${pageNum}] Navigating to ${pageUrl}`);

      const navResult = await navigateWithRetry(page, pageUrl, pageNum);
      if (!navResult.ok) {
        if (navResult.targetClosed) {
          if (browserClosed) {
            console.warn('\n[WARN] Browser window was closed. Progress saved cleanly.');
            break;
          }
          try {
            page = await context.newPage();
            const retryNav = await navigateWithRetry(page, pageUrl, pageNum);
            if (!retryNav.ok) {
              console.warn('\n[WARN] Browser tab/context unavailable. Stopping cleanly so you can resume.');
              break;
            }
          } catch {
            console.warn('\n[WARN] Browser window was closed. Progress saved cleanly.');
            break;
          }
        } else {
          consecutivePageErrors += 1;
          await writeMutex(() =>
            logError(errorLogFile, {
              page: pageNum,
              altTitle: '[PAGE NAVIGATION]',
              urls: [pageUrl],
              reason: navResult.reason,
            })
          );

          if (consecutivePageErrors >= (config.MAX_CONSECUTIVE_PAGE_ERRORS ?? 5)) {
            console.error(
              `[ERROR] ${consecutivePageErrors} consecutive pages failed to load. Stopping cleanly so you can resume later.`
            );
            break;
          }

          console.warn(`[WARN] [PAGE ${pageNum}] Skipping page after failed retries and continuing to next page.`);
          if (pageNum < endPage) {
            await randomDelay(config.MIN_PAGE_DELAY_MS, config.MAX_PAGE_DELAY_MS);
          }
          continue;
        }
      }

      let catalogData;
      try {
        catalogData = await scanPageWithCaptchaGuard(page, pageNum);
      } catch (scanErr) {
        if (isShuttingDown || browserClosed) break;
        if (isTargetClosedError(scanErr)) {
          console.warn('\n[WARN] Browser window closed during scan. Saving progress so you can resume.');
          break;
        }
        consecutivePageErrors += 1;
        console.warn(`[WARN] [PAGE ${pageNum}] Page scan failed: ${scanErr.message}`);
        await writeMutex(() =>
          logError(errorLogFile, {
            page: pageNum,
            altTitle: '[PAGE SCAN]',
            urls: [pageUrl],
            reason: scanErr.message,
          })
        );
        if (consecutivePageErrors >= (config.MAX_CONSECUTIVE_PAGE_ERRORS ?? 5)) {
          console.error(
            `[ERROR] ${consecutivePageErrors} consecutive pages failed. Stopping cleanly so you can resume later.`
          );
          break;
        }
        if (pageNum < endPage) {
          await randomDelay(config.MIN_PAGE_DELAY_MS, config.MAX_PAGE_DELAY_MS);
        }
        continue;
      }

      consecutivePageErrors = 0;

      if (catalogData.endOfCatalog) {
        console.log(`[PAGE ${pageNum}] No product items found (end of catalog). Stopping.`);
        break;
      }

      const validItems = [];
      for (const raw of catalogData.rawItems) {
        const alt = raw.alt;
        const originalSrc = normalizeUrl(raw.rawSrc);
        const productUrl = normalizeUrl(raw.href);

        if (!alt || !originalSrc) continue;
        if (originalSrc.toLowerCase().startsWith('data:')) continue;
        if (!/^https?:\/\//i.test(originalSrc)) continue;

        validItems.push({
          page: pageNum,
          alt,
          originalSrc,
          productUrl,
          skuId: raw.skuId || '',
        });
      }

      const scopedItems = isTestMode ? validItems.slice(0, config.TEST_LIMIT) : validItems;
      const toDownload = [];

      for (const item of scopedItems) {
        const canonicalUrl = resolveHighResUrl(item.originalSrc);
        if (inSessionSeenKeys.has(item.originalSrc) || inSessionSeenKeys.has(canonicalUrl)) {
          totalSkipped += 1;
          continue;
        }
        inSessionSeenKeys.add(item.originalSrc);
        inSessionSeenKeys.add(canonicalUrl);
        toDownload.push(item);
      }

      console.log(
        `[PAGE ${pageNum}] Found ${catalogData.rawImageCount} product images (${validItems.length} valid` +
          `${isTestMode ? `, capped to ${scopedItems.length}` : ''}) -> ${toDownload.length} to download, ${scopedItems.length - toDownload.length} skipped via resume tracker`
      );

      while (toDownload.length > 0 && !isShuttingDown) {
        const remaining = getRemainingQuota();
        if (remaining === 0) break;

        const batch = Number.isFinite(remaining)
          ? toDownload.splice(0, remaining)
          : toDownload.splice(0);

        await runWithConcurrency(batch, config.DOWNLOAD_CONCURRENCY, async (item) => {
          if (isShuttingDown) return;

          const result = await downloadWithFallback({ item, userAgent });

          if (!result.success) {
            totalFailed += 1;
            console.error(`[FAIL] "${item.alt}" -> ${result.reason}`);
            await writeMutex(() =>
              logError(errorLogFile, {
                page: item.page,
                altTitle: item.alt,
                urls: result.candidates,
                reason: result.reason,
              })
            );
            return;
          }

          const ext = getExtensionFromContentType(result.contentType, result.downloadedUrl);
          const baseName = sanitizeFilename(item.alt, config.MAX_FILENAME_LENGTH);

          const savedFilename = await writeMutex(async () => {
            const filename = reserveUniqueFilename({
              baseName,
              ext,
              sourceUrl: item.originalSrc,
              usedFilenames,
              outputDir,
              maxLength: config.MAX_FILENAME_LENGTH,
            });

            await fs.writeFile(path.join(outputDir, filename), result.buffer);

            state.downloaded[item.originalSrc] = {
              page: item.page,
              altTitle: item.alt,
              savedFilename: filename,
              highResUrl: result.downloadedUrl,
              originalSrc: item.originalSrc,
              productUrl: item.productUrl,
              fileSizeBytes: result.buffer.length,
              downloadedAt: new Date().toISOString(),
            };

            unsavedStateCount += 1;
            if (unsavedStateCount >= 10) {
              await saveDownloadedState(stateFile, state);
              unsavedStateCount = 0;
            }
            await appendManifestRow(manifestFile, {
              page: item.page,
              alt_title: item.alt,
              saved_filename: filename,
              high_res_url: result.downloadedUrl,
              original_src: item.originalSrc,
              product_url: item.productUrl,
              file_size_bytes: result.buffer.length,
            });

            return filename;
          });

          totalSaved += 1;
          console.log(
            `[OK] Saved "${savedFilename}" (${(result.buffer.length / 1024).toFixed(1)} KB) <- ${result.downloadedUrl}`
          );
        });
      }

      if (isTestMode) {
        console.log(`\n[INFO] Test mode complete (Page 1 limited to first ${config.TEST_LIMIT} valid products).`);
        break;
      }

      if (getRemainingQuota() === 0) {
        console.log(`\n[INFO] Reached target limit of ${maxImages} images. Stopping.`);
        break;
      }

      if (!isShuttingDown) {
        state.lastCompletedPage = Math.max(state.lastCompletedPage || 0, pageNum);
        state.lastBaseUrl = baseUrl;
        await writeMutex(() => saveDownloadedState(stateFile, state));
        unsavedStateCount = 0;
      }

      if (catalogData.nextDisabled) {
        console.log(`[PAGE ${pageNum}] Pagination reached the last page. Stopping.`);
        break;
      }

      if (pageNum < endPage && !browserClosed && !isShuttingDown) {
        const waited = await randomDelay(config.MIN_PAGE_DELAY_MS, config.MAX_PAGE_DELAY_MS);
        console.log(`[INFO] Waiting ${(waited / 1000).toFixed(1)}s before next page...`);
      }
    }
  } finally {
    if (!isShuttingDown) {
      await writeMutex(() => saveDownloadedState(stateFile, state)).catch(() => {});
    }
    if (context && !isShuttingDown && !browserClosed) {
      await context.close().catch(() => {});
    }
  }

  console.log('\n==============================================');
  console.log(' Run Summary');
  console.log('==============================================');
  console.log(`Saved (this run) : ${totalSaved}`);
  console.log(`Skipped (resume) : ${totalSkipped}`);
  console.log(`Failed           : ${totalFailed}`);
  console.log(`Total tracked    : ${Object.keys(state.downloaded).length}`);
  console.log('==============================================');
}

main().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
