import {
  GET_PARSER_STATE_CMD, GET_TOOL_TABLE_CMD, sendCommandAndGetStatus, sendHttpRequest, writeFile,
} from '../http/http';
import {currentModal, isInchMode, mmToCurrent, mmToDisplay, setSpindleSafetyCheck} from './modal';
import type {WorkZZeroCheck, WorkZZeroOptions} from './machine';
import {isOffline} from '../http/connection';
import {firmware} from '../http/firmware';
import {controllerAddress, OfflineTools} from './offlineTools';
import type {ToolSnapshot} from './toolDraft';
import {connectionChannel, modalChannel, statusReportChannel, toolTableChannel} from '../events/eventbus';
import {range} from '../common/common';
import {messages} from '../messages/messages';
import {diameterFromDescription, ResolvedToolHolder, setToolHolderFallback, standardToolType} from '../toolpath/gcodeModel';
import {
  cloneHolder, DEFAULT_HOLDERS, HolderGrip, holderShankFit, holderTotalHeight, sanitizeHolder,
  seedHolderLibrary, ToolHolder,
} from './toolHolders';

/**
 * The tool table (T1-T15):
 * - FluidNC firmware NVS (`$TT` / `$T<n>=<name>,<offset>`) owns slot names and measured Z length
 *   offsets (relative to reference tool T1; T1's absolute machine Z and the measured set live in
 *   localStorage).
 * - LocalFS `tools.json` ([R122]) owns structured CAM geometry per slot (type, diameter, flute
 *   length, shank diameter, corner radius, flutes, tip/taper angles, material), keyed alongside
 *   each slot's saved `$TT` name so an external `$T<n>=` change never pairs stale geometry with a
 *   different cutter.
 */

export const TOOL_TYPE_OPTIONS = [
  {value: 'FLAT', label: 'Flat endmill'},
  {value: 'BALL', label: 'Ball endmill'},
  {value: 'BULL', label: 'Bullnose'},
  {value: 'WOODRUFF', label: 'Woodruff / T-slot'},
  {value: 'DRILL', label: 'Drill'},
  {value: 'SPOT_DRILL', label: 'Spot drill'},
  {value: 'CHAMFER', label: 'Chamfer'},
  {value: 'V', label: 'V-bit'},
  {value: 'TAP', label: 'Tap'},
  {value: 'THREAD_MILL', label: 'Thread mill'},
  {value: 'REAMER', label: 'Reamer'},
  {value: 'ENGRAVER', label: 'Engraver'},
  {value: 'FACE', label: 'Face mill'},
  {value: 'TAPER_FLAT', label: 'Tapered flat'},
  {value: 'TAPER_BALL', label: 'Tapered ball'},
  {value: 'TAPER_BULL', label: 'Tapered bullnose'},
  {value: 'PROBE', label: 'Probe'},
] as const;

export type ToolType = (typeof TOOL_TYPE_OPTIONS)[number]['value'];

export const TOOL_MATERIAL_OPTIONS = ['Carbide', 'HSS', 'Cobalt'] as const;

/** Tool types whose [U70] Geometry tab shows `Corner R`, `Tip °` and `Taper °` ([R122]). */
export const CORNER_RADIUS_TYPES: ReadonlySet<string> = new Set(['BULL', 'TAPER_BULL']);
export const TIP_ANGLE_TYPES: ReadonlySet<string> = new Set(['DRILL', 'SPOT_DRILL', 'CENTER', 'COUNTER', 'CHAMFER', 'V', 'ENGRAVER']);
export const TAPER_ANGLE_TYPES: ReadonlySet<string> = new Set(['TAPER_FLAT', 'TAPER_BALL', 'TAPER_BULL']);

/**
 * Benchtop-mill defaults (mm) for every geometry field [U70] shows per tool type, filled into unset
 * fields when the user picks a Type ([R292]). Ø, flutes and cutter material match the shared
 * `DEFAULT_TOOL_PRESETS` rows of the same category where one exists ([R270]). The holder is not
 * listed: it is picked from the library by shank ([R292]).
 */
export const TOOL_TYPE_DEFAULTS: Readonly<Record<ToolType, Readonly<ToolParams>>> = {
  FLAT: {diameterMm: 6.35, shankDiameterMm: 6.35, fluteLengthMm: 19, flutes: 3, stickoutMm: 25, material: 'Carbide'},
  BALL: {diameterMm: 6.35, shankDiameterMm: 6.35, fluteLengthMm: 19, flutes: 2, stickoutMm: 25, material: 'Carbide'},
  BULL: {diameterMm: 6.35, shankDiameterMm: 6.35, fluteLengthMm: 19, flutes: 3, cornerRadiusMm: 0.5, stickoutMm: 25, material: 'Carbide'},
  WOODRUFF: {diameterMm: 12.7, shankDiameterMm: 6.35, fluteLengthMm: 3.175, flutes: 4, stickoutMm: 20, material: 'Carbide'},
  DRILL: {diameterMm: 6.35, shankDiameterMm: 6.35, fluteLengthMm: 38, flutes: 2, tipAngleDeg: 118, stickoutMm: 45, material: 'HSS'},
  SPOT_DRILL: {diameterMm: 6, shankDiameterMm: 6, fluteLengthMm: 12, flutes: 2, tipAngleDeg: 90, stickoutMm: 25, material: 'HSS'},
  CHAMFER: {diameterMm: 12.7, shankDiameterMm: 6.35, fluteLengthMm: 7, flutes: 2, tipAngleDeg: 90, stickoutMm: 25, material: 'Carbide'},
  V: {diameterMm: 6.35, shankDiameterMm: 6.35, fluteLengthMm: 6, flutes: 2, tipAngleDeg: 60, stickoutMm: 20, material: 'Carbide'},
  TAP: {diameterMm: 6, shankDiameterMm: 6, fluteLengthMm: 10, flutes: 3, stickoutMm: 40, material: 'HSS'},
  THREAD_MILL: {diameterMm: 6, shankDiameterMm: 6, fluteLengthMm: 12, flutes: 3, stickoutMm: 25, material: 'Carbide'},
  REAMER: {diameterMm: 6, shankDiameterMm: 6, fluteLengthMm: 25, flutes: 6, stickoutMm: 40, material: 'HSS'},
  ENGRAVER: {diameterMm: 3.175, shankDiameterMm: 3.175, fluteLengthMm: 6, flutes: 1, tipAngleDeg: 30, stickoutMm: 15, material: 'Carbide'},
  FACE: {diameterMm: 50, shankDiameterMm: 22, fluteLengthMm: 6, flutes: 4, stickoutMm: 40, material: 'Carbide'},
  TAPER_FLAT: {diameterMm: 1.5, shankDiameterMm: 6.35, fluteLengthMm: 20, flutes: 2, taperAngleDeg: 3, stickoutMm: 30, material: 'Carbide'},
  TAPER_BALL: {diameterMm: 1, shankDiameterMm: 6.35, fluteLengthMm: 20, flutes: 2, taperAngleDeg: 3.5, stickoutMm: 30, material: 'Carbide'},
  TAPER_BULL: {diameterMm: 2, shankDiameterMm: 6.35, fluteLengthMm: 20, flutes: 2, cornerRadiusMm: 0.5, taperAngleDeg: 3, stickoutMm: 30, material: 'Carbide'},
  PROBE: {diameterMm: 2, shankDiameterMm: 6, stickoutMm: 30},
};

/** Holder grips tried in order when picking a default holder for each tool type ([R293]). */
function holderGripsFor(type: ToolType): HolderGrip[] {
  switch (type) {
    case 'PROBE': return [];
    case 'FACE': return ['shell'];
    case 'DRILL': case 'SPOT_DRILL': case 'TAP': return ['chuck', 'collet'];
    default: return ['collet', 'weldon'];
  }
}

/** Types whose default lengths scale with a user-set cutting Ø (not tapered tips or probe balls). */
const UNSCALED_DEFAULT_TYPES: ReadonlySet<string> = new Set(['TAPER_FLAT', 'TAPER_BALL', 'TAPER_BULL', 'PROBE']);
const SCALED_DEFAULT_KEYS: ReadonlySet<keyof ToolParams> = new Set<keyof ToolParams>(
    ['shankDiameterMm', 'fluteLengthMm', 'cornerRadiusMm', 'stickoutMm']);
/** Smallest shank given to a scaled-down cutter, and the stickout margin above its flute length (mm). */
const MIN_DEFAULT_SHANK_MM = 3.175;
const STICKOUT_MARGIN_MM = 5;

export interface ToolParams {
  /** Standard tool type (FLAT, BALL, BULL, WOODRUFF, DRILL, CHAMFER, ...). */
  type?: string;
  /** Cutting diameter in mm (> 0). */
  diameterMm?: number;
  /** Cutting / flute length (or Woodruff cutter thickness) in mm (> 0). */
  fluteLengthMm?: number;
  /** Shank diameter in mm (> 0). */
  shankDiameterMm?: number;
  /** Corner radius in mm (>= 0, for bullnose / tapered bullnose). */
  cornerRadiusMm?: number;
  /** Number of flutes (positive integer). */
  flutes?: number;
  /** Included tip angle in degrees (1..179, for drills, chamfers, V-bits). */
  tipAngleDeg?: number;
  /** Side taper angle per side in degrees (> 0, < 90, for tapered endmills). */
  taperAngleDeg?: number;
  /** Cutter material (e.g. Carbide, HSS, Cobalt). */
  material?: string;
  /** Tool stickout from tool tip to holder nose in mm (> 0, >= fluteLengthMm when both set, [R259]). */
  stickoutMm?: number;
  /** Assigned tool holder ID from the holder library ([R258]); an unknown ID means no holder. */
  holderId?: string;
}

export interface ToolEntry extends ToolParams {
  number: number;
  name: string;
  offset: number;
}

export type ReplaceToolSpec = { number: number; name: string } & ToolParams;

interface SavedToolRecord extends ToolParams {
  name: string;
}

export const TOOL_COUNT = 15;
export const EMPTY_NAME = '--';
export const TOOLS_FILE_NAME = 'tools.json';
const MEASURED_KEY = 'touchnc.tools.measured';
const CACHE_KEY = 'touchnc.tools.cache';
const UNMEASURED_KEY = 'touchnc.tools.unmeasured';
const REFERENCE_KEY = 'touchnc.tools.referenceZ';

const TOOL_PARAM_KEYS: (keyof ToolParams)[] = [
  'type', 'diameterMm', 'fluteLengthMm', 'shankDiameterMm',
  'cornerRadiusMm', 'flutes', 'tipAngleDeg', 'taperAngleDeg', 'material',
  'stickoutMm', 'holderId',
];

