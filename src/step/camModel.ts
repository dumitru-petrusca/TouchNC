import type {StepTessellation} from './occtLoader';
import {buildStepModel, OcctResult, StepEdge, StepFace, StepModel, StepPart} from './stepModel';

/**
 * The fine CAM model ([R352]): the same STEP geometry tessellated finely enough that toolpaths
 * following its curves stay within CHORD_TOL (0.005 mm) of the true surfaces, while the display,
 * picking and selection keep the coarse (default) tessellation. Face IDs are the B-rep face index
 * in both; edges carry the coarse model's IDs (matched by the faces they join and their end points),
 * so plans, `edgeIds` and `edgeFaces` stay valid unchanged.
 */

/** Absolute linear deflection (mm) of the CAM tessellation: OCCT's chord error bound, with margin under 0.005 mm. */
export const CAM_LINEAR_DEFLECTION = 0.004;
/** Angular deflection (rad) of the CAM tessellation (occt-import-js default; the linear bound governs). */
export const CAM_ANGULAR_DEFLECTION = 0.5;
export const CAM_TESSELLATION: StepTessellation = {
  linearDeflectionType: 'absolute_value',
  linearDeflection: CAM_LINEAR_DEFLECTION,
  angularDeflection: CAM_ANGULAR_DEFLECTION,
};
/** Version of the CAM model build; part of every generation cache key ([R133], [R352]). */
export const CAM_MODEL_VERSION = 1;
/** End points (and closed-edge bounds) of a coarse and a fine edge match within this distance (mm). */
export const EDGE_MATCH_TOL = 0.05;

export interface CamModelRemap {
  model: StepModel
  /** Coarse edge IDs kept with their display tessellation (missing or ambiguous in the fine one). */
  coarseEdgeIds: number[]
}

type V3 = [number, number, number];

function d3(a: Readonly<V3>, b: Readonly<V3>): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function boundsClose(a: StepFace['bounds'], b: StepFace['bounds'], tol: number): boolean {
  return d3(a.min, b.min) <= tol && d3(a.max, b.max) <= tol;
}

function edgeSig(e: StepEdge): string {
  return `${e.meshIndex}|${[...e.faceIds].sort((x, y) => x - y).join(',')}`;
}

/** Whether fine edge `f` is the same B-rep edge as coarse edge `c` (same faces assumed). */
function edgeMatches(c: StepEdge, f: StepEdge, tol: number): boolean {
  if (c.closed != f.closed) return false;
  if (c.closed) return boundsClose(c.bounds, f.bounds, tol) && Math.abs(c.length - f.length) <= Math.max(tol, 0.02 * c.length);
  return (d3(c.start, f.start) <= tol && d3(c.end, f.end) <= tol) || (d3(c.start, f.end) <= tol && d3(c.end, f.start) <= tol);
}

/**
 * The fine model in the coarse model's IDs, or null when its faces do not correspond one to one
 * (then the coarse model is used). Each coarse edge takes the geometry of the one fine edge joining
 * the same faces with the same end points (closed edges: bounds and length); a missing or ambiguous
 * match keeps the coarse edge.
 */
