#!/usr/bin/env node
/**
 * Captures 1366x768 reference screenshots of TouchNC's 5 main screens against fluidnc-web-sim.py.
 *
 * Usage:
 *   node e2e/capture-baselines.mjs [--out <dir>] [--only B10,B11|manual,program]
 *
 * Defaults to writing into `.tmp-baselines/` so baselines in `spec/ref/` are never overwritten
 * without an intentional `specc baseline update <id> <file> --reason "<why>"` ([S66]).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SCREENS = [
  { id: 'B10', key: 'manual', file: 'screen-manual.png' },
  { id: 'B11', key: 'program', file: 'screen-program.png' },
  { id: 'B12', key: 'tools', file: 'screen-tools.png' },
  { id: 'B13', key: 'numpad', file: 'screen-numpad.png' },
  { id: 'B14', key: 'settings', file: 'screen-settings.png' },
];

function parseArgs(argv) {
  let outDir = path.join(ROOT, '.tmp-baselines');
  let only = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out' && argv[i + 1]) {
      outDir = path.resolve(ROOT, argv[++i]);
    } else if (a.startsWith('--out=')) {
      outDir = path.resolve(ROOT, a.slice(6));
    } else if (a === '--only' && argv[i + 1]) {
      only = argv[++i].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    } else if (a.startsWith('--only=')) {
      only = a.slice(7).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    } else if (a === '--help' || a === '-h') {
      console.log('Usage: node e2e/capture-baselines.mjs [--out <dir>] [--only B10,B11|manual,program]');
      console.log('Screens:', SCREENS.map((s) => `${s.id} (${s.key})`).join(', '));
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${a}`);
      process.exit(2);
    }
  }
  const selected = only
    ? SCREENS.filter((s) => only.includes(s.id.toLowerCase()) || only.includes(s.key))
    : SCREENS;
  if (selected.length === 0) {
    console.error(`No matching screens for --only=${only?.join(',')}. Valid: ${SCREENS.map((s) => `${s.id}/${s.key}`).join(', ')}`);
    process.exit(2);
  }
  return { outDir, selected };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitReady(httpPort) {
  const url = `http://127.0.0.1:${httpPort}/command?plain=%5BESP800%5D`;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Simulator on port ${httpPort} did not become ready`);
}

async function main() {
  const { outDir, selected } = parseArgs(process.argv.slice(2));
  const want = new Set(selected.map((s) => s.key));

  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) {
    console.error('dist/index.html not found. Run `npx gulp package` first.');
    process.exit(2);
  }

  const httpPort = await freePort();
  const wsPort = await freePort();
  const tmpFiles = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-baselines-'));
  fs.cpSync(path.join(ROOT, 'test_files'), tmpFiles, { recursive: true });
  for (const m of ['mill', 'lathe']) {
    for (const f of ['tools.json', '.sim-tools.json']) {
      fs.rmSync(path.join(tmpFiles, m, 'localfs', f), { force: true });
    }
  }
  fs.mkdirSync(outDir, { recursive: true });

  const python = fs.existsSync(path.join(ROOT, '.venv/bin/python'))
    ? path.join(ROOT, '.venv/bin/python')
    : 'python3';

  const sim = spawn(python, [
    'fluidnc-web-sim.py',
    '--http-port', String(httpPort),
    '--ws-port', String(wsPort),
    '--files', tmpFiles,
  ], { cwd: ROOT, stdio: 'ignore' });

  let browser;
  try {
    await waitReady(httpPort);
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
    await page.goto(`http://127.0.0.1:${httpPort}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#wpos-x', { state: 'visible', timeout: 10000 });
    await page.waitForSelector('.connectingCard', { state: 'hidden', timeout: 10000 }).catch(() => {});
    // Let the initial "Welcome to TouchNC!" toast auto-dismiss (4200 ms) or close it for deterministic captures.
    await page.evaluate(() => {
      document.querySelectorAll('.toastClose, [title="Dismiss"]').forEach((el) => el.click());
    });
    await page.waitForTimeout(300);

    const written = [];
    const save = async (screen) => {
      // Message toasts (e.g. program-check warnings) and tap ripples are transient: keep them out of the baselines.
      await page.evaluate(() => document.querySelectorAll('[title="Dismiss"]').forEach((el) => el.click()));
      await page.waitForTimeout(450);
      const dest = path.join(outDir, screen.file);
      await page.screenshot({ path: dest });
      written.push({ ...screen, path: dest });
    };

    if (want.has('manual') || want.has('numpad')) {
      await page.click('#manual-op-face');
      await page.waitForTimeout(700);
      if (want.has('manual')) await save(SCREENS[0]);
      if (want.has('numpad')) {
        await page.click('#wpos-x');
        await page.waitForSelector('#numWrap', { state: 'visible', timeout: 5000 });
        await page.waitForTimeout(200);
        await save(SCREENS[3]);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(200);
      }
    }

    if (want.has('program')) {
      await page.click('#Program');
      await page.waitForSelector('#open-gcode-file', { state: 'visible', timeout: 5000 });
      await page.click('#open-gcode-file');
      await page.waitForTimeout(400);
      await page.getByText('Portafilter.txt', { exact: true }).click();
      await page.waitForTimeout(1200);
      await save(SCREENS[1]);
    }

    if (want.has('tools')) {
      await page.click('#Tools');
      await page.waitForSelector('#tools-list', { state: 'visible', timeout: 5000 });
      await page.waitForTimeout(400);
      await save(SCREENS[2]);
    }

    if (want.has('settings')) {
      await page.click('#Settings');
      await page.waitForTimeout(500);
      await save(SCREENS[4]);
    }

    for (const w of written) {
      console.log(`${w.id}  ${path.relative(ROOT, w.path)}`);
    }
  } finally {
    if (browser) await browser.close();
    sim.kill('SIGTERM');
    fs.rmSync(tmpFiles, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err?.stack ?? String(err));
  process.exit(1);
});
