/**
 * @jest-environment node
 */
import * as fs from 'fs';
import * as path from 'path';
import {buildStepModel, StepEdge, StepModel} from './stepModel';
import {
  CAM_LINEAR_DEFLECTION, CAM_MODEL_VERSION, CAM_TESSELLATION, camModelFor, camModelFromResult, isCamModel, remapCamModel,
  setCamModelSource,
} from './camModel';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs = require('occt-import-js');

const TOP = path.resolve(__dirname, 'testdata/top-curved-wall.step');

async function parseBoth(file: string): Promise<{ coarse: StepModel, raw: any }> {
  const occt = await occtImportJs();
  const bytes = new Uint8Array(fs.readFileSync(file));
  const coarse = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), path.basename(file), 'local');
  return {coarse, raw: occt.ReadStepFile(bytes, {linearUnit: 'millimeter', ...CAM_TESSELLATION})};
}

/** Largest chord sagitta of an edge polyline, from the circle through each three consecutive points (3D). */
function chordSag(e: StepEdge): number {
  const p = e.points, n = p.length / 3;
  const P = (i: number) => [p[3 * i], p[3 * i + 1], p[3 * i + 2]];
  const sub = (a: number[], b: number[]) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const len = (a: number[]) => Math.hypot(a[0], a[1], a[2]);
  let sag = 0;
  for (let i = 1; i + 1 < n; i++) {
    const a = P(i - 1), b = P(i), c = P(i + 1);
    const ab = sub(b, a), bc = sub(c, b), ac = sub(c, a);
    const cr = [ab[1] * bc[2] - ab[2] * bc[1], ab[2] * bc[0] - ab[0] * bc[2], ab[0] * bc[1] - ab[1] * bc[0]];
    if (len(cr) < 1e-12) continue;
    const r = (len(ab) * len(bc) * len(ac)) / (2 * len(cr));
    const L = Math.max(len(ab), len(bc));
    if (r > 0.5 * L) sag = Math.max(sag, r - Math.sqrt(r * r - 0.25 * L * L));
  }
  return sag;
}

describe('fine CAM model ([R352])', () => {
  test('[E353] [R352] Top.STEP: same face and edge IDs, every edge remapped, curved edges within CHORD_TOL', async () => {
    const {coarse, raw} = await parseBoth(TOP);
    expect(CAM_LINEAR_DEFLECTION).toBeLessThanOrEqual(0.005);
    const fine = camModelFromResult(coarse, raw);
    expect(fine).not.toBe(coarse);
    expect(isCamModel(fine)).toBe(true);
    expect(fine.faces.length).toBe(coarse.faces.length);
    expect(fine.edges.length).toBe(coarse.edges.length);
    expect(fine.triangleCount).toBeGreaterThan(coarse.triangleCount);
    fine.edges.forEach((e, i) => {
      expect(e.id).toBe(i + 1);
      expect(e.faceIds).toEqual(coarse.edges[i].faceIds);
    });
    fine.faces.forEach((f, i) => expect(f.edgeIds).toEqual(coarse.faces[i].edgeIds));
    const r = remapCamModel(coarse, buildStepModel(raw, 'Top.STEP', 'local'))!;
    expect(r.coarseEdgeIds).toEqual([]);
    // edge 33 (R42.4): the display tessellation is ~0.015 mm off the circle, the CAM one within CHORD_TOL
    const c33 = coarse.edges[32], f33 = fine.edges[32];
    expect(f33.kind).toBe('circular');
    expect(f33.radius!).toBeCloseTo(42.4, 2);
    expect(chordSag(c33)).toBeGreaterThan(0.01);
    expect(chordSag(f33)).toBeLessThanOrEqual(0.005);
    for (const e of fine.edges) if (e.kind != 'straight') expect(chordSag(e)).toBeLessThanOrEqual(0.005);
  });

  test('[R352] ambiguous or missing fine edges keep the coarse edge; mismatched faces use the coarse model', async () => {
    const {coarse, raw} = await parseBoth(TOP);
    const fine = buildStepModel(raw, 'Top.STEP', 'local');
    const sig = (e: StepEdge) => [...e.faceIds].sort((x, y) => x - y).join();
    const unique = (list: StepEdge[], e: StepEdge) => list.filter(x => sig(x) == sig(e)).length == 1;
    expect(unique(coarse.edges, coarse.edges[32])).toBe(true);
    const k = coarse.edges.findIndex((e, i) => i != 32 && unique(coarse.edges, e) && unique(fine.edges, e));
    expect(k).toBeGreaterThanOrEqual(0);
    const f33 = fine.edges.find(e => sig(e) == sig(coarse.edges[32]))!;
    const fk = fine.edges.find(e => sig(e) == sig(coarse.edges[k]))!;
    // a duplicate of edge 33's fine counterpart makes it ambiguous; dropping edge k's makes it missing
    const mutated: StepModel = {...fine, edges: [...fine.edges.filter(e => e !== fk), {...f33, id: 999}]};
    const r = remapCamModel(coarse, mutated)!;
    expect(r.coarseEdgeIds.sort((a, b) => a - b)).toEqual([k + 1, 33].sort((a, b) => a - b));
    expect(r.model.edges[32]).toBe(coarse.edges[32]);
    expect(r.model.edges[k]).toBe(coarse.edges[k]);
    expect(r.model.edges.length).toBe(coarse.edges.length);
    // faces that do not correspond: no fine model
    expect(remapCamModel(coarse, {...fine, faces: fine.faces.slice(1)})).toBeNull();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(camModelFromResult(coarse, {success: true, meshes: [raw.meshes[0]].map((m: any) => ({...m, brep_faces: m.brep_faces.slice(0, 3)}))}))
      .toBe(coarse);
    warn.mockRestore();
  });

  test('[R352] built lazily once per model; a failing build falls back to the display model', async () => {
    const {coarse, raw} = await parseBoth(TOP);
    const provider = jest.fn(async () => camModelFromResult(coarse, raw));
    setCamModelSource(coarse, provider);
    expect(provider).not.toHaveBeenCalled();
    const a = await camModelFor(coarse), b = await camModelFor(coarse);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    expect(isCamModel(a)).toBe(true);
    expect(await camModelFor(a)).toBe(a);
    const other = buildStepModel(raw, 'x.step', 'local');
    expect(await camModelFor(other)).toBe(other);   // no source registered
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    setCamModelSource(other, async () => {
      throw new Error('engine offline');
    });
    expect(await camModelFor(other)).toBe(other);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
    expect(CAM_MODEL_VERSION).toBeGreaterThanOrEqual(1);
  });
});
