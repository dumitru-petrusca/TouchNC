import type {StepModel, StepSource} from '../step/stepModel';
import {
  CamSetup, CamStock, isRoundStock, MAX_TILT_DEG, ORIGIN_XY_OPTIONS, ORIGIN_Z_OPTIONS, OriginXY, OriginZ,
  ROTATION_DEGS, RotationDeg, SetupTilt, STOCK_MODES, STOCK_SHAPES, StockMode, StockShape, TILT_AXES, TiltAxis,
  UP_AXES, UpAxis,
  MAX_SETUPS, wcsForIndex, evaluateSetup, computeBasis, axisVector, stockFromLegacySetupStock, Vec3,
} from './camSetup';
import {sanitizeStoredRefs} from './originRefs';
import {holdingError, sanitizeStoredHolding} from './camHolding';
import {
  CONTOUR_SIDES, ContourSide, CUT_DIRECTIONS, CutDirection, MachiningPlan, OPERATION_TYPES,
  OperationType, PlanOperation, PlanTool,
} from './machiningPlan';
import {stripCamBlock} from './stepCamBlock';

/**
 * Persistence for the last loaded STEP session and validation of stored CAM plans ([R120], [R240]).
 * - Per-file plans live in the `<stem>.touchnc` plan file next to the STEP file (camPlanDoc.ts);
 *   older STEP files may carry a legacy embedded block (camEmbed.ts, [R138]).
 * - The last session (STEP bytes as read plus the latest plan file content) lives in Electron
 *   userData via IPC when available, else browser IndexedDB.
 */

export const SESSION_FLAG_KEY = 'touchnc.cam.hasSession';
const MAX_BROWSER_SESSION_BYTES = 25 * 1024 * 1024;
const IDB_NAME = 'touchnc-cam';
const IDB_STORE = 'session';
const IDB_KEY = 'last';

export interface CamSessionData {
  fileName: string
  source: StepSource
  sourcePath?: string
  sdOrigin?: string
  /** The Dropbox rev the cached bytes were last downloaded or saved as ([R176]). */
  rev?: string
  /** A controller-file or Dropbox save of the plan is still pending ([R141], [R143], [R177]). */
  pendingSave?: boolean
  /** The STEP file as read, with the latest model edit block ([R252]). */
  bytes: Uint8Array
  /** The latest plan file content ([R120], [R240]); absent while the file has no plan. */
  planText?: string
  /** Where the plan is saved (`<stem>.touchnc` or its conflicted copy, [R243]). */
  planPath?: string
  /** The Dropbox rev of the plan file last downloaded or saved ([R176]). */
  planRev?: string
  /** Hash of the plan file content last read or written there; `''` = no file; absent = unknown ([R243]). */
  planKnown?: string
  /** Hash of the STEP file content last read or written there; absent = unknown ([R252]). */
  stepKnown?: string
  /** A save of the STEP file's model edit block is still pending ([R252]). */
  stepPending?: boolean
}

/** The optional plan fields of a stored session, validated. */
function sessionPlanFields(raw: any): Pick<CamSessionData, 'sdOrigin' | 'planText' | 'planPath' | 'planRev' | 'planKnown' | 'stepKnown' | 'stepPending'> {
  return {
    ...(typeof raw?.sdOrigin == 'string' ? {sdOrigin: raw.sdOrigin} : {}),
    ...(typeof raw?.stepKnown == 'string' ? {stepKnown: raw.stepKnown} : {}),
    ...(raw?.stepPending === true ? {stepPending: true} : {}),
    ...(typeof raw?.planText == 'string' ? {planText: raw.planText} : {}),
    ...(typeof raw?.planPath == 'string' && raw.planPath ? {planPath: raw.planPath} : {}),
    ...(typeof raw?.planRev == 'string' && raw.planRev ? {planRev: raw.planRev} : {}),
    ...(typeof raw?.planKnown == 'string' ? {planKnown: raw.planKnown} : {}),
  };
}

const parseSource = (s: unknown): StepSource => (s === 'sd' || s === 'dropbox' ? s : 'local');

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

const finiteNonNeg = (v: unknown, fallback: number): number =>
    typeof v == 'number' && Number.isFinite(v) && v >= 0 && v <= 10000 ? v : fallback;
const optPos = (v: unknown): number | undefined =>
    typeof v == 'number' && Number.isFinite(v) && v > 0 && v <= 10000 ? v : undefined;
