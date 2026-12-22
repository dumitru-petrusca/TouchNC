import {Browser, test as base, expect, Page} from '@playwright/test';
import {ChildProcess, spawn} from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import {fileURLToPath} from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The UI preferences every test starts with (touchnc.json on the simulated local file system). */
export const PREFERENCES = {
  "Default Tab": "Manual",
  "Feedback": "None",
  "Theme": "Dark",
  "Report Type": "Auto",
  "Report Interval (ms)": 50,
  "Connection Monitoring": "Report",
  "Recover After": 2000,
  "type": "probe",
  "Offset": 0,
  "Feed": 100,
  "Travel": 50,
  "Retract": 10,
  "Rate 1 (%)": 10,
  "Rate 2 (%)": 25,
  "Rate 3 (%)": 50,
  "Rate 4 (%)": 75,
  "Rate 5 (%)": 100,
};

export interface SimState {
  state: string;
  mpos: number[];
  wpos: number[];
  wco: number[];
  wcs: Record<string, number[]>;
  g92: number[];
  tlo: number;
  modal: Record<string, any>;
  tool: number;
  mpg_unlocked: number;
  prb: number[];
  prb_ok: number;
  overrides: number[];
  hold: boolean;
  job: { path: string, percent: number } | null;
  busy: boolean;
  clients: number;
}

/** A running fluidnc-web-sim.py with its own ports and a private copy of test_files. */
export class Simulator {
  readonly url: string;
  private output = '';

  constructor(readonly process: ChildProcess, readonly httpPort: number, readonly files: string) {
    this.url = `http://127.0.0.1:${httpPort}`;
    process.stdout?.on('data', d => this.output += d);
    process.stderr?.on('data', d => this.output += d);
  }

  get log() {
    return this.output;
  }

  /** Runs a command directly on the simulator (bypassing the UI) and returns its text reply. */
  async command(cmd: string): Promise<string> {
    const r = await fetch(`${this.url}/command?plain=${encodeURIComponent(cmd)}`);
    return r.text();
  }

  async state(): Promise<SimState> {
    return (await fetch(`${this.url}/__sim/state`)).json();
  }

  /** Commands the UI sent since the last clearCommands(), status polls excluded. */
  async commands(): Promise<string[]> {
    return (await fetch(`${this.url}/__sim/commands`)).json();
  }

  async clearCommands() {
    await fetch(`${this.url}/__sim/commands`, {method: 'DELETE'});
  }

  async alarm(code = 1) {
    await fetch(`${this.url}/__sim/alarm?code=${code}`, {method: 'POST'});
  }

  async set(params: { speed?: number, probe_z?: number, mpos?: number[] }) {
    const q = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => q.set(k, Array.isArray(v) ? v.join(',') : String(v)));
    await fetch(`${this.url}/__sim/set?${q}`, {method: 'POST'});
  }

  /** Polls the simulator until `check` passes (it should throw/expect otherwise). */
  async waitFor(check: (s: SimState) => void | Promise<void>, timeout = 10_000) {
    await expect.poll(async () => {
      try {
        await check(await this.state());
        return true;
      } catch (e) {
        return String(e);
      }
    }, {timeout}).toBe(true);
  }

  writeFile(fsName: 'sd' | 'localfs', name: string, content: string) {
    const dir = fsName == 'sd' ? path.join(this.files, 'sd') : path.join(this.files, 'mill', 'localfs');
    fs.writeFileSync(path.join(dir, name), content);
  }

  fileExists(fsName: 'sd' | 'localfs', name: string) {
    const dir = fsName == 'sd' ? path.join(this.files, 'sd') : path.join(this.files, 'mill', 'localfs');
    return fs.existsSync(path.join(dir, name));
  }

  async stop() {
    if (this.process.exitCode == null) {
      const exited = new Promise(resolve => this.process.once('exit', resolve));
      this.process.kill('SIGTERM');
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 2000))]);
      if (this.process.exitCode == null) {
        this.process.kill('SIGKILL');
      }
    }
    fs.rmSync(this.files, {recursive: true, force: true});
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

function python(): string {
  if (process.env.E2E_PYTHON) {
    return process.env.E2E_PYTHON;
  }
  const venv = path.join(ROOT, '.venv', 'bin', 'python');
  return fs.existsSync(venv) ? venv : 'python3';
}

