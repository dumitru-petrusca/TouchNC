import type {StepModel} from '../step/stepModel';
import type {MachiningPlan, PlanTool, ToolDiffField, ToolGeometryDiff} from './machiningPlan';
import {sanitizeStoredPlan} from './camStorage';
import {camBlockJson, CAM_BLOCK_VERSION, embedCamBlock, encodeCamJson} from './stepCamBlock';
import type {ToolParams} from '../machine/tools';

/**
 * Model-local tool definitions, geometric matching against the global TouchNC tool table
 * ([R139], [R268], [R240], [C7]), and legacy STEP CAM block reading ([R138]).
 *
 * Each model/plan owns its own cutting-geometry tool specs (no global slot binding, no holder,
 * no stickout, no zeroing). At load time and whenever the global tool table changes, each model
 * tool is matched geometrically to a global `T1`–`T15` slot without modifying the global table.
 */

export const CAM_DOC_FORMAT = 'touchnc-cam';
const TOOL_SLOTS = 15;
const DIA_TOL_MM = 1e-3;
const TAPER_TOL_DEG = 1e-2;
const TIP_TOL_DEG = 0.1;

/** Cutting geometry of a model-owned tool (no global slot, holder, stickout, or zeroing). */
export interface ModelTool {
  /** Model-local tool ID (1, 2, 3, ...), independent of the global tool table slots. */
  number: number
  name: string
  type?: string
  diameterMm?: number
  fluteLengthMm?: number
  shankDiameterMm?: number
  cornerRadiusMm?: number
  flutes?: number
  tipAngleDeg?: number
  taperAngleDeg?: number
  material?: string
}

/** Backwards-compatible alias for ModelTool. */
export type EmbeddedTool = ModelTool;

export interface CamDocument {
  format: typeof CAM_DOC_FORMAT
  version: number
  fileName: string
  activeSetupName?: string
  plan: MachiningPlan
  tools: ModelTool[]
}

/** What the CAM code needs from the global tool table (`machine/tools.ts` in the app). */
export interface ToolTableView {
  /** Whether slot n holds no tool (no name, no geometry). */
  isEmpty(n: number): boolean
  /** Slot n's name (custom name, else a name from its geometry). */
  name(n: number): string
  /** Slot n's effective [R122] parameters (tools.json, else parsed from the name). */
  params(n: number): ToolParams
  /** Optional: whether slot n has a measured Z length offset (preferred when ranking ties). */
  isMeasured?(n: number): boolean
}

/** Cutting-geometry keys stored on model tools (strictly excludes holderId and stickoutMm). */
export const MODEL_TOOL_KEYS: (keyof ModelTool)[] = [
  'type', 'diameterMm', 'fluteLengthMm', 'shankDiameterMm', 'cornerRadiusMm', 'flutes',
  'tipAngleDeg', 'taperAngleDeg', 'material',
];

const GEOMETRY_KEYS: (keyof ToolParams)[] = [
  'type', 'diameterMm', 'fluteLengthMm', 'shankDiameterMm', 'cornerRadiusMm', 'flutes',
  'tipAngleDeg', 'taperAngleDeg',
];

