import {
  CANCEL_JOG_CMD, FEED_HOLD_CMD, FEED_RESUME_CMD, GET_STATUS_CMD, RESET_CMD, setCommandObserver,
} from '../http/http';
import {
  connectionChannel, modalChannel, ModalEvent, statusReportChannel, StatusReportEvent,
} from '../events/eventbus';
import {currentState} from './machine';
import {currentModal} from './modal';
import {isEmpty, isMeasured, TOOL_COUNT, toolDisplayName, tools} from './tools';
import {estimateExecutingLine} from './executingLine';
import {isRawBanner, resetEventLabel} from '../http/banner';

export const FLIGHT_LOG_STORAGE_KEY = 'touchnc.flightlog';
export const MAX_FLIGHT_EVENTS = 100;
export const MAX_FLIGHT_TELEMETRY = 120;
export const MAX_FLIGHT_SNAPSHOTS = 5;
export const FREEZE_DEDUP_MS = 1000;
export const TELEMETRY_POS_EPS_MM = 0.005;
/** A `$sd/run=` sent within this time of recordRunStart() is the same run ([R363]). */
export const RUN_DEDUP_MS = 2000;
/** Consecutive identical tool/TLO commands within this time are one event ([R363]). */
export const TOOL_DEDUP_MS = 50;
const MAX_STORAGE_CHARS = 200_000;

export type FlightEventKind =
  | 'cmd'
  | 'zero'
  | 'tool'
  | 'probe'
  | 'params'
  | 'modal'
  | 'run'
  | 'alarm'
  | 'error'
  | 'reset'
  | 'state';

export interface FlightEvent {
  t: number;
  kind: FlightEventKind;
  text: string;
  tool?: number;
  mpos?: number[];
  wpos?: number[];
  tlo?: number;
  g54?: number[];
}

export interface TelemetrySample {
  t: number;
  state: string;
  mpos: number[];
  wpos: number[];
  wco: number[];
  feed?: number;
  rpm?: number;
  pins?: string;
  sdPercent?: number;
  sdFile?: string;
  /** The line FluidNC has read up to (SD progress), ahead of the motion ([R301]). */
  gcodeLine?: number;
  gcodeText?: string;
  /** The estimated executing line ([R362]). */
  execLine?: number;
  execText?: string;
}

export interface FlightToolEntry {
  number: number;
  name: string;
  offset: number;
  measured: boolean;
}

export interface FlightSnapshot {
  id: string;
  t: number;
  reason: string;
  program?: string;
  activeTool: number;
  units: string;
  g54?: number[];
  g92?: number[];
  tlo?: number;
  prb?: string;
  tools: FlightToolEntry[];
  lastZeroZ?: FlightEvent;
  lastZeroXY?: FlightEvent;
  events: FlightEvent[];
  telemetry: TelemetrySample[];
}

export interface FlightProgramSource {
  path: string;
  content: string;
}

interface LiveFlightState {
  program?: string;
  g54?: number[];
  g92?: number[];
  tlo?: number;
  prb?: string;
  lastZeroZ?: FlightEvent;
  lastZeroXY?: FlightEvent;
  events: FlightEvent[];
  telemetry: TelemetrySample[];
}

interface PersistedFlightLog {
  v: 1;
  live: LiveFlightState;
  snapshots: FlightSnapshot[];
}

const ACTIVE_OR_ALARM_STATES = new Set(['Run', 'Jog', 'Home', 'Hold', 'Door0', 'Door1', 'Alarm']);
const MOTION_STATES = new Set(['Run', 'Jog', 'Home']);
const REALTIME_LABELS: Record<number, string> = {
  0x90: 'Feed 100% (0x90)',
  0x91: 'Feed +10% (0x91)',
  0x92: 'Feed -10% (0x92)',
  0x93: 'Feed +1% (0x93)',
  0x94: 'Feed -1% (0x94)',
  0x99: 'Spindle 100% (0x99)',
  0x9a: 'Spindle +10% (0x9a)',
  0x9b: 'Spindle -10% (0x9b)',
  0x9c: 'Spindle +1% (0x9c)',
  0x9d: 'Spindle -1% (0x9d)',
};

let programSource: (() => FlightProgramSource | undefined) | undefined;

/** Registers a getter for the active loaded program so SD progress maps to G-code lines ([R301]). */
export function setFlightProgramSource(getter: (() => FlightProgramSource | undefined) | undefined) {
  programSource = getter;
}

let cachedLineContent = '';
let cachedLineStarts: number[] = [];

function getLineStarts(content: string): number[] {
  if (content !== cachedLineContent) {
    const starts: number[] = [0];
    for (let i = 0; i < content.length; i++) {
      if (content.charCodeAt(i) == 10 && i + 1 < content.length) {
        starts.push(i + 1);
      }
    }
    cachedLineContent = content;
    cachedLineStarts = starts;
  }
  return cachedLineStarts;
}

