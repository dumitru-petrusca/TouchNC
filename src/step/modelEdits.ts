import {CAM_BLOCK_LINE_LENGTH, encodeCamJson} from '../cam/stepCamBlock';
import {analyzeCylinder, faceItem, Tri, Vec3} from './stepMeasure';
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

const dot3 = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub3 = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const COS_HALF_DEG = Math.cos(0.5 * Math.PI / 180);

function coaxialSameCylinder(a: StepFace, b: StepFace): boolean {
  if (a.meshIndex != b.meshIndex || a.surfaceType != 'cylindrical' || b.surfaceType != 'cylindrical') return false;
  if (!a.axis || !b.axis || !a.center || !b.center || a.radius == undefined || b.radius == undefined) return false;
  if (Math.abs(a.radius - b.radius) > Math.max(0.01, a.radius * 2e-3)) return false;
  if (Math.abs(dot3(a.axis, b.axis)) < COS_HALF_DEG) return false;
  const d = sub3(b.center, a.center);
  const along = dot3(d, a.axis);
  const perp = Math.hypot(d[0] - a.axis[0] * along, d[1] - a.axis[1] * along, d[2] - a.axis[2] * along);
  return perp <= Math.max(0.02, a.radius * 2e-3);
}

function axialSpan(points: Vec3[], origin: Vec3, axis: Vec3): [number, number] {
  let lo = Infinity, hi = -Infinity;
  for (const p of points) {
    const h = dot3(sub3(p, origin), axis);
    if (h < lo) lo = h;
    if (h > hi) hi = h;
  }
  return isFinite(lo) ? [lo, hi] : [0, 0];
}

export type EditTarget =
    | { kind: 'move', face: StepFace, faceIds: [number], normal: [number, number, number] }
    | { kind: 'diameter', face: StepFace, /** All 1-based face IDs forming this cylinder (sorted ascending). */ faceIds: number[], hole: boolean, diameterMm: number };

/** Whether `face` can be edited ([R250]): a planar face moves, a full hole or boss (single or split) gets a diameter. */
export function editTarget(model: StepModel, faceId: number): EditTarget | { error: string } {
  const face = model.faces[faceId - 1];
  if (!face || face.id != faceId) return {error: `Face #${faceId} does not exist.`};
  if (face.surfaceType == 'planar' && face.normal) return {kind: 'move', face, faceIds: [face.id], normal: face.normal};
  if (face.surfaceType == 'cylindrical' && face.radius != undefined) {
    const seedItem = faceItem(face, model);
    const c = seedItem.cylinder;
    if (!c || c.convex == undefined) {
      return {error: `Face #${faceId} is not a full hole or boss; only those can change their diameter.`};
    }
    if (c.arcDeg != undefined && c.arcDeg >= 359) {
      return {kind: 'diameter', face, faceIds: [face.id], hole: !c.convex, diameterMm: 2 * face.radius};
    }
    // Split full cylinder (e.g. two 180° half-cylinders exported by SolidWorks): coaxial, same radius &
    // convexity, connected via shared edges with overlapping axial span, covering 360° together.
    if (face.axis && face.center) {
      const origin = face.center;
      const axis = face.axis;
      const visited = new Set<number>([face.id]);
      const group: Array<{ face: StepFace, tris: Tri[], points: Vec3[], span: [number, number] }> = [
        {face, tris: seedItem.tris, points: seedItem.points, span: axialSpan(seedItem.points, origin, axis)},
      ];
      for (let i = 0; i < group.length; i++) {
        const cur = group[i];
        for (const adjId of cur.face.adjacentFaceIds) {
          if (visited.has(adjId)) continue;
          const nb = model.faces[adjId - 1];
          if (!nb || !coaxialSameCylinder(face, nb)) continue;
          const nbItem = faceItem(nb, model);
          const nbCyl = nbItem.cylinder;
          if (!nbCyl || nbCyl.convex !== c.convex || (nbCyl.arcDeg != undefined && nbCyl.arcDeg >= 359)) continue;
          const nbSpan = axialSpan(nbItem.points, origin, axis);
          if (Math.min(cur.span[1], nbSpan[1]) - Math.max(cur.span[0], nbSpan[0]) <= 1e-3) continue;
          visited.add(adjId);
          group.push({face: nb, tris: nbItem.tris, points: nbItem.points, span: nbSpan});
        }
      }
      if (group.length > 1) {
        const allTris: Tri[] = [];
        const allPoints: Vec3[] = [];
        for (const g of group) {
          allTris.push(...g.tris);
          allPoints.push(...g.points);
        }
        const combined = analyzeCylinder(allTris, allPoints, origin, axis);
        if (combined.arcDeg != undefined && combined.arcDeg >= 359 && combined.convex != undefined) {
          const faceIds = group.map(g => g.face.id).sort((a, b) => a - b);
          const canonical = model.faces[faceIds[0] - 1];
          return {kind: 'diameter', face: canonical, faceIds, hole: !combined.convex, diameterMm: 2 * canonical.radius!};
        }
      }
    }
    return {error: `Face #${faceId} is not a full hole or boss; only those can change their diameter.`};
  }
  return {error: `Face #${faceId} is ${face.surfaceType}; only planar faces can move and full cylinders change their diameter.`};
}