/** Extracts only cutting geometry + optional material (never holderId or stickoutMm). */
export function pickModelToolParams(src: Partial<ToolParams> | undefined): ToolParams {
  const out: ToolParams = {};
  if (!src) return out;
  for (const k of MODEL_TOOL_KEYS) {
    const v = (src as Record<string, unknown>)[k];
    if (v != undefined && v !== '') (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

/** Canonical dedup key for a model tool's cutting geometry. */
function modelToolKey(t: Partial<ModelTool> & { name?: string }): string {
  const n = (v: number | undefined, d: number) => v != undefined && Number.isFinite(v) ? v.toFixed(d) : '';
  const type = (t.type ?? 'FLAT').trim().toUpperCase();
  const base = [
    type,
    n(t.diameterMm, 4),
    n(t.fluteLengthMm, 3),
    n(t.shankDiameterMm, 3),
    n(t.cornerRadiusMm, 3),
    t.flutes != undefined ? String(t.flutes) : '',
    n(t.tipAngleDeg, 2),
    n(t.taperAngleDeg, 2),
    (t.material ?? '').trim().toLowerCase(),
  ].join('|');
  // Undimensioned legacy tools (e.g. "Reference endmill") distinguish by name too.
  return t.diameterMm == undefined ? `${base}|${(t.name ?? '').trim().toLowerCase()}` : base;
}

/**
 * Extracts deduplicated model-local tools (cutting geometry only, sequential `number` 1..k)
 * from a plan's operations and strips runtime global-binding fields (`number`, `holderId`,
 * `stickoutMm`, `boundName`, `boundParams`, `matchStatus`, `matchDiffs`) for storage ([R240], [C7]).
 */
export function stripPlanForStorage(
    plan: MachiningPlan,
    legacyTools?: ModelTool[],
): { plan: MachiningPlan, tools: ModelTool[] } {
  const legacyByNum = new Map<number, ModelTool>();
  for (const t of legacyTools ?? []) legacyByNum.set(t.number, t);

  const keyToNum = new Map<string, number>();
  const tools: ModelTool[] = [];

  const cleanOps = plan.operations.map(op => {
    const legacyId = op.tool.modelNumber ?? op.tool.number;
    const legacy = legacyId != undefined ? legacyByNum.get(legacyId) : undefined;
    // Merge model tool fields (op's own cutting geometry wins over legacy fallback; never holder/stickout).
    const params: ToolParams = {
      ...pickModelToolParams(legacy),
      ...pickModelToolParams(op.tool),
    };
    const name = (op.tool.description || legacy?.name || 'Tool').trim().slice(0, 31);
    const key = modelToolKey({...params, name});
    let modelNum = keyToNum.get(key);
    if (modelNum == undefined) {
      modelNum = tools.length + 1;
      keyToNum.set(key, modelNum);
      tools.push({number: modelNum, name, ...params});
    }
    const cleanTool: PlanTool = {
      modelNumber: modelNum,
      description: name,
      ...params,
      missing: false,
    };
    return {...op, tool: cleanTool};
  });

  return {
    plan: {...plan, operations: cleanOps},
    tools,
  };
}

/** Every distinct model-local tool the plan's operations use, cutting geometry only ([R240]). */
export function modelToolsFor(plan: MachiningPlan, legacyTools?: ModelTool[]): ModelTool[] {
  return stripPlanForStorage(plan, legacyTools).tools;
}

/**
 * Legacy helper alias returning model tools (cutting geometry only, never holderId/stickoutMm).
 * The optional `table` parameter is ignored because model tools own only their cutting geometry.
 */
export function embeddedToolsFor(plan: MachiningPlan, _table?: ToolTableView): ModelTool[] {
  return modelToolsFor(plan);
}

export function buildCamDocument(
    plan: MachiningPlan,
    activeSetupName: string | undefined,
    fileName: string,
    tools?: ModelTool[],
): CamDocument {
  const stripped = stripPlanForStorage(plan, tools);
  const storedTools = stripped.tools.length > 0
      ? stripped.tools
      : (tools ?? []).map(t => ({number: t.number, name: t.name, ...pickModelToolParams(t)}));
  return {
    format: CAM_DOC_FORMAT,
    version: CAM_BLOCK_VERSION,
    fileName,
    ...(activeSetupName ? {activeSetupName} : {}),
    plan: stripped.plan,
    tools: storedTools,
  };
}

/** The STEP bytes (any block replaced) with `doc` as their CAM block ([R136]). */
export function embedCamDocument(stepBytes: Uint8Array, doc: CamDocument): Uint8Array {
  return embedCamBlock(stepBytes, encodeCamJson(doc));
}

/** Sanitizes a stored model tool, keeping only cutting geometry + optional material (strips holder/stickout). */
export function sanitizeEmbeddedTool(raw: unknown): ModelTool | undefined {
  if (!raw || typeof raw != 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const n = r.number;
  if (typeof n != 'number' || !Number.isInteger(n) || n < 1 || n > 999) return undefined;
  const name = typeof r.name == 'string' ? r.name.trim().slice(0, 31) : '';
  if (!name) return undefined;
  const params: ToolParams = {};
  if (typeof r.type == 'string' && r.type.trim()) params.type = r.type.trim().toUpperCase().slice(0, 24);
  const pos = (v: unknown, max: number) => (typeof v == 'number' && Number.isFinite(v) && v > 0 && v <= max ? v : undefined);
  const set = <K extends keyof ToolParams>(k: K, v: ToolParams[K] | undefined) => {
    if (v != undefined) params[k] = v;
  };
  set('diameterMm', pos(r.diameterMm, 1000));
  set('fluteLengthMm', pos(r.fluteLengthMm, 1000));
  set('shankDiameterMm', pos(r.shankDiameterMm, 1000));
  set('cornerRadiusMm', typeof r.cornerRadiusMm == 'number' && Number.isFinite(r.cornerRadiusMm)
      && r.cornerRadiusMm >= 0 && r.cornerRadiusMm <= 500 ? r.cornerRadiusMm : undefined);
  set('flutes', typeof r.flutes == 'number' && Number.isInteger(r.flutes) && r.flutes >= 1 && r.flutes <= 32 ? r.flutes : undefined);
  set('tipAngleDeg', typeof r.tipAngleDeg == 'number' && r.tipAngleDeg > 0 && r.tipAngleDeg < 180 ? r.tipAngleDeg : undefined);
  set('taperAngleDeg', typeof r.taperAngleDeg == 'number' && r.taperAngleDeg > 0 && r.taperAngleDeg < 90 ? r.taperAngleDeg : undefined);
  if (typeof r.material == 'string' && r.material.trim()) params.material = r.material.trim().slice(0, 24);
  // holderId and stickoutMm are intentionally NOT kept on model tools ([R139], [R240]).
  return {number: n, name, ...params};
}

export type EmbeddedPlanResult =
    | { status: 'none' }
    | { status: 'invalid', reason: string }
    | { status: 'ok', plan: MachiningPlan, activeSetupName?: string, tools: ModelTool[] };

/** Reads and validates the CAM block of `stepBytes` against the loaded model ([R138]). */
export function readEmbeddedPlan(stepBytes: Uint8Array, model: StepModel): EmbeddedPlanResult {
  const block = camBlockJson(stepBytes);
  if (!block) return {status: 'none'};
  if (block.version != CAM_BLOCK_VERSION) return {status: 'invalid', reason: `unsupported version ${block.version}`};
  let doc: unknown;
  try {
    doc = JSON.parse(block.json);
  } catch (e) {
    return {status: 'invalid', reason: `bad JSON (${e instanceof Error ? e.message : e})`};
  }
  if (!doc || typeof doc != 'object' || Array.isArray(doc)) return {status: 'invalid', reason: 'not an object'};
  const d = doc as Record<string, unknown>;
  if (d.format != CAM_DOC_FORMAT || d.version != CAM_BLOCK_VERSION) {
    return {status: 'invalid', reason: 'wrong format or version'};
  }
  const restored = sanitizeStoredPlan(d.plan, d.activeSetupName, model);
  if (!restored) return {status: 'invalid', reason: 'no valid setup'};
  const tools: ModelTool[] = [];
  const seen = new Set<number>();
  for (const raw of Array.isArray(d.tools) ? d.tools : []) {
    const t = sanitizeEmbeddedTool(raw);
    if (t && !seen.has(t.number)) {
      seen.add(t.number);
      tools.push(t);
    }
  }
  return {status: 'ok', plan: restored.plan, activeSetupName: restored.activeSetupName, tools};
}

const sameValue = (a: unknown, b: unknown) =>
    (typeof a == 'number' && typeof b == 'number') ? Math.abs(a - b) <= 1e-4 : a === b;

/** Whether two tools have identical cutting geometry (names, material and holder setup ignored). */
export function sameToolGeometry(a: ToolParams, b: ToolParams): boolean {
  return GEOMETRY_KEYS.every(k => sameValue(a[k] ?? undefined, b[k] ?? undefined));
}

/**
 * Effective geometric shape family ([R139]):
 * - `FLAT` and `BULL` with `cornerRadiusMm < diameterMm / 2 - 0.001` share `FLAT_BULL` so a
 *   corner-radius difference is a partial match.
 * - Any `FLAT`/`BULL` tool whose `cornerRadiusMm >= diameterMm / 2 - 0.001` is full-radius (`BALL`)
 *   and never matches a flat or partial-radius bullnose endmill.
 * - `TAPER_FLAT` / `TAPER_BULL` vs `TAPER_BALL` follow the same rule.
 */
export function effectiveShapeFamily(p: ToolParams): string {
  const raw = (p.type ?? 'FLAT').trim().toUpperCase();
  const d = p.diameterMm;
  const cr = p.cornerRadiusMm;
  const isFullRadius = d != undefined && d > 0 && cr != undefined && cr >= d / 2 - DIA_TOL_MM;
  if (raw == 'BALL' || ((raw == 'FLAT' || raw == 'BULL') && isFullRadius)) return 'BALL';
  if (raw == 'FLAT' || raw == 'BULL') return 'FLAT_BULL';
  if (raw == 'TAPER_BALL' || ((raw == 'TAPER_FLAT' || raw == 'TAPER_BULL') && isFullRadius)) return 'TAPER_BALL';
  if (raw == 'TAPER_FLAT' || raw == 'TAPER_BULL') return 'TAPER_FLAT_BULL';
  return raw;
}

/**
 * Compares one model tool against one global tool-table entry ([R139]).
 * Returns `undefined` when exact fields (`type` family, `diameterMm`, `taperAngleDeg`, and
 * `tipAngleDeg` when both specify it) do not match; otherwise returns the list of partial-match
 * differences (`fluteLengthMm`, `shankDiameterMm`, `cornerRadiusMm`, `flutes`, optional `tipAngleDeg`).
 */
const isProbeToolParams = (p: ToolParams | undefined): boolean =>
    (p?.type ?? '').trim().toUpperCase() == 'PROBE';

export function matchToolGeometry(
    model: ModelTool,
    tableName: string,
    tableParams: ToolParams,
): ToolGeometryDiff[] | undefined {
  if (isProbeToolParams(model) || isProbeToolParams(tableParams)) return undefined;
  const mFamily = effectiveShapeFamily(model);
  const tFamily = effectiveShapeFamily(tableParams);
  if (mFamily != tFamily) return undefined;

  // Exact diameter match (undimensioned legacy tools only match same-name undimensioned slots).
  if (model.diameterMm != undefined) {
    if (tableParams.diameterMm == undefined || Math.abs(model.diameterMm - tableParams.diameterMm) > DIA_TOL_MM) {
      return undefined;
    }
  } else {
    if (tableParams.diameterMm != undefined) return undefined;
    if (model.name.trim().toLowerCase() != tableName.trim().toLowerCase()) return undefined;
  }

  // Exact taper angle match (0 / undefined means untapered).
  const mTaper = model.taperAngleDeg ?? 0;
  const tTaper = tableParams.taperAngleDeg ?? 0;
  if (Math.abs(mTaper - tTaper) > TAPER_TOL_DEG) return undefined;

  // Tip angle: exact when both specify it (CHAMFER without angle defaults to 90° per [R131]).
  const rawType = (model.type ?? 'FLAT').trim().toUpperCase();
  const mTip = model.tipAngleDeg;
  const tTip = tableParams.tipAngleDeg ?? (rawType == 'CHAMFER' && mTip == 90 ? 90 : undefined);
  const diffs: ToolGeometryDiff[] = [];
  if (mTip != undefined && tTip != undefined) {
    if (Math.abs(mTip - tTip) > TIP_TOL_DEG) return undefined;
  } else if (mTip != undefined && tTip == undefined) {
    diffs.push({field: 'tipAngleDeg', modelValue: mTip, tableValue: undefined});
  }

  // Partial-match fields: cornerRadiusMm (not for full-radius BALL/TAPER_BALL), fluteLengthMm, shankDiameterMm, flutes.
  if (mFamily != 'BALL' && mFamily != 'TAPER_BALL'
      && (mFamily == 'FLAT_BULL' || mFamily == 'TAPER_FLAT_BULL'
          || model.cornerRadiusMm != undefined || tableParams.cornerRadiusMm != undefined)) {
    const mCr = model.cornerRadiusMm ?? 0;
    const tCr = tableParams.cornerRadiusMm ?? 0;
    if (Math.abs(mCr - tCr) > DIA_TOL_MM) {
      diffs.push({field: 'cornerRadiusMm', modelValue: mCr, tableValue: tCr});
    }
  }

  if (model.fluteLengthMm != undefined) {
    if (tableParams.fluteLengthMm == undefined || Math.abs(model.fluteLengthMm - tableParams.fluteLengthMm) > DIA_TOL_MM) {
      diffs.push({field: 'fluteLengthMm', modelValue: model.fluteLengthMm, tableValue: tableParams.fluteLengthMm});
    }
  }

  if (model.shankDiameterMm != undefined) {
    if (tableParams.shankDiameterMm == undefined || Math.abs(model.shankDiameterMm - tableParams.shankDiameterMm) > DIA_TOL_MM) {
      diffs.push({field: 'shankDiameterMm', modelValue: model.shankDiameterMm, tableValue: tableParams.shankDiameterMm});
    }
  }

  if (model.flutes != undefined) {
    if (tableParams.flutes !== model.flutes) {
      diffs.push({field: 'flutes', modelValue: model.flutes, tableValue: tableParams.flutes});
    }
  }

  return diffs;
}

export interface ClosestTableTool {
  slot: number
  tableName: string
  tableParams: ToolParams
}

export type ModelToolMatch =
    | {
        status: 'exact'
        tool: ModelTool
        slot: number
        tableName: string
        tableParams: ToolParams
        diffs: ToolGeometryDiff[]
      }
    | {
        status: 'partial'
        tool: ModelTool
        slot: number
        tableName: string
        tableParams: ToolParams
        diffs: ToolGeometryDiff[]
      }
    | {
        status: 'missing'
        tool: ModelTool
        diffs: ToolGeometryDiff[]
        /** Lowest free global slot (1..15) not already assigned to an earlier missing tool. */
        freeSlot?: number
        /** Closest compatible global tool in `T1`–`T15` (same shape family, nearest angle/diameter). */
        closest?: ClosestTableTool
      };

const POINTED_FAMILIES = new Set(['CHAMFER', 'V', 'SPOT_DRILL', 'COUNTER']);

/**
 * Finds the closest compatible tool in the global tool table for an unmatched model tool ([R139]).
 * Requires the same effective shape family (or both in the pointed chamfer/V/spot/countersink set,
 * penalized below exact family) and ranks by: family match, smallest taper/tip angle diff, closest
 * diameter (preferring smaller on tie), adequate flute length, measured status, lowest slot.
 */
export function findClosestTableTool(model: ModelTool, table: ToolTableView): ClosestTableTool | undefined {
  const mFamily = effectiveShapeFamily(model);
  const mTaper = model.taperAngleDeg ?? 0;
  const mRawType = (model.type ?? 'FLAT').trim().toUpperCase();
  const mTip = model.tipAngleDeg ?? (mRawType == 'CHAMFER' ? 90 : undefined);

  let best: {
    slot: number
    tableName: string
    tableParams: ToolParams
    familyPenalty: number
    angleDiff: number
    missingDia: number
    diaDiff: number
    largerDia: number
    shortFlute: number
    unmeasured: number
  } | undefined;

  for (let slot = 1; slot <= TOOL_SLOTS; slot++) {
    if (table.isEmpty(slot)) continue;
    const tableName = table.name(slot);
    const tableParams = table.params(slot);
    if (isProbeToolParams(tableParams)) continue;
    const tFamily = effectiveShapeFamily(tableParams);
    let familyPenalty: number;
    if (mFamily == tFamily) {
      familyPenalty = 0;
    } else if (POINTED_FAMILIES.has(mFamily) && POINTED_FAMILIES.has(tFamily)) {
      familyPenalty = 1;
    } else {
      continue;
    }

    const tTaper = tableParams.taperAngleDeg ?? 0;
    const tRawType = (tableParams.type ?? 'FLAT').trim().toUpperCase();
    const tTip = tableParams.tipAngleDeg ?? (tRawType == 'CHAMFER' ? 90 : undefined);
    const tipDiff = (mTip != undefined && tTip != undefined) ? Math.abs(tTip - mTip) : 0;
    const angleDiff = Math.abs(tTaper - mTaper) + tipDiff;

    const missingDia = (model.diameterMm != undefined && tableParams.diameterMm == undefined) ? 1 : 0;
    const diaDiff = (model.diameterMm != undefined && tableParams.diameterMm != undefined)
        ? Math.abs(tableParams.diameterMm - model.diameterMm)
        : 0;
    const largerDia = (model.diameterMm != undefined && tableParams.diameterMm != undefined
        && tableParams.diameterMm > model.diameterMm + DIA_TOL_MM) ? 1 : 0;
    const shortFlute = (model.fluteLengthMm != undefined && tableParams.fluteLengthMm != undefined
        && tableParams.fluteLengthMm < model.fluteLengthMm - DIA_TOL_MM) ? 1 : 0;
    const unmeasured = table.isMeasured?.(slot) ? 0 : 1;

    const better = !best
        || familyPenalty < best.familyPenalty
        || (familyPenalty == best.familyPenalty && Math.abs(angleDiff - best.angleDiff) > 1e-4 && angleDiff < best.angleDiff)
        || (familyPenalty == best.familyPenalty && Math.abs(angleDiff - best.angleDiff) <= 1e-4 && (
            missingDia < best.missingDia
            || (missingDia == best.missingDia && Math.abs(diaDiff - best.diaDiff) > 1e-4 && diaDiff < best.diaDiff)
            || (missingDia == best.missingDia && Math.abs(diaDiff - best.diaDiff) <= 1e-4 && (
                largerDia < best.largerDia
                || (largerDia == best.largerDia && shortFlute < best.shortFlute)
                || (largerDia == best.largerDia && shortFlute == best.shortFlute && unmeasured < best.unmeasured)
                || (largerDia == best.largerDia && shortFlute == best.shortFlute && unmeasured == best.unmeasured && slot < best.slot)
            ))
        ));
    if (better) {
      best = {slot, tableName, tableParams, familyPenalty, angleDiff, missingDia, diaDiff, largerDia, shortFlute, unmeasured};
    }
  }

  return best ? {slot: best.slot, tableName: best.tableName, tableParams: best.tableParams} : undefined;
}

/**
 * Replaces every operation using `modelNumber` in `plan` with the cutting geometry of a chosen
 * global tool table slot (never copying holder/stickout into the model tool, [R139], [R268]).
 */
export function replaceModelToolWithTableSlot(
    plan: MachiningPlan,
    modelNumber: number,
    tableName: string,
    tableParams: ToolParams,
): MachiningPlan {
  const cleanParams = pickModelToolParams(tableParams);
  const nextName = tableName.trim().slice(0, 31) || 'Tool';
  const operations = plan.operations.map(op => {
    const id = op.tool.modelNumber ?? op.tool.number;
    if (id != modelNumber) return op;
    const nextTool: PlanTool = {
      description: nextName,
      ...cleanParams,
      missing: false,
    };
    return {...op, tool: nextTool};
  });
  return {...plan, operations};
}

/**
 * Matches every model tool geometrically against all non-empty slots of the global tool table
 * ([R139]). Never writes to or modifies the global tool table.
 *
 * Candidate ranking: exact (0 diffs) > fewer diffs > fluteLength >= required > measured > lowest slot.
 */
export function matchModelTools(modelTools: ModelTool[], table: ToolTableView): ModelToolMatch[] {
  const offeredFree = new Set<number>();
  return modelTools.map(tool => {
    let best: {
      slot: number
      tableName: string
      tableParams: ToolParams
      diffs: ToolGeometryDiff[]
      shortFlute: number
      unmeasured: number
    } | undefined;

    for (let slot = 1; slot <= TOOL_SLOTS; slot++) {
      if (table.isEmpty(slot)) continue;
      const tableName = table.name(slot);
      const tableParams = table.params(slot);
      if (isProbeToolParams(tableParams)) continue;
      const diffs = matchToolGeometry(tool, tableName, tableParams);
      if (diffs == undefined) continue;
      const shortFlute = (tool.fluteLengthMm != undefined && tableParams.fluteLengthMm != undefined
          && tableParams.fluteLengthMm < tool.fluteLengthMm - DIA_TOL_MM) ? 1 : 0;
      const unmeasured = table.isMeasured?.(slot) ? 0 : 1;
      if (!best
          || diffs.length < best.diffs.length
          || (diffs.length == best.diffs.length && shortFlute < best.shortFlute)
          || (diffs.length == best.diffs.length && shortFlute == best.shortFlute && unmeasured < best.unmeasured)
          || (diffs.length == best.diffs.length && shortFlute == best.shortFlute && unmeasured == best.unmeasured && slot < best.slot)) {
        best = {slot, tableName, tableParams, diffs, shortFlute, unmeasured};
      }
    }

    if (best) {
      return {
        status: best.diffs.length == 0 ? 'exact' : 'partial',
        tool,
        slot: best.slot,
        tableName: best.tableName,
        tableParams: best.tableParams,
        diffs: best.diffs,
      };
    }

    let freeSlot: number | undefined;
    for (let k = 1; k <= TOOL_SLOTS; k++) {
      if (table.isEmpty(k) && !offeredFree.has(k)) {
        freeSlot = k;
        offeredFree.add(k);
        break;
      }
    }
    const closest = findClosestTableTool(tool, table);
    return {
      status: 'missing',
      tool,
      diffs: [],
      ...(freeSlot != undefined ? {freeSlot} : {}),
      ...(closest ? {closest} : {}),
    };
  });
}

/**
 * Binds a plan's operations dynamically against the global tool table ([R139], [R268]).
 * The model's cutting geometry on each operation stays intact (immutable) while runtime binding
 * fields (`number`, `missing`, `matchStatus`, `matchDiffs`, `boundName`, `boundParams`, `holderId`,
 * `stickoutMm`) reflect the matched global slot.
 */
export function bindPlanToToolTable(
    plan: MachiningPlan,
    table: ToolTableView,
    legacyTools?: ModelTool[],
): { plan: MachiningPlan, modelTools: ModelTool[], matches: ModelToolMatch[] } {
  const {plan: normalized, tools: modelTools} = stripPlanForStorage(plan, legacyTools);
  const matches = matchModelTools(modelTools, table);
  const matchByModelNum = new Map<number, ModelToolMatch>();
  for (const m of matches) matchByModelNum.set(m.tool.number, m);

  const boundOps = normalized.operations.map(op => {
    const m = op.tool.modelNumber != undefined ? matchByModelNum.get(op.tool.modelNumber) : undefined;
    if (!m || m.status == 'missing') {
      const unboundTool: PlanTool = {
        ...op.tool,
        missing: true,
        matchStatus: 'missing',
      };
      delete unboundTool.number;
      delete unboundTool.boundName;
      delete unboundTool.boundParams;
      delete unboundTool.holderId;
      delete unboundTool.stickoutMm;
      delete unboundTool.matchDiffs;
      return {...op, tool: unboundTool};
    }
    const boundTool: PlanTool = {
      ...op.tool,
      number: m.slot,
      missing: false,
      matchStatus: m.status,
      ...(m.diffs.length ? {matchDiffs: m.diffs} : {}),
      boundName: m.tableName,
      boundParams: m.tableParams,
      ...(m.tableParams.holderId != undefined ? {holderId: m.tableParams.holderId} : {}),
      ...(m.tableParams.stickoutMm != undefined ? {stickoutMm: m.tableParams.stickoutMm} : {}),
    };
    return {...op, tool: boundTool};
  });

  return {
    plan: {...normalized, operations: boundOps},
    modelTools,
    matches,
  };
}

/** A short geometry summary, e.g. `FLAT Ø6 FL15 3FL`. */
export function describeToolGeometry(p: ToolParams): string {
  const bits: string[] = [];
  if (p.type) bits.push(p.type);
  if (p.diameterMm != undefined) bits.push(`\u00d8${+p.diameterMm.toFixed(3)}`);
  if (p.fluteLengthMm != undefined) bits.push(`FL${+p.fluteLengthMm.toFixed(3)}`);
  if (p.shankDiameterMm != undefined) bits.push(`SD${+p.shankDiameterMm.toFixed(3)}`);
  if (p.cornerRadiusMm != undefined) bits.push(`R${+p.cornerRadiusMm.toFixed(3)}`);
  if (p.flutes != undefined) bits.push(`${p.flutes}FL`);
  if (p.tipAngleDeg != undefined) bits.push(`${+p.tipAngleDeg.toFixed(2)}\u00b0`);
  if (p.taperAngleDeg != undefined) bits.push(`taper ${+p.taperAngleDeg.toFixed(2)}\u00b0`);
  return bits.join(' ') || 'no geometry';
}

const fmtNum = (v: number | undefined, unit: string, inches: boolean): string => {
  if (v == undefined) return 'unset';
  if (unit == 'mm') {
    const val = inches ? v / 25.4 : v;
    return `${+val.toFixed(inches ? 4 : 3)} ${inches ? 'in' : 'mm'}`;
  }
  return unit ? `${+v.toFixed(2)}${unit}` : String(v);
};

/** Human-readable description of one partial-match geometry difference ([M62]). */
export function describeToolDiff(d: ToolGeometryDiff, inches = false): string {
  const labels: Record<ToolDiffField, [string, string]> = {
    fluteLengthMm: ['flute length', 'mm'],
    shankDiameterMm: ['shank', 'mm'],
    cornerRadiusMm: ['corner radius', 'mm'],
    flutes: ['flutes', ''],
    tipAngleDeg: ['tip angle', '\u00b0'],
  };
  const [label, unit] = labels[d.field];
  return `${label} ${fmtNum(d.modelValue, unit, inches)} vs ${fmtNum(d.tableValue, unit, inches)}`;
}

/** Human-readable summary of all partial-match geometry differences ([M62]). */
export function describeToolDiffs(diffs: ToolGeometryDiff[], inches = false): string {
  return diffs.map(d => describeToolDiff(d, inches)).join('; ');
}
