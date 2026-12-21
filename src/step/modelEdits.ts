import {CAM_BLOCK_LINE_LENGTH, encodeCamJson} from '../cam/stepCamBlock';
import {faceItem} from './stepMeasure';
import type {StepEdge, StepFace, StepModel} from './stepModel';
import type {EngineEdit, EngineMeshLayout} from './occtEditEngine';

/**
 * Model edits ([R250]-[R257], [C7]): the edit list, its comment block in the STEP file, what can be
 * edited, and keeping face and edge IDs of the edited model identical to the original. Pure (no DOM,
 * no OpenCascade).
 *
 * The block is one ISO 10303-21 comment right after the file's last `ENDSEC;`:
 * `/* TOUCHNC-EDITS v1` EOL <JSON array split into lines> EOL `*\/` EOL. Nothing else in the file
 * changes; the original geometry stays untouched.
 */

export const EDITS_BLOCK_VERSION = 1;
/** Largest face move (mm) either way. */
export const MAX_MOVE_MM = 100;
/** Largest diameter (mm). */
export const MAX_DIAMETER_MM = 10000;
/** Values are kept to this many decimals of a millimetre. */
const DECIMALS = 4;

const MARKER = '/* TOUCHNC-EDITS v';
const ENDSEC = 'ENDSEC;';
const END_ISO = 'END-ISO-10303-21;';

/** The original face an edit was made on, to notice a different model under the same IDs. */
export interface EditFaceRef {
  type: 'planar' | 'cylindrical'
  areaMm2: number
  /** Original diameter of a cylindrical face. */
  diameterMm?: number
}

export type ModelEdit =
    | { faceId: number, kind: 'move', offsetMm: number, face: EditFaceRef }
    | { faceId: number, kind: 'diameter', diameterMm: number, face: EditFaceRef };

/** An edit that is stored but not in the shown model, and why ([R253]). */
export interface FailedEdit {
  faceId: number
  reason: string
}

// ---- The comment block

const ascii = (s: string) => Uint8Array.from(s, c => c.charCodeAt(0));
const MARKER_BYTES = ascii(MARKER);
const ENDSEC_BYTES = ascii(ENDSEC);
const END_ISO_BYTES = ascii(END_ISO);
const CLOSE_BYTES = ascii('*/');

function matchAt(bytes: Uint8Array, pat: Uint8Array, at: number): boolean {
  if (at < 0 || at + pat.length > bytes.length) return false;
  for (let i = 0; i < pat.length; i++) {
    if (bytes[at + i] != pat[i]) return false;
  }
  return true;
}

function lastIndexOf(bytes: Uint8Array, pat: Uint8Array, from = bytes.length - pat.length): number {
  for (let i = Math.min(from, bytes.length - pat.length); i >= 0; i--) {
    if (matchAt(bytes, pat, i)) return i;
  }
  return -1;
}

function indexOf(bytes: Uint8Array, pat: Uint8Array, from = 0): number {
  for (let i = Math.max(0, from); i + pat.length <= bytes.length; i++) {
    if (matchAt(bytes, pat, i)) return i;
  }
  return -1;
}

function latin1(bytes: Uint8Array, start: number, end: number): string {
  let s = '';
  for (let i = start; i < end; i += 8192) s += String.fromCharCode(...bytes.subarray(i, Math.min(end, i + 8192)));
  return s;
}

const isEol = (b: number) => b == 10 || b == 13;

/** Where the edit block is: bytes [start, end) are removed by stripping; the JSON is [jsonStart, jsonEnd). */
interface EditsBlockLocation {
  start: number
  end: number
  jsonStart: number
  jsonEnd: number
  version: number
}

/** The edit block between the last `ENDSEC;` and the final `END-ISO-10303-21;`, if any ([C7]). */
function findEditsBlock(bytes: Uint8Array): EditsBlockLocation | undefined {
  const endIso = lastIndexOf(bytes, END_ISO_BYTES);
  if (endIso < 0) return undefined;
  const endsec = lastIndexOf(bytes, ENDSEC_BYTES, endIso - ENDSEC_BYTES.length);
  const start = indexOf(bytes, MARKER_BYTES, endsec < 0 ? 0 : endsec);
  if (start < 0 || start > endIso) return undefined;
  const close = indexOf(bytes, CLOSE_BYTES, start + 2);
  if (close < 0 || close > endIso) return undefined;
  let q = start + MARKER_BYTES.length;
  let digits = '';
  while (q < close && bytes[q] >= 0x30 && bytes[q] <= 0x39) digits += String.fromCharCode(bytes[q++]);
  while (q < close && !isEol(bytes[q])) q++;
  let end = close + 2;
  // the block's own line break goes with it (CR LF, LF or CR)
  if (bytes[end] == 13) end++;
  if (bytes[end] == 10) end++;
  return {start, end, jsonStart: q, jsonEnd: close, version: digits ? Number(digits) : NaN};
}