const TOOL_TYPE_ALIASES: Record<string, string> = {
  END_MILL: 'FLAT', ENDMILL: 'FLAT', VBIT: 'V', V_BIT: 'V', SPOT: 'SPOT_DRILL',
  TSLOT: 'WOODRUFF', T_SLOT: 'WOODRUFF', SLOTTER: 'WOODRUFF',
  THREAD_MILL: 'THREAD_MILL', THREADMILL: 'THREAD_MILL',
  ENGRAVER: 'ENGRAVER', ENGRAVE: 'ENGRAVER', REAM: 'REAMER',
  TOUCH_PROBE: 'PROBE', '3D_PROBE': 'PROBE',
};

export let tools = range(0, TOOL_COUNT).map(n => ({
  number: n,
  name: EMPTY_NAME,
  offset: 0.0,
}) as ToolEntry);

const savedParams = new Map<number, SavedToolRecord>();
/**
 * The single editable tool holder library stored in LocalFS `tools.json` ([R258], [R286]); seeded
 * with `DEFAULT_HOLDERS` until a saved library is read.
 */
const holderLibrary = new Map<string, ToolHolder>(DEFAULT_HOLDERS.map(h => [h.id, cloneHolder(h)]));
/** `tools.json` version whose `holders` array is the complete library ([R286]). */
const HOLDER_LIBRARY_VERSION = 2;
/** Count of in-flight firmware `$T<n>=` writes initiated by `setToolParams` per slot. */
const pendingNameWrites = new Map<number, number>();

function stored(key: string) {
  try { return typeof localStorage != 'undefined' ? localStorage.getItem(key) : null; }
  catch { return null; }
}

function slotSet(key: string) {
  try {
    const ids = JSON.parse(stored(key) ?? '[]');
    if (Array.isArray(ids) && ids.every(n => Number.isInteger(n) && n >= 0 && n <= TOOL_COUNT)) {
      return new Set<number>(ids);
    }
  } catch { /* never trust a malformed measurement record */ }
  return new Set<number>(key == UNMEASURED_KEY ? range(1, TOOL_COUNT) : []);
}
const measured = slotSet(MEASURED_KEY);
tools[0].offset = parseFloat(stored(REFERENCE_KEY) ?? '0') || 0;  // T1's absolute Z

/** Whether the controller's tool table or tools.json has been read in this session: only then is it cached. */
let cacheable = false;

const offline = new OfflineTools();
const unmeasured = slotSet(UNMEASURED_KEY);
let baseline: ToolSnapshot | undefined;
let cacheSource = '';
let generation = 0;
let freshState = '', freshModal = false, freshFile = false, fullTable = false;
let syncBusy = false, syncAttempted = false;
let fileRequest = 0;

/** Whether slot n is a 3D touch probe (`type === 'PROBE'`, [R283]). */
export function isProbeTool(toolNumber: number): boolean {
  if (!Number.isInteger(toolNumber) || toolNumber < 1 || toolNumber > TOOL_COUNT) return false;
  if (tools[toolNumber].type == 'PROBE') return true;
  return !isEmpty(toolNumber) && effectiveToolParams(toolNumber).type == 'PROBE';
}

/** Lowest-numbered tool slot with `type === 'PROBE'`, or undefined when no probe is configured ([R283]). */
export function getProbeTool(): ToolEntry | undefined {
  for (let n = 1; n <= TOOL_COUNT; n++) {
    if (isProbeTool(n)) return tools[n];
  }
  return undefined;
}

/** True when any tool slot is configured as a touch probe ([R283]). */
export function hasProbeTool(): boolean {
  return getProbeTool() != undefined;
}

/** Dynamic master reference tool number: the configured probe slot, falling back to T1 ([R283]). */
export function referenceToolNumber(): number {
  return getProbeTool()?.number ?? 1;
}

/** Standard error text when starting the spindle is blocked because touch probe `T<n>` is active ([M64]). */
export function probeSpindleBlockMessage(toolNumber: number): string {
  return `Cannot start spindle while touch probe T${toolNumber} is loaded`;
}

function parseGcodeLineWords(raw: string): [string, number][] | null {
  let text = raw.replace(/\(.*?\)/g, '').replace(/;.*$/, '').trim().toUpperCase();
  if (text.startsWith('/')) text = text.substring(1).trim();
  if (!text || text == '%' || text.startsWith('$')) return null;
  const words: [string, number][] = [];
  text.replace(/([A-Z])\s*([-+]?(?:\d+\.?\d*|\.\d+))/g, (_, letter: string, num: string) => {
    words.push([letter, parseFloat(num)]);
    return '';
  });
  return words;
}

/**
 * Checks whether an MDI line would start the spindle (`M3`/`M03`/`M4`/`M04`) while a touch probe
 * tool is loaded or selected ([R284], [I10]). Returns an error message when blocked, else undefined.
 */
export function mdiSpindleBlockReason(
    line: string,
    activeTool = currentModal.tool,
    isProbe: (n: number) => boolean = isProbeTool,
): string | undefined {
  const words = parseGcodeLineWords(line);
  if (!words) return undefined;
  let spindleOn = false;
  let hasM6 = false;
  let lineTool: number | undefined;
  for (const [letter, v] of words) {
    if (letter == 'M') {
      const m = Math.round(v);
      if (m == 3 || m == 4) spindleOn = true;
      else if (m == 6) hasM6 = true;
    } else if (letter == 'T' && Number.isFinite(v)) {
      lineTool = Math.round(v);
    }
  }
  if (!spindleOn) return undefined;
  if (lineTool != undefined && isProbe(lineTool)) {
    return probeSpindleBlockMessage(lineTool);
  }
  if (hasM6 && lineTool != undefined && !isProbe(lineTool)) {
    return undefined;
  }
  if (isProbe(activeTool)) {
    return probeSpindleBlockMessage(activeTool);
  }
  return undefined;
}

/**
 * Checks whether a G-code program commands `M3`/`M4` while a touch probe tool is active ([R42], [I10]):
 * either explicitly selected in the program (`T<probe> M6` or `T<probe>` with `M3`/`M4`) or currently
 * loaded in `initialTool` before any `M6` tool change to a non-probe tool.
 */
export function programProbeSpindleBlockReason(
    gcode: string,
    initialTool = currentModal.tool,
    isProbe: (n: number) => boolean = isProbeTool,
): string | undefined {
  let activeTool = initialTool;
  let pendingTool: number | undefined;
  const lines = gcode.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const words = parseGcodeLineWords(lines[i]);
    if (!words) continue;
    let lineTool: number | undefined;
    let hasM6 = false;
    let spindleM: number | undefined;
    for (const [letter, v] of words) {
      if (letter == 'T' && Number.isFinite(v)) {
        lineTool = Math.round(v);
        pendingTool = lineTool;
      } else if (letter == 'M') {
        const m = Math.round(v);
        if (m == 6) hasM6 = true;
        else if (m == 3 || m == 4) spindleM = m;
      }
    }
    if (hasM6 && pendingTool != undefined) {
      activeTool = pendingTool;
    }
    if (spindleM != undefined) {
      const probeTool = (lineTool != undefined && isProbe(lineTool))
          ? lineTool
          : (isProbe(activeTool) ? activeTool : undefined);
      if (probeTool != undefined) {
        return `Cannot run: program commands spindle on (M${spindleM}, line ${i + 1}) while touch probe T${probeTool} is active.`;
      }
    }
  }
  return undefined;
}

if (typeof setSpindleSafetyCheck == 'function') {
  setSpindleSafetyCheck(n => isProbeTool(n) ? probeSpindleBlockMessage(n) : undefined);
}

/** Without a tracked connection (isolated module use), keep the normal online behaviour. */
export function toolsReady(): boolean {
  return !isOffline() && (!generation || !!freshState && freshModal && toolTableReported && freshFile);
}
export const toolSyncBusy = () => syncBusy;
export const toolReferenceRequired = () => {
  const ref = referenceToolNumber();
  return unmeasured.has(ref) || (hasProbeTool() && !isMeasured(ref));
};

function snapshot(): ToolSnapshot {
  return {
    tools: tools.slice(1).map(t => ({...t})),
    saved: Object.fromEntries([...savedParams].map(([n, rec]) => [n, {...rec}])),
    // Library (insertion) order is what gets persisted; only the UI-facing list is sorted.
    holders: [...holderLibrary.values()].map(cloneHolder),
    holderLibrary: true,
  };
}

function install(table: ToolSnapshot) {
  for (const t of table.tools) {
    const slot = tools[t.number];
    slot.name = t.name;
    slot.offset = t.offset;
    applyParamsToEntry(slot, t);
  }
  savedParams.clear();
  for (const [n, rec] of Object.entries(table.saved)) savedParams.set(Number(n), {...rec});
  holderLibrary.clear();
  for (const h of table.holders) holderLibrary.set(h.id, cloneHolder(h));
}

/** Validate both snapshots before treating stored data as a candidate for a firmware write. */
function decodeSnapshot(raw: ToolSnapshot): ToolSnapshot {
  if (raw.tools.length != TOOL_COUNT) throw new Error('Incomplete tool table');
  const saved: ToolSnapshot['saved'] = {};
  const slots = raw.tools.map((t, i) => {
    if (t.number != i + 1 || typeof t.name != 'string' || !Number.isFinite(t.offset)
        || /[\r\n]/.test(t.name)) throw new Error('Invalid tool');
    const rec = raw.saved?.[i + 1];
    if (rec) saved[i + 1] = {name: cleanName(rec.name), ...sanitizeToolParams(rec)};
    return {number: i + 1, name: t.name, offset: t.offset, ...sanitizeToolParams(t)};
  });
  const holders = (raw.holders ?? []).map(h => {
    const valid = sanitizeHolder(h);
    if (!valid) throw new Error('Invalid holder');
    return valid;
  });
  // Snapshots cached before [R286] held only custom holders: seed them like a legacy tools.json.
  return {tools: slots, saved, holders: raw.holderLibrary ? holders : seedHolderLibrary(holders), holderLibrary: true};
}

function changed() {
  if (cacheable && !isOffline() && !syncBusy && (!generation || fullTable && freshFile)) {
    cacheSource = controllerAddress();
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({...snapshot(), source: cacheSource}));
    } catch (e) {
      console.log('Cannot cache the tool table: ' + e);
    }
  }
  toolTableChannel.sendEvent();
}

