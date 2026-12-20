'use strict';
/**
 * Electron main-process CAM service ([R116], [R133], [C6]): runs scripts/touchnc_cam.py under
 * `freecadcmd` with a per-operation toolpath cache in `<userData>/cam-cache`.
 *
 * Keys are computed here only (sha256 of everything that affects an output): the generator scripts,
 * the FreeCAD executable, the STEP bytes without TouchNC's CAM block ([R137]), the setup payload (without its name), the operation's tool
 * and the operation payload (without `contextOnly`). The Python side reads/writes the entries by key.
 * - every operation (and check) cached: the program is assembled by scripts/touchnc_cam_post.py run
 *   by a plain Python 3 (no FreeCAD); `cacheOnly` requests never go further than this;
 * - otherwise FreeCAD runs once and generates only the missing operations and checks.
 * Identical requests in flight share one run; the cache is capped (least recently used evicted).
 *
 * CommonJS so both main.js (ESM) and the Jest tests can load it.
 */
const {spawn} = require('child_process');
const crypto = require('crypto');
const fs = require('fs/promises');
const {constants: fsConstants} = require('fs');
const os = require('os');
const path = require('path');
const {stripCamBlock} = require('./stepFile.cjs');

const CACHE_VERSION = 1;
const FREECAD_TIMEOUT_MS = 300_000;
const ASSEMBLE_TIMEOUT_MS = 15_000;
const CACHE_MAX_BYTES = 512 * 1024 * 1024;
const CACHE_MAX_FILES = 4000;
const CACHE_KEEP_RECENT_MS = 10 * 60_000;  // never evict entries a running request may still read
const CACHE_KINDS = ['ops', 'gouge', 'leftover'];
const SCRIPT_FILES = ['touchnc_cam.py', 'touchnc_cam_post.py'];