/** The STEP bytes without the edit block (the original file, [R252]). */
export function stripEditsBlock(bytes: Uint8Array): Uint8Array {
  let out = bytes;
  for (let loc = findEditsBlock(out); loc; loc = findEditsBlock(out)) {
    const next = new Uint8Array(out.length - (loc.end - loc.start));
    next.set(out.subarray(0, loc.start), 0);
    next.set(out.subarray(loc.end), loc.start);
    out = next;
  }
  return out;
}

const finite = (v: unknown): v is number => typeof v == 'number' && Number.isFinite(v);
const round = (v: number) => Math.round(v * 10 ** DECIMALS) / 10 ** DECIMALS;

function sanitizeRef(v: unknown): EditFaceRef | undefined {
  if (!v || typeof v != 'object') return undefined;
  const r = v as Record<string, unknown>;
  if ((r.type != 'planar' && r.type != 'cylindrical') || !finite(r.areaMm2) || r.areaMm2 < 0) return undefined;
  if (r.type == 'cylindrical' && !(finite(r.diameterMm) && r.diameterMm > 0)) return undefined;
  return {type: r.type as EditFaceRef["type"], areaMm2: r.areaMm2, ...(r.type == "cylindrical" ? {diameterMm: r.diameterMm as number} : {})};
}

/** A stored edit, or undefined when malformed. */
function sanitizeEdit(v: unknown): ModelEdit | undefined {
  if (!v || typeof v != 'object') return undefined;
  const e = v as Record<string, unknown>;
  const face = sanitizeRef(e.face);
  if (!face || !Number.isInteger(e.faceId) || (e.faceId as number) < 1) return undefined;
  const faceId = e.faceId as number;
  if (e.kind == 'move' && face.type == 'planar' && finite(e.offsetMm) && e.offsetMm != 0 && Math.abs(e.offsetMm) <= MAX_MOVE_MM) {
    return {faceId, kind: 'move', offsetMm: e.offsetMm, face};
  }
  if (e.kind == 'diameter' && face.type == 'cylindrical' && finite(e.diameterMm) && e.diameterMm > 0 && e.diameterMm <= MAX_DIAMETER_MM) {
    return {faceId, kind: 'diameter', diameterMm: e.diameterMm, face};
  }
  return undefined;
}

export type ReadEditsResult =
    | { status: 'none' }
    | { status: 'ok', edits: ModelEdit[] }
    | { status: 'invalid', reason: string };

/** The edit list stored in the STEP bytes ([R252], [R253]). */
export function readModelEdits(bytes: Uint8Array): ReadEditsResult {
  const loc = findEditsBlock(bytes);
  if (!loc) return {status: 'none'};
  if (loc.version != EDITS_BLOCK_VERSION) return {status: 'invalid', reason: `unsupported version ${loc.version}`};
  let parsed: unknown;
  try {
    parsed = JSON.parse(latin1(bytes, loc.jsonStart, loc.jsonEnd).replace(/[\r\n]/g, ''));
  } catch {
    return {status: 'invalid', reason: 'bad JSON'};
  }
  if (!Array.isArray(parsed)) return {status: 'invalid', reason: 'not a list'};
  const edits: ModelEdit[] = [];
  for (const raw of parsed) {
    const e = sanitizeEdit(raw);
    if (!e) return {status: 'invalid', reason: 'malformed edit'};
    if (edits.some(x => x.faceId == e.faceId)) return {status: 'invalid', reason: `face #${e.faceId} edited twice`};
    edits.push(e);
  }
  return {status: 'ok', edits};
}

