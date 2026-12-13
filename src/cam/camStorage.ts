import type {StepModel} from '../step/stepModel';
import {
  CamSetup, CamStock, isRoundStock, ORIGIN_XY_OPTIONS, ORIGIN_Z_OPTIONS, OriginXY, OriginZ,
  ROTATION_DEGS, RotationDeg, STOCK_MODES, STOCK_SHAPES, StockMode, StockShape, UP_AXES, UpAxis,
  WCS_OPTIONS, WcsName,
} from './camSetup';
import {
  CONTOUR_SIDES, ContourSide, CUT_DIRECTIONS, CutDirection, MachiningPlan, OPERATION_TYPES,
  OperationType, PlanOperation, PlanTool,
} from './machiningPlan';
import {stripCamBlock} from './stepCamBlock';

/**
 * Persistence for CAM setups, operations, and the last loaded STEP session ([R120]).
 * - Per-file plans are embedded in the STEP file ([R136], camEmbed.ts); a copy lives in
 *   localStorage keyed by a fast content fingerprint of the STEP bytes without the CAM block.
 * - Last-session STEP bytes live in Electron userData via IPC when available, else IndexedDB.
 */

export const PLANS_STORAGE_KEY = 'touchnc.cam.plans';
export const SESSION_FLAG_KEY = 'touchnc.cam.hasSession';
export const MAX_SAVED_PLANS = 25;
const MAX_BROWSER_SESSION_BYTES = 25 * 1024 * 1024;
const IDB_NAME = 'touchnc-cam';
const IDB_STORE = 'session';
const IDB_KEY = 'last';

export interface StoredPlanEntry {
  version: 1
  savedAt: number
  fileName: string
  activeSetupName?: string
  plan: MachiningPlan
}

export interface CamSessionData {
  fileName: string
  source: 'local' | 'sd'
  sourcePath?: string
  /** A controller-file save of the plan is still pending ([R141], [R143]). */
  pendingSave?: boolean
  bytes: Uint8Array
}

export interface TouchNcSessionBridge {
  saveSession?: (session: CamSessionData) => Promise<boolean>
  loadSession?: () => Promise<CamSessionData | null>
  clearSession?: () => Promise<boolean>
}

/**
 * Deterministic, synchronous content fingerprint of STEP bytes (no WebCrypto required on LAN HTTP),
 * ignoring TouchNC's CAM block so saving a plan never changes it ([R137]).
 */
