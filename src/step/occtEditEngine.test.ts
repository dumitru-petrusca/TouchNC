import * as fs from 'fs';
import * as path from 'path';
import {buildStepModel, OcctResult, StepModel} from './stepModel';
import {applyEditsWithOcct, createEditEngine, EngineEdit, instantiateOcct, isValidEditEngineScript, prepareOcctScript} from './occtEditEngine';
import {alignEdgeIds, engineEdits, meshLayout, ModelEdit, withEdit} from './modelEdits';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{ ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult }> = require('occt-import-js');

const TESTDATA = path.join(__dirname, 'testdata');
const OCCT_DIST = path.join(__dirname, '..', '..', 'node_modules', 'replicad-opencascadejs', 'dist');
const OCCT_JS = fs.readFileSync(path.join(OCCT_DIST, 'replicad_single.js'), 'utf8');

let importer: ReturnType<typeof occtImportJs> | undefined;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let oc: Promise<any> | undefined;
const getOc = () => (oc ??= instantiateOcct(OCCT_JS, new Uint8Array(fs.readFileSync(path.join(OCCT_DIST, 'replicad_single.wasm')))));

async function load(file: string): Promise<{ bytes: Uint8Array, model: StepModel }> {
  const bytes = new Uint8Array(fs.readFileSync(path.join(TESTDATA, file)));
  const raw = (await (importer ??= occtImportJs())).ReadStepFile(bytes, {linearUnit: 'millimeter'});
  return {bytes, model: buildStepModel(raw, file, 'local')};
}

/** Applies edits like the CAM tab does: engine, model, edge IDs aligned to the original. */
async function edit(file: string, reqs: Array<{ faceId: number, offsetMm: number } | { faceId: number, diameterMm: number }>) {
  const {bytes, model} = await load(file);
  let edits: ModelEdit[] = [];
  for (const r of reqs) {
    const next = withEdit(model, edits, r);
    if ('error' in next) throw new Error(next.error);
    edits = next.edits;
  }
  const {engine} = engineEdits(model, edits);
  const r = applyEditsWithOcct(await getOc(), bytes, engine, meshLayout(model));
  const edited = r.failures.length ? undefined : alignEdgeIds(model, buildStepModel(r.result, file, 'local'));
  return {model, edited, failures: r.failures, volume: r.volumeMm3};
}

// plate-hole-boss.step: a 30 × 20 × 10 mm block with a Ø6 through hole at X20 Y10 and a Ø8 × 5 mm
// boss on top at X7 Y10. Faces: #1 −X, #2 −Y, #3 top (+Z), #4 +Y, #5 bottom, #6 +X, #7 boss, #8 hole,
// #9 boss top.
const PLATE = 'plate-hole-boss.step';
const PLATE_VOLUME = 6000 - Math.PI * 9 * 10 + Math.PI * 16 * 5;

jest.setTimeout(60000);