const optRange = (v: unknown, min: number, max: number): number | undefined =>
    typeof v == 'number' && Number.isFinite(v) && v >= min && v <= max ? v : undefined;

/** A stored stock object (shared, or a legacy per-setup one without `axis`), sanitised. */
function sanitizeStock(raw: unknown): Omit<CamStock, 'axis'> & { axis?: UpAxis } {
  const rs = (raw && typeof raw == 'object' ? raw : {}) as Record<string, unknown>;
  const shape: StockShape = typeof rs.shape == 'string' && (STOCK_SHAPES as readonly string[]).includes(rs.shape)
      ? rs.shape as StockShape : 'box';
  const mode: StockMode = typeof rs.mode == 'string' && (STOCK_MODES as readonly string[]).includes(rs.mode)
      ? rs.mode as StockMode : 'auto';
  return {
    shape,
    mode,
    ...(typeof rs.axis == 'string' && (UP_AXES as readonly string[]).includes(rs.axis) ? {axis: rs.axis as UpAxis} : {}),
    marginSideMm: finiteNonNeg(rs.marginSideMm, 0),
    marginTopMm: finiteNonNeg(rs.marginTopMm, 0),
    marginBottomMm: finiteNonNeg(rs.marginBottomMm, 0),
    ...(optPos(rs.lengthMm) != undefined ? {lengthMm: optPos(rs.lengthMm)} : {}),
    ...(optPos(rs.widthMm) != undefined ? {widthMm: optPos(rs.widthMm)} : {}),
    ...(optPos(rs.diameterMm) != undefined ? {diameterMm: optPos(rs.diameterMm)} : {}),
    ...(optPos(rs.innerDiameterMm) != undefined ? {innerDiameterMm: optPos(rs.innerDiameterMm)} : {}),
    ...(optPos(rs.heightMm) != undefined ? {heightMm: optPos(rs.heightMm)} : {}),
  };
}

/** The model direction a setup's +Z points along (face normal or axis, after rotation and tilt). */
function setupUpModel(setup: CamSetup, model: StepModel): Vec3 {
  const up: Vec3 = setup.up.kind == 'face'
      ? model.faces[setup.up.faceId - 1]?.normal ?? [0, 0, 1]
      : axisVector(setup.up.axis);
  return computeBasis(up, setup.rotationDeg, setup.tilt)[2];
}