export function stepFingerprint(stepBytes: Uint8Array): string {
  const bytes = stripCamBlock(stepBytes);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (b + (i & 0xff)) & 0xff;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `v1:${bytes.length}:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function readPlansMap(): Record<string, StoredPlanEntry> {
  if (typeof localStorage == 'undefined') return {};
  try {
    const raw = localStorage.getItem(PLANS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed == 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writePlansMap(map: Record<string, StoredPlanEntry>) {
  if (typeof localStorage == 'undefined') return;
  const entries = Object.entries(map).sort((a, b) => (b[1]?.savedAt ?? 0) - (a[1]?.savedAt ?? 0));
  const trimmed = entries.slice(0, MAX_SAVED_PLANS);
  while (trimmed.length > 0) {
    try {
      localStorage.setItem(PLANS_STORAGE_KEY, JSON.stringify(Object.fromEntries(trimmed)));
      return;
    } catch {
      trimmed.pop();  // evict oldest entries on QuotaExceededError
    }
  }
  try {
    localStorage.removeItem(PLANS_STORAGE_KEY);
  } catch {
    // ignore storage failures
  }
}

/** Saves the machining plan and active setup for a STEP file fingerprint. */
export function saveModelPlan(
    fingerprint: string,
    fileName: string,
    plan: MachiningPlan,
    activeSetupName?: string,
) {
  if (!fingerprint) return;
  const map = readPlansMap();
  map[fingerprint] = {
    version: 1,
    savedAt: Date.now(),
    fileName,
    activeSetupName,
    plan,
  };
  writePlansMap(map);
}

/** Deletes any saved plan for the given STEP file fingerprint. */
export function deleteModelPlan(fingerprint: string) {
  if (!fingerprint) return;
  const map = readPlansMap();
  if (!(fingerprint in map)) return;
  delete map[fingerprint];
  writePlansMap(map);
}

const finiteNonNeg = (v: unknown, fallback: number): number =>
    typeof v == 'number' && Number.isFinite(v) && v >= 0 && v <= 10000 ? v : fallback;
const optPos = (v: unknown): number | undefined =>
    typeof v == 'number' && Number.isFinite(v) && v > 0 && v <= 10000 ? v : undefined;
const optRange = (v: unknown, min: number, max: number): number | undefined =>
    typeof v == 'number' && Number.isFinite(v) && v >= min && v <= max ? v : undefined;

function sanitizeSetup(raw: unknown, model: StepModel): CamSetup | undefined {
  if (!raw || typeof raw != 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const name = typeof r.name == 'string' ? r.name.trim().slice(0, 60) : '';
  if (!name) return undefined;

  const wcs: WcsName = typeof r.wcs == 'string' && (WCS_OPTIONS as readonly string[]).includes(r.wcs)
      ? r.wcs as WcsName : 'G54';

  let up: CamSetup['up'] = {kind: 'axis', axis: '+Z'};
  if (r.up && typeof r.up == 'object') {
    const u = r.up as Record<string, unknown>;
    if (u.kind == 'axis' && typeof u.axis == 'string' && (UP_AXES as readonly string[]).includes(u.axis)) {
      up = {kind: 'axis', axis: u.axis as UpAxis};
    } else if (u.kind == 'face' && typeof u.faceId == 'number' && Number.isInteger(u.faceId)
        && u.faceId >= 1 && u.faceId <= model.faces.length && model.faces[u.faceId - 1].planar) {
      up = {kind: 'face', faceId: u.faceId};
    }
  }

  const rotationDeg: RotationDeg = typeof r.rotationDeg == 'number'
      && (ROTATION_DEGS as readonly number[]).includes(r.rotationDeg)
      ? r.rotationDeg as RotationDeg : 0;

  const rs = (r.stock && typeof r.stock == 'object' ? r.stock : {}) as Record<string, unknown>;
  const shape: StockShape = typeof rs.shape == 'string' && (STOCK_SHAPES as readonly string[]).includes(rs.shape)
      ? rs.shape as StockShape : 'box';
  const mode: StockMode = typeof rs.mode == 'string' && (STOCK_MODES as readonly string[]).includes(rs.mode)
      ? rs.mode as StockMode : 'auto';
  const stock: CamStock = {
    shape,
    mode,
    marginSideMm: finiteNonNeg(rs.marginSideMm, 0),
    marginTopMm: finiteNonNeg(rs.marginTopMm, 0),
    marginBottomMm: finiteNonNeg(rs.marginBottomMm, 0),
    ...(optPos(rs.lengthMm) != undefined ? {lengthMm: optPos(rs.lengthMm)} : {}),
    ...(optPos(rs.widthMm) != undefined ? {widthMm: optPos(rs.widthMm)} : {}),
    ...(optPos(rs.diameterMm) != undefined ? {diameterMm: optPos(rs.diameterMm)} : {}),
    ...(optPos(rs.innerDiameterMm) != undefined ? {innerDiameterMm: optPos(rs.innerDiameterMm)} : {}),
    ...(optPos(rs.heightMm) != undefined ? {heightMm: optPos(rs.heightMm)} : {}),
  };

  let originXY: OriginXY = typeof r.originXY == 'string' && (ORIGIN_XY_OPTIONS as readonly string[]).includes(r.originXY)
      ? r.originXY as OriginXY : 'centre';
  if (isRoundStock(stock.shape)) {
    originXY = 'centre';
  }
  const originZ: OriginZ = typeof r.originZ == 'string' && (ORIGIN_Z_OPTIONS as readonly string[]).includes(r.originZ)
      ? r.originZ as OriginZ : 'stock-top';

  return {name, wcs, up, rotationDeg, stock, originXY, originZ};
}

function sanitizeTool(raw: unknown): PlanTool | undefined {
  if (!raw || typeof raw != 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const description = typeof r.description == 'string' ? r.description.trim() : '';
  if (!description) return undefined;
  const num = typeof r.number == 'number' && Number.isInteger(r.number) && r.number >= 1 ? r.number : undefined;
  return {
    ...(num != undefined ? {number: num} : {}),
    description,
    ...(optPos(r.diameterMm) != undefined ? {diameterMm: optPos(r.diameterMm)} : {}),
    ...(optPos(r.fluteLengthMm) != undefined ? {fluteLengthMm: optPos(r.fluteLengthMm)} : {}),
    ...(optPos(r.shankDiameterMm) != undefined ? {shankDiameterMm: optPos(r.shankDiameterMm)} : {}),
    ...(typeof r.type == 'string' && r.type ? {type: r.type} : {}),
    ...(optRange(r.cornerRadiusMm, 0, 500) != undefined ? {cornerRadiusMm: optRange(r.cornerRadiusMm, 0, 500)} : {}),
    ...(typeof r.flutes == 'number' && Number.isInteger(r.flutes) && r.flutes >= 1 && r.flutes <= 32 ? {flutes: r.flutes} : {}),
    ...(optRange(r.tipAngleDeg, 0.01, 179.99) != undefined ? {tipAngleDeg: optRange(r.tipAngleDeg, 0.01, 179.99)} : {}),
    ...(optRange(r.taperAngleDeg, 0.01, 89.99) != undefined ? {taperAngleDeg: optRange(r.taperAngleDeg, 0.01, 89.99)} : {}),
    ...(typeof r.material == 'string' && r.material.trim() ? {material: r.material.trim().slice(0, 24)} : {}),
    missing: Boolean(r.missing),
  };
}

function sanitizeOperation(
    raw: unknown,
    model: StepModel,
    setupNames: Set<string>,
    defaultSetupName: string,
    usedIds: Set<number>,
): PlanOperation | undefined {
  if (!raw || typeof raw != 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.id != 'number' || !Number.isInteger(r.id) || r.id < 1 || usedIds.has(r.id)) return undefined;
  if (typeof r.type != 'string' || !OPERATION_TYPES.some(o => o.value == r.type)) return undefined;
  const tool = sanitizeTool(r.tool);
  if (!tool) return undefined;
  const name = typeof r.name == 'string' && r.name.trim() ? r.name.trim().slice(0, 120) : r.type;
  const setup = typeof r.setup == 'string' && setupNames.has(r.setup) ? r.setup : defaultSetupName;

  const filterIds = (v: unknown, max: number): number[] => {
    if (!Array.isArray(v)) return [];
    const seen = new Set<number>();
    const out: number[] = [];
    for (const item of v) {
      if (typeof item == 'number' && Number.isInteger(item) && item >= 1 && item <= max && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  };

  let entryPoint: [number, number] | undefined;
  if (Array.isArray(r.entryPoint) && r.entryPoint.length == 2
      && typeof r.entryPoint[0] == 'number' && Number.isFinite(r.entryPoint[0])
      && typeof r.entryPoint[1] == 'number' && Number.isFinite(r.entryPoint[1])) {
    entryPoint = [r.entryPoint[0], r.entryPoint[1]];
  }
  const entryFaceId = typeof r.entryFaceId == 'number' && Number.isInteger(r.entryFaceId)
      && r.entryFaceId >= 1 && r.entryFaceId <= model.faces.length
      ? r.entryFaceId : undefined;

  usedIds.add(r.id);
  return {
    id: r.id,
    name,
    type: r.type as OperationType,
    setup,
    tool,
    faceIds: filterIds(r.faceIds, model.faces.length),
    edgeIds: filterIds(r.edgeIds, model.edges.length),
    ...(typeof r.side == 'string' && (CONTOUR_SIDES as readonly string[]).includes(r.side) ? {side: r.side as ContourSide} : {}),
    ...(typeof r.cutDirection == 'string' && (CUT_DIRECTIONS as readonly string[]).includes(r.cutDirection)
        ? {cutDirection: r.cutDirection as CutDirection} : {}),
    ...(entryPoint ? {entryPoint} : {}),
    ...(entryFaceId != undefined ? {entryFaceId} : {}),
    ...(optRange(r.depthMm, 0, 10000) != undefined ? {depthMm: optRange(r.depthMm, 0, 10000)} : {}),
    ...(optRange(r.stepdownMm, 0, 1000) != undefined ? {stepdownMm: optRange(r.stepdownMm, 0, 1000)} : {}),
    ...(optRange(r.stepoverPercent, 1, 100) != undefined ? {stepoverPercent: optRange(r.stepoverPercent, 1, 100)} : {}),
    ...(optRange(r.stockToLeaveMm, 0, 100) != undefined ? {stockToLeaveMm: optRange(r.stockToLeaveMm, 0, 100)} : {}),
    ...(optRange(r.toleranceMm, 0.001, 5) != undefined ? {toleranceMm: optRange(r.toleranceMm, 0.001, 5)} : {}),
    ...(optRange(r.chamferWidthMm, 0.01, 100) != undefined ? {chamferWidthMm: optRange(r.chamferWidthMm, 0.01, 100)} : {}),
    ...(optRange(r.extraDepthMm, 0, 10) != undefined ? {extraDepthMm: optRange(r.extraDepthMm, 0, 10)} : {}),
    ...(optRange(r.peckDepthMm, 0.05, 1000) != undefined ? {peckDepthMm: optRange(r.peckDepthMm, 0.05, 1000)} : {}),
    ...(typeof r.keepToolDown == 'boolean' ? {keepToolDown: r.keepToolDown} : {}),
    ...(optRange(r.spindleRpm, 0, 100000) != undefined ? {spindleRpm: optRange(r.spindleRpm, 0, 100000)} : {}),
    ...(optRange(r.feedMmPerMin, 0, 100000) != undefined ? {feedMmPerMin: optRange(r.feedMmPerMin, 0, 100000)} : {}),
    ...(typeof r.notes == 'string' && r.notes.trim() ? {notes: r.notes.trim().slice(0, 500)} : {}),
  };
}

/** Loads and validates a previously saved plan for `fingerprint` against the loaded STEP model. */
export function loadModelPlan(
    fingerprint: string,
    model: StepModel,
): { plan: MachiningPlan, activeSetupName?: string } | undefined {
  const entry = readPlansMap()[fingerprint];
  if (!entry) return undefined;
  return sanitizeStoredPlan(entry.plan, entry.activeSetupName, model);
}

/**
 * Validates a stored plan (localStorage entry or embedded CAM block, [R120], [R138]) against the
 * loaded STEP model: invalid setups, faces, edges and IDs are dropped; undefined without a setup.
 */
export function sanitizeStoredPlan(
    raw: unknown,
    rawActiveSetupName: unknown,
    model: StepModel,
): { plan: MachiningPlan, activeSetupName?: string } | undefined {
  if (!raw || typeof raw != 'object') return undefined;
  const rawPlan = raw as Record<string, unknown>;
  if (!Array.isArray(rawPlan.setups) || !Array.isArray(rawPlan.operations)) return undefined;

  const setups: CamSetup[] = [];
  const seenNames = new Set<string>();
  for (const s of rawPlan.setups) {
    const clean = sanitizeSetup(s, model);
    if (clean && !seenNames.has(clean.name)) {
      seenNames.add(clean.name);
      setups.push(clean);
    }
  }
  if (setups.length == 0) return undefined;

  const usedOpIds = new Set<number>();
  const operations: PlanOperation[] = [];
  for (const op of rawPlan.operations) {
    const clean = sanitizeOperation(op, model, seenNames, setups[0].name, usedOpIds);
    if (clean) operations.push(clean);
  }
  const maxId = operations.reduce((m, o) => Math.max(m, o.id), 0);
  const rawNext = typeof rawPlan.nextId == 'number' && Number.isInteger(rawPlan.nextId) ? rawPlan.nextId : 1;

  const plan: MachiningPlan = {
    name: typeof rawPlan.name == 'string' ? rawPlan.name.slice(0, 120) : '',
    ...(typeof rawPlan.material == 'string' && rawPlan.material ? {material: rawPlan.material.slice(0, 120)} : {}),
    ...(typeof rawPlan.stock == 'string' && rawPlan.stock ? {stock: rawPlan.stock.slice(0, 120)} : {}),
    ...(typeof rawPlan.notes == 'string' && rawPlan.notes ? {notes: rawPlan.notes.slice(0, 500)} : {}),
    setups,
    operations,
    nextId: Math.max(rawNext, maxId + 1, 1),
  };
  const activeSetupName = typeof rawActiveSetupName == 'string' && seenNames.has(rawActiveSetupName)
      ? rawActiveSetupName : setups[0].name;
  return {plan, activeSetupName};
}

// ---- Last-session STEP file storage (Electron userData IPC or browser IndexedDB)

function getSessionBridge(): TouchNcSessionBridge | undefined {
  const g = typeof window != 'undefined' ? (window as any).touchncCam : undefined;
  return g && typeof g.loadSession == 'function' ? g as TouchNcSessionBridge : undefined;
}

function openSessionDb(): Promise<IDBDatabase | undefined> {
  if (typeof indexedDB == 'undefined') return Promise.resolve(undefined);
  return new Promise(resolve => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

function toUint8Array(v: unknown): Uint8Array | undefined {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return undefined;
}

function setSessionFlag(active: boolean) {
  if (typeof localStorage == 'undefined') return;
  try {
    if (active) {
      localStorage.setItem(SESSION_FLAG_KEY, '1');
    } else {
      localStorage.removeItem(SESSION_FLAG_KEY);
    }
  } catch {
    // ignore storage failures
  }
}

function hasSessionFlag(): boolean {
  if (typeof localStorage == 'undefined') return true;
  try {
    return localStorage.getItem(SESSION_FLAG_KEY) == '1';
  } catch {
    return false;
  }
}

/** Saves the last opened STEP file so TouchNC can restore it on the next restart. */
export async function saveLastCamSession(session: CamSessionData): Promise<void> {
  const bridge = getSessionBridge();
  if (bridge?.saveSession) {
    setSessionFlag(true);
    try {
      await bridge.saveSession(session);
    } catch {
      // ignore disk errors
    }
    return;
  }
  if (session.bytes.byteLength > MAX_BROWSER_SESSION_BYTES) return;
  setSessionFlag(true);
  const db = await openSessionDb();
  if (!db) return;
  await new Promise<void>(resolve => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put({
        fileName: session.fileName,
        source: session.source,
        sourcePath: session.sourcePath,
        pendingSave: session.pendingSave === true,
        bytes: session.bytes,
      }, IDB_KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); resolve(); };
    } catch {
      db.close();
      resolve();
    }
  });
}

/** Loads the last opened STEP session if one was saved, else undefined. */
export async function loadLastCamSession(): Promise<CamSessionData | undefined> {
  if (!hasSessionFlag()) return undefined;
  const bridge = getSessionBridge();
  if (bridge?.loadSession) {
    try {
      const raw = await bridge.loadSession();
      if (!raw || typeof raw.fileName != 'string') return undefined;
      const bytes = toUint8Array(raw.bytes);
      if (!bytes || bytes.byteLength == 0) return undefined;
      return {
        fileName: raw.fileName,
        source: raw.source == 'sd' ? 'sd' : 'local',
        sourcePath: typeof raw.sourcePath == 'string' ? raw.sourcePath : undefined,
        pendingSave: raw.pendingSave === true,
        bytes,
      };
    } catch {
      return undefined;
    }
  }
  const db = await openSessionDb();
  if (!db) return undefined;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
      req.onsuccess = () => {
        db.close();
        const raw = req.result;
        if (!raw || typeof raw.fileName != 'string') {
          resolve(undefined);
          return;
        }
        const bytes = toUint8Array(raw.bytes);
        if (!bytes || bytes.byteLength == 0) {
          resolve(undefined);
          return;
        }
        resolve({
          fileName: raw.fileName,
          source: raw.source == 'sd' ? 'sd' : 'local',
          sourcePath: typeof raw.sourcePath == 'string' ? raw.sourcePath : undefined,
          pendingSave: raw.pendingSave === true,
          bytes,
        });
      };
      req.onerror = () => { db.close(); resolve(undefined); };
    } catch {
      db.close();
      resolve(undefined);
    }
  });
}

/** Clears the saved last-session STEP file (called when the user taps Clear). */
export async function clearLastCamSession(): Promise<void> {
  setSessionFlag(false);
  const bridge = getSessionBridge();
  if (bridge?.clearSession) {
    try {
      await bridge.clearSession();
    } catch {
      // ignore disk errors
    }
    return;
  }
  const db = await openSessionDb();
  if (!db) return;
  await new Promise<void>(resolve => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(IDB_KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); resolve(); };
    } catch {
      db.close();
      resolve();
    }
  });
}
