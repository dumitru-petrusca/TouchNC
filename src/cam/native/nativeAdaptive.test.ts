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

import * as fs from 'fs';
import * as path from 'path';
import type {CrossSection, ManifoldToplevel, SimplePolygon} from 'manifold-3d';
import {Coordinate} from '../../events/eventbus';
import {buildStepModel, OcctBrepFace, OcctResult, StepModel} from '../../step/stepModel';
import {buildModel, GCodeModel, MoveKind} from '../../toolpath/gcodeModel';
import type {StockBox} from '../../toolpath/stockBox';
import {simulateStock} from '../../toolpath/stockSim';
import {validateProgram} from '../../toolpath/validate';
import type {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {CamSetup, CamStock, defaultSetup, evaluateSetup, stockAlong} from '../camSetup';
import {
  buildClosedRingLeadIn, buildOpenChainLeadIn, buildRampProfile, generateNativeAdaptive, rampDelta, rampLength,
} from './nativeAdaptive';
import {
  assembleNativeProgram, crossSectionFromPolys, crossSectionToPolys, loadManifold,
  NativeOpSuccess, overhangShadowCrossSection, Poly2, unionCrossSections,
} from './nativeCamCommon';

// ------------------------------------------------------------------ Synthetic B-rep mesh helpers

class BrepMeshBuilder {
  private positions: number[] = [];
  private indices: number[] = [];
  private faces: OcctBrepFace[] = [];

  addFace(tris: Array<[[number, number, number], [number, number, number], [number, number, number]]>): number {
    const first = this.indices.length / 3;
    for (const [a, b, c] of tris) {
      const base = this.positions.length / 3;
      this.positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
      this.indices.push(base, base + 1, base + 2);
    }
    const last = this.indices.length / 3 - 1;
    this.faces.push({first, last});
    return this.faces.length; // 1-based face ID
  }

  addQuadFace(
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    d: [number, number, number],
  ): number {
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

/** 40 × 30 × 15 mm solid box centered in XY, Z in [-H, 0]. */
function makeBoxModel(L: number, W: number, H: number): { model: StepModel, topFaceId: number } {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2;
  const p = (x: number, y: number, z: number): [number, number, number] => [x, y, z];
  const topFaceId = b.addQuadFace(p(-hx, -hy, 0), p(hx, -hy, 0), p(hx, hy, 0), p(-hx, hy, 0));
  b.addQuadFace(p(-hx, hy, -H), p(hx, hy, -H), p(hx, -hy, -H), p(-hx, -hy, -H));
  b.addQuadFace(p(-hx, -hy, -H), p(hx, -hy, -H), p(hx, -hy, 0), p(-hx, -hy, 0));
  b.addQuadFace(p(hx, -hy, -H), p(hx, hy, -H), p(hx, hy, 0), p(hx, -hy, 0));
  b.addQuadFace(p(hx, hy, -H), p(-hx, hy, -H), p(-hx, hy, 0), p(hx, hy, 0));
  b.addQuadFace(p(-hx, hy, -H), p(-hx, -hy, -H), p(-hx, -hy, 0), p(-hx, hy, 0));
  return {model: b.build('box'), topFaceId};
}

/**
 * 80 × 40 × 20 mm block with a circular pocket of diameter `pocketDia` and depth `pocketDepth`
 * centered at `(cx, cy)`, Z in [-H, 0].
 */
function makeBlockWithCircularPocket(
  L: number, W: number, H: number, pocketDia: number, pocketDepth: number, cx = 0, cy = 0, segs = 64,
): { model: StepModel, floorFaceId: number, wallFaceId: number } {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2, r = pocketDia / 2;
  const p = (x: number, y: number, z: number): [number, number, number] => [x, y, z];

  // Outer sides & bottom
  b.addQuadFace(p(-hx, hy, -H), p(hx, hy, -H), p(hx, -hy, -H), p(-hx, -hy, -H));
  b.addQuadFace(p(-hx, -hy, -H), p(hx, -hy, -H), p(hx, -hy, 0), p(-hx, -hy, 0));
  b.addQuadFace(p(hx, -hy, -H), p(hx, hy, -H), p(hx, hy, 0), p(hx, -hy, 0));
  b.addQuadFace(p(hx, hy, -H), p(-hx, hy, -H), p(-hx, hy, 0), p(hx, hy, 0));
  b.addQuadFace(p(-hx, hy, -H), p(-hx, -hy, -H), p(-hx, -hy, 0), p(-hx, hy, 0));

  // Top face (ring from circular pocket to outer rectangle)
  const topTris: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [];
  const floorTris: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [];
  const wallTris: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [];

  const ringPt = (i: number, z: number): [number, number, number] => {
    const a = (2 * Math.PI * (i % segs)) / segs;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a), z];
  };
  const projectToRect = (a: number): [number, number, number] => {
    const dx = Math.cos(a), dy = Math.sin(a);
    const tx = Math.abs(dx) > 1e-9 ? ((dx > 0 ? hx - cx : -hx - cx) / dx) : 1e9;
    const ty = Math.abs(dy) > 1e-9 ? ((dy > 0 ? hy - cy : -hy - cy) / dy) : 1e9;
    const t = Math.min(tx, ty);
    return [cx + t * dx, cy + t * dy, 0];
  };

  for (let i = 0; i < segs; i++) {
    const a0 = (2 * Math.PI * i) / segs;
    const a1 = (2 * Math.PI * (i + 1)) / segs;
    const i0 = ringPt(i, 0), i1 = ringPt(i + 1, 0);
    const f0 = ringPt(i, -pocketDepth), f1 = ringPt(i + 1, -pocketDepth);
    const o0 = projectToRect(a0), o1 = projectToRect(a1);

    // Top ring (CCW outer, normal +Z)
    topTris.push([i0, o0, o1], [i0, o1, i1]);
    // Pocket floor disk (normal +Z)
    floorTris.push([[cx, cy, -pocketDepth], f0, f1]);
    // Pocket inner cylindrical wall (normal pointing inward toward axis)
    wallTris.push([f0, i0, i1], [f0, i1, f1]);
  }
  b.addFace(topTris);
  const floorFaceId = b.addFace(floorTris);
  const wallFaceId = b.addFace(wallTris);

  return {model: b.build('circular-pocket'), floorFaceId, wallFaceId};
}

/** 80 × 40 × 20 mm block with a centered `pw × ph × pocketDepth` rectangular pocket. */
function makeBlockWithRectPocket(
  L: number, W: number, H: number, pw: number, ph: number, pocketDepth: number,
): { model: StepModel, floorFaceId: number, wallFaceIds: number[] } {
  const b = new BrepMeshBuilder();
  const hx = L / 2, hy = W / 2, px = pw / 2, py = ph / 2;
  const p = (x: number, y: number, z: number): [number, number, number] => [x, y, z];

  // Outer sides & bottom
  b.addQuadFace(p(-hx, hy, -H), p(hx, hy, -H), p(hx, -hy, -H), p(-hx, -hy, -H));
  b.addQuadFace(p(-hx, -hy, -H), p(hx, -hy, -H), p(hx, -hy, 0), p(-hx, -hy, 0));
  b.addQuadFace(p(hx, -hy, -H), p(hx, hy, -H), p(hx, hy, 0), p(hx, -hy, 0));
  b.addQuadFace(p(hx, hy, -H), p(-hx, hy, -H), p(-hx, hy, 0), p(hx, hy, 0));
  b.addQuadFace(p(-hx, hy, -H), p(-hx, -hy, -H), p(-hx, -hy, 0), p(-hx, hy, 0));

  // Top face frame (4 trapezoids around pocket opening)
  b.addFace([
    [p(-hx, -hy, 0), p(hx, -hy, 0), p(px, -py, 0)],
    [p(-hx, -hy, 0), p(px, -py, 0), p(-px, -py, 0)],
    [p(hx, -hy, 0), p(hx, hy, 0), p(px, py, 0)],
    [p(hx, -hy, 0), p(px, py, 0), p(px, -py, 0)],
    [p(hx, hy, 0), p(-hx, hy, 0), p(-px, py, 0)],
    [p(hx, hy, 0), p(-px, py, 0), p(px, py, 0)],
    [p(-hx, hy, 0), p(-hx, -hy, 0), p(-px, -py, 0)],
    [p(-hx, hy, 0), p(-px, -py, 0), p(-px, py, 0)],
  ]);

  // Pocket floor (normal +Z)
  const floorFaceId = b.addQuadFace(
    p(-px, -py, -pocketDepth), p(px, -py, -pocketDepth),
    p(px, py, -pocketDepth), p(-px, py, -pocketDepth),
  );
  // 4 inner vertical pocket walls (normals pointing inward)
  const w1 = b.addQuadFace(p(-px, -py, -pocketDepth), p(-px, -py, 0), p(px, -py, 0), p(px, -py, -pocketDepth));
  const w2 = b.addQuadFace(p(px, -py, -pocketDepth), p(px, -py, 0), p(px, py, 0), p(px, py, -pocketDepth));
  const w3 = b.addQuadFace(p(px, py, -pocketDepth), p(px, py, 0), p(-px, py, 0), p(-px, py, -pocketDepth));
  const w4 = b.addQuadFace(p(-px, py, -pocketDepth), p(-px, py, 0), p(-px, -py, 0), p(-px, -py, -pocketDepth));

  return {model: b.build('rect-pocket'), floorFaceId, wallFaceIds: [w1, w2, w3, w4]};
}

/** 80 × 50 × 20 mm block with a 44 × 30 × 6 mm pocket containing a centered 12 × 10 mm solid island rising to Z=0. */
function makePocketWithIsland(): { model: StepModel, floorFaceId: number } {
  const b = new BrepMeshBuilder();
  const hx = 40, hy = 25, H = 20, px = 22, py = 15, ix = 6, iy = 5, d = 6;
  const p = (x: number, y: number, z: number): [number, number, number] => [x, y, z];

  // Outer sides & bottom
  b.addQuadFace(p(-hx, hy, -H), p(hx, hy, -H), p(hx, -hy, -H), p(-hx, -hy, -H));
  b.addQuadFace(p(-hx, -hy, -H), p(hx, -hy, -H), p(hx, -hy, 0), p(-hx, -hy, 0));
  b.addQuadFace(p(hx, -hy, -H), p(hx, hy, -H), p(hx, hy, 0), p(hx, -hy, 0));
  b.addQuadFace(p(hx, hy, -H), p(-hx, hy, -H), p(-hx, hy, 0), p(hx, hy, 0));
  b.addQuadFace(p(-hx, hy, -H), p(-hx, -hy, -H), p(-hx, -hy, 0), p(-hx, hy, 0));

  // Top frame
  b.addFace([
    [p(-hx, -hy, 0), p(hx, -hy, 0), p(px, -py, 0)], [p(-hx, -hy, 0), p(px, -py, 0), p(-px, -py, 0)],
    [p(hx, -hy, 0), p(hx, hy, 0), p(px, py, 0)], [p(hx, -hy, 0), p(px, py, 0), p(px, -py, 0)],
    [p(hx, hy, 0), p(-hx, hy, 0), p(-px, py, 0)], [p(hx, hy, 0), p(-px, py, 0), p(px, py, 0)],
    [p(-hx, hy, 0), p(-hx, -hy, 0), p(-px, -py, 0)], [p(-hx, hy, 0), p(-px, -py, 0), p(-px, py, 0)],
  ]);

  // Pocket floor (annular rectangle around central island, normal +Z)
  const floorFaceId = b.addFace([
    [p(-px, -py, -d), p(px, -py, -d), p(ix, -iy, -d)], [p(-px, -py, -d), p(ix, -iy, -d), p(-ix, -iy, -d)],
    [p(px, -py, -d), p(px, py, -d), p(ix, iy, -d)], [p(px, -py, -d), p(ix, iy, -d), p(ix, -iy, -d)],
    [p(px, py, -d), p(-px, py, -d), p(-ix, iy, -d)], [p(px, py, -d), p(-ix, iy, -d), p(ix, iy, -d)],
    [p(-px, py, -d), p(-px, -py, -d), p(-ix, -iy, -d)], [p(-px, py, -d), p(-ix, -iy, -d), p(-ix, iy, -d)],
  ]);

  // Outer pocket walls
  b.addQuadFace(p(-px, -py, -d), p(-px, -py, 0), p(px, -py, 0), p(px, -py, -d));
  b.addQuadFace(p(px, -py, -d), p(px, -py, 0), p(px, py, 0), p(px, py, -d));
  b.addQuadFace(p(px, py, -d), p(px, py, 0), p(-px, py, 0), p(-px, py, -d));
  b.addQuadFace(p(-px, py, -d), p(-px, py, 0), p(-px, -py, 0), p(-px, -py, -d));

  // Island top & 4 vertical walls (normals pointing outward from island into pocket)
  b.addQuadFace(p(-ix, -iy, 0), p(ix, -iy, 0), p(ix, iy, 0), p(-ix, iy, 0));
  b.addQuadFace(p(-ix, -iy, -d), p(ix, -iy, -d), p(ix, -iy, 0), p(-ix, -iy, 0));
  b.addQuadFace(p(ix, -iy, -d), p(ix, iy, -d), p(ix, iy, 0), p(ix, -iy, 0));
  b.addQuadFace(p(ix, iy, -d), p(-ix, iy, -d), p(-ix, iy, 0), p(ix, iy, 0));
  b.addQuadFace(p(-ix, iy, -d), p(-ix, -iy, -d), p(-ix, -iy, 0), p(-ix, iy, 0));

  return {model: b.build('pocket-with-island'), floorFaceId};
}

/** Tube (od / id / height H) with an annular counterbore of diameter `cbDia` and depth `cbDepth`. */
function makeTubeWithCounterbore(
  od: number, id: number, H: number, cbDia: number, cbDepth: number, segs = 72,
): { model: StepModel, counterboreFloorFaceId: number } {
  const b = new BrepMeshBuilder();
  const rOut = od / 2, rIn = id / 2, rCb = cbDia / 2;

  const pt = (r: number, i: number, z: number): [number, number, number] => {
    const a = (2 * Math.PI * (i % segs)) / segs;
    return [r * Math.cos(a), r * Math.sin(a), z];
  };

  const outerWall: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [];
  const innerBoreWall: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [];
  const cbWall: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [];
  const topRim: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [];
  const cbFloor: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [];
  const bottomFace: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [];

  for (let i = 0; i < segs; i++) {
    // Outer wall (normal outward)
    outerWall.push(
      [pt(rOut, i, -H), pt(rOut, i + 1, -H), pt(rOut, i + 1, 0)],
      [pt(rOut, i, -H), pt(rOut, i + 1, 0), pt(rOut, i, 0)],
    );
    // Inner bore wall from -H to -cbDepth (normal inward)
    innerBoreWall.push(
      [pt(rIn, i, -H), pt(rIn, i, -cbDepth), pt(rIn, i + 1, -cbDepth)],
      [pt(rIn, i, -H), pt(rIn, i + 1, -cbDepth), pt(rIn, i + 1, -H)],
    );
    // Counterbore wall from -cbDepth to 0 (normal inward)
    cbWall.push(
      [pt(rCb, i, -cbDepth), pt(rCb, i, 0), pt(rCb, i + 1, 0)],
      [pt(rCb, i, -cbDepth), pt(rCb, i + 1, 0), pt(rCb, i + 1, -cbDepth)],
    );
    // Top rim between rCb and rOut at z = 0 (normal +Z)
    topRim.push(
      [pt(rCb, i, 0), pt(rOut, i, 0), pt(rOut, i + 1, 0)],
      [pt(rCb, i, 0), pt(rOut, i + 1, 0), pt(rCb, i + 1, 0)],
    );
    // Annular counterbore floor between rIn and rCb at z = -cbDepth (normal +Z)
    cbFloor.push(
      [pt(rIn, i, -cbDepth), pt(rCb, i, -cbDepth), pt(rCb, i + 1, -cbDepth)],
      [pt(rIn, i, -cbDepth), pt(rCb, i + 1, -cbDepth), pt(rIn, i + 1, -cbDepth)],
    );
    // Bottom ring between rIn and rOut at z = -H (normal -Z)
    bottomFace.push(
      [pt(rIn, i, -H), pt(rOut, i + 1, -H), pt(rOut, i, -H)],
      [pt(rIn, i, -H), pt(rIn, i + 1, -H), pt(rOut, i + 1, -H)],
    );
  }

  b.addFace(outerWall);
  b.addFace(innerBoreWall);
  b.addFace(cbWall);
  b.addFace(topRim);
  const counterboreFloorFaceId = b.addFace(cbFloor);
  b.addFace(bottomFace);

  return {model: b.build('tube-counterbore'), counterboreFloorFaceId};
}

// ------------------------------------------------------------------ Setup, verification & sweep helpers

function setupFromModel(
  model: StepModel,
  opts?: Partial<CamSetup> & {stock?: Partial<CamStock>},
): { payload: CamGenerateSetupPayload, stockBox: StockBox } {
  const base = defaultSetup('Setup 1');
  const {stock: stockOpts, ...setupOpts} = opts ?? {};
  const setup: CamSetup = {...base, ...setupOpts};
  const stock = stockAlong(setup, stockOpts);
  const ev = evaluateSetup(setup, model, stock);
  const payload: CamGenerateSetupPayload = {
    name: setup.name,
    wcs: setup.wcs,
    basis: ev.basis,
    originOriented: ev.originOriented,
    stockShape: stock.shape,
    stockInnerDiameterMm: ev.stockInnerDiameter,
    workStockBounds: ev.workStockBounds,
    workModelBounds: ev.workModelBounds,
  };
  const {min, max} = ev.workStockBounds;
  const stockBox: StockBox = {
    x0: min[0], y0: min[1], x1: max[0], y1: max[1],
    top: max[2], bottom: min[2],
    ...(stock.shape == 'cylinder' || stock.shape == 'tube' ? {round: true} : {}),
    ...(stock.shape == 'tube' && ev.stockInnerDiameter ? {inner: ev.stockInnerDiameter} : {}),
  };
  return {payload, stockBox};
}

function flatTool(diameterMm = 6, number = 1, type = 'FLAT'): CamGenerateToolPayload {
  return {
    number,
    name: `${diameterMm}mm flat 3FL`,
    type,
    diameterMm,
    fluteLengthMm: Math.max(18, diameterMm * 3),
    shankDiameterMm: diameterMm,
    flutes: 3,
  };
}

/** Computes exact 2D Clipper2 union of all cutting moves' swept tool discs at `z <= maxZ`. */
function sweptCutRegion(
  wasm: ManifoldToplevel,
  gcodeModel: GCodeModel,
  toolRadius: number,
  maxZ: number,
): CrossSection {
  const parts: CrossSection[] = [];
  const segs = 24;
  const addDisc = (x: number, y: number) => {
    parts.push(wasm.CrossSection.circle(toolRadius, segs).translate(x, y));
  };
  const addStadium = (x0: number, y0: number, x1: number, y1: number) => {
    const dx = x1 - x0, dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    if (len < 1e-5) {
      addDisc(x1, y1);
      return;
    }
    const phi = Math.atan2(dy, dx);
    const poly: SimplePolygon = [];
    const n = 12;
    for (let i = 0; i <= n; i++) {
      const a = phi - Math.PI / 2 + (Math.PI * i) / n;
      poly.push([x1 + toolRadius * Math.cos(a), y1 + toolRadius * Math.sin(a)]);
    }
    for (let i = 0; i <= n; i++) {
      const a = phi + Math.PI / 2 + (Math.PI * i) / n;
      poly.push([x0 + toolRadius * Math.cos(a), y0 + toolRadius * Math.sin(a)]);
    }
    parts.push(new wasm.CrossSection([poly], 'Positive'));
  };

  for (const m of gcodeModel.moves) {
    if (m.kind == MoveKind.Rapid) continue;
    if (Math.min(m.z0, m.z1) > maxZ + 1e-4) continue;
    if (m.arc) {
      const {cx, cy, r, a0, sweep} = m.arc;
      const steps = Math.max(4, Math.ceil((Math.abs(sweep) * Math.max(r, 1)) / 0.5));
      let px = m.x0, py = m.y0;
      for (let i = 1; i <= steps; i++) {
        const a = a0 + (sweep * i) / steps;
        const nx = cx + r * Math.cos(a);
        const ny = cy + r * Math.sin(a);
        addStadium(px, py, nx, ny);
        px = nx;
        py = ny;
      }
    } else {
      addStadium(m.x0, m.y0, m.x1, m.y1);
    }
  }

  if (parts.length == 0) return wasm.CrossSection.compose([]);
  const merged = unionCrossSections(wasm, parts);
  for (const p of parts) if (p !== merged) p.delete();
  return merged;
}

function countSafeZRetracts(lines: string[], safeZThreshold: number): number {
  let n = 0;
  for (const raw of lines) {
    const m = /^G0?0\b.*\bZ(-?\d+(?:\.\d+)?)/.exec(raw.trim());
    if (m && Number(m[1]) >= safeZThreshold - 0.1) n++;
  }
  return n;
}

function countHelicalMoves(lines: string[]): number {
  let n = 0;
  for (const raw of lines) {
    const s = raw.trim();
    if (/^G0?[23]\b/.test(s) && /\bZ-?\d/.test(s)) n++;
  }
  return n;
}

function countG1ZLifts(lines: string[]): number {
  let n = 0;
  let curZ: number | undefined;
  for (const raw of lines) {
    const s = raw.trim();
    const zm = /\bZ(-?\d+(?:\.\d+)?)/.exec(s);
    if (!zm) continue;
    const z = Number(zm[1]);
    if (/^G0?1\b/.test(s) && curZ != undefined && z > curZ + 1e-4) {
      n++;
    }
    curZ = z;
  }
  return n;
}

function parseCycleSeconds(hhmmss: string): number {
  const [h, m, s] = hhmmss.split(':').map(Number);
  return h * 3600 + m * 60 + s;
}

/** Extracts the last closed XY cutting loop at `targetZ` (the final perimeter finish pass) and returns its signed area (> 0 = CCW / climb inside pocket) and bounds. */
function finalFinishLoopMetrics(gcodeModel: GCodeModel, targetZ: number): {
  signedArea: number
  minX: number
  maxX: number
  minY: number
  maxY: number
} {
  const atZ = gcodeModel.moves.filter(
    m => m.kind != MoveKind.Rapid && Math.abs(m.z0 - targetZ) <= 0.02 && Math.abs(m.z1 - targetZ) <= 0.02,
  );
  expect(atZ.length).toBeGreaterThan(4);
  const end = atZ[atZ.length - 1];
  const endX = end.x1, endY = end.y1;
  const loopMoves: typeof atZ = [];
  for (let i = atZ.length - 1; i >= 0; i--) {
    const m = atZ[i];
    loopMoves.push(m);
    if (loopMoves.length >= 3 && Math.hypot(m.x0 - endX, m.y0 - endY) <= 0.02) {
      break;
    }
  }
  loopMoves.reverse();
  const loopPts: Array<[number, number]> = [[loopMoves[0].x0, loopMoves[0].y0]];
  for (const m of loopMoves) {
    if (m.arc) {
      const {cx, cy, r, a0, sweep} = m.arc;
      const steps = Math.max(4, Math.ceil(Math.abs(sweep) / (Math.PI / 16)));
      for (let k = 1; k <= steps; k++) {
        const a = a0 + (sweep * k) / steps;
        loopPts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
      }
    } else {
      loopPts.push([m.x1, m.y1]);
    }
  }
  let twiceArea = 0;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i + 1 < loopPts.length; i++) {
    const [x0, y0] = loopPts[i];
    const [x1, y1] = loopPts[i + 1];
    twiceArea += x0 * y1 - x1 * y0;
    if (x0 < minX) minX = x0;
    if (x0 > maxX) maxX = x0;
    if (y0 < minY) minY = y0;
    if (y0 > maxY) maxY = y0;
  }
  return {signedArea: 0.5 * twiceArea, minX, maxX, minY, maxY};
}