function restoreCache() {
  try {
    const raw = JSON.parse(stored(CACHE_KEY) ?? 'null');
    if (raw) {
      // Earlier caches used an inclusive range ending at 16; only T1–T15 are slots.
      install(decodeSnapshot({...raw, tools: raw.tools.slice(0, TOOL_COUNT)}));
      cacheSource = typeof raw.source == 'string' ? raw.source : '';
    }
  } catch { /* no readable cache */ }
  baseline = snapshot();
  offline.restore(decodeSnapshot);
  if (offline.edited) install(offline.edited);
}

function beginEdit() {
  if (isOffline() && !baseline) baseline = snapshot();
}

function saveDraft(replaced: number[] = []) {
  offline.edit(cacheSource, baseline!, snapshot(), replaced);
  toolTableChannel.sendEvent();
}

/** A stale, nonzero firmware offset is not evidence of a new measurement ([E222]). */
function invalidateLengths(risk: number[]) {
  if (!risk.length) return;
  const ref = referenceToolNumber();
  const affected = tools.slice(1).filter(t => risk.includes(t.number) || risk.includes(ref))
      .filter(t => !unmeasured.has(t.number) && previouslyMeasured(t.number)).map(t => t.number);
  if (risk.includes(ref) && (stored(REFERENCE_KEY) != null || affected.length > 0) && !unmeasured.has(ref)
      && !affected.includes(ref)) affected.unshift(ref);
  if (affected.includes(ref) && affected[0] != ref) {
    affected.splice(affected.indexOf(ref), 1);
    affected.unshift(ref);
  }
  if (!affected.length) return;
  for (const n of affected) {
    unmeasured.add(n);
    measured.delete(n);
  }
  localStorage.setItem(UNMEASURED_KEY, JSON.stringify([...unmeasured]));
  saveMeasured();
  messages.warning(`Tool lengths may have changed. Remeasure: ${affected.map(n => `T${n}`).join(', ')}.`);
}

/** Invalidates previously measured offsets when the master reference tool slot changes ([R283]). */
function handleReferenceChange(oldRef: number, newRef: number) {
  if (oldRef == newRef) return;
  const affected: number[] = [];
  for (let n = 1; n <= TOOL_COUNT; n++) {
    const wasMeasured = measured.has(n) || (n != oldRef && !isEmpty(n) && tools[n].offset != 0);
    if (wasMeasured && !unmeasured.has(n)) {
      affected.push(n);
    }
  }
  tools[0].offset = 0;
  try {
    if (typeof localStorage != 'undefined') localStorage.removeItem(REFERENCE_KEY);
  } catch { /* ignore */ }
  measured.clear();
  saveMeasured();
  if (affected.length > 0) {
    if (!affected.includes(newRef) && !unmeasured.has(newRef)) {
      affected.unshift(newRef);
    } else if (affected.includes(newRef) && affected[0] != newRef) {
      affected.splice(affected.indexOf(newRef), 1);
      affected.unshift(newRef);
    }
    for (const n of affected) {
      unmeasured.add(n);
    }
    localStorage.setItem(UNMEASURED_KEY, JSON.stringify([...unmeasured]));
    messages.warning(`Tool lengths may have changed. Remeasure: ${affected.map(n => `T${n}`).join(', ')}.`);
  }
}

function saveMeasured() {
  localStorage.setItem(MEASURED_KEY, JSON.stringify([...measured]));
}

/** Whether slot n has a non-empty custom name in FluidNC's tool table. */
export const hasCustomName = (n: number) => !!tools[n] && tools[n].name != EMPTY_NAME && tools[n].name != '';

/** Whether slot n has neither a custom name nor stored CAM geometry. */
export const isEmpty = (n: number) => !hasCustomName(n) && !hasToolParams(tools[n]);

/** Display name for a used slot: its custom name, or an auto-generated label from its geometry. */
export function toolDisplayName(n: number): string {
  if (hasCustomName(n)) return tools[n].name;
  return hasToolParams(tools[n]) ? autoToolName(tools[n]) : '';
}

/** A tool's length is known: measured here, or (from before this was tracked) a non-zero offset. */
export function isMeasured(n: number): boolean {
  if (unmeasured.has(n) || ((isOffline() || !syncAttempted) && offline.needsMeasurement(n, referenceToolNumber()))) return false;
  return previouslyMeasured(n);
}

function previouslyMeasured(n: number): boolean {
  if (measured.has(n)) {
    return true;
  }
  return n != referenceToolNumber() && !isEmpty(n) && tools[n].offset != 0;
}

/** Whether any tool slot (1..TOOL_COUNT) currently has a measured length or non-zero offset. */
export function hasMeasuredTools(): boolean {
  for (let n = 1; n <= TOOL_COUNT; n++) {
    if (isMeasured(n)) return true;
  }
  return false;
}

/** Maximum discrepancy (mm) allowed between a tool's measured Z offset and its geometry ([R297]). */
export const OFFSET_CONSISTENCY_TOLERANCE_MM = 3;

export interface ToolOffsetCheck {
  /** Measured Z length offset stored on the tool slot (`tools[n].offset`), in mm. */
  measuredMm: number;
  /** Offset predicted from holder + stickout geometry relative to the reference tool (`L(n) - L(ref)`), in mm. */
  expectedMm: number;
  /** Discrepancy `measuredMm - expectedMm`, in mm. */
  deltaMm: number;
  /** True when `|deltaMm| > OFFSET_CONSISTENCY_TOLERANCE_MM`. */
  mismatch: boolean;
}

const round4 = (v: number) => Math.round(v * 10000) / 10000;

/**
 * Assembled tool length (mm) from spindle gauge line (or collet nose when no holder is assigned)
 * to tool tip: `holderTotalHeight(holder) + stickoutMm` when `holderId` is set and resolves in the
 * holder library, `stickoutMm` when no `holderId` is set, or `undefined` when `stickoutMm` is
 * missing/non-positive or `holderId` does not resolve ([R297]).
 */
export function assembledToolLengthMm(n: number): number | undefined {
  if (!Number.isInteger(n) || n < 1 || n > TOOL_COUNT || isEmpty(n)) return undefined;
  const p = effectiveToolParams(n);
  if (p.stickoutMm == undefined || !Number.isFinite(p.stickoutMm) || p.stickoutMm <= 0) return undefined;
  if (p.holderId) {
    const holder = getToolHolder(p.holderId);
    if (!holder || holder.segments.length == 0) return undefined;
    return round4(holderTotalHeight(holder.segments) + p.stickoutMm);
  }
  return round4(p.stickoutMm);
}

/**
 * Total length (mm) from the spindle nose (gauge line, or collet nose when no holder resolves)
 * to the tool tip for slot `n` ([R259]): `holderTotalHeight(holder.segments) + stickoutMm` when
 * `holderId` resolves in the holder library, `stickoutMm` when no holder is assigned or `holderId`
 * is unknown ([R286]), or `undefined` when slot `n` is invalid, empty, or lacks a positive `stickoutMm`.
 */
export function spindleToTipLengthMm(n: number): number | undefined {
  if (!Number.isInteger(n) || n < 1 || n > TOOL_COUNT || isEmpty(n)) return undefined;
  const p = effectiveToolParams(n);
  if (p.stickoutMm == undefined || !Number.isFinite(p.stickoutMm) || p.stickoutMm <= 0) return undefined;
  const holder = getToolHolder(p.holderId);
  if (holder && holder.segments.length > 0) {
    return round4(holderTotalHeight(holder.segments) + p.stickoutMm);
  }
  return round4(p.stickoutMm);
}

/** Formats a spindle-to-tip length in active units (`113.00 mm` in `G21`, `4.449"` in `G20`, [R259]). */
export function formatSpindleToTipLength(mm: number): string {
  return isInchMode() ? `${mmToDisplay(mm)}"` : `${mmToDisplay(mm)} mm`;
}

/**
 * Compares slot `n`'s measured Z length offset against the offset predicted from its holder and
 * stickout geometry relative to the reference tool (`L(n) - L(ref)`, positive when `T<n>` is
 * longer than `T<ref>`, [R297]). Returns `undefined` when not computable: invalid/empty/unmeasured
 * slot, the reference tool itself, an empty or invalidated reference tool, missing/non-positive
 * stickout on either tool, only one tool having a holder, or an unresolved `holderId`.
 */
export function checkToolOffsetConsistency(n: number): ToolOffsetCheck | undefined {
  if (!Number.isInteger(n) || n < 1 || n > TOOL_COUNT) return undefined;
  const ref = referenceToolNumber();
  if (n == ref || isEmpty(n) || !isMeasured(n)) return undefined;
  if (isEmpty(ref) || unmeasured.has(ref)) return undefined;
  const measuredMm = tools[n].offset;
  if (!Number.isFinite(measuredMm)) return undefined;

  const pN = effectiveToolParams(n);
  const pRef = effectiveToolParams(ref);
  if (Boolean(pN.holderId) != Boolean(pRef.holderId)) return undefined;

  const lenN = assembledToolLengthMm(n);
  const lenRef = assembledToolLengthMm(ref);
  if (lenN == undefined || lenRef == undefined) return undefined;

  const expectedMm = round4(lenN - lenRef) || 0;
  const deltaMm = round4(measuredMm - expectedMm) || 0;
  return {
    measuredMm: measuredMm || 0,
    expectedMm,
    deltaMm,
    mismatch: Math.abs(deltaMm) > OFFSET_CONSISTENCY_TOLERANCE_MM,
  };
}

/**
 * Formats a mm Z length offset with explicit sign (`+`/`-`, unsigned zero) and active units
 * (`mm` to 2 decimals or `in` to 3 decimals) for warning badges, tooltips, and banners.
 */
export function formatSignedOffset(mm: number): string {
  const unit = isInchMode() ? 'in' : 'mm';
  const raw = mmToDisplay(mm);
  const zero = isInchMode() ? '0.000' : '0.00';
  const clean = raw == `-${zero}` ? zero : raw;
  const sign = !clean.startsWith('-') && clean != zero ? '+' : '';
  return `${sign}${clean} ${unit}`;
}

export interface ProgramToolOffsetMismatch {
  tool: number;
  check: ToolOffsetCheck;
}

/**
 * Program tools (or the currently loaded tool when the program declares no `T<n>`) whose measured
 * Z offset disagrees with their configured holder + stickout geometry by more than
 * `OFFSET_CONSISTENCY_TOLERANCE_MM` ([R42], [R297]).
 */
export function mismatchedProgramTools(
    toolNumbers: number[],
    activeTool = 0,
): ProgramToolOffsetMismatch[] {
  const unique = [...new Set(toolNumbers.filter(n => Number.isInteger(n) && n >= 1 && n <= TOOL_COUNT))];
  const candidates = unique.length > 0
      ? unique
      : (Number.isInteger(activeTool) && activeTool >= 1 && activeTool <= TOOL_COUNT ? [activeTool] : []);
  const out: ProgramToolOffsetMismatch[] = [];
  for (const n of candidates) {
    const check = checkToolOffsetConsistency(n);
    if (check?.mismatch) {
      out.push({tool: n, check});
    }
  }
  return out;
}

