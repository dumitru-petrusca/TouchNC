/**
 * @jest-environment node
 */
import * as fs from 'fs';
import * as path from 'path';
import * as THREE from 'three';
import {buildStepModel, StepModel} from '../step/stepModel';
import {emptyPlan, setSetup} from './machiningPlan';
import {evaluateSetup} from './camSetup';
import {fixtureGeometryWork, fixtureSpec, holdingPayload, jawBoxesModel, sanitizeStoredHolding} from './camHolding';
import {buildFixtureGroup} from '../toolpath/fixtureMesh';
import {setFixturesForTests} from './fixtureLibrary';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs = require('occt-import-js');

/**
 * Golden outputs of the former built-in presets, dumped from the code before the fixture library
 * (keep-out payload, posted fixture spec, work geometry, jaw boxes and mesh part boxes).
 */
const GOLDEN = JSON.parse(fs.readFileSync(path.join(__dirname, 'testdata/fixture-golden.json'), 'utf8'));
const MESH_GOLDEN = JSON.parse(fs.readFileSync(path.join(__dirname, 'testdata/fixture-mesh-golden.json'), 'utf8'));

let cube: StepModel;

beforeAll(async () => {
  const occt = await occtImportJs();
  const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, '../step/testdata/cube-10x10.stp')));
  cube = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'cube-10x10.stp', 'local');
  setFixturesForTests();
});

const env = () => ({model: cube, toolName: () => undefined, toolType: () => 'FLAT', toolParams: () => undefined}) as any;

/** Deep equality with numbers within `tol` (keys missing on one side count as different). */
function expectClose(actual: unknown, expected: unknown, tol: number, at = '$') {
  if (typeof expected == 'number') {
    expect(typeof actual).toBe('number');
    if (Math.abs((actual as number) - expected) > tol) throw new Error(`${at}: ${actual} != ${expected}`);
    return;
  }
  if (Array.isArray(expected)) {
    expect(Array.isArray(actual)).toBe(true);
    expect((actual as unknown[]).length).toBe(expected.length);
    expected.forEach((e, i) => expectClose((actual as unknown[])[i], e, tol, `${at}[${i}]`));
    return;
  }
  if (expected && typeof expected == 'object') {
    expect(actual && typeof actual == 'object').toBeTruthy();
    const keys = (o: object) => Object.keys(o).filter(k => (o as any)[k] !== undefined).sort();
    expect(keys(actual as object)).toEqual(keys(expected as object));
    for (const k of keys(expected as object)) expectClose((actual as any)[k], (expected as any)[k], tol, `${at}.${k}`);
    return;
  }
  expect(actual).toEqual(expected);
}

function meshBoxes(geometry: any) {
  const g = buildFixtureGroup(geometry);
  g.updateMatrixWorld(true);
  const parts: Array<{ name: string, count: number, min: number[], max: number[] }> = [];
  g.traverse(o => {
    if (o instanceof THREE.Mesh) {
      const box = new THREE.Box3().setFromObject(o);
      parts.push({name: o.name, count: (o.geometry as THREE.BufferGeometry).getAttribute('position').count, min: box.min.toArray(), max: box.max.toArray()});
    }
  });
  return parts;
}

describe('[R313] library fixtures keep the former presets\' geometry', () => {
  const FIXTURE_IDS: Record<string, string> = {
    'kurt-4': 'kurt-4', 'kurt-6': 'kurt-6', 'kurt-4-raised': 'kurt-4', '3-jaw-100mm': '3-jaw-100mm', '4-jaw-100mm': '4-jaw-100mm',
  };

  test.each(Object.keys(GOLDEN))('[R313] [R308] [R191] [R282] %s: keep-out, posted spec, geometry, jaw boxes and meshes as before', key => {
    const g = GOLDEN[key];
    // the same holding as the agent now gives it: a library fixture instead of the preset
    const {preset: _p, jawCount: _c, chuckDiameterMm: _d, ...rest} = g.holding;
    for (const holding of [{...rest, fixture: FIXTURE_IDS[key]}, g.holding]) {
      const r = setSetup(emptyPlan(cube), {name: 'Setup 1', holding}, env());
      if (!r.ok) throw new Error(r.error);
      const s = r.plan.setups[0];
      expect(s.holding).toMatchObject({fixtureId: FIXTURE_IDS[key]});
      const ev = evaluateSetup(s, cube, r.plan.stock);
      const spec = fixtureSpec(s, cube, ev)!;
      expectClose(holdingPayload(s, cube, ev, ev.workStockBounds.min[2]), g.payload, 1e-9);
      expectClose(spec, g.spec, 1e-9);
      expectClose(fixtureGeometryWork(spec), g.geometry === undefined ? undefined : {...g.geometry, ...pickNew(fixtureGeometryWork(spec))}, 1e-9);
      expectClose(jawBoxesModel(s, cube, ev), g.jawBoxes, 1e-9);
      // float32 mesh positions: same parts, vertex counts and boxes
      expectClose(meshBoxes(fixtureGeometryWork(spec)), MESH_GOLDEN[key], 1e-4);
    }
  });

  test('[E305] [R313] a legacy stored Kurt 4" holding migrates to the library ID with identical geometry', () => {
    const legacy = {kind: 'vise', preset: 'kurt-4', clampFaces: ['stock:-Y', 'stock:+Y'], jawHeightMm: 5, jawWidthMm: 101.6, jawDepthMm: 15.88};
    const h = sanitizeStoredHolding(legacy, cube)!;
    expect(h).toMatchObject({kind: 'vise', fixtureId: 'kurt-4', fixture: {name: 'Kurt 4"', style: 'kurt', jawWidthMm: 101.6}});
    expect(h).not.toHaveProperty('preset');
    expect(h).not.toHaveProperty('jawWidthMm');
    const s = {...emptyPlan(cube).setups[0], holding: h};
    const ev = evaluateSetup(s, cube, emptyPlan(cube).stock);
    expectClose(fixtureSpec(s, cube, ev), GOLDEN['kurt-4'].spec, 1e-9);
  });
});

/** Fields the library geometry adds for the renderer (style, base flange); not in the former output. */
function pickNew(g: any) {
  if (!g || g.kind != 'vise') return {};
  const out: Record<string, unknown> = {};
  for (const k of ['style', 'baseEarMm', 'baseHeightMm']) if (g[k] !== undefined) out[k] = g[k];
  return out;
}