/** Editable target for a selection of face IDs ([R250], [R257]): one editable face, or faces belonging to one split cylinder. */
export function editTargetForSelection(model: StepModel, faceIds: number[]): EditTarget | undefined {
  if (faceIds.length == 0) return undefined;
  const first = editTarget(model, faceIds[0]);
  if ('error' in first) return undefined;
  if (faceIds.length == 1) return first;
  if (first.kind == 'diameter' && faceIds.every(id => first.faceIds.includes(id))) return first;
  return undefined;
}

/** All face IDs edited together with `faceId` (one ID for planar/single cylinders, sorted sibling IDs for split cylinders). */
export function editFaceIds(model: StepModel | undefined, faceId: number): number[] {
  if (!model) return [faceId];
  const t = editTarget(model, faceId);
  return 'error' in t ? [faceId] : t.faceIds;
}

/** Removes the edit of `faceId` (or any sibling face of its split cylinder). */
export function withoutEdit(original: StepModel, edits: ModelEdit[], faceId: number): ModelEdit[] {
  const ids = editFaceIds(original, faceId);
  return edits.filter(e => !ids.includes(e.faceId));
}

/** Display label of the edited face(s): `Face #8` or `Faces #2, #24`. */
export function formatEditFaces(faceIds: number[]): string {
  return faceIds.length > 1 ? `Faces ${faceIds.map(id => `#${id}`).join(', ')}` : `Face #${faceIds[0]}`;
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
  const canonicalId = target.face.id;
  const rest = edits.filter(e => !target.faceIds.includes(e.faceId));
  const face = editFaceRef(target.face);
  if ('offsetMm' in req) {
    if (target.kind != 'move') return {error: `Face #${req.faceId} is cylindrical: set its diameter instead.`};
    if (!finite(req.offsetMm) || Math.abs(req.offsetMm) > MAX_MOVE_MM) {
      return {error: `The offset must be between -${MAX_MOVE_MM} and ${MAX_MOVE_MM} mm.`};
    }
    const offsetMm = round(req.offsetMm);
    if (offsetMm == 0) return {edits: rest};
    return {edits: replaceAt(edits, rest, target.faceIds, {faceId: canonicalId, kind: 'move', offsetMm, face})};
  }
  if (target.kind != 'diameter') return {error: `Face #${req.faceId} is planar: move it instead.`};
  if (!finite(req.diameterMm) || req.diameterMm <= 0 || req.diameterMm > MAX_DIAMETER_MM) {
    return {error: `The diameter must be above 0 and at most ${MAX_DIAMETER_MM} mm.`};
  }
  const diameterMm = round(req.diameterMm);
  if (Math.abs(diameterMm - target.diameterMm) < 5e-4) return {edits: rest};
  return {edits: replaceAt(edits, rest, target.faceIds, {faceId: canonicalId, kind: 'diameter', diameterMm, face})};
}

/** `edit` in the place of the face's (or its cylinder group's) previous edit, else at the end. */
function replaceAt(all: ModelEdit[], rest: ModelEdit[], groupIds: number[], edit: ModelEdit): ModelEdit[] {
  const idx = all.findIndex(e => groupIds.includes(e.faceId));
  if (idx < 0) return [...rest, edit];
  const out: ModelEdit[] = [];
  let placed = false;
  for (let i = 0; i < all.length; i++) {
    if (groupIds.includes(all[i].faceId)) {
      if (!placed) {
        out.push(edit);
        placed = true;
      }
    } else {
      out.push(all[i]);
    }
  }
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
  const seenCanonical = new Map<number, number>();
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
    const prev = seenCanonical.get(t.face.id);
    if (prev != undefined) {
      failed.push({faceId: e.faceId, reason: `face #${e.faceId} is part of the same cylinder as face #${prev}`});
      continue;
    }
    if (e.kind == 'move' && t.kind == 'move') {
      engine.push({kind: 'move', faceId: e.faceId, offsetMm: e.offsetMm, normal: t.normal});
    } else if (e.kind == 'diameter' && t.kind == 'diameter') {
      engine.push({
        kind: 'diameter', faceId: t.face.id,
        ...(t.faceIds.length > 1 ? {faceIds: t.faceIds} : {}),
        diameterMm: e.diameterMm, hole: t.hole,
      });
    } else {
      failed.push({faceId: e.faceId, reason: `face #${e.faceId} cannot take this edit`});
      continue;
    }
    seenCanonical.set(t.face.id, e.faceId);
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