/**
 * Tool numbers from a program that need measuring before running ([R42], [I5]).
 * - When a master touch probe is configured (`hasProbeTool()`), every tool used by the program
 *   (including single-tool programs, or `activeTool` when the program declares no `T<n>`) AND the
 *   reference probe itself must be measured.
 * - Without a probe configured, only multi-tool programs require measured lengths.
 */
export function unmeasuredProgramTools(toolNumbers: number[], activeTool = 0): number[] {
  const unique = [...new Set(toolNumbers.filter(n => Number.isInteger(n) && n >= 1 && n <= TOOL_COUNT))];
  if (hasProbeTool()) {
    const ref = referenceToolNumber();
    if (unique.length == 0) {
      if (!Number.isInteger(activeTool) || activeTool < 1 || activeTool > TOOL_COUNT) return [];
      const required = activeTool == ref ? [ref] : [ref, activeTool];
      return required.filter(n => !isMeasured(n));
    }
    const required = unique.includes(ref) ? unique : [ref, ...unique];
    return required.filter(n => !isMeasured(n));
  }
  return unique.length > 1 ? unique.filter(n => !isMeasured(n)) : [];
}

/** A name the firmware accepts: no field/URL separators, at most 31 chars (char _name[32] + NUL). */
export const cleanName = (name: string) => name.replace(/[,;&#]/g, ' ').trim().substring(0, 31) || EMPTY_NAME;

/** FluidNC's `$Tn=` parses the offset in the active units (G20 multiplies by 25.4). */
function formatFirmwareOffset(offsetMm: number): string {
  const value = mmToCurrent(offsetMm);
  return Number(value.toFixed(isInchMode() ? 5 : 3)).toString();
}

/**
 * FluidNC `G43.1 Z<offset>` command for tool slot `n` in active `G20`/`G21` units ([R59], [R64],
 * [R300]). Reference and unmeasured slots default to `0` unless an explicit `offsetMm` is given.
 */
export function toolLengthOffsetCommand(n: number, offsetMm?: number): string {
  const valid = Number.isInteger(n) && n >= 1 && n <= TOOL_COUNT;
  const mm = offsetMm ?? (!valid || n == referenceToolNumber() || !isMeasured(n) ? 0 : tools[n].offset);
  return `G43.1 Z${formatFirmwareOffset(mm)}`;
}

/**
 * Checks whether Z work-zeroing may proceed with tool `n` active and returns the `G43.1` command
 * to synchronize FluidNC's active tool length offset ([R300], [M75]). When any tool is measured or
 * a probe tool is configured, work-Z zeroing requires the master reference tool `T<ref>` unless
 * `opts.allowNonReference` is set (tool-length measurement on the Tools page, [R63]/[R64]).
 */
export function zZeroToolCheck(n = currentModal.tool, opts?: WorkZZeroOptions): WorkZZeroCheck {
  if (!Number.isInteger(n) || n < 1 || n > TOOL_COUNT) return {};
  const ref = referenceToolNumber();
  if (!opts?.allowNonReference && n != ref && (hasMeasuredTools() || hasProbeTool())) {
    return {
      block: `Cannot zero Z with T${n} selected. Load reference tool T${ref} to zero Z.`,
    };
  }
  return {tloCommand: toolLengthOffsetCommand(n)};
}

/** The standard tool type named in a tool-table name (e.g. "6mm ball 2FL" -> BALL), if any. */
export function toolTypeFromName(name: string): string | undefined {
  const tokens = name.toUpperCase().split(/[\s-]+/).filter(Boolean);
  for (let i = 0; i + 1 < tokens.length; i++) {
    const pair = `${tokens[i]}_${tokens[i + 1]}`;
    const t = TOOL_TYPE_ALIASES[pair] ?? (standardToolType(pair) && !/^\d+$/.test(pair) ? standardToolType(pair) : undefined);
    if (t) return t;
  }
  for (const tok of tokens) {
    if (/^\d/.test(tok)) continue;  // sizes and flute counts, not CAMWorks codes
    const t = TOOL_TYPE_ALIASES[tok] ?? standardToolType(tok);
    if (t) return t;
  }
  return undefined;
}

/**
 * Extracts cutting diameter and optional second dimension (flute length / Woodruff thickness) from
 * a tool description like "12mm woodruff 4mm" or "12x4 woodruff".
 */
export function parseToolDimensions(name: string): { diameterMm?: number; fluteLengthMm?: number } {
  const xMatch = name.match(/\b(\d+(?:\.\d+)?)\s*(mm|in|")?\s*[x\u00d7]\s*(\d+(?:\.\d+)?)\s*(mm|in|")?/i);
  if (xMatch) {
    const unit = (xMatch[4] ?? xMatch[2] ?? 'mm').toLowerCase();
    const scale = unit == 'in' || unit == '"' ? 25.4 : 1;
    const d = parseFloat(xMatch[1]) * scale;
    const fl = parseFloat(xMatch[3]) * scale;
    if (d > 0 && fl > 0) return {diameterMm: d, fluteLengthMm: fl};
  }
  const dia = diameterFromDescription(name);
  const tokens: number[] = [];
  const re = /(?:(\d+)\s*[- ]\s*)?(\d+)\s*\/\s*(\d+)\s*(?:"|in\b|inch)|(\d+(?:\.\d+)?)\s*(mm|in\b|inch|")/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(name)) != null) {
    if (m[2] && m[3] && parseInt(m[3]) > 0) {
      tokens.push(((m[1] ? parseInt(m[1]) : 0) + parseInt(m[2]) / parseInt(m[3])) * 25.4);
    } else if (m[4] && m[5]) {
      const u = m[5].toLowerCase();
      tokens.push(parseFloat(m[4]) * (u == 'mm' ? 1 : 25.4));
    }
  }
  return {
    diameterMm: dia ?? tokens[0],
    fluteLengthMm: tokens.length >= 2 ? tokens[1] : undefined,
  };
}

/** Validates and normalizes structured tool parameters, dropping invalid or unset fields. */
export function sanitizeToolParams(raw: Partial<ToolParams> | Record<string, unknown> | undefined): ToolParams {
  const out: ToolParams = {};
  if (!raw || typeof raw != 'object') return out;
  const r = raw as Record<string, unknown>;
  if (typeof r.type == 'string' && r.type.trim()) {
    const t = standardToolType(r.type.trim()) ?? TOOL_TYPE_ALIASES[r.type.trim().toUpperCase()];
    if (t) out.type = t;
  }
  const pos = (v: unknown, max = 1000): number | undefined => {
    const n = typeof v == 'number' ? v : (typeof v == 'string' && v.trim() != '' ? Number(v) : NaN);
    return Number.isFinite(n) && n > 0 && n <= max ? Math.round(n * 10000) / 10000 : undefined;
  };
  const dia = pos(r.diameterMm);
  if (dia != undefined) out.diameterMm = dia;
  const fl = pos(r.fluteLengthMm);
  if (fl != undefined) out.fluteLengthMm = fl;
  const sd = pos(r.shankDiameterMm);
  if (sd != undefined) out.shankDiameterMm = sd;
  if (r.cornerRadiusMm != undefined && r.cornerRadiusMm !== '') {
    const cr = typeof r.cornerRadiusMm == 'number' ? r.cornerRadiusMm : Number(r.cornerRadiusMm);
    if (Number.isFinite(cr) && cr >= 0 && cr <= 500) {
      out.cornerRadiusMm = Math.round(cr * 10000) / 10000;
    }
  }
  if (r.flutes != undefined && r.flutes !== '') {
    const flt = typeof r.flutes == 'number' ? r.flutes : Number(r.flutes);
    if (Number.isInteger(flt) && flt >= 1 && flt <= 32) {
      out.flutes = flt;
    }
  }
  if (r.tipAngleDeg != undefined && r.tipAngleDeg !== '') {
    const ang = typeof r.tipAngleDeg == 'number' ? r.tipAngleDeg : Number(r.tipAngleDeg);
    if (Number.isFinite(ang) && ang > 0 && ang < 180) {
      out.tipAngleDeg = Math.round(ang * 100) / 100;
    }
  }
  if (r.taperAngleDeg != undefined && r.taperAngleDeg !== '') {
    const tap = typeof r.taperAngleDeg == 'number' ? r.taperAngleDeg : Number(r.taperAngleDeg);
    if (Number.isFinite(tap) && tap > 0 && tap < 90) {
      out.taperAngleDeg = Math.round(tap * 100) / 100;
    }
  }
  if (typeof r.material == 'string' && r.material.trim()) {
    out.material = r.material.trim().substring(0, 24);
  }
  const so = pos(r.stickoutMm);
  if (so != undefined && (out.fluteLengthMm == undefined || so >= out.fluteLengthMm - 1e-6)) {
    out.stickoutMm = so;
  }
  if (typeof r.holderId == 'string' && r.holderId.trim()) {
    out.holderId = r.holderId.trim().substring(0, 64);
  }
  return out;
}

/** Validates stickout against flute length ([R259]); returns an error message or undefined when valid. */
export function validateToolStickout(
    stickoutMm: number | undefined,
    fluteLengthMm: number | undefined,
): string | undefined {
  if (stickoutMm == undefined) return undefined;
  if (!Number.isFinite(stickoutMm) || stickoutMm <= 0 || stickoutMm > 1000) {
    return 'Stickout must be a positive length.';
  }
  if (fluteLengthMm != undefined && Number.isFinite(fluteLengthMm) && stickoutMm < fluteLengthMm - 1e-6) {
    return `Stickout (${mmToDisplay(stickoutMm)}) must be at least flute length (${mmToDisplay(fluteLengthMm)}).`;
  }
  return undefined;
}

// ---- Tool holder library store ([R258], [R259])

/** Returns clones of every holder in the library, in library order ([R258], [R286]). */
/** All library holders, sorted alphabetically by name (natural, case-insensitive), as clones. */
export function getToolHolders(): ToolHolder[] {
  return [...holderLibrary.values()]
    .sort((a, b) => a.name.localeCompare(b.name, undefined, {numeric: true, sensitivity: 'base'}))
    .map(cloneHolder);
}

/** Returns a clone of the library holder with the given ID, or undefined (treated as no holder). */
export function getToolHolder(id: string | undefined): ToolHolder | undefined {
  if (!id) return undefined;
  const h = holderLibrary.get(id);
  return h ? cloneHolder(h) : undefined;
}