/**
 * Estimates the 1-based G-code line number and line text corresponding to FluidNC's SD progress
 * percentage (`byteOffset = Math.round(content.length * sdPercent / 100)`).
 */
export function estimateGcodeLine(content: string, sdPercent: number): { line: number; text: string } | undefined {
  if (!content || !Number.isFinite(sdPercent) || sdPercent <= 0) {
    return undefined;
  }
  const pct = Math.min(100, sdPercent);
  const byteOffset = Math.min(Math.max(0, Math.round(content.length * pct / 100)), content.length - 1);
  const starts = getLineStarts(content);
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= byteOffset) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const lineStart = starts[lo];
  const lineEnd = lo + 1 < starts.length ? starts[lo + 1] : content.length;
  const text = content.slice(lineStart, lineEnd).replace(/[\r\n]+$/, '').trim().slice(0, 120);
  return {line: lo + 1, text};
}

function matchesProgramFile(sdFile: string | undefined, programPath: string): boolean {
  if (!sdFile) return true;
  const norm = (p: string) => p.replace(/^\/+/, '').replace(/^sd\//i, '').toLowerCase();
  const a = norm(sdFile);
  const b = norm(programPath);
  if (!a || a == b) return true;
  const baseA = a.split('/').pop() ?? a;
  const baseB = b.split('/').pop() ?? b;
  return baseA != '' && baseA == baseB;
}

function stripGcodeComments(cmd: string): string {
  return cmd.replace(/\(.*?\)/g, ' ').replace(/;.*$/, '').trim();
}

/** Classifies an outbound FluidNC command, returning undefined for high-frequency noise (`?`, `$Report/Interval=`). */
export function classifyCommand(rawCmd: string): { kind: FlightEventKind; text: string; isReset?: boolean } | undefined {
  if (!rawCmd || rawCmd == GET_STATUS_CMD) {
    return undefined;
  }
  if (rawCmd == RESET_CMD) {
    return {kind: 'reset', text: 'Ctrl-X (soft reset)', isReset: true};
  }
  if (rawCmd == FEED_HOLD_CMD) {
    return {kind: 'cmd', text: '! (Feed Hold)'};
  }
  if (rawCmd == FEED_RESUME_CMD) {
    return {kind: 'cmd', text: '~ (Cycle Resume)'};
  }
  if (rawCmd == CANCEL_JOG_CMD) {
    return {kind: 'cmd', text: 'Cancel Jog (0x85)'};
  }
  if (rawCmd.length == 1 && rawCmd.charCodeAt(0) >= 0x80) {
    const code = rawCmd.charCodeAt(0);
    return {kind: 'cmd', text: REALTIME_LABELS[code] ?? `Realtime 0x${code.toString(16)}`};
  }
  const text = rawCmd.trim();
  if (!text || /^\$Report\/Interval=/i.test(text)) {
    return undefined;
  }
  if (/^\$sd\/run=/i.test(text)) {
    return {kind: 'run', text};
  }
  if (/^\$T\d+=/i.test(text)) {
    return {kind: 'tool', text};
  }
  const code = stripGcodeComments(text);
  if (/\bG10\s*L20?\b/i.test(code) || /\bG92(?:\.1)?\b/i.test(code)) {
    return {kind: 'zero', text};
  }
  if (/\bG38\.[1-6]\b/i.test(code)) {
    return {kind: 'probe', text};
  }
  if (/\bM0?6\b/i.test(code) || /\bG43\.1\b/i.test(code) || /\bG49\b/i.test(code) || /(?:^|\s)T\d+\b/i.test(code)) {
    return {kind: 'tool', text};
  }
  return {kind: 'cmd', text};
}

/** Parses `[<TAG>:n1,n2,...]` numeric values from a FluidNC `$#` response line. */
export function parseParamValues(msg: string, tag: string): number[] | undefined {
  const prefix = `[${tag}:`;
  if (!msg.startsWith(prefix) || !msg.endsWith(']')) {
    return undefined;
  }
  const inner = msg.slice(prefix.length, -1).trim();
  if (!inner) return undefined;
  const nums = inner.split(',').map(v => parseFloat(v));
  return nums.length > 0 && nums.every(n => Number.isFinite(n)) ? nums.map(round3) : undefined;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000 || 0;
}

function cloneCoords(coords: number[] | undefined): number[] | undefined {
  if (!coords || coords.length == 0) return undefined;
  return coords.map(v => Number.isFinite(v) ? round3(v) : 0);
}

function coordsClose(a: number[], b: number[], eps = TELEMETRY_POS_EPS_MM): boolean {
  if (a.length != b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i] - b[i]) >= eps) return false;
  }
  return true;
}

