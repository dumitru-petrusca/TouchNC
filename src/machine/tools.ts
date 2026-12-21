import {
  GET_PARSER_STATE_CMD, GET_TOOL_TABLE_CMD, sendCommandAndGetStatus, sendHttpRequest, writeFile,
} from '../http/http';
import {currentModal, isInchMode, mmToCurrent, mmToDisplay} from './modal';
import {modalChannel, toolTableChannel} from '../events/eventbus';
import {range} from '../common/common';
import {messages} from '../messages/messages';
import {diameterFromDescription, ResolvedToolHolder, setToolHolderFallback, standardToolType} from '../toolpath/gcodeModel';
import {
  cloneHolder, getPredefinedHolder, isPredefinedHolderId, PREDEFINED_HOLDERS,
  sanitizeHolder, ToolHolder,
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
] as const;

export const TOOL_MATERIAL_OPTIONS = ['Carbide', 'HSS', 'Cobalt'] as const;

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
  /** Assigned tool holder ID (predefined or custom holder from [R258]). */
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
};

export let tools = range(0, TOOL_COUNT + 1).map(n => ({
  number: n,
  name: EMPTY_NAME,
  offset: 0.0,
}) as ToolEntry);

const savedParams = new Map<number, SavedToolRecord>();
/** User-defined custom tool holders stored in LocalFS `tools.json` ([R258]). */
const customHolders = new Map<string, ToolHolder>();
/** Count of in-flight firmware `$T<n>=` writes initiated by `setToolParams` per slot. */
const pendingNameWrites = new Map<number, number>();

const stored = (key: string) => typeof localStorage != 'undefined' ? localStorage.getItem(key) : null;
const measured = new Set<number>(JSON.parse(stored(MEASURED_KEY) ?? '[]'));
tools[0].offset = parseFloat(stored(REFERENCE_KEY) ?? '0') || 0;  // T1's absolute Z

/** Whether the controller's tool table or tools.json has been read in this session: only then is it cached. */
let cacheable = false;

/** Tells toolTableChannel's listeners that the tool table, the measured tools or the current tool changed. */
function changed() {
  if (cacheable) {
    saveCache();
  }
  toolTableChannel.sendEvent();
}

/** Keeps the last known table (names, offsets, structured parameters, custom holders) for offline use ([R223], [R258]). */
function saveCache() {
  try {
    const holders = [...customHolders.values()];
    localStorage.setItem(CACHE_KEY, JSON.stringify({
      tools: tools.slice(1).map(t => ({...t})),
      saved: Object.fromEntries(savedParams),
      ...(holders.length > 0 ? {holders} : {}),
    }));
  } catch (e) {
    console.log('Cannot cache the tool table: ' + e);
  }
}