/** Adds or updates a library holder (any ID, including seeded defaults) and persists it to `tools.json` ([R258]). */
export function saveToolHolder(
    holder: ToolHolder,
): Promise<{ ok: true; holder: ToolHolder } | { ok: false; error: string }> {
  const clean = sanitizeHolder(holder);
  if (!clean) {
    return Promise.resolve({ok: false, error: 'Holder must have a name and at least one valid segment.'});
  }
  if (!isOffline() && (!toolsReady() || syncBusy)) return Promise.resolve({ok: false, error: 'Refreshing tools.'});
  beginEdit();
  holderLibrary.set(clean.id, clean);
  if (isOffline()) saveDraft();
  else changed();
  return saveToolParams().then(() => ({ok: true as const, holder: cloneHolder(clean)}));
}

/**
 * Merges holders into the library in one edit and one `tools.json` write ([R295]): a holder whose ID
 * exists replaces it, others are added, nothing is deleted. All holders are sanitized first; any
 * invalid one rejects the whole batch with the library unchanged.
 */
export function importToolHolders(
    holders: readonly ToolHolder[],
): Promise<{ ok: true; added: number; replaced: number } | { ok: false; error: string }> {
  const clean: ToolHolder[] = [];
  for (const h of holders) {
    const c = sanitizeHolder(h);
    if (!c) return Promise.resolve({ok: false, error: 'Holder must have a name and at least one valid segment.'});
    clean.push(c);
  }
  if (!isOffline() && (!toolsReady() || syncBusy)) return Promise.resolve({ok: false, error: 'Refreshing tools.'});
  beginEdit();
  let replaced = 0;
  for (const h of clean) {
    if (holderLibrary.has(h.id)) replaced++;
    holderLibrary.set(h.id, h);
  }
  if (isOffline()) saveDraft();
  else changed();
  return saveToolParams().then(() => ({ok: true as const, added: clean.length - replaced, replaced}));
}

/**
 * Deletes a library holder from `tools.json` and clears `holderId` on any tool slot referencing it
 * ([R259], [R286]). Unknown IDs are ignored and return false.
 */
export function deleteToolHolder(id: string): Promise<boolean> {
  if (!id || !holderLibrary.has(id)) {
    return Promise.resolve(false);
  }
  if (!isOffline() && (!toolsReady() || syncBusy)) return Promise.resolve(false);
  beginEdit();
  holderLibrary.delete(id);
  for (let n = 1; n <= TOOL_COUNT; n++) {
    if (tools[n].holderId == id) {
      delete tools[n].holderId;
    }
    const rec = savedParams.get(n);
    if (rec && rec.holderId == id) {
      delete rec.holderId;
      if (!hasToolParams(rec)) {
        savedParams.delete(n);
      }
    }
  }
  if (isOffline()) saveDraft();
  else changed();
  return saveToolParams().then(() => true);
}

/** Resolves a tool table slot's configured holder and stickout for G-code fallback ([R260]). */
export function resolveSlotHolder(n: number): ResolvedToolHolder | undefined {
  if (!Number.isInteger(n) || n < 1 || n > TOOL_COUNT || isEmpty(n)) return undefined;
  const p = effectiveToolParams(n);
  if (!p.holderId) return undefined;
  const holder = getToolHolder(p.holderId);
  if (!holder || holder.segments.length == 0) return undefined;
  const hasExplicit = p.stickoutMm != undefined && Number.isFinite(p.stickoutMm) && p.stickoutMm > 0;
  const stickoutMm = hasExplicit
      ? p.stickoutMm!
      : Math.max((p.fluteLengthMm ?? 0) + 5, (p.diameterMm ?? 6) * 2, 15);
  return {
    stickoutMm,
    segments: holder.segments,
    holderName: holder.name,
    stickoutExplicit: hasExplicit,
  };
}

setToolHolderFallback(resolveSlotHolder);

export function hasToolParams(p: ToolParams | undefined): boolean {
  if (!p) return false;
  return TOOL_PARAM_KEYS.some(k => p[k] != undefined);
}

export function extractToolParams(entry: ToolParams | undefined): ToolParams {
  const out: ToolParams = {};
  if (!entry) return out;
  for (const k of TOOL_PARAM_KEYS) {
    if (entry[k] != undefined) {
      (out as any)[k] = entry[k];
    }
  }
  return out;
}

function applyParamsToEntry(entry: ToolEntry, params: ToolParams | undefined) {
  for (const k of TOOL_PARAM_KEYS) {
    if (params && params[k] != undefined) {
      (entry as any)[k] = params[k];
    } else {
      delete (entry as any)[k];
    }
  }
}

function reconcileSlot(n: number) {
  const entry = tools[n];
  if (!entry || n == 0) return;
  const rec = savedParams.get(n);
  const currentName = entry.name || EMPTY_NAME;
  if (rec && rec.name == currentName) {
    applyParamsToEntry(entry, rec);
  } else {
    applyParamsToEntry(entry, undefined);
  }
}

function flutesFromName(name: string): number | undefined {
  const m = /\b(\d+)\s*fl(?:utes?)?\b/i.exec(name);
  if (!m) return undefined;
  const n = parseInt(m[1], 10);
  return Number.isInteger(n) && n >= 1 && n <= 32 ? n : undefined;
}

/**
 * Effective structured tool parameters for slot n: explicit `tools.json` fields win, falling back
 * to values parsed from the tool's `$TT` name when no structured value is stored.
 */
export function effectiveToolParams(n: number): ToolParams {
  const entry = tools[n];
  if (!entry || n < 1 || n > TOOL_COUNT || isEmpty(n)) return {};
  const explicit = extractToolParams(entry);
  const parsed = hasCustomName(n) ? parseToolDimensions(entry.name) : {};
  const type = explicit.type ?? (hasCustomName(n) ? toolTypeFromName(entry.name) : undefined);
  const diameterMm = explicit.diameterMm ?? parsed.diameterMm;
  const fluteLengthMm = explicit.fluteLengthMm ?? parsed.fluteLengthMm;
  const shankDiameterMm = explicit.shankDiameterMm
      ?? (type == 'WOODRUFF' && diameterMm != undefined ? Math.min(diameterMm / 2, 8) : undefined);
  const flutes = explicit.flutes ?? (hasCustomName(n) ? flutesFromName(entry.name) : undefined);
  return {
    ...explicit,
    ...(type != undefined ? {type} : {}),
    ...(diameterMm != undefined ? {diameterMm} : {}),
    ...(fluteLengthMm != undefined ? {fluteLengthMm} : {}),
    ...(shankDiameterMm != undefined ? {shankDiameterMm} : {}),
    ...(flutes != undefined ? {flutes} : {}),
  };
}

/** Auto-generates a concise firmware-safe tool name from structured parameters. */
export function autoToolName(params: ToolParams): string {
  const parts: string[] = [];
  if (params.diameterMm != undefined) {
    parts.push(`${+params.diameterMm.toFixed(3)}mm`);
  }
  const typeLabel = params.type ? params.type.toLowerCase().replace(/_/g, ' ') : 'tool';
  parts.push(typeLabel);
  if (params.type == 'PROBE') {
    return cleanName(parts.join(' '));
  }
  if (params.cornerRadiusMm != undefined && params.cornerRadiusMm > 0) {
    parts.push(`R${+params.cornerRadiusMm.toFixed(3)}`);
  }
  if (params.tipAngleDeg != undefined) {
    parts.push(`${+params.tipAngleDeg.toFixed(2)}deg`);
  }
  if (params.type == 'WOODRUFF' && params.fluteLengthMm != undefined) {
    parts.push(`${+params.fluteLengthMm.toFixed(3)}mm`);
  }
  if (params.flutes != undefined) {
    parts.push(`${params.flutes}FL`);
  }
  return cleanName(parts.join(' '));
}

/**
 * The library holder that best fits a shank for a tool type ([R293]): the first grip in the type's
 * order with any fitting holder, then the smallest capacity (ties: library name order). Holders whose
 * capacity is unknown or doesn't fit the shank are never picked.
 */
export function defaultHolderFor(type: string, shankDiameterMm: number | undefined): string | undefined {
  const t = sanitizeToolParams({type}).type as ToolType | undefined;
  if (!t || !(t in TOOL_TYPE_DEFAULTS) || shankDiameterMm == undefined || !(shankDiameterMm > 0)) return undefined;
  const holders = getToolHolders().map(h => ({h, fit: holderShankFit(h)}));
  for (const grip of holderGripsFor(t)) {
    const fits = holders.filter(({fit}) => fit?.grip == grip
        && shankDiameterMm >= fit.minMm - 1e-6 && shankDiameterMm <= fit.maxMm + 1e-6);
    if (fits.length) return fits.reduce((a, b) => (b.fit!.maxMm < a.fit!.maxMm ? b : a)).h.id;
  }
  return undefined;
}

/**
 * Fields to fill when the Type of a tool with the `current` geometry changes to `type` ([R292]):
 * every field [U70] shows for that type that is unset in `current`, from `TOOL_TYPE_DEFAULTS`
 * (lengths scaled by a user-set Ø, except tapered tools and probes), kept valid against the set
 * fields (stickout ≥ flute length + 5 mm, corner R < Ø/2), plus a fitting default holder. Set fields
 * are never returned, so they are never overwritten; hidden fields are left alone.
 */
export function toolTypeFill(current: ToolParams, type: string): ToolParams {
  const t = sanitizeToolParams({type}).type as ToolType | undefined;
  const base = t ? TOOL_TYPE_DEFAULTS[t] : undefined;
  if (!t || !base) return {};
  const unset = (k: keyof ToolParams) => current[k] == undefined || current[k] === '';
  const scale = !UNSCALED_DEFAULT_TYPES.has(t) && current.diameterMm && base.diameterMm
      ? current.diameterMm / base.diameterMm : 1;
  const r2 = (x: number) => Math.round(x * 100) / 100;
  const out: ToolParams = {};
  for (const k of Object.keys(base) as (keyof ToolParams)[]) {
    if (!unset(k)) continue;
    const v = base[k];
    (out as Record<string, unknown>)[k] = typeof v == 'number' && SCALED_DEFAULT_KEYS.has(k) ? r2(v * scale) : v;
  }
  if (out.shankDiameterMm != undefined && scale < 1) {
    out.shankDiameterMm = Math.max(out.shankDiameterMm, Math.min(MIN_DEFAULT_SHANK_MM, base.shankDiameterMm!));
  }
  const dia = current.diameterMm ?? out.diameterMm;
  if (out.cornerRadiusMm != undefined && dia != undefined && out.cornerRadiusMm >= dia / 2) {
    out.cornerRadiusMm = r2(dia / 4);
  }
  if (out.fluteLengthMm != undefined && current.stickoutMm != undefined && out.fluteLengthMm > current.stickoutMm) {
    out.fluteLengthMm = current.stickoutMm;
  }
  const flute = current.fluteLengthMm ?? out.fluteLengthMm;
  if (out.stickoutMm != undefined && flute != undefined) {
    out.stickoutMm = Math.max(out.stickoutMm, r2(flute + STICKOUT_MARGIN_MM));
  }
  if (unset('holderId')) {
    const holderId = defaultHolderFor(t, current.shankDiameterMm ?? out.shankDiameterMm);
    if (holderId) out.holderId = holderId;
  }
  return out;
}

