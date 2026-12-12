# Daraz Nepal Product Image Collector

A resumable Node.js (ESM) + Playwright (Chromium) scraper that collects product images from **any** Daraz Nepal catalog search, category, or store URL, resolves high-resolution LazCDN image URLs (with automatic fallback), validates every image response, and saves images renamed by their product `alt` title.

## Project Structure

- `package.json` — Scripts (`start`, `download-all`, `test-run`) and Playwright dependency
- `config.js` — Centralized configuration (`BASE_URL`, page range, output directory, concurrency, delays, `HEADLESS`)
- `utils.js` — Filename sanitization, LazCDN high-res URL resolution, image validation, CSV/JSON state helpers, and delay helpers
- `scraper.js` — Playwright scraping, smooth lazy-load scrolling, pagination, captcha pause handler, and concurrent downloads

## Setup

```bash
npm install
npx playwright install chromium
```

## Configuration

Edit `config.js` (or pass `--url` via CLI) to target any Daraz Nepal catalog or store page:
- `BASE_URL`: Any Daraz Nepal catalog, category, or store URL (default: `https://www.daraz.com.np/catalog/?q=electronics`)
- `START_PAGE` / `END_PAGE`: Page range to scrape (default: `1..200`, stops early automatically when pagination ends)
- `OUTPUT_DIR`: Destination directory for downloaded images (default: `./output/images`)
- `DOWNLOAD_CONCURRENCY`: Parallel image downloads (default: `8`)
- `TEST_LIMIT`: Number of products downloaded in `--test` mode (default: `5`)
- `MAX_IMAGES`: Maximum total images to collect in full mode (default: `null` for all images; set to a number like `1000` to cap)
- `HEADLESS`: Set `false` to display Chromium for manual captcha solving

## Running

Test run (Page 1 only, first 5 valid products):

```bash
npm run test-run
```

Download all pages for the configured URL (resuming automatically from `./output/downloaded.json`):

```bash
npm run download-all
```

Or run the configured range (`START_PAGE`..`END_PAGE`, honoring `MAX_IMAGES` if set):

```bash
npm start
```

Scrape any custom product search or store URL directly from the command line without editing `config.js`:

```bash
node scraper.js --url="https://www.daraz.com.np/catalog/?q=watches"
node scraper.js --url="https://www.daraz.com.np/<store-slug>/?from=wangpu&langFlag=en&page=1&pageTypeId=2&q=All-Products"
```

Override the image cap or page range from the command line:

```bash
node scraper.js --limit=1000
node scraper.js --start-page=4 --end-page=50
node scraper.js --no-limit
```

> **Note:** Full runs automatically track `lastCompletedPage` and `lastBaseUrl` in `./output/downloaded.json` so re-running resumes from the next unfinished page for the same URL (or starts at `START_PAGE` when switching URLs; pass `--start-page=1` to rescan from page 1).

Start completely fresh from 0 images (while keeping `./browser-profile/` cookies):

```bash
rm -rf output && npm run download-all
```

Check how many images are saved so far:

```bash
ls -1 output/images | wc -l
```

## Outputs & Resumability

- `./output/images/` — Downloaded high-resolution product images named after sanitized `alt` titles (with a 6-character URL hash suffix on duplicate titles)
- `./output/downloaded.json` — Persistent resume tracker keyed by source image URL (deduplicating across quality variants like `q80` / `q75`)
- `./output/manifest.csv` — Metadata log (`page, alt_title, saved_filename, high_res_url, original_src, product_url, file_size_bytes`)
- `./output/errors.log` — Failed download/page logs
- `./browser-profile/` — Persistent Chromium profile directory for cookies/sessions
