export default {
  BASE_URL: 'https://www.daraz.com.np/new-book-house/?from=wangpu&langFlag=en&page=1&pageTypeId=2&q=All-Products&sort=priceasc',
  START_PAGE: 1,
  END_PAGE: 200,

  OUTPUT_DIR: './output/images',
  STATE_FILE: './output/downloaded.json',
  MANIFEST_FILE: './output/manifest.csv',
  ERROR_LOG_FILE: './output/errors.log',
  BROWSER_PROFILE_DIR: './browser-profile',

  DOWNLOAD_CONCURRENCY: 8,
  TEST_LIMIT: 5,
  MAX_IMAGES: null,

  MIN_PAGE_DELAY_MS: 2000,
  MAX_PAGE_DELAY_MS: 4000,

  SCROLL_STEP_PX: 700,
  SCROLL_DELAY_MS: 220,
  IMAGE_WAIT_TIMEOUT_MS: 10000,
  PAGE_LOAD_TIMEOUT_MS: 60000,
  PAGE_GOTO_RETRIES: 3,
  MAX_CONSECUTIVE_PAGE_ERRORS: 5,

  DOWNLOAD_TIMEOUT_MS: 20000,
  DOWNLOAD_RETRIES: 2,
  RETRY_BASE_DELAY_MS: 1000,

  MIN_IMAGE_BYTES: 1024,
  MAX_FILENAME_LENGTH: 120,

  HEADLESS: false,
};
