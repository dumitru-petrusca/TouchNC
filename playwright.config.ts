import {defineConfig} from '@playwright/test';

// End-to-end tests: the built UI (dist/index.html) against fluidnc-web-sim.py.
// Each test gets its own simulator (see e2e/fixtures.ts). Build the UI first: `npm run test:e2e` does both.
export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: {timeout: 10_000},
  fullyParallel: true,
  workers: process.env.CI ? 2 : 4,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', {open: 'never'}]] : 'list',
  use: {
    // Playwright's own Chromium (`npx playwright install chromium`), which matches this Playwright release.
    // E2E_CHANNEL=chrome uses the installed Google Chrome instead.
    channel: process.env.E2E_CHANNEL || undefined,
    headless: true,
    viewport: {width: 1366, height: 768},
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
