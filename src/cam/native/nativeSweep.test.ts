/**
 * @jest-environment node
 */
jest.mock('virtual:manifold-wasm', () => ({
  __esModule: true,
  default: require('fs').readFileSync(require('path').join(process.cwd(), 'node_modules/manifold-3d/manifold.wasm')).toString('base64'),
}), {virtual: true});

jest.mock('manifold-3d', () => {
  const fsMod = require('fs');
  const pathMod = require('path');
  const urlMod = require('url');
  const file = pathMod.join(process.cwd(), 'node_modules/manifold-3d/manifold.js');
  const src = (fsMod.readFileSync(file, 'utf8') as string)
    .split('import.meta.url').join(JSON.stringify(urlMod.pathToFileURL(file).href))
    .replace('await import("module")', '({createRequire: () => __require})')
    .replace(/export default Module;\s*$/, 'return Module;');
  const Module = new Function('__require', src)(require);
  return {__esModule: true, default: Module};
});

import {buildStepModel, OcctBrepFace, OcctResult, StepModel} from '../../step/stepModel';
import type {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {CamSetup, CamStock, defaultSetup, evaluateSetup, stockAlong} from '../camSetup';
import {polyArea} from './nativeCamCommon';
import {
  buildOpSweptBands, clusterLevels, parseSweepCommands, toolpathPieces, toolProfile,
} from './nativeSweep';
import type {SweptBand} from './nativeVerifyTypes';

type V3 = [number, number, number];

class BrepMeshBuilder {
  private positions: number[] = [];
  private indices: number[] = [];
  private faces: OcctBrepFace[] = [];

  addFace(tris: Array<[V3, V3, V3]>): number {
    const first = this.indices.length / 3;
    for (const [a, b, c] of tris) {
      const base = this.positions.length / 3;
      this.positions.push(...a, ...b, ...c);
      this.indices.push(base, base + 1, base + 2);
    }
    this.faces.push({first, last: this.indices.length / 3 - 1});
    return this.faces.length;
  }

  addQuadFace(a: V3, b: V3, c: V3, d: V3): number {
    return this.addFace([[a, b, c], [a, c, d]]);
  }

  build(name: string): StepModel {
    const res: OcctResult = {
      success: true,
      meshes: [{
        name,
        brep_faces: this.faces,
        attributes: {position: {array: new Float32Array(this.positions)}},
        index: {array: new Uint32Array(this.indices)},
      }],
    };
    return buildStepModel(res, `${name}.step`, 'local');
  }
}

function makeBox(L: number, W: number, H: number): StepModel {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2;
  b.addQuadFace([-hx, -hy, 0], [hx, -hy, 0], [hx, hy, 0], [-hx, hy, 0]);
  b.addQuadFace([-hx, hy, -H], [hx, hy, -H], [hx, -hy, -H], [-hx, -hy, -H]);
  b.addQuadFace([-hx, -hy, -H], [hx, -hy, -H], [hx, -hy, 0], [-hx, -hy, 0]);
  b.addQuadFace([hx, -hy, -H], [hx, hy, -H], [hx, hy, 0], [hx, -hy, 0]);
  b.addQuadFace([hx, hy, -H], [-hx, hy, -H], [-hx, hy, 0], [hx, hy, 0]);
  b.addQuadFace([-hx, hy, -H], [-hx, -hy, -H], [-hx, -hy, 0], [-hx, hy, 0]);
  return b.build('box');
}

function setupFor(model: StepModel, opts?: Partial<CamSetup> & {stock?: Partial<CamStock>}): CamGenerateSetupPayload {
  const base = defaultSetup('Setup 1');
  const {stock: stockOpts, ...setupOpts} = opts ?? {};
  const setup: CamSetup = {...base, ...setupOpts};
  const stock = stockAlong(setup, {marginTopMm: 0, ...stockOpts});
  const ev = evaluateSetup(setup, model, stock);
  return {
    name: setup.name, wcs: setup.wcs, basis: ev.basis, originOriented: ev.originOriented,
    stockShape: stock.shape, stockInnerDiameterMm: ev.stockInnerDiameter,
    workStockBounds: ev.workStockBounds, workModelBounds: ev.workModelBounds,
  };
}

const flat6: CamGenerateToolPayload = {number: 1, name: '6mm flat 3FL', type: 'FLAT', diameterMm: 6, fluteLengthMm: 18, shankDiameterMm: 6};

function op(partial: Partial<CamGenerateOpPayload>): CamGenerateOpPayload {
  return {
    id: 1, name: 'Op', type: 'pocket', toolNumber: 1, faceIds: [], edgeFaces: [], side: 'inside', cutDirection: 'climb',
    ...partial,
  };
}

/** Area of a band (even-odd rings). */
function bandArea(b: SweptBand): number {
  return b.rings.reduce((s, r) => s + polyArea(r), 0);
}

describe('nativeSweep ([R124], [R126])', () => {
  test('[R124] tool profile slices match tool_profile (flat, ball, V with fine cone, Woodruff)', () => {
    expect(toolProfile({type: 'FLAT', diameterMm: 6, fluteLengthMm: 18, shankDiameterMm: 6}, 10)).toEqual([[0, 10, 3]]);
    expect(toolProfile({type: 'FLAT', diameterMm: 6, fluteLengthMm: 5, shankDiameterMm: 4}, 10)).toEqual([[0, 5, 3], [5, 10, 2]]);
    const ball = toolProfile({type: 'BALL', diameterMm: 6}, 10);
    expect(ball).toHaveLength(5);
    expect(ball[0][2]).toBeCloseTo(0, 9);
    expect(ball[4]).toEqual([3, 10, 3]);
    const v = toolProfile({type: 'V', diameterMm: 12.7, tipAngleDeg: 90}, 10, 0.65);
    // 33 fine slices of 0.0197 mm + 40 coarse slices up to the cone height 6.35, then the flank
    expect(v.length).toBe(33 + 40 + 1);
    expect(v[1][0]).toBeCloseTo(0.65 / 33, 9);
    expect(v[33][0]).toBeCloseTo(0.65, 9);
    const flank = v[v.length - 1];
    expect(flank[0]).toBeCloseTo(6.35, 9);
    expect(flank[1]).toBe(10);
    expect(flank[2]).toBeCloseTo(6.35, 9);
    expect(toolProfile({type: 'WOODRUFF', diameterMm: 15.32, fluteLengthMm: 2.35, shankDiameterMm: 5}, 12))
      .toEqual([[0, 2.35, 7.66], [2.35, 12, 2.5]]);
  });

  test('[R124] pieces: ramps split per 0.25 mm, plunges collapse, diagonal retracts go straight up, levels cluster', () => {
    const cmds = parseSweepCommands([
      '(OP test)', 'G0 Z5.000', 'G0 X0.000 Y0.000', 'G1 Z-1.000 F100', 'G1 X10.000 Z-2.000 F300',
      'G2 X20.000 Y0.000 I5.000 J0.000', 'X30.000', 'G0 X40.000 Y0.000 Z5.000',
    ]);
    // `X30.000` continues the modal G2 without I/J: swept as a straight line like touchnc_cam.py
    expect(cmds.map(c => c.g)).toEqual([0, 0, 1, 1, 2, 2, 0]);
    const pieces = toolpathPieces(cmds, 0, true, null);
    // G0 X0 Y0 at Z5 (1 piece), plunge collapsed (1), ramp of 1 mm drop in 4 pieces, arc (1), line (1),
    // diagonal retract: straight up (no piece) then a G0 at Z5 (1)
    expect(pieces.filter(p => p.kind == 'line' && !p.flat)).toHaveLength(4);
    expect(pieces.filter(p => p.kind == 'arc')).toHaveLength(1);
    const levels = clusterLevels(pieces.filter(p => p.z < 0));
    // ramp pieces join the flat level at most 0.25 mm below them, the others cluster per 0.25 mm window
    expect(levels.map(l => l[0])).toEqual([-2, -1.5, -1]);
    expect(levels[0][1].map(p => p.kind)).toEqual(['line', 'line', 'arc', 'line']);
    expect(levels[1][1]).toHaveLength(2);
  });

  test('[R124] [R126] straight slot band equals the analytic stadium of the shrunk cutter', async () => {
    const model = makeBox(40, 30, 15);
    const setup = setupFor(model);
    const bands = await buildOpSweptBands({
      op: op({type: 'slot'}),
      tool: flat6,
      gcodeLines: ['G0 Z5.000', 'G0 X-10.000 Y0.000', 'G1 Z-3.000 F100', 'G1 X10.000 F300', 'G0 Z5.000'],
    }, setup, model);
    expect(bands).toHaveLength(1);
    const b = bands[0];
    const r = 3 - 0.02;
    expect(b.zLo).toBeCloseTo(-2.98, 9);
    expect(b.zHi).toBeCloseTo(1.0, 9);
    expect(b.shrinkMm).toBe(0.02);
    expect(b.rings).toHaveLength(1);
    expect(bandArea(b)).toBeCloseTo(20 * 2 * r + Math.PI * r * r, 1);
    // inscribed polygons: within GOUGE_SAGITTA (0.004 mm) of the true stadium
    expect(Math.abs(b.bbox.xMin - (-10 - r))).toBeLessThanOrEqual(0.0041);
    expect(Math.abs(b.bbox.xMax - (10 + r))).toBeLessThanOrEqual(0.0041);
    expect(Math.abs(b.bbox.yMax - r)).toBeLessThanOrEqual(0.0041);
    for (const ring of b.rings) {
      expect(ring.length).toBeGreaterThan(10);
      const [f, l] = [ring[0], ring[ring.length - 1]];
      expect(Math.hypot(f[0] - l[0], f[1] - l[1])).toBeGreaterThan(1e-6);
    }
  });

  test('[R126] cap slices keep only new XY area; a second pass over the same path adds no band', async () => {
    const model = makeBox(40, 30, 15);
    const setup = setupFor(model);
    const bands = await buildOpSweptBands({
      op: op({type: 'contour'}),
      tool: flat6,
      gcodeLines: [
        'G0 Z5.000', 'G0 X-10.000 Y0.000', 'G1 Z-2.000 F100', 'G1 X10.000 F300', 'G1 Z-4.000', 'G1 X-10.000',
        'G1 Z-6.000', 'G1 X10.000', 'G0 Z5.000',
      ],
    }, setup, model);
    // level -6: full stadium; levels -4 and -2: same XY pieces (no new area) except the plunge points
    expect(bands).toHaveLength(1);
    expect(bands[0].zLo).toBeCloseTo(-5.98, 9);
  });
});