/** The line ending the file uses (the one before `END-ISO-10303-21;`, else the first one). */
function detectEol(bytes: Uint8Array, endIso: number): string {
  let p = endIso;
  while (p > 0 && isEol(bytes[p - 1])) p--;
  if (p < endIso) {
    const run = latin1(bytes, p, endIso);
    return /^(\r\n|\n|\r)/.exec(run)?.[1] ?? '\n';
  }
  for (let i = 0; i < bytes.length; i++) {
    if (isEol(bytes[i])) return bytes[i] == 13 && bytes[i + 1] == 10 ? '\r\n' : bytes[i] == 13 ? '\r' : '\n';
  }
  return '\n';
}

/**
 * The STEP bytes with `edits` as their edit block ([R252]): an existing block is replaced, an empty
 * list removes it; no other byte changes. Throws when the file has no `END-ISO-10303-21;`.
 */
export function writeModelEdits(bytes: Uint8Array, edits: ModelEdit[]): Uint8Array {
  const base = stripEditsBlock(bytes);
  if (edits.length == 0) return base;
  const endIso = lastIndexOf(base, END_ISO_BYTES);
  if (endIso < 0) throw new Error('not a STEP file (no END-ISO-10303-21;)');
  const eol = detectEol(base, endIso);
  const json = encodeCamJson(edits.map(e => e.kind == 'move'
      ? {faceId: e.faceId, kind: e.kind, offsetMm: e.offsetMm, face: e.face}
      : {faceId: e.faceId, kind: e.kind, diameterMm: e.diameterMm, face: e.face}));
  const lines: string[] = [];
  for (let i = 0; i < json.length; i += CAM_BLOCK_LINE_LENGTH) lines.push(json.slice(i, i + CAM_BLOCK_LINE_LENGTH));
  const block = ascii(`${MARKER}${EDITS_BLOCK_VERSION}${eol}${lines.join(eol)}${eol}*/${eol}`);
  // right after the last ENDSEC; line (a legacy CAM block stays right before END-ISO-10303-21;)
  const endsec = lastIndexOf(base, ENDSEC_BYTES, endIso - ENDSEC_BYTES.length);
  let at: number;
  let prefix = new Uint8Array(0);
  if (endsec < 0) {
    at = endIso;
  } else {
    at = endsec + ENDSEC_BYTES.length;
    if (base[at] == 13) at++;
    if (base[at] == 10) at++;
    if (at == endsec + ENDSEC_BYTES.length) prefix = ascii(eol);
  }
  const out = new Uint8Array(base.length + prefix.length + block.length);
  out.set(base.subarray(0, at), 0);
  out.set(prefix, at);
  out.set(block, at + prefix.length);
  out.set(base.subarray(at), at + prefix.length + block.length);
  return out;
}

/** `<dir>/<stem> (conflicted copy).<ext>` for the STEP file `<dir>/<stem>.<ext>` ([R252]); the same rule is in stepFile.cjs. */
export function conflictedStepPath(stepPath: string): string {
  const slash = Math.max(stepPath.lastIndexOf('/'), stepPath.lastIndexOf('\\'));
  const dot = stepPath.lastIndexOf('.');
  return dot > slash + 1
      ? `${stepPath.slice(0, dot)} (conflicted copy)${stepPath.slice(dot)}`
      : `${stepPath} (conflicted copy)`;
}

// ---- What can be edited

export type EditTarget =
    | { kind: 'move', face: StepFace, normal: [number, number, number] }
    | { kind: 'diameter', face: StepFace, hole: boolean, diameterMm: number };

/** Whether `face` can be edited ([R250]): a planar face moves, a full hole or boss gets a diameter. */
export function editTarget(model: StepModel, faceId: number): EditTarget | { error: string } {
  const face = model.faces[faceId - 1];
  if (!face || face.id != faceId) return {error: `Face #${faceId} does not exist.`};
  if (face.surfaceType == 'planar' && face.normal) return {kind: 'move', face, normal: face.normal};
  if (face.surfaceType == 'cylindrical' && face.radius != undefined) {
    const c = faceItem(face, model).cylinder;
    if (!c || c.arcDeg == undefined || c.arcDeg < 359 || c.convex == undefined) {
      return {error: `Face #${faceId} is not a full hole or boss; only those can change their diameter.`};
    }
    return {kind: 'diameter', face, hole: !c.convex, diameterMm: 2 * face.radius};
  }
  return {error: `Face #${faceId} is ${face.surfaceType}; only planar faces can move and full cylinders change their diameter.`};
}