describe('OpenCascade model edits (occtEditEngine.ts)', () => {
  test('[E201] [R251] moving the top face +0.5 mm keeps every face and edge ID; volume and bounds follow', async () => {
    const {model, edited, failures, volume} = await edit(PLATE, [{faceId: 3, offsetMm: 0.5}]);
    expect(failures).toEqual([]);
    expect(edited).toBeDefined();
    const top = model.faces[2];
    expect(top.surfaceType).toBe('planar');
    expect(top.normal![2]).toBeCloseTo(1, 5);
    expect(volume).toBeCloseTo(PLATE_VOLUME + top.area * 0.5, 0);
    expect(edited!.size[2]).toBeCloseTo(15, 3);   // the boss top stays at Z15
    expect(edited!.bounds.min[2]).toBeCloseTo(0, 3);
    expect(edited!.faces).toHaveLength(model.faces.length);
    expect(edited!.edges).toHaveLength(model.edges.length);
    edited!.faces.forEach((f, i) => {
      expect(f.id).toBe(i + 1);
      expect(f.surfaceType).toBe(model.faces[i].surfaceType);
    });
    expect(edited!.faces[2].centroid[2]).toBeCloseTo(10.5, 3);   // the top face moved up
    expect(edited!.faces[2].area).toBeCloseTo(top.area, 0);
    expect(edited!.faces[0].area).toBeCloseTo(210, 1);            // the side walls grew
    expect(edited!.faces[6].area).toBeCloseTo(2 * Math.PI * 4 * 4.5, 0);   // the boss is 0.5 mm shorter
    // every edge keeps its faces under its ID
    edited!.edges.forEach((e, i) => {
      expect(e.id).toBe(i + 1);
      expect([...e.faceIds].sort()).toEqual([...model.edges[i].faceIds].sort());
      expect(e.kind).toBe(model.edges[i].kind);
    });
  });

  test('[E202] [R251] a Ø6 hole widened to Ø6.6 and the Ø8 boss turned to Ø7 keep their IDs and change the volume', async () => {
    const {edited, failures, volume} = await edit(PLATE, [{faceId: 8, diameterMm: 6.6}, {faceId: 7, diameterMm: 7}]);
    expect(failures).toEqual([]);
    expect(edited!.faces[7].surfaceType).toBe('cylindrical');
    expect(edited!.faces[7].radius).toBeCloseTo(3.3, 2);
    expect(edited!.faces[6].radius).toBeCloseTo(3.5, 2);
    expect(volume).toBeCloseTo(PLATE_VOLUME - Math.PI * (3.3 ** 2 - 9) * 10 - Math.PI * (16 - 3.5 ** 2) * 5, 0);
    expect(edited!.faces[2].area).toBeCloseTo(600 - Math.PI * 3.3 ** 2 - Math.PI * 3.5 ** 2, 0);
    expect(edited!.size[0]).toBeCloseTo(30, 3);
    expect(edited!.size[2]).toBeCloseTo(15, 3);
  });

  test('[E202] [R251] edits combine: the top moved before the hole widens the extended hole', async () => {
    const {edited, failures, volume} = await edit(PLATE, [{faceId: 3, offsetMm: 0.5}, {faceId: 8, diameterMm: 6.6}]);
    expect(failures).toEqual([]);
    expect(edited!.faces[7].radius).toBeCloseTo(3.3, 2);
    expect(edited!.faces[7].bounds.max[2]).toBeCloseTo(10.5, 3);
    const topArea = 600 - Math.PI * 9 - Math.PI * 16;
    expect(volume).toBeCloseTo(PLATE_VOLUME + topArea * 0.5 - Math.PI * (3.3 ** 2 - 9) * 10.5, 0);
  });

  test('[E203] [R251] a shrunk hole and a face moved inward add and remove the swept volume', async () => {
    const {edited, failures, volume} = await edit(PLATE, [{faceId: 8, diameterMm: 5}, {faceId: 6, offsetMm: -2}]);
    expect(failures).toEqual([]);
    expect(edited!.faces[7].radius).toBeCloseTo(2.5, 2);
    expect(edited!.bounds.max[0]).toBeCloseTo(28, 3);
    expect(volume).toBeCloseTo(PLATE_VOLUME + Math.PI * (9 - 6.25) * 10 - 2 * 200, 0);
  });

  test('[E204] [R251] a face with a tangent neighbour, or a cut through the part, is refused', async () => {
    // rounded-cube.step: top face #6 runs tangent into the R5 arc #3
    const tangent = await edit('rounded-cube.step', [{faceId: 6, offsetMm: 0.5}]);
    expect(tangent.failures).toEqual([{index: 0, reason: expect.stringContaining('would add a face')}]);
    // moving the plate's −X face 31 mm inward cuts through it
    const through = await edit(PLATE, [{faceId: 1, offsetMm: -31}]);
    expect(through.failures).toHaveLength(1);
    // Cube 10x10.stp: +0.5 on the +Z face #4
    const cube = await edit('cube-10x10.stp', [{faceId: 4, offsetMm: 0.5}]);
    expect(cube.failures).toEqual([]);
    expect(cube.edited!.size[2]).toBeCloseTo(10.5, 3);
    expect(cube.edited!.faces).toHaveLength(6);
  });

  test('[R251] a failed edit is reported while the others still apply', async () => {
    const {bytes, model} = await load(PLATE);
    const engine: EngineEdit[] = [
      {kind: 'move', faceId: 1, offsetMm: -31, normal: [-1, 0, 0]},
      {kind: 'diameter', faceId: 8, diameterMm: 6.6, hole: true},
    ];
    const r = applyEditsWithOcct(await getOc(), bytes, engine, meshLayout(model));
    expect(r.failures.map(f => f.index)).toEqual([0]);
    expect(buildStepModel(r.result, PLATE, 'local').faces[7].radius).toBeCloseTo(3.3, 2);
  });

  test('[R251] the engine runs from its own source text (the edit worker) and the module script is prepared', async () => {
    const engine = new Function(`return (${createEditEngine.toString()})();`)() as ReturnType<typeof createEditEngine>;
    const {bytes, model} = await load('cube-10x10.stp');
    const r = engine.applyEditsWithOcct(await getOc(), bytes, [{kind: 'move', faceId: 4, offsetMm: 1, normal: [0, 0, 1]}], meshLayout(model));
    expect(r.failures).toEqual([]);
    expect(r.volumeMm3).toBeCloseTo(1100, 2);
    expect(isValidEditEngineScript(OCCT_JS)).toBe(true);
    expect(isValidEditEngineScript('<html>404</html>')).toBe(false);
    const prepared = prepareOcctScript(OCCT_JS);
    expect(prepared).not.toContain('import.meta.url');
    expect(prepared).not.toMatch(/export\s+default/);
  });

  // split-cylinders.step: 30 × 22 × 12 mm block with a concave R35 +Y wall (#3), 2-half Ø8 × 5 boss
  // (#7, #8) on top (#2), 2-half Ø6 through-hole (#9, #10) and 3-piece Ø4 blind hole (#11, #12, #13)
  // entering the curved R35 wall (#3). 15 faces, 33 edges.
  const SPLIT = 'split-cylinders.step';
  const SPLIT_VOLUME = 6713.5659;

  test('[E209] [R251] split through-hole and split boss grow and shrink while keeping every face and edge ID', async () => {
    // Grow hole (#10 -> canonical #9/#10) Ø6 -> Ø7, shrink boss (#8 -> canonical #7/#8) Ø8 -> Ø7
    const r1 = await edit(SPLIT, [{faceId: 10, diameterMm: 7}, {faceId: 8, diameterMm: 7}]);
    expect(r1.failures).toEqual([]);
    expect(r1.edited!.faces).toHaveLength(15);
    expect(r1.edited!.edges).toHaveLength(33);
    expect(r1.edited!.faces[8].radius).toBeCloseTo(3.5, 2);
    expect(r1.edited!.faces[9].radius).toBeCloseTo(3.5, 2);
    expect(r1.edited!.faces[6].radius).toBeCloseTo(3.5, 2);
    expect(r1.edited!.faces[7].radius).toBeCloseTo(3.5, 2);
    expect(r1.volume).toBeCloseTo(SPLIT_VOLUME - Math.PI * (3.5 ** 2 - 9) * 12 - Math.PI * (16 - 3.5 ** 2) * 5, 0);
    r1.edited!.edges.forEach((e, i) => {
      expect(e.id).toBe(i + 1);
      expect([...e.faceIds].sort()).toEqual([...r1.model.edges[i].faceIds].sort());
    });

    // Shrink hole Ø6 -> Ø5, grow boss Ø8 -> Ø9
    const r2 = await edit(SPLIT, [{faceId: 9, diameterMm: 5}, {faceId: 7, diameterMm: 9}]);
    expect(r2.failures).toEqual([]);
    expect(r2.edited!.faces).toHaveLength(15);
    expect(r2.edited!.edges).toHaveLength(33);
    expect(r2.edited!.faces[8].radius).toBeCloseTo(2.5, 2);
    expect(r2.edited!.faces[9].radius).toBeCloseTo(2.5, 2);
    expect(r2.edited!.faces[6].radius).toBeCloseTo(4.5, 2);
    expect(r2.edited!.faces[7].radius).toBeCloseTo(4.5, 2);
    expect(r2.volume).toBeCloseTo(SPLIT_VOLUME + Math.PI * (9 - 6.25) * 12 + Math.PI * (4.5 ** 2 - 16) * 5, 0);
  });

  test('[E209] [R251] split blind hole entering a curved cylindrical wall grows and shrinks cleanly; breakout is refused', async () => {
    // 3-piece Ø4 blind hole (#11, #12, #13) entering curved R35 wall (#3): grow to Ø6
    const grow = await edit(SPLIT, [{faceId: 13, diameterMm: 6}]);
    expect(grow.failures).toEqual([]);
    expect(grow.edited!.faces).toHaveLength(15);
    expect(grow.edited!.edges).toHaveLength(33);
    for (const id of [11, 12, 13]) expect(grow.edited!.faces[id - 1].radius).toBeCloseTo(3.0, 2);
    expect(grow.volume).toBeLessThan(SPLIT_VOLUME - 80);

    // Shrink Ø4 -> Ø3
    const shrink = await edit(SPLIT, [{faceId: 12, diameterMm: 3}]);
    expect(shrink.failures).toEqual([]);
    expect(shrink.edited!.faces).toHaveLength(15);
    expect(shrink.edited!.edges).toHaveLength(33);
    for (const id of [11, 12, 13]) expect(shrink.edited!.faces[id - 1].radius).toBeCloseTo(1.5, 2);
    expect(shrink.volume).toBeGreaterThan(SPLIT_VOLUME + 30);

    // Combine top face move +1 mm then widen split through-hole
    const combo = await edit(SPLIT, [{faceId: 2, offsetMm: 1}, {faceId: 10, diameterMm: 7}]);
    expect(combo.failures).toEqual([]);
    expect(combo.edited!.faces[8].radius).toBeCloseTo(3.5, 2);
    expect(combo.edited!.faces[9].radius).toBeCloseTo(3.5, 2);
    expect(combo.edited!.faces[8].bounds.max[2]).toBeCloseTo(13, 3);

    // Growing Ø4 -> Ø14 breaks through Z=0 and Z=12 faces: refused cleanly
    const breakout = await edit(SPLIT, [{faceId: 11, diameterMm: 14}]);
    expect(breakout.failures).toHaveLength(1);
  });
});