export async function startSimulator(options: { speed?: number, args?: string[] } = {}): Promise<Simulator> {
  const files = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-e2e-'));
  fs.cpSync(path.join(ROOT, 'test_files'), files, {recursive: true});
  // a known UI configuration & clean default tool table, whatever the developer's local test_files say
  fs.writeFileSync(path.join(files, 'mill', 'localfs', 'touchnc.json'), JSON.stringify(PREFERENCES, null, 2));
  for (const m of ['mill', 'lathe']) {
    for (const f of ['tools.json', '.sim-tools.json']) {
      fs.rmSync(path.join(files, m, 'localfs', f), {force: true});
    }
  }

  const [httpPort, wsPort] = [await freePort(), await freePort()];
  const proc = spawn(python(), [path.join(ROOT, 'fluidnc-web-sim.py'), '--test-api',
    '--host', '127.0.0.1', '--http-port', String(httpPort), '--ws-port', String(wsPort),
    '--files', files, '--speed', String(options.speed ?? 10), ...(options.args ?? [])],
    {cwd: ROOT, env: {...process.env, PYTHONUNBUFFERED: '1'}});
  const sim = new Simulator(proc, httpPort, files);

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (proc.exitCode != null) {
      throw new Error(`Simulator exited (${proc.exitCode}):\n${sim.log}`);
    }
    try {
      if ((await fetch(`${sim.url}/__sim/state`)).ok) {
        return sim;
      }
    } catch {
      // not listening yet
    }
    await new Promise(r => setTimeout(r, 100));
  }
  await sim.stop();
  throw new Error(`Simulator did not start:\n${sim.log}`);
}

/**
 * Opens the UI and waits until it has connected and drawn the main screen: the UI is built at once on
 * the CAM tab ([R220]) and switches to the Default Tab with the live state when the socket opens.
 */
export async function openUI(page: Page, sim: Simulator) {
  await page.goto(sim.url);
  await expect(page.locator('#active-state')).toBeVisible();
  await expect(page.locator('#active-state')).not.toHaveText('Connecting\u2026');
  await expect.poll(async () => (await sim.state()).clients).toBeGreaterThan(0);
}

/**
 * Reloads the page and waits until it has connected again: TouchNC starts offline on the CAM tab
 * with the machine tabs locked ([R220]), so anything that needs the controller waits for `#Manual`.
 */
export async function reloadUI(page: Page) {
  await page.reload();
  await expect(page.locator('#Manual')).toBeEnabled({timeout: 20_000});
}

type Fixtures = {
  sim: Simulator;
  ui: Page;
};

/** How long a worker waits for Chrome to close before it moves on (see the browser fixture). */
const BROWSER_CLOSE_TIMEOUT_MS = 5_000;

export const test = base.extend<Fixtures, {browser: Browser}>({
  // Replaces Playwright's browser fixture only to bound how long closing it may take. With the installed
  // Chrome (much newer than this Playwright release) browser.close() sometimes never resolves although
  // Chrome has already exited, which left a worker hanging at the end of the run and the run never
  // finished. The browser is launched exactly as the built-in fixture would.
  browser: [async ({playwright, browserName, headless, channel, launchOptions}, use) => {
    const browser = await playwright[browserName].launch({...launchOptions, headless, channel});
    await use(browser);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      browser.close().then(() => false, () => false),
      new Promise<boolean>(resolve => timer = setTimeout(() => resolve(true), BROWSER_CLOSE_TIMEOUT_MS)),
    ]);
    clearTimeout(timer);
    if (timedOut) {
      console.warn(`browser.close() did not finish within ${BROWSER_CLOSE_TIMEOUT_MS} ms; continuing`);
    }
  }, {scope: 'worker', timeout: 30_000}],
  sim: async ({}, use, testInfo) => {
    const sim = await startSimulator();
    await use(sim);
    if (testInfo.status !== testInfo.expectedStatus) {
      await testInfo.attach('simulator.log', {body: sim.log, contentType: 'text/plain'});
    }
    await sim.stop();
  },
  ui: async ({page, sim}, use) => {
    await openUI(page, sim);
    await use(page);
  },
});

export {expect};