function formatTrimmedLength(mm: number): string {
  return mmToDisplay(mm).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
}

/** Compact structured property summary shown on the Tools page when a slot has parameters saved. */
export function formatToolSummary(n: number): string {
  const entry = tools[n];
  if (!entry || isEmpty(n) || !hasToolParams(entry)) return '';
  const unit = isInchMode() ? '"' : '';
  if (entry.type == 'PROBE') {
    if (entry.diameterMm != undefined) {
      return `\u00d8${formatTrimmedLength(entry.diameterMm)}${isInchMode() ? '"' : 'mm'} probe`;
    }
    return 'Probe';
  }
  const bits: string[] = [];
  if (entry.type) {
    const label = entry.type.toLowerCase().replace(/_/g, ' ');
    bits.push(label.charAt(0).toUpperCase() + label.slice(1));
  }
  if (entry.diameterMm != undefined) {
    bits.push(`\u00d8${formatTrimmedLength(entry.diameterMm)}${unit}`);
  }
  if (entry.cornerRadiusMm != undefined && entry.cornerRadiusMm > 0) {
    bits.push(`R${formatTrimmedLength(entry.cornerRadiusMm)}${unit}`);
  }
  if (entry.tipAngleDeg != undefined) {
    bits.push(`${+entry.tipAngleDeg.toFixed(2)}\u00b0`);
  }
  if (entry.taperAngleDeg != undefined) {
    bits.push(`${+entry.taperAngleDeg.toFixed(2)}\u00b0`);
  }
  if (entry.fluteLengthMm != undefined) {
    bits.push(`\u2195${formatTrimmedLength(entry.fluteLengthMm)}${unit}`);
  }
  if (entry.flutes != undefined) {
    bits.push(`${entry.flutes}FL`);
  }
  if (bits.length == 0) {
    if (entry.shankDiameterMm != undefined) {
      bits.push(`Shank \u00d8${formatTrimmedLength(entry.shankDiameterMm)}${unit}`);
    } else if (entry.material) {
      bits.push(entry.material);
    } else if (entry.holderId) {
      bits.push(getToolHolder(entry.holderId)?.name ?? entry.holderId);
    } else if (entry.stickoutMm != undefined) {
      bits.push(`SO ${formatTrimmedLength(entry.stickoutMm)}${unit}`);
    }
  }
  return bits.join(' \u00b7 ');
}

/** Ignore reads completed after a disconnect or a newer refresh. Only 404 means an empty file. */
export async function loadToolParams(): Promise<void> {
  if (isOffline() || syncBusy || typeof sendHttpRequest != 'function') return;
  const request = ++fileRequest;
  try {
    const text = await sendHttpRequest(TOOLS_FILE_NAME).catch(reason => {
      if (reason?.status == 404) return '{"tools":{}}';
      throw reason;
    });
    if (request != fileRequest || isOffline() || syncBusy) return;
    const parsed = JSON.parse(text);
    if (!parsed?.tools || typeof parsed.tools != 'object' || Array.isArray(parsed.tools)
        || (parsed.holders != null && !Array.isArray(parsed.holders))) throw new Error('Invalid tools.json');
    const records = new Map<number, SavedToolRecord>();
    const saved: ToolHolder[] = [];
    for (const raw of parsed.holders ?? []) {
      const h = sanitizeHolder(raw);
      if (!h) throw new Error('Invalid holder');
      saved.push(h);
    }
    // [R286] Until a library has been saved (tools.json version < 2), seed it with the defaults.
    const library = Number(parsed.version) >= HOLDER_LIBRARY_VERSION ? saved : seedHolderLibrary(saved);
    for (let n = 1; n <= TOOL_COUNT; n++) {
      const item = parsed.tools[n];
      if (!item) continue;
      const params = sanitizeToolParams(item);
      if (hasToolParams(params)) records.set(n, {name: cleanName(item.name ?? EMPTY_NAME), ...params});
    }
    holderLibrary.clear();
    for (const h of library) holderLibrary.set(h.id, h);
    savedParams.clear();
    records.forEach((rec, n) => savedParams.set(n, rec));
    for (let n = 1; n <= TOOL_COUNT; n++) reconcileSlot(n);
    freshFile = cacheable = true;
    changed();
    trySync();
  } catch (reason) {
    if (request != fileRequest || isOffline()) return;
    console.log('Tool parameters not loaded: ' + reason);
    if (offline.pending) messages.warning('Offline tool edits pending: cannot read tools.json.');
  }
}

function toolFile(table: ToolSnapshot) {
  // [R286] Always write the full library (even when empty) so deleted defaults never return.
  const holders = table.holders.map(({id, name, style, segments}) => ({id, name, style, segments}));
  return JSON.stringify({version: HOLDER_LIBRARY_VERSION, tools: table.saved, holders}, null, 2);
}

/** Persists the online tool parameters. Offline callers have already saved their draft. */
export function saveToolParams(): Promise<void> {
  if (isOffline() || syncBusy || typeof writeFile != 'function') return Promise.resolve();
  const body = toolFile(snapshot());
  let req: Promise<unknown>;
  try {
    req = Promise.resolve(writeFile(TOOLS_FILE_NAME, body));
  } catch (reason) {
    console.log('Cannot save tool parameters: ' + reason);
    return Promise.resolve();
  }
  return req
      .then(() => undefined)
      .catch(reason => {
        console.log('Cannot save tool parameters: ' + reason);
        messages.warning('Cannot save tool parameters to tools.json.');
      });
}

/** Clears `type: 'PROBE'` from any slot other than `keepSlot` so at most one master probe exists ([R283]). */
function clearOtherProbeSlots(keepSlot: number, tasks: Promise<unknown>[], offlineMode: boolean) {
  for (let k = 1; k <= TOOL_COUNT; k++) {
    if (k == keepSlot || tools[k].type != 'PROBE') continue;
    const otherParams = extractToolParams(tools[k]);
    delete otherParams.type;
    const prevName = tools[k].name || EMPTY_NAME;
    const had = savedParams.has(k);
    const nextName = hasToolParams(otherParams) ? autoToolName(otherParams) : (had ? EMPTY_NAME : prevName);
    tools[k].name = nextName;
    applyParamsToEntry(tools[k], otherParams);
    if (hasToolParams(otherParams)) {
      savedParams.set(k, {name: nextName, ...otherParams});
    } else {
      savedParams.delete(k);
    }
    if (!offlineMode && nextName != prevName) {
      pendingNameWrites.set(k, (pendingNameWrites.get(k) ?? 0) + 1);
      const cmd = Promise.resolve(
          sendCommandAndGetStatus(`$T${k}=${nextName},${formatFirmwareOffset(tools[k].offset)}`),
      ).finally(() => {
        const left = (pendingNameWrites.get(k) ?? 1) - 1;
        if (left <= 0) pendingNameWrites.delete(k);
        else pendingNameWrites.set(k, left);
      });
      tasks.push(cmd);
    }
  }
}

/**
 * Updates structured geometry parameters for slot n without disturbing its Z length offset ([R122]).
 * Auto-generates the internal FluidNC firmware tool name from the geometry and syncs `$T<n>=`
 * whenever the generated name changes. Explicit `undefined` values in `patch` clear that field.
 */
export function setToolParams(n: number, patch: Partial<ToolParams>): Promise<unknown> {
  if (n < 1 || n > TOOL_COUNT) return Promise.resolve();
  if (!isOffline() && (!toolsReady() || syncBusy)) return Promise.resolve();
  beginEdit();
  const oldRef = referenceToolNumber();
  const base = extractToolParams(tools[n]);
  const mergedRaw: Record<string, unknown> = {...base};
  for (const k of TOOL_PARAM_KEYS) {
    if (k in patch) {
      mergedRaw[k] = patch[k];
    }
  }
  const merged = sanitizeToolParams(mergedRaw);
  const wasEmpty = isEmpty(n);
  if (wasEmpty && !hasToolParams(merged)) {
    return Promise.resolve();
  }
  const tasks: Promise<unknown>[] = [];
  if (merged.type == 'PROBE') {
    clearOtherProbeSlots(n, tasks, isOffline());
  }
  const prevName = tools[n].name || EMPTY_NAME;
  const had = savedParams.has(n);
  const legacyMetadata = isOffline() && !wasEmpty && !tools[n].type && !tools[n].diameterMm
      && Object.keys(patch).every(k => ['flutes', 'material', 'holderId', 'stickoutMm'].includes(k));
  const nextName = legacyMetadata ? prevName : hasToolParams(merged) ? autoToolName(merged) : (had ? EMPTY_NAME : prevName);
  tools[n].name = nextName;
  applyParamsToEntry(tools[n], merged);
  if (hasToolParams(merged)) {
    savedParams.set(n, {name: nextName, ...merged});
  } else {
    savedParams.delete(n);
  }
  if (isOffline()) {
    saveDraft();
    return Promise.resolve();
  }
  const newRef = referenceToolNumber();
  handleReferenceChange(oldRef, newRef);
  if (nextName != prevName) {
    pendingNameWrites.set(n, (pendingNameWrites.get(n) ?? 0) + 1);
    const cmd = Promise.resolve(
        sendCommandAndGetStatus(`$T${n}=${nextName},${formatFirmwareOffset(tools[n].offset)}`),
    ).finally(() => {
      const left = (pendingNameWrites.get(n) ?? 1) - 1;
      if (left <= 0) pendingNameWrites.delete(n);
      else pendingNameWrites.set(n, left);
    });
    tasks.push(cmd);
  }
  if (hasToolParams(merged) || had) {
    tasks.push(saveToolParams());
  }
  changed();
  return tasks.length == 0 ? Promise.resolve() : (tasks.length == 1 ? tasks[0] : Promise.all(tasks));
}

/**
 * Sets slot n's Type from [U70] ([R292]): also fills every unset field shown for that type with
 * `toolTypeFill` defaults, keeping values parsed from a legacy `$TT` name (Ø, flute length, shank,
 * flutes) as set values. Clearing the Type (`undefined`) fills nothing.
 */