/** JSON with sorted object keys (undefined members dropped), so equal payloads hash equally. */
function stableStringify(v) {
  if (v === null || typeof v != 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(x => (x === undefined ? 'null' : stableStringify(x))).join(',')}]`;
  const keys = Object.keys(v).filter(k => v[k] !== undefined).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
}

function sha256(...parts) {
  const h = crypto.createHash('sha256');
  for (const p of parts) h.update(typeof p == 'string' ? p : Buffer.from(p));
  return h.digest('hex');
}

/**
 * Cache keys of a [C6] request ([R133]):
 * - `ops[id]`: the operation's toolpath, check fields and post blocks;
 * - `gouge[id]`: its gouge result and swept bands (the design part includes every chamfer op of the
 *   request, so their keys are part of it);
 * - `leftover`: the leftover verdicts of the request's ordered operations (+ `planCheck`).
 */
function cacheKeys(req, {scriptHash, freecadId, stepHash}) {
  const {name: _setupName, ...setup} = req.setup || {};
  const tools = new Map((req.tools || []).map(t => [t.number, t]));
  const base = sha256(stableStringify({v: CACHE_VERSION, scriptHash, freecadId, stepHash, setup}));
  const ops = {};
  for (const op of req.operations) {
    const {contextOnly: _ctx, ...payload} = op;
    ops[op.id] = sha256(stableStringify({base, tool: tools.get(op.toolNumber) ?? null, op: payload}));
  }
  const chamfers = req.operations.filter(o => o.type == 'chamfer').map(o => ops[o.id]).sort();
  const gouge = {};
  for (const op of req.operations) {
    gouge[op.id] = sha256(stableStringify({kind: 'gouge', op: ops[op.id], chamfers}));
  }
  const leftover = sha256(stableStringify({
    kind: 'leftover', ops: req.operations.map(o => gouge[o.id]), planCheck: req.planCheck === true,
  }));
  return {ops, gouge, leftover};
}

/** The JSON plan for scripts/touchnc_cam.py / touchnc_cam_post.py ([C6]). */
function buildPlanJson(req, stepPath, cache) {
  return {
    step: stepPath,
    setup: req.setup,
    tools: req.tools || [],
    operations: req.operations,
    gougeCheck: req.gougeCheck === true,
    deviationCheck: req.deviationCheck === true,
    planCheck: req.planCheck === true,
    ...(cache ? {cache} : {}),
  };
}

async function isExecutable(p) {
  try {
    const s = await fs.stat(p);
    if (!s.isFile()) return false;
    await fs.access(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locates the FreeCAD headless CLI (`freecadcmd` / `FreeCADCmd.exe`):
 * 1. `FREECAD_CMD` env var
 * 2. Platform install locations (macOS `/Applications/FreeCAD.app`, Linux `/usr/...`,
 *    Windows `ProgramFiles` / `ProgramFiles(x86)` / `LOCALAPPDATA\Programs` `FreeCAD*` dirs, newest first)
 * 3. `PATH` directories.
 */
async function findFreeCadCmd(opts = {}) {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const check = opts.isExec ?? isExecutable;
  const listDir = opts.readdir ?? (d => fs.readdir(d));
  const pathMod = platform == 'win32' ? path.win32 : path;

  const candidates = [];
  if (env.FREECAD_CMD) candidates.push(env.FREECAD_CMD);
  if (platform == 'win32') {
    const roots = [
      env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files',
      env['ProgramFiles(x86)'],
      env.LOCALAPPDATA ? pathMod.join(env.LOCALAPPDATA, 'Programs') : undefined,
    ].filter(Boolean);
    const seenRoots = new Set();
    for (const root of roots) {
      const key = root.toLowerCase();
      if (seenRoots.has(key)) continue;
      seenRoots.add(key);
      let entries;
      try {
        entries = await listDir(root);
      } catch {
        continue;
      }
      const fcDirs = entries
          .filter(name => /^freecad/i.test(name))
          .sort((a, b) => b.localeCompare(a, undefined, {numeric: true, sensitivity: 'base'}));
      for (const dir of fcDirs) {
        candidates.push(
            pathMod.join(root, dir, 'bin', 'FreeCADCmd.exe'),
            pathMod.join(root, dir, 'bin', 'freecadcmd.exe'),
            pathMod.join(root, dir, 'FreeCADCmd.exe'),
        );
      }
    }
  } else {
    candidates.push(
        '/Applications/FreeCAD.app/Contents/Resources/bin/freecadcmd',
        '/Applications/FreeCAD.app/Contents/MacOS/FreeCADCmd',
        '/usr/bin/freecadcmd',
        '/usr/local/bin/freecadcmd',
        '/opt/homebrew/bin/freecadcmd',
    );
  }
  for (const c of candidates) {
    if (await check(c)) return c;
  }
  const delim = platform == 'win32' ? ';' : ':';
  const pathVal = env.PATH || env.Path || '';
  const bins = platform == 'win32'
      ? ['FreeCADCmd.exe', 'freecadcmd.exe']
      : ['freecadcmd', 'FreeCADCmd'];
  for (const dir of pathVal.split(delim).filter(Boolean)) {
    for (const bin of bins) {
      const full = pathMod.join(dir, bin);
      if (await check(full)) return full;
    }
  }
  return undefined;
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function runProcess(cmd, args, env, timeoutMs) {
  return new Promise(resolve => {
    const child = spawn(cmd, args, {env: {...process.env, ...env}, stdio: ['ignore', 'pipe', 'pipe']});
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', () => {});
    child.stderr.on('data', chunk => {
      if (stderr.length < 16_000) stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', err => {
      clearTimeout(timer);
      resolve({code: -1, stderr: String(err), timedOut: false});
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({code: code ?? -1, stderr, timedOut});
    });
  });
}

/**
 * @param {{cacheDir?: string, scriptDir: string, findFreeCadCmd: () => Promise<string | undefined>,
 *   timeoutMs?: number, maxBytes?: number, maxFiles?: number, findPython?: (cmd: string) => Promise<string | undefined>}} opts
 */
function createCamService(opts) {
  const scriptDir = opts.scriptDir;
  const cacheDir = opts.cacheDir;
  const envTimeoutS = Number(process.env.FREECAD_TIMEOUT_S);
  const timeoutMs = opts.timeoutMs ?? (Number.isFinite(envTimeoutS) && envTimeoutS > 0 ? envTimeoutS * 1000 : FREECAD_TIMEOUT_MS);
  const maxBytes = opts.maxBytes ?? CACHE_MAX_BYTES;
  const maxFiles = opts.maxFiles ?? CACHE_MAX_FILES;
  const inflight = new Map();
  let scriptMemo = {stamp: '', hash: ''};
  let evicting = undefined;

  async function scriptHash() {
    const files = SCRIPT_FILES.map(f => path.join(scriptDir, f));
    const stats = await Promise.all(files.map(f => fs.stat(f)));
    const stamp = stats.map(s => `${s.size}:${s.mtimeMs}`).join('|');
    if (stamp != scriptMemo.stamp) {
      const texts = await Promise.all(files.map(f => fs.readFile(f)));
      scriptMemo = {stamp, hash: sha256(...texts)};
    }
    return scriptMemo.hash;
  }

  async function freecadIdentity(cmd) {
    try {
      const real = await fs.realpath(cmd);
      const s = await fs.stat(real);
      return `${real}|${s.size}|${s.mtimeMs}`;
    } catch {
      return cmd;
    }
  }

  /** A Python 3 for the FreeCAD-free assembler: FreeCAD's own, else python3 on PATH. */
  async function findPython(cmd) {
    if (opts.findPython) return opts.findPython(cmd);
    const dir = path.dirname(cmd);
    const names = process.platform == 'win32' ? ['python.exe', 'python3.exe'] : ['python3', 'python'];
    for (const n of names) {
      const p = path.join(dir, n);
      if (await isExecutable(p)) return p;
    }
    for (const d of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      for (const n of names) {
        const p = path.join(d, n);
        if (await isExecutable(p)) return p;
      }
    }
    return undefined;
  }

  const entryPath = (kind, key, ext = '.json') => path.join(cacheDir, kind, `${key}${ext}`);

  /** Whether every op (and requested check) of the request is already cached. */
  async function fullyCached(req, keys) {
    if (!cacheDir) return false;
    const needGouge = req.gougeCheck === true || req.deviationCheck === true;
    const dev = req.deviationCheck === true;
    const checks = [];
    for (const op of req.operations) {
      checks.push(entryPath('ops', keys.ops[op.id]));
      if (needGouge) checks.push(entryPath('gouge', keys.gouge[op.id]));
    }
    if (dev) checks.push(entryPath('leftover', keys.leftover));
    const found = await Promise.all(checks.map(exists));
    return found.every(Boolean);
  }

  async function runScript(interpreter, script, plan, limitMs) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'touchnc-cam-'));
    try {
      const inPath = path.join(tmpDir, 'plan.json');
      const outPath = path.join(tmpDir, 'result.json');
      let planJson = plan;
      if (plan.stepBytes) {
        const stepPath = path.join(tmpDir, 'part.step');
        await fs.writeFile(stepPath, plan.stepBytes);
        planJson = {...plan.json, step: stepPath};
      } else {
        planJson = plan.json;
      }
      await fs.writeFile(inPath, JSON.stringify(planJson), 'utf8');
      const run = await runProcess(interpreter, [path.join(scriptDir, script)],
          {TOUCHNC_CAM_IN: inPath, TOUCHNC_CAM_OUT: outPath}, limitMs);
      if (run.timedOut) return {timedOut: true, run};
      try {
        return {result: JSON.parse(await fs.readFile(outPath, 'utf8')), run};
      } catch {
        return {run};
      }
    } finally {
      await fs.rm(tmpDir, {recursive: true, force: true}).catch(() => {});
    }
  }

  async function generateUncached(req, cacheOnly) {
    const cmd = await opts.findFreeCadCmd();
    if (!cmd) {
      return cacheOnly ? null : {
        ok: false, gcode: '', operations: [],
        error: 'FreeCAD (freecadcmd) not found. Install FreeCAD 1.0+ or set FREECAD_CMD.',
      };
    }
    const stepBytes = stripCamBlock(Buffer.from(req.stepBytes));  // keys and FreeCAD ignore the plan ([R137])
    const [hash, freecadId] = await Promise.all([scriptHash(), freecadIdentity(cmd)]);
    const keys = cacheKeys(req, {scriptHash: hash, freecadId, stepHash: sha256(stepBytes)});
    const cache = cacheDir ? {dir: cacheDir, ...keys} : undefined;
    const json = buildPlanJson(req, '', cache);

    if (await fullyCached(req, keys)) {
      const py = await findPython(cmd);
      if (py) {
        const out = await runScript(py, 'touchnc_cam_post.py', {json}, ASSEMBLE_TIMEOUT_MS);
        if (out.result && !out.result.cacheMiss && Array.isArray(out.result.operations)) {
          return {...out.result, cached: true};
        }
      }
    }
    if (cacheOnly) return null;

    const out = await runScript(cmd, 'touchnc_cam.py', {json, stepBytes}, timeoutMs);
    scheduleEviction();
    if (out.timedOut) {
      const detail = (out.run?.stderr || '').trim().split('\n').slice(-4).join(' | ');
      return {
        ok: false, gcode: '', operations: [],
        error: `FreeCAD timed out after ${Math.round(timeoutMs / 1000)} s.${detail ? ` (${detail})` : ''}`,
      };
    }
    if (out.result) return out.result;
    const detail = out.run.stderr.trim().split('\n').slice(-4).join(' | ');
    return {
      ok: false, gcode: '', operations: [],
      error: `FreeCAD exited with code ${out.run.code}${detail ? `: ${detail}` : ''}`,
    };
  }

  /**
   * Generates (or assembles from the cache) one [C6] request. With `cacheOnly`, returns the response
   * only when everything is cached (no FreeCAD), else `null`.
   */
  async function generate(req, {cacheOnly = false} = {}) {
    if (!req || !req.stepBytes || !req.setup || !Array.isArray(req.operations)) {
      return cacheOnly ? null : {ok: false, gcode: '', operations: [], error: 'Invalid CAM generation request.'};
    }
    const flightKey = sha256(stableStringify({
      cacheOnly, step: sha256(stripCamBlock(Buffer.from(req.stepBytes))),
      req: {...req, stepBytes: undefined, startSolid: undefined,  // the solid is keyed by setup.startKey ([R201])
        gougeCheck: req.gougeCheck === true,
        deviationCheck: req.deviationCheck === true, planCheck: req.planCheck === true},
    }));
    const running = inflight.get(flightKey);
    if (running) return running;
    const p = generateUncached(req, cacheOnly).finally(() => inflight.delete(flightKey));
    inflight.set(flightKey, p);
    return p;
  }

  /** Deletes the least recently used entries above the size / count cap ([R133]). */
  async function evict() {
    if (!cacheDir) return;
    const files = [];
    for (const kind of CACHE_KINDS) {
      const dir = path.join(cacheDir, kind);
      let names = [];
      try {
        names = await fs.readdir(dir);
      } catch {
        continue;
      }
      for (const n of names) {
        const p = path.join(dir, n);
        try {
          const s = await fs.stat(p);
          if (n.endsWith('.tmp') || n.endsWith('.tmp.npz')) {
            if (Date.now() - s.mtimeMs > CACHE_KEEP_RECENT_MS) await fs.rm(p, {force: true});
            continue;
          }
          files.push({p, size: s.size, mtime: s.mtimeMs});
        } catch {
          // vanished meanwhile
        }
      }
    }
    let total = files.reduce((s, f) => s + f.size, 0);
    let count = files.length;
    if (total <= maxBytes && count <= maxFiles) return;
    files.sort((a, b) => a.mtime - b.mtime);
    const now = Date.now();
    for (const f of files) {
      if (total <= maxBytes * 0.8 && count <= maxFiles * 0.8) break;
      if (now - f.mtime < CACHE_KEEP_RECENT_MS) break;
      await fs.rm(f.p, {force: true}).catch(() => {});
      total -= f.size;
      count--;
    }
  }

  function scheduleEviction() {
    if (evicting || !cacheDir) return;
    evicting = evict().catch(() => {}).finally(() => {
      evicting = undefined;
    });
  }

  return {generate, evict, cacheKeys: (req, ctx) => cacheKeys(req, ctx)};
}

module.exports = {createCamService, cacheKeys, stableStringify, buildPlanJson, findFreeCadCmd, CACHE_VERSION};