/** The fingerprint of the original face an edit is made on. */
export function editFaceRef(face: StepFace): EditFaceRef {
  return {
    type: face.surfaceType == 'cylindrical' ? 'cylindrical' : 'planar',
    areaMm2: Math.round(face.area * 100) / 100,
    ...(face.surfaceType == 'cylindrical' && face.radius != undefined ? {diameterMm: round(2 * face.radius)} : {}),
  };
}

/** Whether the original model's face still is the face the edit was made on. */
export function refMatches(face: StepFace | undefined, ref: EditFaceRef): boolean {
  if (!face) return false;
  const type = face.surfaceType == 'cylindrical' ? 'cylindrical' : face.surfaceType == 'planar' ? 'planar' : 'curved';
  if (type != ref.type) return false;
  if (Math.abs(face.area - ref.areaMm2) > 0.02 * Math.max(face.area, ref.areaMm2) + 0.05) return false;
  if (ref.diameterMm != undefined) {
    const d = face.radius != undefined ? 2 * face.radius : NaN;
    if (!(Math.abs(d - ref.diameterMm) <= 0.005 * ref.diameterMm + 0.01)) return false;
  }
  return true;
}

export type EditRequest = { faceId: number, offsetMm: number } | { faceId: number, diameterMm: number };

/**
 * The edit list after setting one face's edit ([R250]): validated against the original model; a
 * value equal to the original (offset 0, the original diameter) removes the face's edit.
 */
export function withEdit(original: StepModel, edits: ModelEdit[], req: EditRequest): { edits: ModelEdit[] } | { error: string } {
  const target = editTarget(original, req.faceId);
  if ('error' in target) return target;
  const rest = edits.filter(e => e.faceId != req.faceId);
  const face = editFaceRef(target.face);
  if ('offsetMm' in req) {
    if (target.kind != 'move') return {error: `Face #${req.faceId} is cylindrical: set its diameter instead.`};
    if (!finite(req.offsetMm) || Math.abs(req.offsetMm) > MAX_MOVE_MM) {
      return {error: `The offset must be between -${MAX_MOVE_MM} and ${MAX_MOVE_MM} mm.`};
    }
    const offsetMm = round(req.offsetMm);
    if (offsetMm == 0) return {edits: rest};
    return {edits: replaceAt(edits, rest, {faceId: req.faceId, kind: 'move', offsetMm, face})};
  }
  if (target.kind != 'diameter') return {error: `Face #${req.faceId} is planar: move it instead.`};
  if (!finite(req.diameterMm) || req.diameterMm <= 0 || req.diameterMm > MAX_DIAMETER_MM) {
    return {error: `The diameter must be above 0 and at most ${MAX_DIAMETER_MM} mm.`};
  }
  const diameterMm = round(req.diameterMm);
  if (Math.abs(diameterMm - target.diameterMm) < 5e-4) return {edits: rest};
  return {edits: replaceAt(edits, rest, {faceId: req.faceId, kind: 'diameter', diameterMm, face})};
}

/** `edit` in the place of the face's previous edit, else at the end. */
function replaceAt(all: ModelEdit[], rest: ModelEdit[], edit: ModelEdit): ModelEdit[] {
  const idx = all.findIndex(e => e.faceId == edit.faceId);
  if (idx < 0) return [...rest, edit];
  const out = [...all];
  out[idx] = edit;
  return out;
}

/**
 * The engine's edits for `edits` on the original model: normals and hole/boss from its mesh; edits
 * whose face no longer matches (another model under the same IDs) are listed as failed ([R253]).
 */
export function engineEdits(original: StepModel, edits: ModelEdit[]): { engine: EngineEdit[], used: ModelEdit[], failed: FailedEdit[] } {
  const engine: EngineEdit[] = [];
  const used: ModelEdit[] = [];
  const failed: FailedEdit[] = [];
  for (const e of edits) {
    const face = original.faces[e.faceId - 1];
    if (!refMatches(face, e.face)) {
      failed.push({faceId: e.faceId, reason: `face #${e.faceId} is not the face the edit was made on`});
      continue;
    }
    const t = editTarget(original, e.faceId);
    if ('error' in t) {
      failed.push({faceId: e.faceId, reason: t.error});
      continue;
    }
    if (e.kind == 'move' && t.kind == 'move') {
      engine.push({kind: 'move', faceId: e.faceId, offsetMm: e.offsetMm, normal: t.normal});
    } else if (e.kind == 'diameter' && t.kind == 'diameter') {
      engine.push({kind: 'diameter', faceId: e.faceId, diameterMm: e.diameterMm, hole: t.hole});
    } else {
      failed.push({faceId: e.faceId, reason: `face #${e.faceId} cannot take this edit`});
      continue;
    }
    used.push(e);
  }
  return {engine, used, failed};
}

