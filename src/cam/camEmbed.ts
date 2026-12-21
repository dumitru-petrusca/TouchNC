import type {StepModel} from '../step/stepModel';
import type {MachiningPlan, PlanTool} from './machiningPlan';
import {sanitizeStoredPlan} from './camStorage';
import {camBlockJson, CAM_BLOCK_VERSION, embedCamBlock, encodeCamJson} from './stepCamBlock';
import type {ToolParams} from '../machine/tools';

/**
 * The legacy CAM document embedded in STEP files by older TouchNC versions ([R138], [R139], [C7]):
 * reading and validating it, and matching a plan's tools with the tool table (also used for plan
 * files, [R242]). Building and embedding remain for tests and fixtures; TouchNC no longer writes
 * STEP files ([R240]). Tool-table access is passed in (ToolTableView) so this stays a pure module.
 */

export const CAM_DOC_FORMAT = 'touchnc-cam';
const TOOL_SLOTS = 15;

/** One tool-table slot the plan uses: number, name and every [R122] parameter. */
export interface EmbeddedTool extends ToolParams {
  number: number
  name: string
}

export interface CamDocument {
  format: typeof CAM_DOC_FORMAT
  version: number
  fileName: string
  activeSetupName?: string
  plan: MachiningPlan
  tools: EmbeddedTool[]
}

/** What the CAM code needs from the tool table (machine/tools.ts in the app). */
export interface ToolTableView {
  /** Whether slot n holds no tool (no name, no geometry). */
  isEmpty(n: number): boolean
  /** Slot n's name (custom name, else a name from its geometry). */
  name(n: number): string
  /** Slot n's effective [R122] parameters (tools.json, else parsed from the name). */
  params(n: number): ToolParams
}

const PARAM_KEYS: (keyof ToolParams)[] = [
  'type', 'diameterMm', 'fluteLengthMm', 'shankDiameterMm', 'cornerRadiusMm', 'flutes',
  'tipAngleDeg', 'taperAngleDeg', 'material', 'stickoutMm', 'holderId',
];
/** The keys that make two tools the same cutter ([R139]): names, material and holder setup do not count. */
const GEOMETRY_KEYS: (keyof ToolParams)[] = PARAM_KEYS.filter(k => k != 'material' && k != 'stickoutMm' && k != 'holderId');