function sameTelemetry(a: TelemetrySample, b: TelemetrySample): boolean {
  return a.state == b.state
      && (a.pins ?? '') == (b.pins ?? '')
      && Math.abs((a.sdPercent ?? 0) - (b.sdPercent ?? 0)) < 0.001
      && coordsClose(a.mpos, b.mpos)
      && coordsClose(a.wpos, b.wpos);
}

function captureToolTable(): FlightToolEntry[] {
  const entries: FlightToolEntry[] = [];
  for (let n = 1; n <= TOOL_COUNT; n++) {
    if (!isEmpty(n) || tools[n].offset != 0 || isMeasured(n)) {
      entries.push({
        number: n,
        name: toolDisplayName(n) || `T${n}`,
        offset: round3(tools[n].offset),
        measured: isMeasured(n),
      });
    }
  }
  return entries;
}

function emptyLive(): LiveFlightState {
  return {events: [], telemetry: []};
}

/**
 * A telemetry sample's program line as shown in [U93]: the executing block (`L61 G1 X0.889`,
 * [R362]), else the read line marked `≈` (`≈L66 G1 Z-1`), else the SD progress, else `fallback`.
 */
export function formatSampleLine(s: TelemetrySample, fallback = '-'): string {
  if (s.execLine != undefined) {
    return `L${s.execLine}${s.execText ? ` ${s.execText}` : ''}`;
  }
  if (s.gcodeLine != undefined) {
    return `\u2248L${s.gcodeLine}${s.gcodeText ? ` ${s.gcodeText}` : ''}`;
  }
  return s.sdPercent != undefined ? `${s.sdPercent.toFixed(1)}%` : fallback;
}

/** The plain-text report's line column: [formatSampleLine] plus the read line (`(read L66)`, [R362]). */
function reportSampleLine(s: TelemetrySample): string {
  const text = formatSampleLine(s);
  return s.execLine != undefined && s.gcodeLine != undefined ? `${text} (read L${s.gcodeLine})` : text;
}

/**
 * A trigger or event text as shown to the operator: raw controller banners stored by older logs
 * become `Controller reset (FluidNC v3.9.6)` ([M93]).
 */
export function displayFlightText(text: string): string {
  return isRawBanner(text) ? resetEventLabel(text) : text;
}

/** Finds the most recent telemetry sample with G-code line or SD progress information. */
export function latestProgramSample(snapshot: FlightSnapshot): TelemetrySample | undefined {
  for (let i = snapshot.telemetry.length - 1; i >= 0; i--) {
    const s = snapshot.telemetry[i];
    if (s.gcodeLine != undefined || (s.sdPercent != undefined && s.sdPercent > 0)) {
      return s;
    }
  }
  return undefined;
}

/**
 * Returns a warning string if `snapshot.lastZeroZ` was taken while a non-zero TLO or non-zero tool
 * offset was active, or while an unmeasured tool (`T1`–`T15`) was loaded.
 */
export function lastZeroZWarning(snapshot: FlightSnapshot): string | undefined {
  const z = snapshot.lastZeroZ;
  if (!z) return undefined;
  const reasons: string[] = [];
  if (z.tlo != undefined && Math.abs(z.tlo) > 0.005) {
    reasons.push(`TLO ${formatSignedMm(z.tlo)}`);
  }
  if (z.tool != undefined && z.tool > 0) {
    const entry = snapshot.tools.find(t => t.number == z.tool);
    if (!entry || !entry.measured) {
      reasons.push(`T${z.tool} unmeasured`);
    } else if (Math.abs(entry.offset) > 0.005) {
      reasons.push(`T${z.tool} offset ${formatSignedMm(entry.offset)}`);
    }
  }
  return reasons.length > 0 ? `Zeroed with ${reasons.join(', ')}` : undefined;
}

function formatSignedMm(v: number): string {
  const clean = Math.abs(v) < 0.0005 ? 0 : v;
  const sign = clean > 0 ? '+' : '';
  return `${sign}${clean.toFixed(3)} mm`;
}