/** The base mesh's parts, names, colours and face areas for the engine ([R251]). */
export function meshLayout(model: StepModel): EngineMeshLayout[] {
  return model.parts.map(p => ({
    name: p.name,
    ...(p.color ? {color: p.color} : {}),
    faces: p.faces.map(f => ({...(f.color ? {color: f.color} : {}), area: f.area})),
  }));
}

// ---- Keeping edge IDs

type V3 = [number, number, number];
const mid = (e: StepEdge): V3 => [(e.bounds.min[0] + e.bounds.max[0]) / 2, (e.bounds.min[1] + e.bounds.max[1]) / 2, (e.bounds.min[2] + e.bounds.max[2]) / 2];
const dist = (a: V3, b: V3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/**
 * Renumbers the edited model's edges to the original's IDs ([R251]): every edge pairs with the
 * original edge between the same faces (nearest when there are several). Throws when the edges do
 * not pair one to one (the edit changed the model's edges).
 */
export function alignEdgeIds(original: StepModel, edited: StepModel): StepModel {
  if (edited.faces.length != original.faces.length) throw new Error('the edit changed the number of faces');
  if (edited.edges.length != original.edges.length) throw new Error('the edit changed the model\'s edges');
  const sig = (e: StepEdge) => `${e.meshIndex}|${[...e.faceIds].sort((a, b) => a - b).join(',')}`;
  const groups = new Map<string, StepEdge[]>();
  for (const e of original.edges) {
    const g = groups.get(sig(e));
    if (g) g.push(e);
    else groups.set(sig(e), [e]);
  }
  const newId = new Map<number, number>();
  const bySig = new Map<string, StepEdge[]>();
  for (const e of edited.edges) {
    const g = bySig.get(sig(e));
    if (g) g.push(e);
    else bySig.set(sig(e), [e]);
  }
  for (const [s, eds] of bySig) {
    const origs = groups.get(s) ?? [];
    if (origs.length != eds.length) throw new Error('the edit changed the model\'s edges');
    // greedy nearest pairs (kind first, then midpoint and length)
    const pairs: Array<{ a: StepEdge, b: StepEdge, d: number }> = [];
    for (const a of eds) {
      for (const b of origs) {
        pairs.push({a, b, d: (a.kind == b.kind ? 0 : 1e6) + dist(mid(a), mid(b)) + Math.abs(a.length - b.length)});
      }
    }
    pairs.sort((x, y) => x.d - y.d);
    const usedA = new Set<number>(), usedB = new Set<number>();
    for (const p of pairs) {
      if (usedA.has(p.a.id) || usedB.has(p.b.id)) continue;
      usedA.add(p.a.id);
      usedB.add(p.b.id);
      newId.set(p.a.id, p.b.id);
    }
  }
  const edges = edited.edges.map(e => ({...e, id: newId.get(e.id)!})).sort((a, b) => a.id - b.id);
  const remap = (ids: number[]) => ids.map(id => newId.get(id)!).sort((a, b) => a - b);
  const faces = edited.faces.map(f => ({...f, edgeIds: remap(f.edgeIds)}));
  const parts = edited.parts.map(p => ({
    ...p,
    faces: p.faces.map(f => faces[f.id - 1]),
    edges: edges.filter(e => e.meshIndex == p.index),
  }));
  return {...edited, parts, faces, edges};
}

// ---- Text

/** Display text of an edit, e.g. `Move +0.50 mm` or `Ø6.60 mm (was Ø6.35)` ([R254]). */
export function describeEdit(e: ModelEdit, fmt: (mm: number) => string, unit: string): string {
  if (e.kind == 'move') return `Move ${e.offsetMm > 0 ? '+' : '\u2212'}${fmt(Math.abs(e.offsetMm))} ${unit}`;
  const was = e.face.diameterMm != undefined ? ` (was \u00d8${fmt(e.face.diameterMm)})` : '';
  return `\u00d8${fmt(e.diameterMm)} ${unit}${was}`;
}

/** `1 edit`, `<n> edits` ([R254]). */
export function editCountLabel(n: number): string {
  return `${n} ${n == 1 ? 'edit' : 'edits'}`;
}