function runAndValidate(
  setup: CamGenerateSetupPayload,
  stockBox: StockBox,
  tool: CamGenerateToolPayload,
  res: NativeOpSuccess,
): { gcode: string, gcodeModel: GCodeModel, errors: string[] } {
  const gcode = assembleNativeProgram(setup, [tool], [res]);
  const gcodeModel = buildModel(gcode, new Coordinate(0, 0, stockBox.top + 25));
  const issues = validateProgram(gcode, gcodeModel, stockBox);
  const errors = issues.filter(i => i.severity == 'error').map(i => `${i.message} (${i.lines.slice(0, 3).join(',')})`);
  return {gcode, gcodeModel, errors};
}

// ------------------------------------------------------------------ Tests

describe('nativeAdaptive ([R153], [E84])', () => {
  test('[R153] [E84] validates tool types (allows FLAT/BULL/untyped; refuses DRILL/WOODRUFF/V/BALL)', async () => {
    const {model, floorFaceId} = makeBlockWithCircularPocket(80, 40, 20, 16, 6);
    const {payload: setup} = setupFromModel(model);
    const baseOp: CamGenerateOpPayload = {
      id: 1,
      name: 'Adaptive Pocket',
      type: 'adaptive',
      toolNumber: 1,
      faceIds: [floorFaceId],
      edgeFaces: [],
      side: 'inside',
      cutDirection: 'climb',
      stepdownMm: 3,
      stepoverPercent: 20,
      stockToLeaveMm: 0.2,
    };

    for (const badType of ['DRILL', 'WOODRUFF', 'V', 'CHAMFER', 'SPOT_DRILL', 'COUNTER', 'TAP', 'BALL']) {
      const res = await generateNativeAdaptive({
        op: baseOp,
        tool: flatTool(6, 1, badType),
        setup,
        model,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(/flat or bullnose endmill/i);
    }

    for (const goodType of ['FLAT', 'BULL', '']) {
      const res = await generateNativeAdaptive({
        op: baseOp,
        tool: flatTool(6, 1, goodType),
        setup,
        model,
      });
      expect(res.ok).toBe(true);
    }

    // Conventional cutDirection still succeeds with climb-milling notice
    const convRes = await generateNativeAdaptive({
      op: {...baseOp, cutDirection: 'conventional'},
      tool: flatTool(6, 1, 'FLAT'),
      setup,
      model,
    });
    expect(convRes.ok).toBe(true);
    if (convRes.ok) {
      expect(convRes.message).toBe('Adaptive clearing always uses climb milling.');
    }
  });

  test('[R153] [E84] closed circular pocket: helical G3 ramp entry, 0 validator errors, exact 0.20mm leftover, keepToolDown retracts', async () => {
    const {model, floorFaceId} = makeBlockWithCircularPocket(80, 40, 20, 16, 6);
    const {payload: setup, stockBox} = setupFromModel(model);
    const tool = flatTool(6, 1, 'FLAT');
    const op: CamGenerateOpPayload = {
      id: 1,
      name: 'Adaptive Circular Pocket',
      type: 'adaptive',
      toolNumber: 1,
      faceIds: [floorFaceId],
      edgeFaces: [],
      side: 'inside',
      cutDirection: 'climb',
      stepdownMm: 3,
      stepoverPercent: 20,
      stockToLeaveMm: 0.2,
      keepToolDown: true,
    };

    const res = await generateNativeAdaptive({op, tool, setup, model});
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.moves).toBeGreaterThan(10);
    expect(res.cycleTime).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(countHelicalMoves(res.gcodeLines)).toBeGreaterThanOrEqual(2);
    expect(res.gcodeLines.some(l => /^G3\b.*\bZ-/.test(l))).toBe(true);

    const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gcodeModel.badArcs).toEqual([]);

    // Stock simulation: removes material cleanly with 0 shank/rapid issues
    const mesh = await simulateStock(gcodeModel, stockBox);
    expect(mesh.removedVolume).toBeGreaterThan(900); // pi * 7.8^2 * 6 ≈ 1146 mm³
    expect(mesh.issues ?? []).toEqual([]);

    // Verify exact 0.20 mm wall leftover and 0 gouging into pocket wall (R = 8 mm)
    const wasm = await loadManifold();
    const cutCS = sweptCutRegion(wasm, gcodeModel, tool.diameterMm / 2, -5.9);
    const cutPolys = crossSectionToPolys(cutCS);
    let maxCutR = 0;
    for (const poly of cutPolys) {
      for (const [x, y] of poly) {
        maxCutR = Math.max(maxCutR, Math.hypot(x, y));
      }
    }
    cutCS.delete();
    const wallLeftover = 8.0 - maxCutR;
    expect(wallLeftover).toBeGreaterThanOrEqual(0.17);
    expect(wallLeftover).toBeLessThanOrEqual(0.24);

    // keepToolDown: false retracts significantly more than keepToolDown: true
    const resRetract = await generateNativeAdaptive({op: {...op, keepToolDown: false}, tool, setup, model});
    expect(resRetract.ok).toBe(true);
    if (resRetract.ok) {
      const retractsKeep = countSafeZRetracts(res.gcodeLines, stockBox.top + 4.5);
      const retractsOff = countSafeZRetracts(resRetract.gcodeLines, stockBox.top + 4.5);
      expect(retractsOff).toBeGreaterThan(retractsKeep);
      const {errors: errOff} = runAndValidate(setup, stockBox, tool, resRetract);
      expect(errOff).toEqual([]);
    }
  });

  test('[R153] [E84] closed rectangular pocket (30x20x8): helical ramp, corner peeling, exact 0.20mm leftover, 0 errors', async () => {
    const {model, floorFaceId} = makeBlockWithRectPocket(80, 40, 20, 30, 20, 8);
    const {payload: setup, stockBox} = setupFromModel(model);
    const tool = flatTool(6, 1, 'FLAT');
    const op: CamGenerateOpPayload = {
      id: 2,
      name: 'Adaptive Rect Pocket',
      type: 'adaptive',
      toolNumber: 1,
      faceIds: [floorFaceId],
      edgeFaces: [],
      side: 'inside',
      cutDirection: 'climb',
      stepdownMm: 4,
      stepoverPercent: 20,
      stockToLeaveMm: 0.2,
      keepToolDown: true,
    };

    const res = await generateNativeAdaptive({op, tool, setup, model});
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(countHelicalMoves(res.gcodeLines)).toBeGreaterThanOrEqual(2);
    const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gcodeModel.badArcs).toEqual([]);

    const mesh = await simulateStock(gcodeModel, stockBox);
    expect(mesh.removedVolume).toBeGreaterThan(4000); // ~29.6 * 19.6 * 8 ≈ 4641 mm³ minus corner fillets
    expect(mesh.issues ?? []).toEqual([]);

    // Check bounds of swept cut match [-14.8, 14.8] × [-9.8, 9.8] (0.20 mm wall leftover on all 4 sides)
    const wasm = await loadManifold();
    const cutCS = sweptCutRegion(wasm, gcodeModel, tool.diameterMm / 2, -7.9);
    const bb = cutCS.bounds();
    cutCS.delete();
    expect(15.0 - bb.max[0]).toBeGreaterThanOrEqual(0.17);
    expect(15.0 - bb.max[0]).toBeLessThanOrEqual(0.24);
    expect(bb.min[0] - (-15.0)).toBeGreaterThanOrEqual(0.17);
    expect(bb.min[0] - (-15.0)).toBeLessThanOrEqual(0.24);
    expect(10.0 - bb.max[1]).toBeGreaterThanOrEqual(0.17);
    expect(10.0 - bb.max[1]).toBeLessThanOrEqual(0.24);
    expect(bb.min[1] - (-10.0)).toBeGreaterThanOrEqual(0.17);
    expect(bb.min[1] - (-10.0)).toBeLessThanOrEqual(0.24);

    // keepToolDown: false retracts more than true
    const resRetract = await generateNativeAdaptive({op: {...op, keepToolDown: false}, tool, setup, model});
    expect(resRetract.ok).toBe(true);
    if (resRetract.ok) {
      expect(countSafeZRetracts(resRetract.gcodeLines, stockBox.top + 4.5))
        .toBeGreaterThan(countSafeZRetracts(res.gcodeLines, stockBox.top + 4.5));
    }
  });

  test('[R153] inside pocket selected by vertical walls only and pocket with solid island preserve exact clearance', async () => {
    // 1. Vertical walls selection (no floor face selected)
    const {model: rectModel, wallFaceIds} = makeBlockWithRectPocket(80, 40, 20, 30, 20, 6);
    const {payload: rectSetup, stockBox: rectStock} = setupFromModel(rectModel);
    const tool = flatTool(6, 1, 'FLAT');
    const wallRes = await generateNativeAdaptive({
      op: {
        id: 21,
        name: 'Adaptive Wall-Only Pocket',
        type: 'adaptive',
        toolNumber: 1,
        faceIds: wallFaceIds,
        edgeFaces: [],
        side: 'inside',
        cutDirection: 'climb',
        stepdownMm: 3,
        stepoverPercent: 25,
        stockToLeaveMm: 0.2,
      },
      tool,
      setup: rectSetup,
      model: rectModel,
    });
    expect(wallRes.ok).toBe(true);
    if (wallRes.ok) {
      const {gcodeModel, errors} = runAndValidate(rectSetup, rectStock, tool, wallRes);
      expect(errors).toEqual([]);
      expect(gcodeModel.badArcs).toEqual([]);
      const mesh = await simulateStock(gcodeModel, rectStock);
      expect(mesh.removedVolume).toBeGreaterThan(2800);
      expect(mesh.issues ?? []).toEqual([]);
    }

    // 2. Pocket with a real solid island rising above floor: must NOT gouge the island!
    const {model: islModel, floorFaceId} = makePocketWithIsland();
    const {payload: islSetup, stockBox: islStock} = setupFromModel(islModel);
    const islRes = await generateNativeAdaptive({
      op: {
        id: 22,
        name: 'Adaptive Pocket With Island',
        type: 'adaptive',
        toolNumber: 1,
        faceIds: [floorFaceId],
        edgeFaces: [],
        side: 'inside',
        cutDirection: 'climb',
        stepdownMm: 3,
        stepoverPercent: 20,
        stockToLeaveMm: 0.25,
      },
      tool,
      setup: islSetup,
      model: islModel,
    });
    expect(islRes.ok).toBe(true);
    if (islRes.ok) {
      const {gcodeModel, errors} = runAndValidate(islSetup, islStock, tool, islRes);
      expect(errors).toEqual([]);
      expect(gcodeModel.badArcs).toEqual([]);
      const wasm = await loadManifold();
      const cutCS = sweptCutRegion(wasm, gcodeModel, tool.diameterMm / 2, -5.9);
      const islandWithLeave = crossSectionFromPolys(
        wasm,
        [[[-6.2, -5.2], [6.2, -5.2], [6.2, 5.2], [-6.2, 5.2]]],
        'Positive',
      );
      const gouge = cutCS.intersect(islandWithLeave);
      expect(gouge.isEmpty() ? 0 : gouge.area()).toBeLessThan(0.05);
      gouge.delete();
      islandWithLeave.delete();
      cutCS.delete();
    }
  });

  test('[R153] [E84] outside clearing (40x30x15 block in 60x50x15 stock): open-air plunge, 0 gouge, exact 0.20mm walls', async () => {
    const {model} = makeBoxModel(40, 30, 15);
    const {payload: setup, stockBox} = setupFromModel(model, {
      stock: {
        shape: 'box',
        mode: 'fixed',
        lengthMm: 60,
        widthMm: 50,
        heightMm: 15,
        marginSideMm: 0,
        marginTopMm: 0,
        marginBottomMm: 0,
      },
    });
    const tool = flatTool(6, 1, 'FLAT');
    const op: CamGenerateOpPayload = {
      id: 3,
      name: 'Adaptive Outside',
      type: 'adaptive',
      toolNumber: 1,
      faceIds: [],
      edgeFaces: [],
      side: 'outside',
      cutDirection: 'climb',
      depthMm: 10,
      stepdownMm: 5,
      stepoverPercent: 20,
      stockToLeaveMm: 0.2,
    };

    const res = await generateNativeAdaptive({op, tool, setup, model});
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // Outside clearing plunges in open air outside stock (0 helical ramps)
    expect(countHelicalMoves(res.gcodeLines)).toBe(0);

    const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gcodeModel.badArcs).toEqual([]);

    const mesh = await simulateStock(gcodeModel, stockBox);
    // Stock exterior area = 60*50 - 40.4*30.4 ≈ 1772 mm², depth 10 -> ~17,720 mm³
    expect(mesh.removedVolume).toBeGreaterThan(16500);
    expect(mesh.issues ?? []).toEqual([]);

    // Exact gouge check against the 40×30 block & wall leftover check
    const wasm = await loadManifold();
    const cutCS = sweptCutRegion(wasm, gcodeModel, tool.diameterMm / 2, -9.9);
    const blockCS = crossSectionFromPolys(wasm, [[[-20, -15], [20, -15], [20, 15], [-20, 15]]], 'Positive');
    const gougeCS = cutCS.intersect(blockCS);
    expect(gougeCS.isEmpty() ? 0 : gougeCS.area()).toBeLessThan(1e-4);
    gougeCS.delete();

    // Remaining uncut island inside 60×50 stock should be ~40.4 × 30.4 (0.20 mm on each wall)
    const stockCS = crossSectionFromPolys(wasm, [[[-30, -25], [30, -25], [30, 25], [-30, 25]]], 'Positive');
    const remCS = stockCS.subtract(cutCS);
    const remBB = remCS.bounds();
    expect(remBB.max[0] - 20).toBeGreaterThanOrEqual(0.17);
    expect(remBB.max[0] - 20).toBeLessThanOrEqual(0.24);
    expect(-20 - remBB.min[0]).toBeGreaterThanOrEqual(0.17);
    expect(-20 - remBB.min[0]).toBeLessThanOrEqual(0.24);
    expect(remBB.max[1] - 15).toBeGreaterThanOrEqual(0.17);
    expect(remBB.max[1] - 15).toBeLessThanOrEqual(0.24);
    expect(-15 - remBB.min[1]).toBeGreaterThanOrEqual(0.17);
    expect(-15 - remBB.min[1]).toBeLessThanOrEqual(0.24);

    blockCS.delete();
    stockCS.delete();
    remCS.delete();
    cutCS.delete();
  });

  test('[R153] [E84] tube stock annular counterbore (Ø80 OD / Ø50 ID, Ø64 counterbore): plunges in open bore (0 helix), spirals outward, fast (< 1s)', async () => {
    const {model, counterboreFloorFaceId} = makeTubeWithCounterbore(80, 50, 20, 64, 6);
    const {payload: setup, stockBox} = setupFromModel(model, {
      stock: {
        shape: 'tube',
        mode: 'fixed',
        diameterMm: 80,
        innerDiameterMm: 50,
        heightMm: 20,
        marginSideMm: 0,
        marginTopMm: 0,
        marginBottomMm: 0,
      },
    });
    const tool = flatTool(6, 1, 'FLAT');
    const op: CamGenerateOpPayload = {
      id: 4,
      name: 'Adaptive Tube Counterbore',
      type: 'adaptive',
      toolNumber: 1,
      faceIds: [counterboreFloorFaceId],
      edgeFaces: [],
      side: 'inside',
      cutDirection: 'climb',
      stepdownMm: 3,
      stepoverPercent: 20,
      stockToLeaveMm: 0.2,
    };

    const t0 = performance.now();
    const res = await generateNativeAdaptive({op, tool, setup, model});
    const elapsedMs = performance.now() - t0;

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // Must be fast (< 1000 ms) and plunge straight in open bore (0 helical moves!)
    expect(elapsedMs).toBeLessThan(1000);
    expect(countHelicalMoves(res.gcodeLines)).toBe(0);

    const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gcodeModel.badArcs).toEqual([]);

    const mesh = await simulateStock(gcodeModel, stockBox);
    // Annular volume = pi * (31.8^2 - 25^2) * 6 ≈ 7280 mm³
    expect(mesh.removedVolume).toBeGreaterThan(6800);
    expect(mesh.issues ?? []).toEqual([]);

    // Verify wall leftover ≈ 0.20 mm against Ø64 (R = 32) counterbore wall
    const wasm = await loadManifold();
    const cutCS = sweptCutRegion(wasm, gcodeModel, tool.diameterMm / 2, -5.9);
    const cutPolys = crossSectionToPolys(cutCS);
    let maxCutR = 0;
    for (const poly of cutPolys) {
      for (const [x, y] of poly) {
        maxCutR = Math.max(maxCutR, Math.hypot(x, y));
      }
    }
    cutCS.delete();
    const leftover = 32.0 - maxCutR;
    expect(leftover).toBeGreaterThanOrEqual(0.17);
    expect(leftover).toBeLessThanOrEqual(0.24);
  });

  const bodyStepPath = path.resolve(__dirname, '../../../models/Body.STEP');
  const testBody = fs.existsSync(bodyStepPath) ? test : test.skip;

  testBody('[R153] [E84] Body.STEP Setup 1 (-Y up, tube Ø84.8/Ø59.1, Face 29, T1 6.35mm): 0 errors, fast, 0 gouge of bayonet lugs/walls', async () => {
    // Load Body.STEP using occt-import-js in Node
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const occtimportjs = require('occt-import-js');
    const occt = await occtimportjs();
    const stepBytes = new Uint8Array(fs.readFileSync(bodyStepPath));
    const occtRes = occt.ReadStepFile(stepBytes, null);
    const model = buildStepModel(occtRes, 'Body.STEP', 'local');

    const {payload: setup, stockBox} = setupFromModel(model, {
      up: {kind: 'axis', axis: '-Y'},
      stock: {
        shape: 'tube',
        mode: 'fixed',
        diameterMm: 84.8,
        innerDiameterMm: 59.1,
        heightMm: 27,
        marginSideMm: 0,
        marginTopMm: 0,
        marginBottomMm: 0,
      },
      originXY: 'centre',
      originZ: 'stock-top',
    });

    const tool = flatTool(6.35, 1, 'FLAT');
    const op: CamGenerateOpPayload = {
      id: 10,
      name: 'Body Face 29 Adaptive',
      type: 'adaptive',
      toolNumber: 1,
      faceIds: [29],
      edgeFaces: [],
      side: 'inside',
      cutDirection: 'climb',
      depthMm: 10.2,
      stepdownMm: 3.4,
      stepoverPercent: 20,
      stockToLeaveMm: 0.25,
    };

    const t0 = performance.now();
    const res = await generateNativeAdaptive({op, tool, setup, model});
    const elapsedMs = performance.now() - t0;

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // Fast generation and open-bore plunge (0 helical moves)
    expect(elapsedMs).toBeLessThan(4000);  // generous: wall-clock under parallel jest load
    expect(countHelicalMoves(res.gcodeLines)).toBe(0);
    expect(res.moves).toBeGreaterThan(20);

    const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gcodeModel.badArcs).toEqual([]);

    // Clean stock simulation
    const mesh = await simulateStock(gcodeModel, stockBox);
    expect(mesh.removedVolume).toBeGreaterThan(5000);
    expect(mesh.issues ?? []).toEqual([]);

    // Exact 2D gouge check against ALL solid overhangs (bayonet lugs + walls) above Face 29 (Z = -10.2)
    const wasm = await loadManifold();
    const cutCS = sweptCutRegion(wasm, gcodeModel, tool.diameterMm / 2, -0.05);
    const solidAboveFloor = overhangShadowCrossSection(wasm, model, setup, -10.15, 0.05);
    const gougeCS = cutCS.intersect(solidAboveFloor);
    const gougeArea = gougeCS.isEmpty() ? 0 : gougeCS.area();
    gougeCS.delete();
    solidAboveFloor.delete();
    cutCS.delete();

    // Must have zero gouging into bayonet lugs or outer walls!
    expect(gougeArea).toBeLessThan(0.05);

    // Must stay down across all lobes & Z levels (only initial safeZ + final retract = 2 safeZ moves)
    const safeRetracts = countSafeZRetracts(res.gcodeLines, stockBox.top + 4.5);
    expect(safeRetracts).toBeLessThanOrEqual(2);

    // Log benchmark summary for diagnostic visibility
    // eslint-disable-next-line no-console
    console.log(
      `[Body.STEP Adaptive] time=${elapsedMs.toFixed(1)}ms moves=${res.moves} cycle=${res.cycleTime} `
      + `safeRetracts=${safeRetracts} removed=${mesh.removedVolume.toFixed(0)}mm³ gougeArea=${gougeArea.toFixed(4)}mm²`,
    );
  });

  testBody('[R153] Body.STEP Setup 1 (tube Ø84.8/Ø65, stepdown 5.1, leave 0): finishes each bayonet lobe locally with zero mid-op retracts', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const occtimportjs = require('occt-import-js');
    const occt = await occtimportjs();
    const stepBytes = new Uint8Array(fs.readFileSync(bodyStepPath));
    const occtRes = occt.ReadStepFile(stepBytes, null);
    const model = buildStepModel(occtRes, 'Body.STEP', 'local');

    const {payload: setup, stockBox} = setupFromModel(model, {
      up: {kind: 'axis', axis: '-Y'},
      stock: {
        shape: 'tube',
        mode: 'fixed',
        diameterMm: 84.8,
        innerDiameterMm: 65,
        heightMm: 27,
        marginSideMm: 0,
        marginTopMm: 0,
        marginBottomMm: 0,
      },
      originXY: 'centre',
      originZ: 'stock-top',
    });

    const tool = flatTool(6.35, 1, 'FLAT');
    const op: CamGenerateOpPayload = {
      id: 1,
      name: 'Clear bayonet recess (adaptive)',
      type: 'adaptive',
      toolNumber: 1,
      faceIds: [29],
      edgeFaces: [],
      side: 'inside',
      cutDirection: 'climb',
      depthMm: 10.2,
      stepdownMm: 5.1,
      stepoverPercent: 20,
      stockToLeaveMm: 0,
      keepToolDown: true,
      spindleRpm: 12000,
      feedMmPerMin: 400,
    };

    const res = await generateNativeAdaptive({op, tool, setup, model});
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const safeRetracts = countSafeZRetracts(res.gcodeLines, stockBox.top + 4.5);
    const g0xy = res.gcodeLines.filter(l => /^G0\b.*X/.test(l)).length;
    // eslint-disable-next-line no-console
    console.log(`[Body.STEP ID=65] moves=${res.moves} cycle=${res.cycleTime} safeRetracts=${safeRetracts} g0xy=${g0xy}`);

    const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gcodeModel.badArcs).toEqual([]);

    const mesh = await simulateStock(gcodeModel, stockBox);
    expect(mesh.issues ?? []).toEqual([]);

    const wasm = await loadManifold();
    const cutCS = sweptCutRegion(wasm, gcodeModel, tool.diameterMm / 2, -0.05);
    const solidAboveFloor = overhangShadowCrossSection(wasm, model, setup, -10.15, 0.05);
    const gougeCS = cutCS.intersect(solidAboveFloor);
    const gougeArea = gougeCS.isEmpty() ? 0 : gougeCS.area();
    const deepGouge = gougeCS.offset(-0.02, 'Round', 2, 16);
    const hasDeepGouge = !deepGouge.isEmpty();
    deepGouge.delete();
    gougeCS.delete();
    solidAboveFloor.delete();
    cutCS.delete();
    expect(hasDeepGouge).toBe(false);
    expect(gougeArea).toBeLessThan(0.15);
    expect(safeRetracts).toBeLessThanOrEqual(2);
    expect(g0xy).toBeLessThanOrEqual(1);
  });

  test('[R153] [E84] cutDirection "both" on rectangular pocket (30x20x8): 0 errors, exact leftover, fewer G1 Z lifts, shorter cycle time, climb-only finish pass', async () => {
    const {model, floorFaceId} = makeBlockWithRectPocket(80, 40, 20, 30, 20, 8);
    const {payload: setup, stockBox} = setupFromModel(model);
    const tool = flatTool(6, 1, 'FLAT');
    const baseOp: CamGenerateOpPayload = {
      id: 30,
      name: 'Adaptive Rect Mixed',
      type: 'adaptive',
      toolNumber: 1,
      faceIds: [floorFaceId],
      edgeFaces: [],
      side: 'inside',
      cutDirection: 'climb',
      stepdownMm: 4,
      stepoverPercent: 20,
      stockToLeaveMm: 0.2,
      keepToolDown: true,
      feedMmPerMin: 400,
    };

    const climbRes = await generateNativeAdaptive({op: baseOp, tool, setup, model});
    const bothRes = await generateNativeAdaptive({op: {...baseOp, cutDirection: 'both'}, tool, setup, model});
    expect(climbRes.ok).toBe(true);
    expect(bothRes.ok).toBe(true);
    if (!climbRes.ok || !bothRes.ok) return;

    expect(bothRes.message).toBeUndefined();
    const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, bothRes);
    expect(errors).toEqual([]);
    expect(gcodeModel.badArcs).toEqual([]);

    const mesh = await simulateStock(gcodeModel, stockBox);
    expect(mesh.removedVolume).toBeGreaterThan(4000);
    expect(mesh.issues ?? []).toEqual([]);

    // Exact 0.20 mm wall leftover and 0 gouge on all 4 sides
    const wasm = await loadManifold();
    const cutCS = sweptCutRegion(wasm, gcodeModel, tool.diameterMm / 2, -7.9);
    const bb = cutCS.bounds();
    cutCS.delete();
    expect(15.0 - bb.max[0]).toBeGreaterThanOrEqual(0.17);
    expect(15.0 - bb.max[0]).toBeLessThanOrEqual(0.24);
    expect(bb.min[0] - (-15.0)).toBeGreaterThanOrEqual(0.17);
    expect(bb.min[0] - (-15.0)).toBeLessThanOrEqual(0.24);
    expect(10.0 - bb.max[1]).toBeGreaterThanOrEqual(0.17);
    expect(10.0 - bb.max[1]).toBeLessThanOrEqual(0.24);
    expect(bb.min[1] - (-10.0)).toBeGreaterThanOrEqual(0.17);
    expect(bb.min[1] - (-10.0)).toBeLessThanOrEqual(0.24);

    // Strictly fewer G1 Z lifts and shorter cycle time than climb-only
    const climbLifts = countG1ZLifts(climbRes.gcodeLines);
    const bothLifts = countG1ZLifts(bothRes.gcodeLines);
    const climbSec = parseCycleSeconds(climbRes.cycleTime);
    const bothSec = parseCycleSeconds(bothRes.cycleTime);
    expect(bothLifts).toBeLessThan(climbLifts);
    expect(bothSec).toBeLessThan(climbSec);

    // Final perimeter profile pass at Z = -8 must stay strictly climb-only (CCW, signedArea > 0)
    const fin = finalFinishLoopMetrics(gcodeModel, -8);
    expect(fin.maxX - fin.minX).toBeGreaterThan(22); // full validRegion width ~23.6 mm
    expect(fin.maxY - fin.minY).toBeGreaterThan(12); // full validRegion height ~13.6 mm
    expect(fin.signedArea).toBeGreaterThan(250); // positive = CCW climb inside pocket
  });

  test('[E112] [E117] [R153] the perimeter finishing pass runs only at the deepest Z level (or where the wall above is beyond the flutes); finishPass false skips it', async () => {
    const {model, floorFaceId} = makeBlockWithRectPocket(80, 40, 20, 30, 20, 8);
    const {payload: setup, stockBox} = setupFromModel(model);
    const op: CamGenerateOpPayload = {
      id: 31, name: 'Adaptive Rect', type: 'adaptive', toolNumber: 1, faceIds: [floorFaceId], edgeFaces: [],
      side: 'inside', cutDirection: 'climb', stepdownMm: 3, stepoverPercent: 20, stockToLeaveMm: 0.2,
      keepToolDown: true, feedMmPerMin: 400,
    };
    // Cutting length (mm) at Z on the finished perimeter: the 0.2 mm wall offset, 3.2 mm in from the pocket walls
    const onPerimeter = (gm: GCodeModel, z: number) => gm.moves
        .filter(m => m.kind != MoveKind.Rapid && Math.abs(m.z0 - z) <= 0.02 && Math.abs(m.z1 - z) <= 0.02 && !m.arc)
        .filter(m => {
          const onX = (x: number) => Math.abs(Math.abs(x) - 11.8) < 0.01;
          const onY = (y: number) => Math.abs(Math.abs(y) - 6.8) < 0.01;
          return (onX(m.x0) && onX(m.x1) && Math.abs(m.x0 - m.x1) < 0.01) || (onY(m.y0) && onY(m.y1) && Math.abs(m.y0 - m.y1) < 0.01);
        })
        .reduce((s, m) => s + Math.hypot(m.x1 - m.x0, m.y1 - m.y0), 0);
    const levels = [-3, -6, -8];

    const longTool = {...flatTool(6, 1, 'FLAT'), fluteLengthMm: 20};
    const long = await generateNativeAdaptive({op, tool: longTool, setup, model});
    expect(long.ok).toBe(true);
    if (!long.ok) return;
    const gmLong = runAndValidate(setup, stockBox, longTool, long).gcodeModel;
    const lens = levels.map(z => onPerimeter(gmLong, z));
    // The last peel ring already runs along the straight walls; the finishing loop adds another ~70 mm
    expect(lens[2] - lens[0]).toBeGreaterThan(40); // finishing loop only at the floor
    expect(lens[2] - lens[1]).toBeGreaterThan(40);
    expect(Math.abs(lens[0] - lens[1])).toBeLessThan(1);

    // Flutes shorter than the 8 mm wall: the upper band (Z0..-3) is out of reach of the floor pass
    const shortTool = {...flatTool(6, 1, 'FLAT'), fluteLengthMm: 6};
    const short = await generateNativeAdaptive({op, tool: shortTool, setup, model});
    expect(short.ok).toBe(true);
    if (!short.ok) return;
    const gmShort = runAndValidate(setup, stockBox, shortTool, short).gcodeModel;
    const shortLens = levels.map(z => onPerimeter(gmShort, z));
    expect(Math.abs(shortLens[2] - lens[2])).toBeLessThan(1);
    expect(Math.abs(shortLens[1] - lens[1])).toBeLessThan(1);   // -8 + 6 = -2 already covers the -6 band
    expect(Math.abs(shortLens[0] - lens[2])).toBeLessThan(1);   // the Z0..-3 band is above -2: finished at -3

    // finishPass: false skips the perimeter finishing loop altogether ([E117])
    const noFin = await generateNativeAdaptive({op: {...op, finishPass: false}, tool: longTool, setup, model});
    expect(noFin.ok).toBe(true);
    if (!noFin.ok) return;
    const gmNoFin = runAndValidate(setup, stockBox, longTool, noFin).gcodeModel;
    expect(Math.abs(onPerimeter(gmNoFin, -8) - lens[0])).toBeLessThan(1);
    expect(parseCycleSeconds(noFin.cycleTime)).toBeLessThan(parseCycleSeconds(long.cycleTime));
  });

  testBody('[R153] [E84] Body.STEP Setup 1 (tube Ø84.8/Ø65, stepdown 5.1, leave 0) cutDirection "both": 0 errors, 0 deep gouge, fewer G1 Z lifts & shorter cycle time than climb, climb-only finish pass', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const occtimportjs = require('occt-import-js');
    const occt = await occtimportjs();
    const stepBytes = new Uint8Array(fs.readFileSync(bodyStepPath));
    const occtRes = occt.ReadStepFile(stepBytes, null);
    const model = buildStepModel(occtRes, 'Body.STEP', 'local');

    const {payload: setup, stockBox} = setupFromModel(model, {
      up: {kind: 'axis', axis: '-Y'},
      stock: {
        shape: 'tube',
        mode: 'fixed',
        diameterMm: 84.8,
        innerDiameterMm: 65,
        heightMm: 27,
        marginSideMm: 0,
        marginTopMm: 0,
        marginBottomMm: 0,
      },
      originXY: 'centre',
      originZ: 'stock-top',
    });

    const tool = flatTool(6.35, 1, 'FLAT');
    const baseOp: CamGenerateOpPayload = {
      id: 1,
      name: 'Clear bayonet recess (adaptive)',
      type: 'adaptive',
      toolNumber: 1,
      faceIds: [29],
      edgeFaces: [],
      side: 'inside',
      cutDirection: 'climb',
      depthMm: 10.2,
      stepdownMm: 5.1,
      stepoverPercent: 20,
      stockToLeaveMm: 0,
      keepToolDown: true,
      spindleRpm: 12000,
      feedMmPerMin: 400,
    };

    const climbRes = await generateNativeAdaptive({op: baseOp, tool, setup, model});
    const bothRes = await generateNativeAdaptive({op: {...baseOp, cutDirection: 'both'}, tool, setup, model});
    expect(climbRes.ok).toBe(true);
    expect(bothRes.ok).toBe(true);
    if (!climbRes.ok || !bothRes.ok) return;

    const climbLifts = countG1ZLifts(climbRes.gcodeLines);
    const bothLifts = countG1ZLifts(bothRes.gcodeLines);
    const climbRetracts = countSafeZRetracts(climbRes.gcodeLines, stockBox.top + 4.5);
    const bothRetracts = countSafeZRetracts(bothRes.gcodeLines, stockBox.top + 4.5);
    const climbSec = parseCycleSeconds(climbRes.cycleTime);
    const bothSec = parseCycleSeconds(bothRes.cycleTime);

    const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, bothRes);
    expect(errors).toEqual([]);
    expect(gcodeModel.badArcs).toEqual([]);

    const mesh = await simulateStock(gcodeModel, stockBox);
    expect(mesh.issues ?? []).toEqual([]);

    const wasm = await loadManifold();
    const cutCS = sweptCutRegion(wasm, gcodeModel, tool.diameterMm / 2, -0.05);
    const solidAboveFloor = overhangShadowCrossSection(wasm, model, setup, -10.15, 0.05);
    const gougeCS = cutCS.intersect(solidAboveFloor);
    const gougeArea = gougeCS.isEmpty() ? 0 : gougeCS.area();
    const deepGouge = gougeCS.offset(-0.02, 'Round', 2, 16);
    const hasDeepGouge = !deepGouge.isEmpty();
    deepGouge.delete();
    gougeCS.delete();
    solidAboveFloor.delete();
    cutCS.delete();

    // eslint-disable-next-line no-console
    console.log(
      `[Body.STEP ID=65 climb vs both] climb: cycle=${climbRes.cycleTime} (${climbSec}s) lifts=${climbLifts} safeRetracts=${climbRetracts} | `
      + `both: cycle=${bothRes.cycleTime} (${bothSec}s) lifts=${bothLifts} safeRetracts=${bothRetracts} gougeArea=${gougeArea.toFixed(4)}mm² deepGouge=${hasDeepGouge}`,
    );

    expect(hasDeepGouge).toBe(false);
    expect(gougeArea).toBeLessThan(0.15);
    expect(bothRetracts).toBeLessThanOrEqual(2);
    expect(bothLifts).toBeLessThan(climbLifts);
    expect(bothSec).toBeLessThan(climbSec);

    // Final perimeter profile pass at Z = -10.2 must stay strictly climb-only (CCW, signedArea > 0)
    const fin = finalFinishLoopMetrics(gcodeModel, -10.2);
    expect(fin.signedArea).toBeGreaterThan(500);

    // Stay-down links across cleared air are tagged (LINK) so the viewer draws them grey ([P4])
    const linkLines = bothRes.gcodeLines.filter(l => l.endsWith('(LINK)'));
    expect(linkLines.length).toBeGreaterThan(0);
    expect(linkLines.every(l => /^G[0123]\b/.test(l) && !l.startsWith('G0'))).toBe(true);
    expect(gcodeModel.moves.some(m => m.kind == MoveKind.Link)).toBe(true);

    // Open-air plunge must land right next to the first cut (no long cross-bore link before cutting)
    const firstPlungeIdx = gcodeModel.moves.findIndex(m => m.kind != MoveKind.Rapid && m.z1 < m.z0 - 1.0);
    expect(firstPlungeIdx).toBeGreaterThanOrEqual(0);
    const plungeXY: [number, number] = [gcodeModel.moves[firstPlungeIdx].x1, gcodeModel.moves[firstPlungeIdx].y1];
    const firstCutMove = gcodeModel.moves.slice(firstPlungeIdx + 1).find(m =>
      m.kind != MoveKind.Rapid && Math.abs(m.z0 - m.z1) < 0.05 && m.z1 < -4.9,
    )!;
    expect(firstCutMove).toBeDefined();
    expect(Math.hypot(firstCutMove.x0 - plungeXY[0], firstCutMove.y0 - plungeXY[1])).toBeLessThan(3.0);
  });

  test('[R153] outside adaptive on hollow ring with tube stock clears only exterior (never enters inner bore)', async () => {
    // Hollow ring: outer Ø72 / inner Ø56 inside Ø80/Ø56 tube stock -> cut outside down to Z-5
    const {model} = makeTubeWithCounterbore(72, 56, 10, 58, 2);
    const {payload: setup, stockBox} = setupFromModel(model, {
      stock: {
        shape: 'tube',
        mode: 'fixed',
        diameterMm: 80,
        innerDiameterMm: 56,
        heightMm: 10,
        marginSideMm: 0,
        marginTopMm: 0,
        marginBottomMm: 0,
      },
    });
    const tool = flatTool(6.35, 1, 'FLAT');
    const op: CamGenerateOpPayload = {
      id: 1,
      name: 'Outside ring',
      type: 'adaptive',
      toolNumber: 1,
      faceIds: [],
      edgeFaces: [],
      side: 'outside',
      cutDirection: 'both',
      depthMm: 5,
      stepdownMm: 5,
      stepoverPercent: 20,
      stockToLeaveMm: 0,
      keepToolDown: true,
      spindleRpm: 12000,
      feedMmPerMin: 900,
    };

    const res = await generateNativeAdaptive({op, tool, setup, model});
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // Must plunge in open exterior air (0 helical moves) and NEVER enter the hollow bore (r < 36 + R)
    expect(countHelicalMoves(res.gcodeLines)).toBe(0);
    const {gcodeModel, errors} = runAndValidate(setup, stockBox, tool, res);
    expect(errors).toEqual([]);
    expect(gcodeModel.badArcs).toEqual([]);

    const minCutR = gcodeModel.moves
      .filter(m => m.kind != MoveKind.Rapid && Math.min(m.z0, m.z1) < -0.05)
      .reduce((minR, m) => Math.min(minR, Math.hypot(m.x0, m.y0), Math.hypot(m.x1, m.y1)), Infinity);
    // Outer ring wall is R=36 mm; tool center must stay strictly outside R=36 + 3.175 - 0.05 = 39.125 mm
    expect(minCutR).toBeGreaterThan(39.0);
  });

  test('[R153] lead-in ramps: thickness grows along the engagement-limited profile; rings spiral on from cleared air, open chains ramp back to their start', () => {
    const R = 3.175, woc = 1.27;
    const prof = buildRampProfile(R, woc, 1.0);
    // monotonic, steep while thin and flattening toward the stepover
    for (let i = 1; i < prof.d.length; i++) expect(prof.d[i]).toBeGreaterThanOrEqual(prof.d[i - 1]);
    expect(prof.maxD).toBeGreaterThan(0.95 * woc);
    const full = rampLength(prof, prof.maxD);
    expect(full).toBeGreaterThan(2 * woc);
    expect(full).toBeLessThan(8 * woc);
    expect(rampDelta(prof, rampLength(prof, 0.6))).toBeCloseTo(0.6, 2);
    expect(rampDelta(prof, 0.5) / 0.5).toBeGreaterThan((prof.maxD - rampDelta(prof, full - 0.5)) / 0.5);

    const circle = (r: number, n = 180): Poly2 => Array.from({length: n}, (_, i) => [r * Math.cos(2 * Math.PI * i / n), r * Math.sin(2 * Math.PI * i / n)] as [number, number]);
    const cleared = [circle(20)];
    const comp = [circle(40)];
    // a closed ring one stepover out: the path starts on the cleared boundary, never takes more than
    // the ring's stepover, and ends past its start (the overlap)
    const ring = circle(20 + woc);
    const lead = buildClosedRingLeadIn(ring, cleared, comp, prof)!;
    expect(lead).not.toBeNull();
    expect(Math.hypot(lead[0][0], lead[0][1])).toBeCloseTo(20, 2);
    for (const p of lead) expect(Math.hypot(p[0], p[1])).toBeLessThanOrEqual(20 + woc + 1e-6);
    const last = lead[lead.length - 1];
    expect(Math.atan2(last[1], last[0])).toBeGreaterThan(0);
    // an open chain starting with a radial push: the ramp starts on the cleared boundary, climbs to
    // the ring without overshooting it, and ends at the chain start
    const chain: [number, number][] = [[20, 0], ...circle(20 + woc, 360).slice(0, 60)];
    const open = buildOpenChainLeadIn(chain, cleared, comp, prof, R)!;
    expect(open).not.toBeNull();
    expect(Math.hypot(open.ramp[0][0], open.ramp[0][1])).toBeCloseTo(20, 2);
    const radii = open.ramp.map(p => Math.hypot(p[0], p[1]));
    const top = radii.indexOf(Math.max(...radii));
    expect(radii[top]).toBeGreaterThan(20 + 0.95 * woc);
    expect(radii[top]).toBeLessThanOrEqual(20 + woc + 1e-6);
    for (let i = 1; i <= top; i++) expect(radii[i]).toBeGreaterThanOrEqual(radii[i - 1] - 1e-6);
    const end = open.ramp[open.ramp.length - 1];
    expect(Math.hypot(end[0] - open.chain[0][0], end[1] - open.chain[0][1])).toBeLessThan(1e-6);
    // a chain that already enters tangentially from the cleared region needs no ramp
    expect(buildOpenChainLeadIn(circle(20, 360).slice(0, 60), cleared, comp, prof, R)).toBeNull();
  });
});