export function setToolType(n: number, type: string | undefined): Promise<unknown> {
  if (!type) return setToolParams(n, {type: undefined});
  if (n < 1 || n > TOOL_COUNT) return Promise.resolve();
  const explicit = extractToolParams(tools[n]);
  const eff = effectiveToolParams(n);
  const parsed: ToolParams = {};
  for (const k of ['diameterMm', 'fluteLengthMm', 'shankDiameterMm', 'flutes'] as const) {
    if (explicit[k] == undefined && eff[k] != undefined) (parsed as Record<string, unknown>)[k] = eff[k];
  }
  const current = {...explicit, ...parsed};
  return setToolParams(n, {...parsed, ...toolTypeFill(current, type), type});
}

/** Names an empty slot (with optional structured geometry): a new tool with no length yet. */
export function addTool(n: number, name: string, params?: ToolParams): Promise<unknown> {
  if (!toolsReady() || syncBusy) return Promise.reject(new Error('Tool table is not ready.'));
  const oldRef = referenceToolNumber();
  const cleanParams = sanitizeToolParams(params);
  const tasks: Promise<unknown>[] = [];
  if (cleanParams.type == 'PROBE') {
    clearOtherProbeSlots(n, tasks, false);
  }
  let cleaned = cleanName(name);
  if (cleaned == EMPTY_NAME && hasToolParams(cleanParams)) {
    cleaned = autoToolName(cleanParams);
  }
  measured.delete(n);
  saveMeasured();
  tools[n].name = cleaned;
  tools[n].offset = 0;
  applyParamsToEntry(tools[n], cleanParams);
  const had = savedParams.has(n);
  if (cleaned != EMPTY_NAME && hasToolParams(cleanParams)) {
    savedParams.set(n, {name: cleaned, ...cleanParams});
  } else {
    savedParams.delete(n);
  }
  handleReferenceChange(oldRef, referenceToolNumber());
  const save = (hasToolParams(cleanParams) || had) ? saveToolParams() : Promise.resolve();
  return Promise.all([
    ...tasks,
    sendCommandAndGetStatus(`$T${n}=${cleaned},0`),
    save,
  ]).then(() => changed());
}

/**
 * Updates an existing tool slot's structured geometry and/or name while preserving its measured Z
 * length offset ([R105], [R122]).
 */
export function updateTool(n: number, opts: { name?: string; params?: Partial<ToolParams> }): Promise<unknown> {
  if (!toolsReady() || syncBusy) return Promise.reject(new Error('Tool table is not ready.'));
  if (n < 1 || n > TOOL_COUNT || isEmpty(n)) return Promise.resolve();
  const oldRef = referenceToolNumber();
  const tasks: Promise<unknown>[] = [];
  const nextName = opts.name != undefined ? cleanName(opts.name) : tools[n].name;
  const nameChanged = opts.name != undefined && nextName != EMPTY_NAME && nextName != tools[n].name;
  if (nameChanged) {
    tools[n].name = nextName;
  }
  const mergedRaw: Record<string, unknown> = {...extractToolParams(tools[n])};
  if (opts.params) {
    for (const k of TOOL_PARAM_KEYS) {
      if (k in opts.params) {
        mergedRaw[k] = opts.params[k];
      }
    }
  }
  const merged = sanitizeToolParams(mergedRaw);
  if (merged.type == 'PROBE') {
    clearOtherProbeSlots(n, tasks, false);
  }
  applyParamsToEntry(tools[n], merged);
  const had = savedParams.has(n);
  if (hasToolParams(merged)) {
    savedParams.set(n, {name: tools[n].name, ...merged});
  } else {
    savedParams.delete(n);
  }
  handleReferenceChange(oldRef, referenceToolNumber());
  if (hasToolParams(merged) || had) {
    tasks.push(saveToolParams());
  }
  if (nameChanged) {
    tasks.push(sendCommandAndGetStatus(`$T${n}=${tools[n].name},${formatFirmwareOffset(tools[n].offset)}`));
  }
  changed();
  return Promise.all(tasks);
}

/** Selects the tool, syncs its tool length offset (G43.1), then asks for the parser state ($G). */
export function loadTool(n: number) {
  if (!toolsReady() || syncBusy) return;
  const session = generation;
  sendCommandAndGetStatus(`T${n}`)
      .then(() => {
        if (session == generation && toolsReady()) return sendCommandAndGetStatus(toolLengthOffsetCommand(n));
      })
      .then(() => {
        if (session == generation && toolsReady()) return sendCommandAndGetStatus(GET_PARSER_STATE_CMD);
      })
      .catch(reason => { if (!isOffline()) messages.warning(String(reason)); });
}

export function clearTool(n: number) {
  if (isOffline()) {
    beginEdit();
    tools[n].name = EMPTY_NAME;
    applyParamsToEntry(tools[n], undefined);
    savedParams.delete(n);
    saveDraft([n]);
    return;
  }
  if (!toolsReady() || syncBusy) return;
  const oldRef = referenceToolNumber();
  measured.delete(n);
  saveMeasured();
  tools[n].name = EMPTY_NAME;
  tools[n].offset = 0;
  applyParamsToEntry(tools[n], undefined);
  const had = savedParams.delete(n);
  handleReferenceChange(oldRef, referenceToolNumber());
  sendCommandAndGetStatus(`$T${n}=${EMPTY_NAME},0`);
  if (had) {
    void saveToolParams();
  }
  changed();
}

/** Options of {@link replaceTools} for a tool table import ([R307]). */
export interface ReplaceToolsOptions {
  /** Library holders merged in the same `tools.json` write ([R295] rules: same ID replaces, none deleted). */
  holders?: readonly ToolHolder[];
  /**
   * [R307] Never trust imported lengths: clear the reference Z and the measured set, mark every
   * defined slot unmeasured (reference first), name geometry-only slots from their geometry, and when
   * connected send `G43.1 Z0` after the slot writes ([R300]).
   */
  remeasure?: boolean;
  /**
   * [R315] Simulator import only: the file's lengths and reference Z. Applied only when connected to
   * a controller whose `[ESP800]` says `simulator:yes` ([C4]); ignored offline or on a real controller.
   */
  lengths?: {slots: readonly ImportedToolLength[]; referenceZ?: number};
}

/** One imported slot's Z offset (mm, relative to the reference tool) and measured flag ([R315]). */
export interface ImportedToolLength {
  number: number;
  offsetMm: number;
  measured: boolean;
}

/**
 * Replaces the whole table with these tools (number, name, and optional structured geometry):
 * the other slots are emptied and every length has to be measured again (offset `0` on the
 * controller; offline as a draft, [R266]). Resolves `false` (changing nothing) when the table is not
 * ready or a holder is invalid, else `true` once the controller and `tools.json` writes are sent.
 */
export function replaceTools(newTools: ReplaceToolSpec[], opts: ReplaceToolsOptions = {}): Promise<boolean> {
  const local = isOffline();
  if (!local && (!toolsReady() || syncBusy)) return Promise.resolve(false);
  // Imported lengths reach only the simulator, never a real controller or an offline draft ([R315]).
  const simLengths = !local && opts.remeasure && firmware.simulator === true ? opts.lengths : undefined;
  const holders: ToolHolder[] = [];
  for (const h of opts.holders ?? []) {
    const clean = sanitizeHolder(h);
    if (!clean) return Promise.resolve(false);
    holders.push(clean);
  }
  beginEdit();
  if (!local) {
    measured.clear();
    saveMeasured();
    if (unmeasured.size > 0) {
      unmeasured.clear();
      localStorage.setItem(UNMEASURED_KEY, '[]');
    }
  }
  for (const h of holders) holderLibrary.set(h.id, h);
  const hadAny = savedParams.size > 0;
  savedParams.clear();
  let anyParams = false;
  const defined: number[] = [];
  const names: string[] = [];
  for (let n = 1; n <= TOOL_COUNT; n++) {
    const t = newTools.find(item => item.number == n);
    let cleaned = t ? cleanName(t.name) : EMPTY_NAME;
    const cleanParams = t ? sanitizeToolParams(t) : {};
    if (opts.remeasure && cleaned == EMPTY_NAME && hasToolParams(cleanParams)) cleaned = autoToolName(cleanParams);
    applyParamsToEntry(tools[n], cleanParams);
    if (t && cleaned != EMPTY_NAME && hasToolParams(cleanParams)) {
      savedParams.set(n, {name: cleaned, ...cleanParams});
      anyParams = true;
    }
    if (cleaned != EMPTY_NAME || hasToolParams(cleanParams)) defined.push(n);
    if (local || opts.remeasure) tools[n].name = cleaned;
    if (!local) tools[n].offset = 0;
    names[n] = cleaned;
  }
  if (opts.remeasure) {
    measured.clear();
    tools[0].offset = 0;
    try { localStorage.removeItem(REFERENCE_KEY); } catch { /* ignore */ }
    const ref = referenceToolNumber();
    if (simLengths) {
      // [R315] measured as the file says; the reference only with the file's reference Z.
      const file = new Map(simLengths.slots.map(l => [l.number, l]));
      const refZ = simLengths.referenceZ;
      for (const n of defined) {
        const len = file.get(n);
        if (!len?.measured || !Number.isFinite(len.offsetMm)) continue;
        if (n == ref) {
          if (refZ == undefined || !Number.isFinite(refZ)) continue;
          tools[0].offset = refZ;
          try { localStorage.setItem(REFERENCE_KEY, String(refZ)); } catch { /* ignore */ }
        } else {
          tools[n].offset = len.offsetMm;
        }
        measured.add(n);
      }
    }
    saveMeasured();
    unmeasured.clear();
    for (const n of defined.includes(ref) ? [ref, ...defined] : defined) {
      if (!measured.has(n)) unmeasured.add(n);
    }
    localStorage.setItem(UNMEASURED_KEY, JSON.stringify([...unmeasured]));
  }
  if (local) {
    saveDraft(opts.remeasure ? range(1, TOOL_COUNT) : tools.slice(1).filter(t => !isEmpty(t.number)
        || previouslyMeasured(t.number) || baseline!.tools[t.number - 1].name != EMPTY_NAME).map(t => t.number));
    return Promise.resolve(true);
  }
  const tasks: Promise<unknown>[] = [];
  for (let n = 1; n <= TOOL_COUNT; n++) {
    const offset = tools[n].offset == 0 ? '0' : formatFirmwareOffset(tools[n].offset);
    tasks.push(sendCommandAndGetStatus(`$T${n}=${names[n]},${offset}`));
  }
  // [R300] no stale active TLO: G43.1 Z0, or on the simulator the active tool's imported offset ([R315]).
  if (opts.remeasure) tasks.push(sendCommandAndGetStatus(simLengths ? toolLengthOffsetCommand(currentModal.tool) : 'G43.1 Z0'));
  if (anyParams || hadAny || holders.length) {
    tasks.push(saveToolParams());
  }
  changed();
  return Promise.all(tasks).then(() => true);
}