/** Starts from the cached table ([R223]); slots stay empty without a (readable) cache. */
function restoreCache() {
  let js: any;
  try {
    js = JSON.parse(stored(CACHE_KEY) ?? 'null');
  } catch (e) {
    return;
  }
  if (!js || !Array.isArray(js.tools)) return;
  for (const t of js.tools) {
    const n = Number(t?.number);
    if (!Number.isInteger(n) || n < 1 || n > TOOL_COUNT) continue;
    tools[n].name = typeof t.name == 'string' ? t.name : EMPTY_NAME;
    tools[n].offset = Number.isFinite(t.offset) ? t.offset : 0;
    applyParamsToEntry(tools[n], sanitizeToolParams(t));
  }
  savedParams.clear();
  for (const [key, rec] of Object.entries(js.saved ?? {})) {
    const n = Number(key);
    if (Number.isInteger(n) && n >= 1 && n <= TOOL_COUNT && rec && typeof (rec as any).name == 'string') {
      savedParams.set(n, {name: (rec as any).name, ...sanitizeToolParams(rec as Record<string, unknown>)});
    }
  }
  customHolders.clear();
  if (Array.isArray(js.holders)) {
    for (const raw of js.holders) {
      const h = sanitizeHolder(raw);
      if (h && !isPredefinedHolderId(h.id)) {
        customHolders.set(h.id, {...h, predefined: false});
      }
    }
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
  if (measured.has(n)) {
    return true;
  }
  return n != 1 && !isEmpty(n) && tools[n].offset != 0;
}

/** Whether any tool slot (1..TOOL_COUNT) currently has a measured length or non-zero offset. */
export function hasMeasuredTools(): boolean {
  for (let n = 1; n <= TOOL_COUNT; n++) {
    if (isMeasured(n)) return true;
  }
  return false;
}

/**
 * Tool numbers from a program that need measuring before running. A single-tool program does not
 * need tool length offsets because Z is zeroed directly with that tool.
 */
export function unmeasuredProgramTools(toolNumbers: number[]): number[] {
  const unique = [...new Set(toolNumbers)];
  return unique.length > 1 ? unique.filter(n => !isMeasured(n)) : [];
}

/** A name the firmware accepts: no field/URL separators, at most 31 chars (char _name[32] + NUL). */
export const cleanName = (name: string) => name.replace(/[,;&#]/g, ' ').trim().substring(0, 31) || EMPTY_NAME;

/** FluidNC's `$Tn=` parses the offset in the active units (G20 multiplies by 25.4). */
function formatFirmwareOffset(offsetMm: number): string {
  const value = mmToCurrent(offsetMm);
  return Number(value.toFixed(isInchMode() ? 5 : 3)).toString();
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

/** Returns all available tool holders: predefined standard presets followed by custom user holders. */
export function getToolHolders(): ToolHolder[] {
  return [
    ...PREDEFINED_HOLDERS.map(cloneHolder),
    ...[...customHolders.values()].map(cloneHolder),
  ];
}

/** Returns a clone of the holder with the given ID (predefined or custom), or undefined. */
export function getToolHolder(id: string | undefined): ToolHolder | undefined {
  if (!id) return undefined;
  const pre = getPredefinedHolder(id);
  if (pre) return pre;
  const custom = customHolders.get(id);
  return custom ? cloneHolder(custom) : undefined;
}

/** Returns clones of all user-defined custom tool holders. */
export function getCustomHolders(): ToolHolder[] {
  return [...customHolders.values()].map(cloneHolder);
}

/**
 * Adds or updates a custom tool holder and persists it to `tools.json` ([R258]).
 * Refuses to overwrite predefined holder IDs or invalid profiles.
 */
export function saveCustomHolder(
    holder: ToolHolder,
): Promise<{ ok: true; holder: ToolHolder } | { ok: false; error: string }> {
  const clean = sanitizeHolder(holder);
  if (!clean) {
    return Promise.resolve({ok: false, error: 'Holder must have a name and at least one valid segment.'});
  }
  if (isPredefinedHolderId(clean.id)) {
    return Promise.resolve({ok: false, error: `Cannot overwrite predefined holder "${clean.id}".`});
  }
  const storedHolder: ToolHolder = {...clean, predefined: false};
  customHolders.set(storedHolder.id, storedHolder);
  changed();
  return saveToolParams().then(() => ({ok: true as const, holder: cloneHolder(storedHolder)}));
}

/**
 * Deletes a custom tool holder from `tools.json` and clears `holderId` on any tool slot referencing
 * it ([R259]). Predefined or unknown IDs are ignored and return false.
 */
export function deleteCustomHolder(id: string): Promise<boolean> {
  if (!id || isPredefinedHolderId(id) || !customHolders.has(id)) {
    return Promise.resolve(false);
  }
  customHolders.delete(id);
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
  changed();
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
  return {
    ...explicit,
    ...(type != undefined ? {type} : {}),
    ...(diameterMm != undefined ? {diameterMm} : {}),
    ...(fluteLengthMm != undefined ? {fluteLengthMm} : {}),
    ...(shankDiameterMm != undefined ? {shankDiameterMm} : {}),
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

function formatTrimmedLength(mm: number): string {
  return mmToDisplay(mm).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
}

/** Compact structured property summary shown on the Tools page when a slot has parameters saved. */
export function formatToolSummary(n: number): string {
  const entry = tools[n];
  if (!entry || isEmpty(n) || !hasToolParams(entry)) return '';
  const unit = isInchMode() ? '"' : '';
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

/** Loads structured T1-T15 tool parameters from LocalFS `tools.json` ([R122]). */
export function loadToolParams(): Promise<void> {
  if (typeof sendHttpRequest != 'function') {
    return Promise.resolve();
  }
  let req: Promise<string>;
  try {
    req = Promise.resolve(sendHttpRequest(TOOLS_FILE_NAME));
  } catch (reason) {
    console.log('Tool parameters not loaded: ' + reason);
    return Promise.resolve();
  }
  return req
      .then(text => {
        if (typeof text != 'string') return;
        const parsed = JSON.parse(text);
        const rawTools = parsed && typeof parsed == 'object' && parsed.tools && typeof parsed.tools == 'object'
            ? parsed.tools as Record<string, unknown>
            : {};
        customHolders.clear();
        if (parsed && typeof parsed == 'object' && Array.isArray(parsed.holders)) {
          for (const raw of parsed.holders) {
            const h = sanitizeHolder(raw);
            if (h && !isPredefinedHolderId(h.id)) {
              customHolders.set(h.id, {...h, predefined: false});
            }
          }
        }
        savedParams.clear();
        for (let n = 1; n <= TOOL_COUNT; n++) {
          const item = rawTools[String(n)];
          if (item && typeof item == 'object') {
            const name = typeof (item as any).name == 'string' ? cleanName((item as any).name) : EMPTY_NAME;
            const params = sanitizeToolParams(item as Record<string, unknown>);
            if (hasToolParams(params)) {
              savedParams.set(n, {name, ...params});
            }
          }
          reconcileSlot(n);
        }
        cacheable = true;
        changed();
      })
      .catch(reason => {
        // Missing tools.json (404) on a fresh controller is normal; stay silent.
        console.log('Tool parameters not loaded: ' + reason);
      });
}

/** Persists all slots with structured parameters to LocalFS `tools.json` ([R122]). */
export function saveToolParams(): Promise<void> {
  if (typeof writeFile != 'function') {
    return Promise.resolve();
  }
  const out: Record<string, SavedToolRecord> = {};
  for (let n = 1; n <= TOOL_COUNT; n++) {
    const rec = savedParams.get(n);
    if (rec && hasToolParams(rec)) {
      out[String(n)] = rec;
    }
  }
  const holdersOut = [...customHolders.values()].map(h => ({
    id: h.id,
    name: h.name,
    ...(h.style ? {style: h.style} : {}),
    segments: h.segments,
  }));
  const payload: Record<string, unknown> = {version: 1, tools: out};
  if (holdersOut.length > 0) {
    payload.holders = holdersOut;
  }
  const body = JSON.stringify(payload, null, 2);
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

/**
 * Updates structured geometry parameters for slot n without disturbing its Z length offset ([R122]).
 * Auto-generates the internal FluidNC firmware tool name from the geometry and syncs `$T<n>=`
 * whenever the generated name changes. Explicit `undefined` values in `patch` clear that field.
 */
export function setToolParams(n: number, patch: Partial<ToolParams>): Promise<unknown> {
  if (n < 1 || n > TOOL_COUNT) return Promise.resolve();
  const base = savedParams.get(n) ? extractToolParams(savedParams.get(n)) : extractToolParams(tools[n]);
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
  const prevName = tools[n].name || EMPTY_NAME;
  const had = savedParams.has(n);
  const nextName = hasToolParams(merged) ? autoToolName(merged) : (had ? EMPTY_NAME : prevName);
  tools[n].name = nextName;
  applyParamsToEntry(tools[n], merged);
  if (hasToolParams(merged)) {
    savedParams.set(n, {name: nextName, ...merged});
  } else {
    savedParams.delete(n);
  }
  const tasks: Promise<unknown>[] = [];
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

/** Names an empty slot (with optional structured geometry): a new tool with no length yet. */
export function addTool(n: number, name: string, params?: ToolParams): Promise<unknown> {
  const cleanParams = sanitizeToolParams(params);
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
  const save = (hasToolParams(cleanParams) || had) ? saveToolParams() : Promise.resolve();
  return Promise.all([
    sendCommandAndGetStatus(`$T${n}=${cleaned},0`),
    save,
  ]).then(() => changed());
}

/**
 * Updates an existing tool slot's structured geometry and/or name while preserving its measured Z
 * length offset ([R105], [R122]).
 */
export function updateTool(n: number, opts: { name?: string; params?: Partial<ToolParams> }): Promise<unknown> {
  if (n < 1 || n > TOOL_COUNT || isEmpty(n)) return Promise.resolve();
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
  applyParamsToEntry(tools[n], merged);
  const had = savedParams.has(n);
  if (hasToolParams(merged)) {
    savedParams.set(n, {name: tools[n].name, ...merged});
  } else {
    savedParams.delete(n);
  }
  if (hasToolParams(merged) || had) {
    tasks.push(saveToolParams());
  }
  if (nameChanged) {
    tasks.push(sendCommandAndGetStatus(`$T${n}=${tools[n].name},${formatFirmwareOffset(tools[n].offset)}`));
  }
  changed();
  return Promise.all(tasks);
}

/** Selects the tool, then asks for the parser state ($G): the current tool is only reported there. */
export function loadTool(n: number) {
  sendCommandAndGetStatus(`T${n}`).then(() => sendCommandAndGetStatus(GET_PARSER_STATE_CMD));
}

export function clearTool(n: number) {
  measured.delete(n);
  saveMeasured();
  applyParamsToEntry(tools[n], undefined);
  const had = savedParams.delete(n);
  sendCommandAndGetStatus(`$T${n}=${EMPTY_NAME},0`);
  if (had) {
    void saveToolParams();
  }
  changed();
}

/**
 * Replaces the whole table with these tools (number, name, and optional structured geometry):
 * the other slots are emptied and every length has to be measured again.
 */
export function replaceTools(newTools: ReplaceToolSpec[]) {
  measured.clear();
  saveMeasured();
  const hadAny = savedParams.size > 0;
  savedParams.clear();
  let anyParams = false;
  for (let n = 1; n <= TOOL_COUNT; n++) {
    const t = newTools.find(item => item.number == n);
    const cleaned = t ? cleanName(t.name) : EMPTY_NAME;
    const cleanParams = t ? sanitizeToolParams(t) : {};
    applyParamsToEntry(tools[n], cleanParams);
    if (t && cleaned != EMPTY_NAME && hasToolParams(cleanParams)) {
      savedParams.set(n, {name: cleaned, ...cleanParams});
      anyParams = true;
    }
    sendCommandAndGetStatus(`$T${n}=${cleaned},0`);
  }
  if (anyParams || hadAny) {
    void saveToolParams();
  }
  changed();
}

/**
 * Sets the tool length offset for the current tool based on a Z machine position.
 * The tool table stores relative Z offsets between the tool and the reference tool 1.
 * The absolute Z position of tool 1 is stored in tool 0 and the offset of tool 1 is 0.
 */
export const setCurrentToolOffset = (zMPos: number) => {
  let n = currentModal.tool;
  let offset = 0;
  if (n == 1) {
    tools[0].offset = zMPos;
    localStorage.setItem(REFERENCE_KEY, '' + zMPos);
  } else {
    offset = zMPos - tools[0].offset;
  }
  measured.add(n);
  saveMeasured();
  sendCommandAndGetStatus(`$T${n}=${cleanName(tools[n].name)},${formatFirmwareOffset(offset)}`);
  messages.info(n == 1 ? `T1 measured: reference set` : `T${n} measured: ${offset >= 0 ? '+' : ''}${mmToDisplay(offset)}`);
  changed();
};

/** Whether the controller has reported its tool table (`[TOOLS:]`) at least once. */
export let toolTableReported = false;

export const processTools = (msg: string) => {
  toolTableReported = true;
  cacheable = true;
  msg.replace('[TOOLS:', '').replace(']', '').split(';').forEach(s => setTool(s, false));
  changed();
};

export const processTool = (msg: string) => {
  setTool(msg.replace('[TOOL:', '').replace(']', ''), true);
  changed();
};

function setTool(toolStr: string, fromSingleUpdate = false) {
  const parts = toolStr.split(',');
  const n = parseInt(parts[0]);
  let tool = tools[n];
  if (!tool || n == 0) {
    return;  // tool 0 is T1's absolute Z, kept by TouchNC
  }
  const incomingName = parts[1];
  const incomingOffset = parseFloat(parts[2]);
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
  sendCommandAndGetStatus(GET_TOOL_TABLE_CMD);
  void loadToolParams();
}

/** Reads the tool table (`$TT`) and `tools.json` from the controller; resolves once both finish. */
export function refreshTools(): Promise<void> {
  return Promise.all([
    sendCommandAndGetStatus(GET_TOOL_TABLE_CMD),
    loadToolParams(),
  ]).then(() => undefined);
}

/** Registers the tool table's event listeners. Called once, by main.ts at startup. */
export function initTools() {
  restoreCache();
  // a unit change redraws the lengths, a tool change the current tool
  modalChannel.register(e => {
    if (e.unitsChanged() || e.toolChanged()) {
      changed();
    }
  });
}