export function remapCamModel(coarse: StepModel, fine: StepModel, tol = EDGE_MATCH_TOL): CamModelRemap | null {
  if (fine.faces.length != coarse.faces.length || fine.parts.length != coarse.parts.length) return null;
  // the coarse tessellation may lie up to its own deflection (0.1 % of the mean size) off the surface
  const mean = (coarse.size[0] + coarse.size[1] + coarse.size[2]) / 3;
  const faceTol = Math.max(0.1, 0.004 * mean);
  for (let i = 0; i < coarse.faces.length; i++) {
    const c = coarse.faces[i], f = fine.faces[i];
    if (c.id != f.id || c.meshIndex != f.meshIndex || !boundsClose(c.bounds, f.bounds, faceTol)) return null;
  }
  const bySig = new Map<string, StepEdge[]>();
  for (const e of fine.edges) {
    const k = edgeSig(e);
    const g = bySig.get(k);
    if (g) g.push(e);
    else bySig.set(k, [e]);
  }
  const used = new Set<StepEdge>();
  const coarseEdgeIds: number[] = [];
  const edges: StepEdge[] = coarse.edges.map(c => {
    const cands = (bySig.get(edgeSig(c)) ?? []).filter(f => !used.has(f) && edgeMatches(c, f, tol));
    if (cands.length != 1) {
      coarseEdgeIds.push(c.id);
      return c;
    }
    const f = cands[0];
    used.add(f);
    const circle = f.kind != 'circular' && c.kind == 'circular'
      ? {kind: c.kind, center: c.center, radius: c.radius, axis: c.axis, direction: undefined}
      : {};
    return {...f, ...circle, id: c.id, faceIds: c.faceIds, meshName: c.meshName};
  });
  const faces: StepFace[] = fine.faces.map((f, i) => ({
    ...f,
    edgeIds: coarse.faces[i].edgeIds,
    adjacentFaceIds: coarse.faces[i].adjacentFaceIds,
  }));
  const parts: StepPart[] = fine.parts.map(p => ({
    ...p,
    faces: p.faces.map(f => faces[f.id - 1]),
    edges: edges.filter(e => e.meshIndex == p.index),
  }));
  return {
    model: {...fine, fileName: coarse.fileName, source: coarse.source, sourcePath: coarse.sourcePath, parts, faces, edges},
    coarseEdgeIds,
  };
}

/** Builds the fine CAM model from a fine `ReadStepFile` (or edit engine) result; logs kept coarse edges once. */
export function camModelFromResult(coarse: StepModel, raw: OcctResult): StepModel {
  const fine = buildStepModel(raw, coarse.fileName, coarse.source, coarse.sourcePath);
  const r = remapCamModel(coarse, fine);
  if (!r) {
    console.warn(`${coarse.fileName}: the fine CAM tessellation does not match the model's faces; CAM uses the display tessellation.`);
    return coarse;
  }
  if (r.coarseEdgeIds.length) {
    const ids = r.coarseEdgeIds.slice(0, 10).map(id => `#${id}`).join(', ');
    console.warn(`${coarse.fileName}: ${r.coarseEdgeIds.length} edge(s) keep the display tessellation for CAM `
      + `(missing or ambiguous in the fine one): ${ids}${r.coarseEdgeIds.length > 10 ? ', …' : ''}`);
  }
  fineModels.add(r.model);
  return r.model;
}

// ------------------------------------------------------------------ Per-model lazy cache

type CamModelProvider = () => Promise<StepModel | undefined>;

const providers = new WeakMap<StepModel, CamModelProvider>();
const cache = new WeakMap<StepModel, Promise<StepModel>>();
const fineModels = new WeakSet<StepModel>();

/**
 * Registers how to build `model`'s fine CAM model (re-parse the STEP bytes, or re-apply the model
 * edits with the fine tessellation); built lazily on the first CAM computation, then cached for the
 * model object (a new or edited model is a new object, so it gets its own).
 */
export function setCamModelSource(model: StepModel, provider: CamModelProvider): void {
  providers.set(model, provider);
  cache.delete(model);
}

/** The model CAM computes on: the fine CAM model when one can be built, else `model` itself. */
export function camModelFor(model: StepModel): Promise<StepModel> {
  if (fineModels.has(model)) return Promise.resolve(model);
  let p = cache.get(model);
  if (p) return p;
  const provider = providers.get(model);
  if (!provider) return Promise.resolve(model);
  p = provider().then(m => m ?? model).catch(e => {
    console.warn(`${model.fileName}: fine CAM tessellation unavailable, CAM uses the display tessellation (${e instanceof Error ? e.message : String(e)})`);
    return model;
  });
  cache.set(model, p);
  return p;
}

/** Whether `model` is a fine CAM model built by {@link camModelFromResult}. */
export function isCamModel(model: StepModel): boolean {
  return fineModels.has(model);
}