/** Machine Z (mm) of the latest tool length measurement this session, any tool ([R361]). */
let lastMeasurement: {tool: number, z: number} | undefined;

/** Two manual measurements closer than this in machine Z are taken at "the same height" ([R361]). */
export const SAME_HEIGHT_EPS_MM = 0.01;

export interface SameHeightMeasurement {
  /** The tool already measured at that height: the reference tool, or the previously measured tool. */
  tool: number;
  /** That tool's machine Z (mm). */
  z: number;
  /** The offset tool `n` would get (mm). */
  offset: number;
}

/**
 * A manual measurement of non-reference tool `n` at machine Z `zMPos` (mm) that is suspicious: at the
 * same height (|Δ| < 0.01 mm) as the reference measurement or the previous tool measurement, which
 * usually means Z was not moved to touch off this tool ([R361], [M92]). Undefined when it looks fine.
 */
export function sameHeightMeasurement(n: number, zMPos: number): SameHeightMeasurement | undefined {
  const ref = referenceToolNumber();
  if (n < 1 || n > TOOL_COUNT || n == ref) return undefined;
  const offset = zMPos - tools[0].offset;
  if (isMeasured(ref) && Math.abs(zMPos - tools[0].offset) < SAME_HEIGHT_EPS_MM) {
    return {tool: ref, z: tools[0].offset, offset};
  }
  if (lastMeasurement && lastMeasurement.tool != n && Math.abs(zMPos - lastMeasurement.z) < SAME_HEIGHT_EPS_MM) {
    return {tool: lastMeasurement.tool, z: lastMeasurement.z, offset};
  }
  return undefined;
}

/** [M92] The confirmation text for a suspicious same-height manual measurement ([R361]). */
export function sameHeightMessage(n: number, same: SameHeightMeasurement): string {
  const digits = isInchMode() ? 4 : 3;
  const z = mmToCurrent(same.z).toFixed(digits);
  const offset = mmToCurrent(Math.abs(same.offset) < 0.0005 ? 0 : same.offset).toFixed(digits);
  return `T${n} is at the same height as T${same.tool} (Z ${z}). Did you move Z to touch off this tool? Its offset would be ${offset}.`;
}

/**
 * Sets the tool length offset for the current tool based on a Z machine position.
 * The tool table stores relative Z offsets between the tool and the reference tool
 * (`referenceToolNumber()`: the configured `PROBE` slot, else `T1`).
 * The absolute Z position of the reference tool is stored in tool 0 and its offset is 0.
 */
export const setCurrentToolOffset = (zMPos: number): Promise<boolean> => {
  const n = currentModal.tool;
  const ref = referenceToolNumber();
  if (n < 1 || n > TOOL_COUNT) return Promise.resolve(false);
  if (!toolsReady() || syncBusy || (toolReferenceRequired() && n != ref)) return Promise.resolve(false);
  const offset = n == ref ? 0 : zMPos - tools[0].offset;
  const session = generation;
  const tloCmd = toolLengthOffsetCommand(n, offset);
  const record = (): boolean => {
    if (session != generation || isOffline()) return false;
    if (n == ref) {
      tools[0].offset = zMPos;
      localStorage.setItem(REFERENCE_KEY, String(zMPos));
    }
    tools[n].offset = offset;
    lastMeasurement = {tool: n, z: zMPos};
    measured.add(n);
    saveMeasured();
    if (unmeasured.delete(n)) localStorage.setItem(UNMEASURED_KEY, JSON.stringify([...unmeasured]));
    messages.info(n == ref ? `T${ref} measured: reference set` : `T${n} measured: ${offset >= 0 ? '+' : ''}${mmToDisplay(offset)}`);
    changed();
    return true;
  };
  const ack = sendCommandAndGetStatus(`$T${n}=${cleanName(tools[n].name)},${formatFirmwareOffset(offset)}`);
  if (unmeasured.has(n)) {
    // An unsuccessful write must not make a stale length or reference valid again.
    return ack.then(() => {
      if (!record()) return false;
      return sendCommandAndGetStatus(tloCmd).then(() => true, () => true);
    }, reason => {
      messages.warning(`T${n} remains unmeasured: ${reason}`);
      return false;
    });
  }
  record();
  const tlo = sendCommandAndGetStatus(tloCmd);
  return Promise.all([ack.catch(() => {}), tlo.catch(() => {})]).then(() => true);
};

/** Whether the controller has reported its tool table (`[TOOLS:]`) at least once. */
export let toolTableReported = false;
/** True on a fresh connection until `onConnected()` has issued the initial `requestTools()`. */
let initialToolsRequest = false;

function parseToolRow(row: string): {n: number, name: string, offset: number} | undefined {
  const first = row.indexOf(',');
  const last = row.lastIndexOf(',');
  if (first <= 0 || last <= first) return undefined;
  const n = Number(row.slice(0, first));
  const name = row.slice(first + 1, last);
  const offsetText = row.slice(last + 1).trim();
  const offset = Number(offsetText);
  if (!Number.isInteger(n) || !offsetText || !Number.isFinite(offset)) return undefined;
  return {n, name, offset};
}

export const processTools = (msg: string) => {
  if (isOffline()) return;
  if (!msg.startsWith('[TOOLS:') || !msg.endsWith(']')) return;
  // Real FluidNC's LogStream appends `]` to every `[...` line, so atc_tool_table emits `[TOOLS:...]]` ([C2]).
  const rows = msg.replace(/^\[TOOLS:/, '').replace(/\]+$/, '').split(';').filter(Boolean);
  const seen = new Set<number>();
  const parsed: {n: number, name: string, offset: number}[] = [];
  for (const row of rows) {
    const entry = parseToolRow(row);
    if (!entry || entry.n < 1 || entry.n > TOOL_COUNT || seen.has(entry.n)) return;
    seen.add(entry.n);
    parsed.push(entry);
  }
  fullTable = seen.size == TOOL_COUNT;
  toolTableReported = cacheable = true;
  parsed.forEach(entry => setToolEntry(entry.n, entry.name, entry.offset, false));
  changed();
  trySync();
};

export const processTool = (msg: string) => {
  if (isOffline()) return;
  const entry = parseToolRow(msg.replace(/^\[TOOL:/, '').replace(/\]+$/, ''));
  if (!entry) return;
  setToolEntry(entry.n, entry.name, entry.offset, true);
  changed();
};

function setToolEntry(n: number, incomingName: string, incomingOffset: number, fromSingleUpdate = false) {
  let tool = tools[n];
  if (!tool || n == 0) {
    return;  // tool 0 is T1's absolute Z, kept by TouchNC
  }
  if (fromSingleUpdate && (pendingNameWrites.get(n) ?? 0) > 0) {
    const expected = savedParams.get(n)?.name;
    if (expected && incomingName != expected) {
      // Stale `[TOOL:]` echo from an earlier queued `$T<n>=` while a newer geometry edit is in flight.
      tool.offset = incomingOffset;
      return;
    }
  }
  tool.name = incomingName;
  tool.offset = incomingOffset;
  reconcileSlot(n);
}

export function requestTools() {
  if (isOffline() || syncBusy) return;
  const retryModes = !initialToolsRequest && generation > 0 && !freshModal;
  initialToolsRequest = false;
  const req = retryModes
      ? Promise.all([sendCommandAndGetStatus(GET_PARSER_STATE_CMD), refreshTools()])
      : refreshTools();
  void req.catch(reason => {
    if (!isOffline()) messages.warning(`Cannot refresh tools: ${reason}`);
  });
}

/** Reads the tool table and its matching geometry. */
export async function refreshTools(): Promise<void> {
  if (isOffline() || syncBusy) return;
  await Promise.all([sendCommandAndGetStatus(GET_TOOL_TABLE_CMD), loadToolParams()]);
}

/** Readiness is per connection. Cached Idle, units and measurements never authorize writes. */
function connectionChanged(connected: boolean) {
  ++generation;
  ++fileRequest;
  initialToolsRequest = connected;
  syncBusy = syncAttempted = freshModal = freshFile = fullTable = toolTableReported = false;
  freshState = '';
  if (!connected) {
    baseline = snapshot();
    if (offline.edited) install(offline.edited);
  } else {
    if (baseline) install(baseline);
    baseline = undefined;
    cacheSource = '';
  }
  toolTableChannel.sendEvent();
}

function trySync() {
  if (!offline.pending || !generation || syncAttempted || !toolsReady() || freshState != 'Idle') return;
  syncAttempted = true;
  if (!fullTable) {
    messages.warning('Offline tool edits pending: incomplete controller table.');
    return;
  }
  const session = generation;
  const units = currentModal.units;
  syncBusy = true;
  toolTableChannel.sendEvent();
  void offline.sync(snapshot(), {
    idle: () => generation == session && toolsReady() && freshState == 'Idle' && currentModal.units == units,
    invalidate: invalidateLengths,
    writeSlot: (n, name, mm, allowed) => {
      if (name != cleanName(name) || /[\r\n]/.test(name)) throw new Error('Invalid tool name');
      const offset = units == 'G20' ? +(mm / 25.4).toFixed(5) : +mm.toFixed(3);
      return sendCommandAndGetStatus(`$T${n}=${name},${offset}`, allowed);
    },
    writeFile: async table => { await writeFile(TOOLS_FILE_NAME, toolFile(table)); },
    commit: install,
  }).catch(reason => messages.warning(`Offline tool edits pending: ${reason}`)).finally(() => {
    if (session != generation) return;
    syncBusy = false;
    changed();
  });
}

/** Registers the tool table's event listeners. Called once, by main.ts at startup. */
export function initTools() {
  restoreCache();
  connectionChannel.register(connectionChanged, 'tools-connection', -1);
  statusReportChannel.register(e => {
    if (!generation || isOffline() || freshState == e.state.name) return;
    const previous = freshState;
    freshState = e.state.name;
    if (previous && freshState == 'Idle' && offline.pending && !syncAttempted) {
      fullTable = freshFile = toolTableReported = false;
      requestTools();  // the machine may have changed tools or offsets while busy
    }
    toolTableChannel.sendEvent();
    trySync();
  }, 'tools-state');
  modalChannel.register(e => {
    const first = !freshModal && e.modal === currentModal;
    if (first) freshModal = true;
    if (first || e.unitsChanged() || e.toolChanged()) changed();
    trySync();
  });
}