function pickParams(src: Partial<ToolParams> | undefined): ToolParams {
  const out: ToolParams = {};
  if (!src) return out;
  for (const k of PARAM_KEYS) {
    const v = src[k];
    if (v != undefined && v !== '') (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

/** Every tool-table slot the plan's operations use ([R136]): from the table, else the plan's copy. */
export function embeddedToolsFor(plan: MachiningPlan, table: ToolTableView): EmbeddedTool[] {
  const byNumber = new Map<number, PlanTool>();
  for (const op of plan.operations) {
    const n = op.tool.number;
    if (n != undefined && Number.isInteger(n) && n >= 1 && n <= TOOL_SLOTS && !byNumber.has(n)) {
      byNumber.set(n, op.tool);
    }
  }
  return [...byNumber.entries()].sort((a, b) => a[0] - b[0]).map(([n, planTool]) => (
    table.isEmpty(n)
        ? {number: n, name: planTool.description, ...pickParams(planTool)}
        : {number: n, name: table.name(n), ...pickParams(table.params(n))}
  ));
}

export function buildCamDocument(
    plan: MachiningPlan,
    activeSetupName: string | undefined,
    fileName: string,
    tools: EmbeddedTool[],
): CamDocument {
  return {
    format: CAM_DOC_FORMAT,
    version: CAM_BLOCK_VERSION,
    fileName,
    ...(activeSetupName ? {activeSetupName} : {}),
    plan,
    tools,
  };
}

/** The STEP bytes (any block replaced) with `doc` as their CAM block ([R136]). */
export function embedCamDocument(stepBytes: Uint8Array, doc: CamDocument): Uint8Array {
  return embedCamBlock(stepBytes, encodeCamJson(doc));
}

export function sanitizeEmbeddedTool(raw: unknown): EmbeddedTool | undefined {
  if (!raw || typeof raw != 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const n = r.number;
  if (typeof n != 'number' || !Number.isInteger(n) || n < 1 || n > TOOL_SLOTS) return undefined;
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
  const so = pos(r.stickoutMm, 1000);
  if (so != undefined && (params.fluteLengthMm == undefined || so >= params.fluteLengthMm - 1e-6)) {
    params.stickoutMm = so;
  }
  if (typeof r.holderId == 'string' && r.holderId.trim()) params.holderId = r.holderId.trim().slice(0, 64);
  return {number: n, name, ...params};
}

export type EmbeddedPlanResult =
    | { status: 'none' }
    | { status: 'invalid', reason: string }
    | { status: 'ok', plan: MachiningPlan, activeSetupName?: string, tools: EmbeddedTool[] };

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
  const tools: EmbeddedTool[] = [];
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

/** Whether two tools are the same cutter: equal geometry, names and material ignored ([R139]). */
export function sameToolGeometry(a: ToolParams, b: ToolParams): boolean {
  return GEOMETRY_KEYS.every(k => sameValue(a[k] ?? undefined, b[k] ?? undefined));
}

export type ToolMatch =
    | { kind: 'same', tool: EmbeddedTool }
    | { kind: 'add', tool: EmbeddedTool }
    | { kind: 'conflict', tool: EmbeddedTool, currentName: string, currentParams: ToolParams, freeSlot?: number };

/**
 * Matches each embedded tool with the tool table ([R139]). A conflict offers the lowest slot that
 * is empty and not used by any embedded tool (each conflict a different one).
 */
export function matchEmbeddedTools(tools: EmbeddedTool[], table: ToolTableView): ToolMatch[] {
  const reserved = new Set(tools.map(t => t.number));
  const offered = new Set<number>();
  return tools.map(tool => {
    const n = tool.number;
    if (table.isEmpty(n)) return {kind: 'add', tool};
    const currentParams = table.params(n);
    if (sameToolGeometry(pickParams(tool), currentParams)) return {kind: 'same', tool};
    let freeSlot: number | undefined;
    for (let k = 1; k <= TOOL_SLOTS; k++) {
      if (table.isEmpty(k) && !reserved.has(k) && !offered.has(k)) {
        freeSlot = k;
        offered.add(k);
        break;
      }
    }
    return {kind: 'conflict', tool, currentName: table.name(n), currentParams, ...(freeSlot != undefined ? {freeSlot} : {})};
  });
}

/** The answer to one conflict ([M20]). */
export type ConflictChoice = 'overwrite' | 'renumber' | 'skip';

/** A tool-table write the import needs: put `tool` (name + params) into slot `slot`. */
export interface ToolWrite {
  slot: number
  name: string
  params: ToolParams
}

/**
 * The tool-table writes and slot renumbering for the matches and the user's answers, or undefined
 * when the plan is skipped ([R139]).
 */
export function planToolImport(
    matches: ToolMatch[],
    choices: Map<number, ConflictChoice>,
): { writes: ToolWrite[], renumber: Map<number, number> } | undefined {
  const writes: ToolWrite[] = [];
  const renumber = new Map<number, number>();
  for (const m of matches) {
    const params = pickParams(m.tool);
    if (m.kind == 'add') {
      writes.push({slot: m.tool.number, name: m.tool.name, params});
    } else if (m.kind == 'conflict') {
      const choice = choices.get(m.tool.number) ?? 'skip';
      if (choice == 'skip') return undefined;
      if (choice == 'renumber') {
        if (m.freeSlot == undefined) return undefined;
        writes.push({slot: m.freeSlot, name: m.tool.name, params});
        renumber.set(m.tool.number, m.freeSlot);
      } else {
        writes.push({slot: m.tool.number, name: m.tool.name, params});
      }
    }
  }
  return {writes, renumber};
}

/** The plan with operations' tool slots renumbered (`old -> new`); the same plan when nothing moves. */
export function renumberPlanTools(plan: MachiningPlan, renumber: Map<number, number>): MachiningPlan {
  if (renumber.size == 0) return plan;
  return {
    ...plan,
    operations: plan.operations.map(op => {
      const n = op.tool.number;
      return n != undefined && renumber.has(n)
          ? {...op, tool: {...op.tool, number: renumber.get(n)!, missing: false}}
          : op;
    }),
  };
}

/** A short geometry summary for [M20], e.g. `FLAT Ø6 FL15 3FL`. */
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