export function formatTimeShort(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatTimeMs(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function formatDateTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${formatTimeMs(ts)}`;
}

function formatCoords(coords: number[] | undefined, labels = false): string {
  if (!coords || coords.length == 0) return '—';
  const axes = ['X', 'Y', 'Z', 'A', 'B', 'C'];
  if (labels) {
    return coords.map((v, i) => `${axes[i] ?? `A${i}`}=${v.toFixed(3)}`).join('  ');
  }
  return coords.map(v => v.toFixed(3)).join(', ');
}

/** Formats a FlightSnapshot as a clean plain-text diagnostic report for copying/sharing ([R301]). */
export function formatFlightReport(snapshot: FlightSnapshot): string {
  const lines: string[] = [];
  const activeToolEntry = snapshot.tools.find(t => t.number == snapshot.activeTool);
  const toolDesc = snapshot.activeTool > 0
    ? activeToolEntry
      ? `T${activeToolEntry.number} (${activeToolEntry.name}, offset ${formatSignedMm(activeToolEntry.offset)}, ${activeToolEntry.measured ? 'measured' : 'unmeasured'})`
      : `T${snapshot.activeTool} (unmeasured)`
    : 'T0 (none)';
  const unitsLabel = snapshot.units == 'G20' ? 'G20 (in)' : 'G21 (mm)';
  const progSample = latestProgramSample(snapshot);
  const progPath = snapshot.program || progSample?.sdFile;
  let progDesc = progPath || '—';
  if (progSample?.execLine != undefined) {
    const read = progSample.gcodeLine != undefined ? `, read L${progSample.gcodeLine}` : '';
    progDesc += ` (line ${progSample.execLine}${progSample.execText ? `: ${progSample.execText}` : ''}${read})`;
  } else if (progSample?.gcodeLine != undefined) {
    progDesc += ` (line \u2248${progSample.gcodeLine}${progSample.gcodeText ? `: ${progSample.gcodeText}` : ''})`;
  } else if (progSample?.sdPercent != undefined) {
    progDesc += ` (${progSample.sdPercent.toFixed(1)}%)`;
  }

  const formatZeroEvent = (ev: FlightEvent | undefined, warn?: string): string => {
    if (!ev) return '—';
    const ctx: string[] = [];
    if (ev.tool != undefined) ctx.push(`T${ev.tool}`);
    if (ev.tlo != undefined) ctx.push(`TLO=${ev.tlo.toFixed(3)}`);
    if (ev.mpos) ctx.push(`MPos=${formatCoords(ev.mpos)}`);
    return `${formatTimeMs(ev.t)}  ${ev.text}${ctx.length ? `  [${ctx.join(', ')}]` : ''}${warn ? `  ! ${warn}` : ''}`;
  };

  lines.push('=== TouchNC Flight Log ===');
  lines.push(`Trigger:  ${displayFlightText(snapshot.reason)}`);
  lines.push(`Time:     ${formatDateTime(snapshot.t)}`);
  lines.push(`Tool:     ${toolDesc}`);
  lines.push(`Units:    ${unitsLabel}`);
  lines.push(`G54:      ${formatCoords(snapshot.g54, true)}`);
  if (snapshot.g92 && snapshot.g92.some(v => Math.abs(v) > 0.0005)) {
    lines.push(`G92:      ${formatCoords(snapshot.g92, true)}`);
  }
  lines.push(`TLO:      ${snapshot.tlo != undefined ? formatSignedMm(snapshot.tlo) : '—'}`);
  if (snapshot.prb) {
    lines.push(`PRB:      ${snapshot.prb}`);
  }
  lines.push(`Program:  ${progDesc}`);
  lines.push(`Last Z0:  ${formatZeroEvent(snapshot.lastZeroZ, lastZeroZWarning(snapshot))}`);
  lines.push(`Last XY0: ${formatZeroEvent(snapshot.lastZeroXY)}`);

  lines.push('');
  lines.push(`--- Tool Table (${snapshot.tools.length}) ---`);
  if (snapshot.tools.length == 0) {
    lines.push('(no tools configured)');
  } else {
    for (const t of snapshot.tools) {
      const slot = `T${t.number}`.padEnd(4);
      const name = t.name.padEnd(22);
      lines.push(`${slot} ${name} offset: ${formatSignedMm(t.offset).padStart(11)}  (${t.measured ? 'measured' : 'unmeasured'})`);
    }
  }

  lines.push('');
  lines.push(`--- Events (${snapshot.events.length}) ---`);
  if (snapshot.events.length == 0) {
    lines.push('(no events)');
  } else {
    for (const ev of snapshot.events) {
      const tag = ev.kind.padEnd(6);
      const ctx: string[] = [];
      if (ev.tool != undefined && ['zero', 'tool', 'probe', 'run'].includes(ev.kind)) {
        ctx.push(`T${ev.tool}`);
      }
      if (ev.tlo != undefined && ['zero', 'run'].includes(ev.kind)) {
        ctx.push(`TLO=${ev.tlo.toFixed(3)}`);
      }
      lines.push(`${formatTimeMs(ev.t)} [${tag}] ${displayFlightText(ev.text)}${ctx.length ? ` (${ctx.join(' ')})` : ''}`);
    }
  }

  const tail = snapshot.telemetry.slice(-30);
  lines.push('');
  lines.push(`--- Telemetry (last ${tail.length} of ${snapshot.telemetry.length}) ---`);
  lines.push('t | state | MPos | WPos | WCO | pins | line');
  if (tail.length == 0) {
    lines.push('(no telemetry)');
  } else {
    for (const s of tail) {
      const lineStr = reportSampleLine(s);
      lines.push(
        `${formatTimeMs(s.t)} | ${s.state} | ${formatCoords(s.mpos)} | ${formatCoords(s.wpos)} | ${formatCoords(s.wco)} | ${s.pins || '-'} | ${lineStr}`,
      );
    }
  }

  return lines.join('\n');
}

function isValidEvent(raw: unknown): raw is FlightEvent {
  if (!raw || typeof raw != 'object') return false;
  const r = raw as Record<string, unknown>;
  return typeof r.t == 'number' && typeof r.kind == 'string' && typeof r.text == 'string';
}

function isValidTelemetry(raw: unknown): raw is TelemetrySample {
  if (!raw || typeof raw != 'object') return false;
  const r = raw as Record<string, unknown>;
  return typeof r.t == 'number' && typeof r.state == 'string'
      && Array.isArray(r.mpos) && Array.isArray(r.wpos) && Array.isArray(r.wco);
}

function isValidSnapshot(raw: unknown): raw is FlightSnapshot {
  if (!raw || typeof raw != 'object') return false;
  const r = raw as Record<string, unknown>;
  return typeof r.id == 'string' && typeof r.t == 'number' && typeof r.reason == 'string'
      && typeof r.activeTool == 'number' && typeof r.units == 'string'
      && Array.isArray(r.tools) && Array.isArray(r.events) && Array.isArray(r.telemetry);
}

export class FlightRecorder {
  private live: LiveFlightState = emptyLive();
  private snapshots: FlightSnapshot[] = [];
  private lastFreezeTime = -Infinity;
  private lastModalSummary = '';
  private seq = 0;
  private listeners = new Set<() => void>();

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify() {
    this.listeners.forEach(fn => {
      try {
        fn();
      } catch {
        // Ignore subscriber UI errors.
      }
    });
  }

  private pushEvent(event: FlightEvent, persistNow = false) {
    this.live.events.push(event);
    if (this.live.events.length > MAX_FLIGHT_EVENTS) {
      this.live.events.splice(0, this.live.events.length - MAX_FLIGHT_EVENTS);
    }
    if (persistNow) {
      this.persist();
    }
    this.notify();
  }

  private eventContext(includePos = false): Pick<FlightEvent, 'tool' | 'mpos' | 'wpos' | 'tlo' | 'g54'> {
    const ctx: Pick<FlightEvent, 'tool' | 'mpos' | 'wpos' | 'tlo' | 'g54'> = {
      tool: currentModal.tool,
    };
    if (includePos) {
      ctx.mpos = cloneCoords(currentState.mpos);
      ctx.wpos = cloneCoords(currentState.wpos);
    }
    if (this.live.tlo != undefined) {
      ctx.tlo = this.live.tlo;
    }
    if (this.live.g54 != undefined) {
      ctx.g54 = [...this.live.g54];
    }
    return ctx;
  }

  recordCommand(rawCmd: string) {
    const classified = classifyCommand(rawCmd);
    if (!classified) {
      return;
    }
    if (classified.isReset) {
      this.recordReset(classified.text);
      return;
    }
    const now = Date.now();
    if (classified.kind == 'run') {
      const path = classified.text.slice('$sd/run='.length).trim();
      if (path) {
        this.live.program = path;
      }
      // program.ts calls recordRunStart() before queueing `$#` and `$sd/run=`: record the run once ([R363]).
      for (let i = this.live.events.length - 1; i >= 0; i--) {
        const ev = this.live.events[i];
        if (now - ev.t >= RUN_DEDUP_MS) break;
        if (ev.kind == 'run') {
          if (ev.text == classified.text) return;
          break;
        }
      }
    }
    if (classified.kind == 'tool') {
      // e.g. a measurement syncs the same `G43.1 Z<v>` twice (offset update, then work-Z zeroing): one event ([R363])
      const prev = this.live.events[this.live.events.length - 1];
      if (prev && prev.kind == 'tool' && prev.text == classified.text && now - prev.t < TOOL_DEDUP_MS) {
        return;
      }
    }
    const includePos = classified.kind == 'zero' || classified.kind == 'probe' || classified.kind == 'run';
    const ev: FlightEvent = {
      t: now,
      kind: classified.kind,
      text: classified.text,
      ...this.eventContext(includePos),
    };
    if (classified.kind == 'zero') {
      const code = stripGcodeComments(classified.text);
      const isG92Clear = /\bG92\.1\b/i.test(code);
      if (isG92Clear || /(?:^|[^A-Z])Z\s*[-+]?(?:\d|\.)/i.test(code)) {
        this.live.lastZeroZ = {...ev};
      }
      if (isG92Clear || /(?:^|[^A-Z])[XY]\s*[-+]?(?:\d|\.)/i.test(code)) {
        this.live.lastZeroXY = {...ev};
      }
    }
    const persistNow = classified.kind == 'zero' || classified.kind == 'tool'
        || classified.kind == 'probe' || classified.kind == 'run';
    this.pushEvent(ev, persistNow);
  }

  recordRunStart(path: string) {
    this.live.program = path;
    const text = `$sd/run=${path}`;
    const ev: FlightEvent = {
      t: Date.now(),
      kind: 'run',
      text,
      ...this.eventContext(true),
    };
    this.pushEvent(ev, true);
  }

  processParamLine(msg: string) {
    const trimmed = msg.trim();
    const g54 = parseParamValues(trimmed, 'G54');
    if (g54) {
      this.live.g54 = g54;
      this.pushEvent({
        t: Date.now(),
        kind: 'params',
        text: trimmed,
        tool: currentModal.tool,
        tlo: this.live.tlo,
        g54: [...g54],
      }, true);
      return;
    }
    const g92 = parseParamValues(trimmed, 'G92');
    if (g92) {
      this.live.g92 = g92;
      this.pushEvent({
        t: Date.now(),
        kind: 'params',
        text: trimmed,
        tool: currentModal.tool,
      }, true);
      return;
    }
    const tloVals = parseParamValues(trimmed, 'TLO');
    if (tloVals) {
      const z = tloVals.length >= 3 ? tloVals[2] : tloVals[0];
      this.live.tlo = round3(z);
      this.pushEvent({
        t: Date.now(),
        kind: 'params',
        text: trimmed,
        tool: currentModal.tool,
        tlo: this.live.tlo,
      }, true);
      return;
    }
    if (trimmed.startsWith('[PRB:')) {
      this.recordProbe(trimmed);
    }
  }

  recordProbe(msg: string) {
    const trimmed = msg.trim();
    this.live.prb = trimmed;
    this.pushEvent({
      t: Date.now(),
      kind: 'probe',
      text: trimmed,
      ...this.eventContext(true),
    }, true);
  }

  recordAlarm(msg: string) {
    const trimmed = msg.trim();
    this.pushEvent({
      t: Date.now(),
      kind: 'alarm',
      text: trimmed,
      ...this.eventContext(true),
    }, false);
    if (!this.freeze(trimmed)) {
      this.persist();
    }
  }

  recordError(msg: string) {
    const trimmed = msg.trim();
    this.pushEvent({
      t: Date.now(),
      kind: 'error',
      text: trimmed,
      ...this.eventContext(true),
    }, false);
    if (currentState.name == 'Run' && (trimmed.startsWith('error:') || /file job error/i.test(trimmed))) {
      if (!this.freeze(trimmed)) {
        this.persist();
      }
    } else {
      this.persist();
    }
  }

  recordReset(reason: string) {
    // The controller's banner (`Grbl 3.9 [FluidNC v3.9.6 …]`) is shown as `Controller reset (FluidNC v3.9.6)` ([M93])
    const trimmed = displayFlightText(reason.trim());
    const shouldFreeze = ACTIVE_OR_ALARM_STATES.has(currentState.name);
    this.pushEvent({
      t: Date.now(),
      kind: 'reset',
      text: trimmed,
      ...this.eventContext(true),
    }, false);
    if (shouldFreeze) {
      if (!this.freeze(trimmed)) {
        this.persist();
      }
    } else {
      this.persist();
    }
  }

  recordControllerMessage(msg: string) {
    const trimmed = msg.trim();
    if (!trimmed) return;
    if (/file job error/i.test(trimmed)) {
      this.pushEvent({
        t: Date.now(),
        kind: 'error',
        text: trimmed,
        ...this.eventContext(true),
      }, false);
      if (!this.freeze(trimmed)) {
        this.persist();
      }
      return;
    }
    if (/reset to continue/i.test(trimmed)) {
      this.pushEvent({
        t: Date.now(),
        kind: 'alarm',
        text: trimmed,
        ...this.eventContext(true),
      }, false);
      if (!this.freeze(trimmed)) {
        this.persist();
      }
      return;
    }
    this.pushEvent({
      t: Date.now(),
      kind: 'state',
      text: trimmed,
      ...this.eventContext(false),
    }, false);
  }

  onStatusReport(e: StatusReportEvent) {
    const s = e.state;
    const now = Date.now();
    const sample: TelemetrySample = {
      t: now,
      state: s.name || 'Unknown',
      mpos: cloneCoords(s.mpos) ?? [0, 0, 0],
      wpos: cloneCoords(s.wpos) ?? [0, 0, 0],
      wco: cloneCoords(s.wco) ?? [0, 0, 0],
    };
    if (s.feedRate > 0) sample.feed = Math.round(s.feedRate);
    if (s.spindleSpeed > 0) sample.rpm = Math.round(s.spindleSpeed);
    if (s.pins) sample.pins = s.pins;
    if (s.sdPercent > 0) {
      sample.sdPercent = round3(s.sdPercent);
      if (s.sdName) {
        sample.sdFile = s.sdName;
        if (!this.live.program) {
          this.live.program = s.sdName;
        }
      }
      const prog = programSource?.();
      if (prog?.content && matchesProgramFile(s.sdName, prog.path)) {
        const est = estimateGcodeLine(prog.content, s.sdPercent);
        if (est) {
          sample.gcodeLine = est.line;
          sample.gcodeText = est.text;
          // SD progress is the read position, ahead of the motion: estimate the executing block ([R362])
          const exec = estimateExecutingLine(prog.content, est.line, s.wpos);
          if (exec) {
            sample.execLine = exec.line;
            sample.execText = exec.text;
          }
        }
      }
    }

    const buf = this.live.telemetry;
    const len = buf.length;
    if (len >= 2 && sameTelemetry(buf[len - 1], sample) && sameTelemetry(buf[len - 2], buf[len - 1])) {
      // Keep the first and last sample of any static stretch so idle stretches don't evict motion history.
      buf[len - 1] = sample;
    } else {
      buf.push(sample);
      if (buf.length > MAX_FLIGHT_TELEMETRY) {
        buf.splice(0, buf.length - MAX_FLIGHT_TELEMETRY);
      }
    }

    if (e.nameChanged() && s.name) {
      const prevName = e.previous.name || 'Init';
      this.pushEvent({
        t: now,
        kind: 'state',
        text: `${prevName} -> ${s.name}${s.pins ? ` [Pn:${s.pins}]` : ''}`,
        tool: currentModal.tool,
      }, false);
    }

    const prevPins = e.previous.pins ?? '';
    const pins = s.pins ?? '';
    const newEStop = pins.includes('E') && !prevPins.includes('E');
    const newFault = pins.includes('F') && !prevPins.includes('F');
    const motionToAlarm = MOTION_STATES.has(e.previous.name) && s.name == 'Alarm';

    if (newEStop || newFault) {
      const label = [newEStop ? 'E-Stop (Pn:E)' : '', newFault ? 'Fault (Pn:F)' : ''].filter(Boolean).join(' + ');
      this.pushEvent({
        t: now,
        kind: 'alarm',
        text: label,
        ...this.eventContext(true),
      }, false);
      if (!this.freeze(label)) {
        this.persist();
      }
      return;
    }
    if (motionToAlarm) {
      const reason = `${e.previous.name} -> Alarm`;
      if (!this.freeze(reason)) {
        this.persist();
      }
      return;
    }
    this.notify();
  }

  onModalChange(e: ModalEvent) {
    const m = e.modal;
    const summary = `T${m.tool} ${m.wcs} ${m.units} ${m.distance}`;
    if (summary == this.lastModalSummary) {
      return;
    }
    this.lastModalSummary = summary;
    this.pushEvent({
      t: Date.now(),
      kind: 'modal',
      text: `${summary} ${m.spindle}`,
      tool: m.tool,
      tlo: this.live.tlo,
    }, false);
  }

  onConnectionChange(connected: boolean) {
    if (!connected) {
      this.persist();
    }
  }

  private buildSnapshot(id: string, reason: string, t: number): FlightSnapshot {
    const prog = programSource?.();
    return {
      id,
      t,
      reason,
      program: this.live.program ?? prog?.path,
      activeTool: currentModal.tool,
      units: currentModal.units,
      g54: this.live.g54 ? [...this.live.g54] : undefined,
      g92: this.live.g92 ? [...this.live.g92] : undefined,
      tlo: this.live.tlo,
      prb: this.live.prb,
      tools: captureToolTable(),
      lastZeroZ: this.live.lastZeroZ ? {...this.live.lastZeroZ} : undefined,
      lastZeroXY: this.live.lastZeroXY ? {...this.live.lastZeroXY} : undefined,
      events: this.live.events.map(ev => ({
        ...ev,
        mpos: ev.mpos ? [...ev.mpos] : undefined,
        wpos: ev.wpos ? [...ev.wpos] : undefined,
        g54: ev.g54 ? [...ev.g54] : undefined,
      })),
      telemetry: this.live.telemetry.map(s => ({
        ...s,
        mpos: [...s.mpos],
        wpos: [...s.wpos],
        wco: [...s.wco],
      })),
    };
  }

  /** Freezes a snapshot of the current flight log, deduplicating repeated triggers within 1 s. */
  freeze(reason: string, force = false): FlightSnapshot | undefined {
    const now = Date.now();
    if (!force && now - this.lastFreezeTime < FREEZE_DEDUP_MS) {
      return undefined;
    }
    this.lastFreezeTime = now;
    const snap = this.buildSnapshot(`snap-${now}-${++this.seq}`, reason, now);
    this.snapshots.unshift(snap);
    if (this.snapshots.length > MAX_FLIGHT_SNAPSHOTS) {
      this.snapshots.length = MAX_FLIGHT_SNAPSHOTS;
    }
    this.persist();
    this.notify();
    return snap;
  }

  getSnapshots(): FlightSnapshot[] {
    return this.snapshots;
  }

  getLiveSnapshot(): FlightSnapshot {
    return this.buildSnapshot('live', 'Live', Date.now());
  }

  persist() {
    if (typeof localStorage == 'undefined') {
      return;
    }
    try {
      const payload: PersistedFlightLog = {
        v: 1,
        live: {
          ...this.live,
          events: this.live.events.slice(-MAX_FLIGHT_EVENTS),
          telemetry: this.live.telemetry.slice(-MAX_FLIGHT_TELEMETRY),
        },
        snapshots: this.snapshots.slice(0, MAX_FLIGHT_SNAPSHOTS),
      };
      let json = JSON.stringify(payload);
      // Trim gracefully if serialized size approaches quota cap.
      if (json.length > MAX_STORAGE_CHARS) {
        const trimmed: PersistedFlightLog = {
          v: 1,
          live: {
            ...payload.live,
            telemetry: payload.live.telemetry.slice(-40),
          },
          snapshots: payload.snapshots.map(s => ({...s, telemetry: s.telemetry.slice(-40)})),
        };
        json = JSON.stringify(trimmed);
        while (json.length > MAX_STORAGE_CHARS && trimmed.snapshots.length > 1) {
          trimmed.snapshots.pop();
          json = JSON.stringify(trimmed);
        }
        if (json.length > MAX_STORAGE_CHARS) {
          trimmed.live.events = trimmed.live.events.slice(-40);
          trimmed.live.telemetry = trimmed.live.telemetry.slice(-20);
          json = JSON.stringify(trimmed);
        }
      }
      localStorage.setItem(FLIGHT_LOG_STORAGE_KEY, json);
    } catch {
      // Never throw on storage quota or private-mode errors.
      try {
        const minimal: PersistedFlightLog = {
          v: 1,
          live: {
            ...this.live,
            events: this.live.events.slice(-30),
            telemetry: this.live.telemetry.slice(-20),
          },
          snapshots: this.snapshots.slice(0, 1).map(s => ({
            ...s,
            events: s.events.slice(-30),
            telemetry: s.telemetry.slice(-20),
          })),
        };
        localStorage.setItem(FLIGHT_LOG_STORAGE_KEY, JSON.stringify(minimal));
      } catch {
        // Give up silently if storage is completely unavailable.
      }
    }
  }

  restore() {
    if (typeof localStorage == 'undefined') {
      return;
    }
    try {
      const raw = localStorage.getItem(FLIGHT_LOG_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<PersistedFlightLog>;
      if (!parsed || typeof parsed != 'object') return;
      if (parsed.live && typeof parsed.live == 'object') {
        const l = parsed.live;
        this.live = {
          program: typeof l.program == 'string' ? l.program : undefined,
          g54: Array.isArray(l.g54) ? l.g54.filter(n => typeof n == 'number') : undefined,
          g92: Array.isArray(l.g92) ? l.g92.filter(n => typeof n == 'number') : undefined,
          tlo: typeof l.tlo == 'number' && Number.isFinite(l.tlo) ? l.tlo : undefined,
          prb: typeof l.prb == 'string' ? l.prb : undefined,
          lastZeroZ: isValidEvent(l.lastZeroZ) ? l.lastZeroZ : undefined,
          lastZeroXY: isValidEvent(l.lastZeroXY) ? l.lastZeroXY : undefined,
          events: Array.isArray(l.events) ? l.events.filter(isValidEvent).slice(-MAX_FLIGHT_EVENTS) : [],
          telemetry: Array.isArray(l.telemetry) ? l.telemetry.filter(isValidTelemetry).slice(-MAX_FLIGHT_TELEMETRY) : [],
        };
      }
      if (Array.isArray(parsed.snapshots)) {
        this.snapshots = parsed.snapshots.filter(isValidSnapshot).slice(0, MAX_FLIGHT_SNAPSHOTS);
      }
    } catch {
      // Ignore corrupt persisted data.
    }
  }

  clear() {
    this.live = emptyLive();
    this.snapshots = [];
    this.lastFreezeTime = -Infinity;
    this.lastModalSummary = '';
    if (typeof localStorage != 'undefined') {
      try {
        localStorage.removeItem(FLIGHT_LOG_STORAGE_KEY);
      } catch {
        // Ignore storage errors.
      }
    }
    this.notify();
  }
}

export const flightRecorder = new FlightRecorder();

let initialized = false;

/** Restores persisted flight log and hooks machine channels and outbound commands ([R301]). */
export function initFlightRecorder() {
  flightRecorder.restore();
  setCommandObserver(cmd => flightRecorder.recordCommand(cmd));
  if (initialized) {
    return;
  }
  initialized = true;
  statusReportChannel.register(e => flightRecorder.onStatusReport(e), 'flight-recorder');
  modalChannel.register(e => flightRecorder.onModalChange(e), 'flight-recorder');
  connectionChannel.register(connected => flightRecorder.onConnectionChange(connected), 'flight-recorder');
}