/** A stored setup without stock or origin references (references need the plan stock). */
function sanitizeSetup(raw: unknown, model: StepModel): CamSetup | undefined {
  if (!raw || typeof raw != 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const name = typeof r.name == 'string' ? r.name.trim().slice(0, 60) : '';
  if (!name) return undefined;

  // the stored work offset is ignored; restorePlan assigns it from the setup's position ([R110])
  const wcs = wcsForIndex(0);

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

  // free tilt ([R180]): plans saved before tilt existed, or with an invalid tilt, load untilted
  let tilt: SetupTilt | undefined;
  if (r.tilt && typeof r.tilt == 'object') {
    const t = r.tilt as Record<string, unknown>;
    if (typeof t.axis == 'string' && (TILT_AXES as readonly string[]).includes(t.axis)
        && typeof t.deg == 'number' && Number.isFinite(t.deg) && Math.abs(t.deg) <= MAX_TILT_DEG) {
      tilt = {axis: t.axis as TiltAxis, deg: t.deg};
    }
  }

  let originXY: OriginXY = typeof r.originXY == 'string' && (ORIGIN_XY_OPTIONS as readonly string[]).includes(r.originXY)
      ? r.originXY as OriginXY : 'centre';
  const originZ: OriginZ = typeof r.originZ == 'string' && (ORIGIN_Z_OPTIONS as readonly string[]).includes(r.originZ)
      ? r.originZ as OriginZ : 'stock-top';

  return {name, wcs, up, rotationDeg, ...(tilt ? {tilt} : {}), originXY, originZ};
}

function sanitizeTool(raw: unknown): PlanTool | undefined {
  if (!raw || typeof raw != 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const description = typeof r.description == 'string' ? r.description.trim() : '';
  if (!description) return undefined;
  // Model-local tool ID (`modelNumber`, or legacy `number` migrated on read); holder/stickout are stripped ([R139], [R240]).
  const modelNum = typeof r.modelNumber == 'number' && Number.isInteger(r.modelNumber) && r.modelNumber >= 1
      ? r.modelNumber
      : (typeof r.number == 'number' && Number.isInteger(r.number) && r.number >= 1 ? r.number : undefined);
  return {
    ...(modelNum != undefined ? {modelNumber: modelNum} : {}),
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
        && (r.cutDirection != 'both' || r.type == 'adaptive')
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
    ...(optRange(r.startZ, -10000, 10000) != undefined ? {startZ: optRange(r.startZ, -10000, 10000)} : {}),
    ...(optRange(r.threadPitchMm, 0.1, 25) != undefined ? {threadPitchMm: optRange(r.threadPitchMm, 0.1, 25)} : {}),
    ...(optRange(r.threadMajorDiameterMm, 0.5, 500) != undefined ? {threadMajorDiameterMm: optRange(r.threadMajorDiameterMm, 0.5, 500)} : {}),
    ...(r.threadHand == 'right' || r.threadHand == 'left' ? {threadHand: r.threadHand as 'right' | 'left'} : {}),
    ...(r.threadDirection == 'bottom_up' || r.threadDirection == 'top_down' ? {threadDirection: r.threadDirection as 'bottom_up' | 'top_down'} : {}),
    ...(optRange(r.surfaceAngleDeg, -360, 360) != undefined ? {surfaceAngleDeg: optRange(r.surfaceAngleDeg, -360, 360)} : {}),
    ...(typeof r.keepToolDown == 'boolean' ? {keepToolDown: r.keepToolDown} : {}),
    ...(typeof r.restMachining == 'boolean' ? {restMachining: r.restMachining} : {}),
    ...(typeof r.cornerPeel == 'boolean' ? {cornerPeel: r.cornerPeel} : {}),
    ...(typeof r.finishPass == 'boolean' ? {finishPass: r.finishPass} : {}),
    ...(typeof r.feedOptimize == 'boolean' ? {feedOptimize: r.feedOptimize} : {}),
    ...(r.feedOptTarget == 'median' || r.feedOptTarget == 'p75' ? {feedOptTarget: r.feedOptTarget as 'median' | 'p75'} : {}),
    ...(optRange(r.feedOptTargetW, 0.1, 100000) != undefined ? {feedOptTargetW: optRange(r.feedOptTargetW, 0.1, 100000)} : {}),
    ...(optRange(r.feedOptMinPercent, 5, 100) != undefined ? {feedOptMinPercent: optRange(r.feedOptMinPercent, 5, 100)} : {}),
    ...(optRange(r.feedOptMaxPercent, 100, 300) != undefined ? {feedOptMaxPercent: optRange(r.feedOptMaxPercent, 100, 300)} : {}),
    ...(optRange(r.spindleRpm, 0, 100000) != undefined ? {spindleRpm: optRange(r.spindleRpm, 0, 100000)} : {}),
    ...(optRange(r.feedMmPerMin, 0, 100000) != undefined ? {feedMmPerMin: optRange(r.feedMmPerMin, 0, 100000)} : {}),
    ...(typeof r.notes == 'string' && r.notes.trim() ? {notes: r.notes.trim().slice(0, 500)} : {}),
    ...(sanitizeReview(r.unresolvedRefs) ? {unresolvedRefs: sanitizeReview(r.unresolvedRefs)} : {}),
  };
}

/** Stored references to review ([R246]): up to 50 short labels, or undefined. */
function sanitizeReview(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x == 'string' && x.trim().length > 0)
      .map(x => x.trim().slice(0, 60)).slice(0, 50);
  return out.length ? out : undefined;
}

/**
 * Validates an embedded CAM plan ([R120], [R138]) against the loaded STEP model: invalid setups,
 * faces, edges and IDs are dropped; undefined without a setup.
 */
export function sanitizeStoredPlan(
    raw: unknown,
    rawActiveSetupName: unknown,
    model: StepModel,
): { plan: MachiningPlan, activeSetupName?: string } | undefined {
  if (!raw || typeof raw != 'object') return undefined;
  const rawPlan = raw as Record<string, unknown>;
  if (!Array.isArray(rawPlan.setups) || !Array.isArray(rawPlan.operations)) return undefined;

  let setups: CamSetup[] = [];
  const rawSetups: Record<string, unknown>[] = [];
  const seenNames = new Set<string>();
  for (const s of rawPlan.setups) {
    const clean = sanitizeSetup(s, model);
    if (clean && !seenNames.has(clean.name) && setups.length < MAX_SETUPS) {
      seenNames.add(clean.name);
      setups.push({...clean, wcs: wcsForIndex(setups.length)});
      rawSetups.push(s as Record<string, unknown>);
    }
  }
  if (setups.length == 0) return undefined;

  // the shared stock ([R188]); plans saved with per-setup stock take Setup 1's, converted to model
  // coordinates, and drop the other setups' stock ([R197])
  let stock: CamStock;
  if (rawPlan.stock && typeof rawPlan.stock == 'object') {
    const st = sanitizeStock(rawPlan.stock);
    stock = {...st, axis: st.axis ?? '+Z'};
  } else {
    const {axis: _ignored, ...legacy} = sanitizeStock(rawSetups[0].stock);
    stock = stockFromLegacySetupStock(setups[0], legacy, setupUpModel(setups[0], model));
  }
  if (isRoundStock(stock.shape)) setups = setups.map(s => ({...s, originXY: 'centre'}));
  // origin references ([R183]): dropped when malformed, unknown or unsolvable
  setups = setups.map((s, i) => {
    const originRefs = sanitizeStoredRefs(rawSetups[i].originRefs, model);
    return originRefs && !evaluateSetup({...s, originRefs}, model, stock).originRefError ? {...s, originRefs} : s;
  });
  // workholding ([R191]): absent in older plans; dropped when malformed or no longer fitting the setup
  setups = setups.map((s, i) => {
    const holding = sanitizeStoredHolding(rawSetups[i].holding, model);
    if (!holding) return s;
    const next = {...s, holding};
    return holdingError(next, model, evaluateSetup(next, model, stock)) ? s : next;
  });
  // references lost in a model change ([R246]); attached after the checks above, which they would fail
  setups = setups.map((s, i) => {
    const unresolvedRefs = sanitizeReview(rawSetups[i].unresolvedRefs);
    return unresolvedRefs ? {...s, unresolvedRefs} : s;
  });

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
    ...(typeof rawPlan.stockNote == 'string' && rawPlan.stockNote ? {stockNote: rawPlan.stockNote.slice(0, 120)}
        // plans saved before the shared stock kept a free-text `stock` description
        : typeof rawPlan.stock == 'string' && rawPlan.stock ? {stockNote: rawPlan.stock.slice(0, 120)} : {}),
    ...(typeof rawPlan.notes == 'string' && rawPlan.notes ? {notes: rawPlan.notes.slice(0, 500)} : {}),
    stock,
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
export async function saveLastCamSession(session: CamSessionData): Promise<boolean> {
  const bridge = getSessionBridge();
  if (bridge?.saveSession) {
    setSessionFlag(true);
    try {
      return await bridge.saveSession(session);
    } catch {
      return false;
    }
  }
  if (session.bytes.byteLength > MAX_BROWSER_SESSION_BYTES) return false;
  setSessionFlag(true);
  const db = await openSessionDb();
  if (!db) return false;
  return new Promise<boolean>(resolve => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put({
        fileName: session.fileName,
        source: session.source,
        sourcePath: session.sourcePath,
        ...(session.rev ? {rev: session.rev} : {}),
        pendingSave: session.pendingSave === true,
        bytes: session.bytes,
        ...sessionPlanFields(session),
      }, IDB_KEY);
      tx.oncomplete = () => { db.close(); resolve(true); };
      tx.onerror = () => { db.close(); resolve(false); };
      tx.onabort = () => { db.close(); resolve(false); };
    } catch {
      db.close();
      resolve(false);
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
        source: parseSource(raw.source),
        sourcePath: typeof raw.sourcePath == 'string' ? raw.sourcePath : undefined,
        ...(typeof raw.rev == 'string' && raw.rev ? {rev: raw.rev} : {}),
        pendingSave: raw.pendingSave === true,
        bytes,
        ...sessionPlanFields(raw),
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
          source: parseSource(raw.source),
          sourcePath: typeof raw.sourcePath == 'string' ? raw.sourcePath : undefined,
          ...(typeof raw.rev == 'string' && raw.rev ? {rev: raw.rev} : {}),
          pendingSave: raw.pendingSave === true,
          bytes,
          ...sessionPlanFields(raw),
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
